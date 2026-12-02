import type { LayerState, SplatTelemetry } from '../api/types';
import { MAX_RETRIES, RETRY_DELAY_MS } from '../budget/globalBudgetManager';
import type { Camera64 } from '../camera/camera64';
import { MAX_SCAN_ELEMENTS } from '../gpu/arenaAllocator';
import type { StreamedSplatLayer } from '../scene/layerManager';
import { worldPosition } from '../scene/layerTransform';
import { screenSpaceError, sphereInFrustum, type Sphere } from '../scene/streamingGeometry';
import type { DecodePool } from '../workers/decode';
import type { SogSlice } from './sogFileCache';
import type { SogNode } from './streamedSog';
import { MAX_ACTIVE_PAGES, MAX_LOGICAL_PAGES, SUB_PAGE_ELEMENTS, SubPageAllocator, type SubPage } from './subPageAllocator';

interface Branch {
  readonly node: SogNode;
  readonly layer: StreamedSplatLayer;
  readonly parent?: Branch;
  readonly children: Branch[];
  readonly selfCut: Branch[];
  transform?: LayerState['transform'];
  sphere: Sphere;
  visible: boolean;
  sse: number;
  ownPriority: number;
  subtreePriority: number;
  selected: boolean;
  activeBelow: number;
  used: number;
  failed: boolean;
  failures: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  lastRefineFrame: number;
  budgetBlocked: boolean;
  request?: NodeBatch;
  data?: SogSlice;
  pages: SubPage[];
}
interface NodeBatch {
  controller: AbortController;
  demands: number;
}
interface Transition {
  branch: Branch;
  incoming: readonly Branch[];
  priority: number;
  cacheOutgoing: boolean;
  refinement: boolean;
  budgetFill: boolean;
  rootCoverage: boolean;
  outgoing: Branch[];
  retained: boolean;
}
interface CutCost {
  priority: number;
  pages: number;
  highPriority: boolean;
  elements: number;
}
interface BudgetDonor extends Omit<CutCost, 'elements'> {
  branch: Branch;
  direct: boolean;
  elementGrowth: number;
}
interface BudgetPressure {
  branch: Branch;
  priority: number;
  deficit: number;
}
const maxTransitions = 12;
const refineSse = 1.8;
const coarsenSse = 1.2;
const fillRefineSse = 0.25;
const fillCoarsenSse = 0.18;
const fillTarget = 0.88;
const frustumGuard = 1.25;
const maxJumpLevels = 5;
const maxJumpBranches = 16;
const maxDecodeAttempts = MAX_RETRIES;
const retryCooldownMs = 15_000;
const emptyCut: readonly Branch[] = [];

function sameCut(a: readonly Branch[], b: readonly Branch[]): boolean {
  return a.length === b.length && a.every((entry, i) => entry === b[i]);
}

export function refinementPriority(sse: number, sphere: Sphere, camera: Camera64): number {
  const forward = camera.forwardDepth(sphere.center);
  const distance = Math.hypot(sphere.center[0] - camera.position[0]!, sphere.center[1] - camera.position[1]!,
    sphere.center[2] - camera.position[2]!);
  const lateral = Math.sqrt(Math.max(0, (distance - forward) * (distance + forward)));
  const orbitScale = Math.max(camera.orbitDistance, camera.near);
  const focusRadius = Math.min(sphere.radius, orbitScale * 2);
  const distToTarget = Math.hypot(sphere.center[0] - camera.target[0]!, sphere.center[1] - camera.target[1]!,
    sphere.center[2] - camera.target[2]!);
  const focus = Math.max(0, distToTarget - focusRadius) / orbitScale;
  const angleRadius = Math.min(sphere.radius * 0.5, orbitScale);
  const angleDenom = Math.max(forward, Math.min(sphere.radius, orbitScale), camera.near);
  const angle = Math.max(0, lateral - angleRadius) / angleDenom;
  const oversize = Math.max(0, sphere.radius / (orbitScale * 3) - 1);
  const behind = Math.max(0, -forward) / (Math.abs(forward) + orbitScale);
  // SSE controls eligibility. Prefer detail near the center of the view and the orbit target when space is limited.
  const errorWeight = 1 + Math.min(1, sse / (4 * refineSse)) * 0.25;
  return errorWeight / (1 + 48 * angle ** 2 + 8 * focus ** 2 + 8 * oversize ** 2 + 4 * behind ** 2);
}

export class SplatStreaming {
  readonly allocator: SubPageAllocator;
  private readonly roots: Branch[] = [];
  private rootsVersion = 0;
  private activeBelowVersion = 0;
  private failureVersion = 0;
  private priorityView: number[] = [];
  private readonly priorityLayers: { visible: boolean; transform?: LayerState['transform'] }[] = [];
  private readonly incoming: Branch[] = [];
  private readonly proposals: Transition[] = [];
  private readonly budgetDonors: BudgetDonor[] = [];
  private readonly admitted: Transition[] = [];
  private readonly resident = new Set<Branch>();
  private readonly active = new Set<Branch>();
  private readonly previousDemand = new Set<Branch>();
  private readonly demand = new Set<Branch>();
  private readonly retrying = new Set<Branch>();
  private readonly inFlightBatches = new Set<NodeBatch>();
  private readonly canceledBatches = new Set<NodeBatch>();
  private readonly newBatches = new Map<string, Branch[]>();
  private datasetTotal = 0;
  private headroom = 0;
  private frame = 0;
  private activeCount = 0;
  private activeElements = 0;
  private evictions = 0;
  private cutovers = 0;
  private uploaded = 0;
  private blocked = 0;
  private budgetCapped = false;
  private remainingDetail = false;
  private qualityLayer: string | undefined;
  private qualityView: string | undefined;
  private qualityPlannedVersion = 0;
  private visibleLayer = false;
  private keepCoarseRoots = false;
  private releasePending = false;
  private disposed = false;
  private restream: Iterator<Branch> | undefined;
  private restreamBranch: Branch | undefined;
  private restreamPage = 0;
  private restreamController: AbortController | undefined;
  private restreamData: SogSlice | null | undefined;

  constructor(layers: readonly StreamedSplatLayer[], capacity: number, private readonly staticSubPages: number,
    private readonly staticEntries: number, private readonly staticElements: number, private readonly decoder: DecodePool,
    private readonly wake: () => void, private readonly error: (layer: StreamedSplatLayer, error: unknown) => void) {
    this.allocator = new SubPageAllocator(capacity, staticSubPages, staticEntries);
    for (const layer of layers) this.build(layer.dataset.roots, layer, this.roots);
    this.updateBudget();
  }

  private build(nodes: readonly SogNode[], layer: StreamedSplatLayer, branches: Branch[], parent?: Branch): void {
    for (const node of nodes) {
      // Missing LOD ranges provide no fallback coverage. Traverse through them to data-bearing nodes.
      if (!node.pages) {
        this.build(node.children, layer, branches, parent);
        continue;
      }
      const branch: Branch = { node, layer, parent, children: [], selected: false,
        selfCut: [], sphere: node.sphere, visible: false, sse: 0, ownPriority: 0, subtreePriority: 0,
        activeBelow: 0, used: 0, failed: false, failures: 0,
        lastRefineFrame: -Infinity, budgetBlocked: false, pages: [] };
      branch.selfCut.push(branch);
      branches.push(branch);
      this.build(node.children, layer, branch.children, branch);
    }
  }

  private updateBudget(): void {
    const available = this.allocator.capacity - this.staticSubPages;
    let maxChildren = 0;
    const branches = [...this.roots];
    for (const { node, children } of branches) {
      for (const child of children) branches.push(child);
      const pages = children.reduce((sum, entry) => sum + entry.node.pages, 0);
      // Child groups must fit both the steady-state budget and the transfer headroom.
      if (node.level >= 0 && pages <= Math.floor(available / 2) && node.pages + pages <= available) {
        maxChildren = Math.max(maxChildren, pages);
      }
    }
    const layers = new Set(this.roots.map((root) => root.layer));
    this.datasetTotal = [...layers].reduce((sum, { dataset }) => sum + dataset.count, 0);
    this.headroom = Math.max(Math.ceil(this.allocator.capacity * 0.125), maxChildren);
  }

  plan(camera: Camera64, height: number, aspect: number, layers: ReadonlyMap<number, LayerState> | undefined): void {
    this.frame++;
    this.proposals.length = 0;
    this.budgetDonors.length = 0;
    this.budgetCapped = this.remainingDetail = this.visibleLayer = false;
    this.qualityPlannedVersion = this.activeBelowVersion;
    if (this.qualityLayer && this.qualityView !== undefined && this.qualityView !== this.viewKey(camera)) {
      this.qualityLayer = undefined;
      this.priorityView.length = 0;
    }
    const view = [...camera.position, ...camera.target, ...camera.getViewRotationBasis(),
      camera.orbitDistance, camera.near, camera.fovYRad, height, aspect, this.availablePlannerPages,
      this.rootsVersion, this.activeBelowVersion, this.failureVersion];
    let prioritiesChanged = this.priorityView.length !== view.length ||
      view.some((value, i) => value !== this.priorityView[i]);
    let rootPages = 0;
    for (const [i, root] of this.roots.entries()) {
      const layer = layers?.get(root.layer.layerSlot);
      const visible = layer?.visible ?? true;
      const transform = layer?.transform;
      const previous = this.priorityLayers[i];
      if (!previous || previous.visible !== visible || previous.transform !== transform) {
        this.priorityLayers[i] = { visible, transform };
        prioritiesChanged = true;
      }
      if (!visible) continue;
      this.visibleLayer = true;
      rootPages += root.node.pages;
    }
    this.priorityLayers.length = this.roots.length;
    if (prioritiesChanged) {
      this.priorityView = view;
      for (const [i, root] of this.roots.entries()) {
        const { visible, transform } = this.priorityLayers[i]!;
        if (visible) this.updatePriorities(root, camera, height, aspect, transform);
      }
    }
    this.keepCoarseRoots = rootPages <= Math.floor(this.availablePlannerPages / 2);
    const evictable = this.evictablePages();
    for (const root of this.roots) {
      const layer = layers?.get(root.layer.layerSlot);
      this.visit(root, camera, aspect, evictable, layer);
    }
    // Cover visible roots first, then keep viable requests in each priority tier.
    this.proposals.sort((a, b) => Number(b.rootCoverage) - Number(a.rootCoverage) ||
      Number(a.budgetFill) - Number(b.budgetFill) || Number(b.retained) - Number(a.retained) || b.priority - a.priority);
    let { needed, budgetPressure } = this.admitTransitions(evictable);
    if (budgetPressure) {
      const { priority } = budgetPressure;
      // A ready donor can release only part of the deficit while other donors
      // still decode. Keep making room before lower-priority cuts can refill it.
      const makingProgress = this.admitted.some((candidate) => !candidate.budgetFill && candidate.priority >= priority);
      if (!makingProgress && this.proposeBudgetCoarsening(budgetPressure, evictable)) {
        needed = this.admitTransitions(evictable).needed;
      } else if (!this.admitted.length && this.proposals.at(-1)?.budgetFill) {
        needed = this.admitTransitions(evictable, true).needed;
      }
    }
    for (const branch of this.previousDemand) {
      if (this.demand.has(branch)) continue;
      this.cancelDemand(branch);
      branch.data = undefined;
      if (branch.pages.length && branch.pages.length !== branch.node.pages) this.release(branch);
      this.previousDemand.delete(branch);
    }
    for (const branch of this.incoming) {
      branch.used = this.frame;
      this.previousDemand.add(branch);
    }
    const retiring = this.allocator.retiring;
    let released = 0;
    while (this.allocator.free + retiring + released < needed) {
      let oldest: Branch | undefined;
      for (const branch of this.resident) {
        if (branch.selected || this.previousDemand.has(branch)) continue;
        if (!oldest || (!oldest.parent && branch.parent) ||
            (!!oldest.parent === !!branch.parent && oldest.used > branch.used)) oldest = branch;
      }
      if (!oldest) break;
      released += oldest.pages.length;
      this.release(oldest);
    }
    this.evictions += released;
    for (const branch of this.incoming) {
      if (branch.pages.length === branch.node.pages || branch.request || branch.data || branch.retryTimer !== undefined) continue;
      const key = branch.node.url! + '\n' + (branch.layer.dataset.model ?? '');
      const batch = this.newBatches.get(key);
      if (batch) batch.push(branch);
      else this.newBatches.set(key, [branch]);
    }
    for (const batch of this.newBatches.values()) this.request(batch);
    this.newBatches.clear();
    // Send replacement demands before aborting obsolete slices of the same file.
    this.abortCanceledBatches();
  }

  private request(branches: Branch[]): void {
    const controller = new AbortController();
    const batch = { controller, demands: branches.length };
    this.inFlightBatches.add(batch);
    for (const branch of branches) branch.request = batch;
    const first = branches[0]!;
    void this.decoder.decode({ type: 'sog-file', url: first.node.url!,
      ranges: branches.map((branch) => branch.node.range!), model: first.layer.dataset.model }, controller.signal)
      .then(({ slices }) => {
        for (const [i, branch] of branches.entries()) {
          if (branch.request !== batch) continue;
          branch.data = slices[i]!;
          branch.failures = 0;
        }
      }).catch((error: unknown) => {
        for (const branch of branches) if (branch.request === batch) this.decodeFailed(branch, error);
      }).finally(() => {
        this.inFlightBatches.delete(batch);
        for (const branch of branches) if (branch.request === batch) branch.request = undefined;
        if (!this.disposed && !controller.signal.aborted) this.wake();
      });
  }

  private decodeFailed(branch: Branch, error: unknown): void {
    if (branch.failed || this.disposed) return;
    this.failureVersion++;
    const failures = ++branch.failures;
    branch.failed = failures >= maxDecodeAttempts;
    const delay = branch.failed ? retryCooldownMs * 2 ** Math.min(3, failures - maxDecodeAttempts)
      : RETRY_DELAY_MS * 2 ** (failures - 1);
    this.retrying.add(branch);
    branch.retryTimer = setTimeout(() => {
      branch.retryTimer = undefined;
      branch.failed = false;
      this.failureVersion++;
      this.retrying.delete(branch);
      this.wake();
    }, delay);
    if (failures === maxDecodeAttempts) this.error(branch.layer, error);
  }

  private cancelDemand(branch: Branch): void {
    const batch = branch.request;
    if (batch && --batch.demands === 0) this.canceledBatches.add(batch);
    branch.request = undefined;
  }

  private abortCanceledBatches(): void {
    for (const batch of this.canceledBatches) {
      this.inFlightBatches.delete(batch);
      batch.controller.abort();
    }
    this.canceledBatches.clear();
  }

  private inView(branch: Branch, camera: Camera64, aspect: number, transform?: LayerState['transform'], extentScale = 1): boolean {
    const { node } = branch;
    if (branch.transform !== transform) {
      branch.transform = transform;
      branch.sphere = transform
        ? { center: worldPosition(transform, node.sphere.center), radius: node.sphere.radius * transform.scale }
        : node.sphere;
    }
    return node.alwaysVisible === true || sphereInFrustum(branch.sphere, camera, aspect, extentScale);
  }

  private updatePriorities(branch: Branch, camera: Camera64, height: number, aspect: number,
    transform?: LayerState['transform']): void {
    branch.visible = this.inView(branch, camera, aspect, transform);
    if (!branch.visible) return;
    branch.sse = screenSpaceError(branch.node.error * (transform?.scale ?? 1), branch.sphere, camera.position,
      camera.near, height, camera.fovYRad);
    branch.ownPriority = refinementPriority(branch.sse, branch.sphere, camera);
    // Reserve a path to focused descendants even when an ancestor's bounds are oversized.
    branch.subtreePriority = branch.ownPriority;
    // A coarse fallback below the refinement threshold needs no inactive descendants.
    // Failed or oversized fallbacks still need priorities for their finer coverage.
    if (branch.layer.id !== this.qualityLayer && !branch.activeBelow && branch.sse < fillCoarsenSse &&
        !branch.failed && branch.node.pages <= this.availablePlannerPages) return;
    for (const child of branch.children) {
      this.updatePriorities(child, camera, height, aspect, transform);
      if (child.visible && !child.failed) branch.subtreePriority = Math.max(branch.subtreePriority, child.subtreePriority);
    }
  }

  private targetCut(branch: Branch, visible: Branch[], threshold: number, evictable: number): readonly Branch[] {
    if (branch.budgetBlocked || visible.length > maxJumpBranches) return visible;
    const fits = (incoming: readonly Branch[]) => {
      const { pages, elements, cached, removableCache } = this.uploadCost(incoming);
      const activePages = this.activeCount - branch.node.pages + pages;
      return activePages <= this.availablePlannerPages && activePages + this.staticEntries <= MAX_ACTIVE_PAGES &&
        this.staticElements + this.activeElements - (branch.node.range?.count ?? 0) + elements <= MAX_SCAN_ELEMENTS &&
        this.refinementReserveFits(activePages, branch.node.pages) &&
        this.canUpload(pages - cached, evictable, removableCache);
    };
    if (!fits(visible)) return visible;
    const cut = visible.slice();
    const descend = (entry: Branch, depth: number) => {
      if (depth >= maxJumpLevels || entry.failed || !entry.children.length) return;
      if (entry.sse < threshold) return;
      const children = entry.children.filter((child) => child.visible);
      if (!children.length || children.some((child) => child.failed) || cut.length - 1 + children.length > maxJumpBranches) return;
      const index = cut.indexOf(entry);
      cut.splice(index, 1, ...children);
      if (!fits(cut)) {
        cut.splice(index, children.length, entry);
        return;
      }
      for (const child of children) descend(child, depth + 1);
    };
    for (const child of visible) descend(child, 1);
    return cut;
  }

  private visit(branch: Branch, camera: Camera64, aspect: number, evictable: number, layer?: LayerState,
    retainGuard = true): CutCost | undefined {
    const { node, selected, children, activeBelow } = branch;
    const transform = layer?.transform;
    if (layer?.visible === false) {
      if (activeBelow) this.consider(branch, emptyCut, 1e12, true);
      return;
    }
    if (!branch.visible) {
      if (!activeBelow || (retainGuard && this.inView(branch, camera, aspect, transform, frustumGuard))) return;
      if (!branch.parent && this.keepCoarseRoots && !branch.failed) {
        if (!selected) this.consider(branch, branch.selfCut, -1);
      } else {
        this.consider(branch, emptyCut, 1e12, true);
      }
      return;
    }
    const selfFits = node.pages <= this.availablePlannerPages;
    if (!selected && !activeBelow && (branch.failed || !selfFits)) {
      this.remainingDetail = true;
      if (!branch.failed) this.budgetCapped = true;
      for (const child of children) this.visit(child, camera, aspect, evictable, layer, retainGuard);
      return;
    }
    const { sse } = branch;
    const prior = this.admitted.find((entry) => entry.branch === branch);
    if (selected) {
      branch.used = this.frame;
      const visible = children.filter((child) => child.visible);
      if (visible.length) {
        this.remainingDetail = true;
        const staged = branch.layer.id === this.qualityLayer;
        const highPriority = sse >= (prior?.refinement && !prior.budgetFill ? coarsenSse : refineSse);
        if (staged || highPriority || sse >= (prior?.refinement ? fillCoarsenSse : fillRefineSse)) {
          // Finish an admitted single-level step, including one used after a jump hit the budget limit.
          const cut = prior?.refinement && sameCut(prior.incoming, visible) ? visible
            : this.targetCut(branch, visible, staged ? 0 : highPriority ? refineSse : fillRefineSse, evictable);
          this.consider(branch, cut, branch.subtreePriority, !branch.parent && this.keepCoarseRoots,
            !highPriority);
        }
      }
      return { pages: node.pages, elements: node.range?.count ?? 0,
        priority: visible.length ? branch.subtreePriority : branch.ownPriority, highPriority: false };
    }
    if (!activeBelow) {
      this.remainingDetail = true;
      this.consider(branch, branch.selfCut, 1e6 + sse);
      return;
    }
    const visible = children.filter((child) => child.visible);
    const hasVisibleCut = visible.some((child) => child.activeBelow);
    const keepsEdgeCut = retainGuard && !visible.length && children.some((child) =>
      child.activeBelow && this.inView(child, camera, aspect, transform, frustumGuard));
    // A committed cut keeps the fill hysteresis even when its refinement crossed the fill target.
    const coarsenThreshold = prior?.incoming === branch.selfCut ? fillRefineSse : fillCoarsenSse;
    const needsCoverage = !hasVisibleCut && !keepsEdgeCut;
    if (needsCoverage || (branch.layer.id !== this.qualityLayer && sse < coarsenThreshold)) {
      this.remainingDetail = true;
      if (!branch.failed) {
        if (selfFits && this.canRestore(branch)) {
          this.consider(branch, branch.selfCut, 1e7);
          return;
        }
        this.budgetCapped = true;
      }
    }
    let selectedChildren = 0, pages = 0, elements = 0, stable = true;
    let priority = branch.ownPriority;
    let highPriority = sse >= coarsenSse;
    for (const child of children) {
      const cut = this.visit(child, camera, aspect, evictable, layer, retainGuard && !needsCoverage);
      if (cut) {
        pages += cut.pages;
        elements += cut.elements;
        priority = Math.max(priority, cut.priority);
        highPriority ||= cut.highPriority;
      } else if (child.activeBelow) {
        stable = false;
      }
      selectedChildren += Number(child.selected);
    }
    if (!stable) return;
    if (!branch.failed && pages > node.pages) {
      this.budgetDonors.push({ branch, priority, highPriority, pages: pages - node.pages,
        elementGrowth: Math.max(0, (node.range?.count ?? 0) - elements), direct: activeBelow === selectedChildren });
    }
    return { pages, elements, priority, highPriority };
  }

  private get plannerBudgetSubPages(): number {
    return this.allocator.capacity - this.headroom;
  }

  private get availablePlannerPages(): number {
    return this.plannerBudgetSubPages - this.staticSubPages;
  }

  private canRestore(branch: Branch): boolean {
    if (branch.node.pages > this.allocator.capacity - this.staticSubPages - this.activeCount) return false;
    const room = Math.min(this.availablePlannerPages, MAX_ACTIVE_PAGES - this.staticEntries) - this.activeCount;
    if (room < 0) return false;
    if (branch.node.pages <= room) return true;
    let outgoingPages = 0;
    for (const entry of this.active) if (this.under(entry, branch)) outgoingPages += entry.node.pages;
    return branch.node.pages <= room + outgoingPages;
  }

  beginSh3Restream(): void {
    this.incoming.length = this.admitted.length = 0;
    this.restream = this.resident.values();
  }

  cancelSh3Restream(): void {
    this.restreamController?.abort();
    this.restreamController = this.restream = this.restreamBranch = this.restreamData = undefined;
  }

  restreamSh3(budget: number,
    write: (page: SubPage, data: SogSlice | null, offset: number, count: number) => void): number {
    this.uploaded = 0;
    while (this.restream) {
      if (!this.restreamBranch) {
        const next = this.restream.next();
        if (next.done) {
          this.restream = undefined;
          this.wake();
          break;
        }
        const branch = this.restreamBranch = next.value;
        this.restreamPage = 0;
        this.restreamData = branch.data;
      }
      const branch = this.restreamBranch;
      if (this.restreamData === undefined) {
        if (branch.failed) {
          this.restreamData = null;
        } else {
          if (this.restreamController || branch.retryTimer !== undefined) break;
          const controller = this.restreamController = new AbortController();
          void this.decoder.decode({ type: 'sog-file', url: branch.node.url!, ranges: [branch.node.range!],
            model: branch.layer.dataset.model }, controller.signal)
            .then(({ slices }) => {
              if (controller.signal.aborted) return;
              this.restreamData = slices[0]!;
              branch.failures = 0;
            }).catch((error: unknown) => {
              if (controller.signal.aborted) return;
              this.decodeFailed(branch, error);
            }).finally(() => {
              if (this.restreamController === controller) this.restreamController = undefined;
              if (!this.disposed && !controller.signal.aborted) this.wake();
            });
          break;
        }
      }
      while (this.restreamPage < branch.pages.length) {
        const offset = this.restreamPage * SUB_PAGE_ELEMENTS;
        const count = Math.min(SUB_PAGE_ELEMENTS, branch.node.range!.count - offset);
        const bytes = count * 48;
        if (bytes > budget - this.uploaded) {
          this.wake();
          return this.uploaded;
        }
        write(branch.pages[this.restreamPage++]!, this.restreamData, offset, count);
        this.uploaded += bytes;
      }
      this.restreamBranch = this.restreamData = undefined;
    }
    return this.uploaded;
  }

  get restreaming(): boolean { return this.restream !== undefined; }

  private consider(branch: Branch, incoming: readonly Branch[], priority: number, cacheOutgoing = false, budgetFill = false): void {
    if (incoming.some((entry) => entry.failed)) return;
    const refinement = branch.selected && incoming.length > 0;
    if (refinement) {
      if (branch.lastRefineFrame !== this.frame - 1) branch.budgetBlocked = false;
      branch.lastRefineFrame = this.frame;
    }
    const previous = this.admitted.find((entry) => entry.branch === branch && sameCut(entry.incoming, incoming));
    const rootCoverage = !branch.parent && incoming === branch.selfCut && priority > 0;
    const candidate = previous ?? { branch, incoming, priority, cacheOutgoing, refinement, budgetFill, rootCoverage,
      outgoing: [], retained: false };
    candidate.priority = priority;
    candidate.cacheOutgoing = cacheOutgoing;
    candidate.budgetFill = budgetFill;
    candidate.rootCoverage = rootCoverage;
    candidate.retained = previous !== undefined;
    this.proposals.push(candidate);
  }

  private evictablePages(): number {
    let evictable = 0;
    for (const entry of this.resident) {
      if (!entry.selected) evictable += entry.pages.length;
    }
    return evictable;
  }

  private uploadCost(incoming: readonly Branch[]) {
    let pages = 0, elements = 0, cached = 0, removableCache = 0;
    for (const entry of incoming) {
      pages += entry.node.pages;
      elements += entry.node.range?.count ?? 0;
      cached += entry.pages.length;
      if (!entry.selected) removableCache += entry.pages.length;
    }
    return { pages, elements, cached, removableCache };
  }

  private canUpload(required: number, evictable: number, removableCache: number): boolean {
    const { free, logicalFreeCount, retiring } = this.allocator;
    return required <= free + retiring + evictable - removableCache && required <= logicalFreeCount + retiring;
  }

  private refinementReserveFits(activePages: number, parentPages: number): boolean {
    // Once the outgoing pages are retired, the arena must be able to stage the parent again.
    return this.allocator.capacity - this.staticSubPages - activePages >= parentPages;
  }

  private admitTransitions(evictable: number, allowFillUnderPressure = false): { needed: number; budgetPressure?: BudgetPressure } {
    this.admitted.length = this.incoming.length = 0;
    this.demand.clear();
    const { free, logicalFreeCount, retiring } = this.allocator;
    const target = Math.floor(this.plannerBudgetSubPages * fillTarget);
    let needed = 0, reservedPages = 0, reservedElements = 0, parentReserve = 0;
    let budgetPressure: BudgetPressure | undefined;
    for (const candidate of this.proposals) {
      if (this.admitted.length === maxTransitions) break;
      const { branch, incoming, outgoing, refinement, budgetFill } = candidate;
      if (budgetFill && budgetPressure && !allowFillUnderPressure) break;
      const { pages, elements, cached, removableCache } = this.uploadCost(incoming);
      let removedPages = 0, removedElements = 0;
      outgoing.length = 0;
      for (const entry of this.active) {
        if (!this.under(entry, branch)) continue;
        outgoing.push(entry);
        removedPages += entry.node.pages;
        removedElements += entry.node.range?.count ?? 0;
      }
      // A ready group can commit independently of slower groups. Reserve only
      // positive deltas so pending coarsening never funds another cutover.
      const pageGrowth = Math.max(0, pages - removedPages);
      const elementGrowth = Math.max(0, elements - removedElements);
      const required = needed + pages - cached;
      const activePages = this.activeCount + reservedPages + pageGrowth;
      const nextParentReserve = Math.max(parentReserve, refinement ? branch.node.pages : 0);
      if (incoming.length && ((budgetFill && this.staticSubPages + this.activeCount + reservedPages >= target) ||
          this.staticSubPages + activePages > this.plannerBudgetSubPages ||
          activePages + this.staticEntries > MAX_ACTIVE_PAGES ||
          this.activeElements + reservedElements + elementGrowth + this.staticElements > MAX_SCAN_ELEMENTS ||
          !this.refinementReserveFits(activePages, nextParentReserve) ||
          !this.canUpload(required, evictable, removableCache))) {
        const fillsHole = !branch.activeBelow && incoming === branch.selfCut;
        if (refinement || (incoming === branch.selfCut && candidate.priority > 0)) this.budgetCapped = true;
        if (refinement && !branch.budgetBlocked) this.blocked++;
        if (refinement) branch.budgetBlocked = true;
        const capacity = this.allocator.capacity - this.staticSubPages;
        const deficit = Math.max(this.activeCount + pageGrowth - this.availablePlannerPages,
          this.activeCount + pageGrowth + (refinement ? branch.node.pages : 0) - capacity,
          pages - cached - (free + retiring + evictable - removableCache),
          pages - cached - (logicalFreeCount + retiring));
        if (!budgetFill && deficit > 0 && (fillsHole || (refinement && pages <= this.availablePlannerPages &&
            pages + branch.node.pages <= capacity)) &&
            (!budgetPressure || candidate.priority > budgetPressure.priority)) {
          budgetPressure = { branch, priority: candidate.priority, deficit };
        }
        continue;
      }
      branch.budgetBlocked = false;
      needed = required;
      reservedPages += pageGrowth;
      reservedElements += elementGrowth;
      evictable -= removableCache;
      parentReserve = nextParentReserve;
      this.admitted.push(candidate);
      for (const entry of incoming) {
        this.demand.add(entry);
        this.incoming.push(entry);
      }
    }
    return { needed, budgetPressure };
  }

  private proposeBudgetCoarsening({ branch: pressured, priority, deficit }: BudgetPressure, evictable: number): boolean {
    // Admission reserves growth against the current cut, including for donors.
    if (this.activeCount > this.availablePlannerPages) return false;
    // Preserve the requesting subtree and displace only refinements with a lower priority by a margin.
    const eligible = this.budgetDonors.filter(({ branch, priority: donorPriority, highPriority }) =>
      (!highPriority || donorPriority * (refineSse / coarsenSse) < priority) &&
      !this.under(pressured, branch) && !this.under(branch, pressured));
    const eligibleBranches = new Set(eligible.map(({ branch }) => branch));
    const descendantSavings = new Map<Branch, number>();
    let potentialSavings = 0;
    // Donors arrive in postorder. A cut can take an ancestor or its disjoint descendants.
    for (const { branch, pages } of eligible) {
      const savings = Math.max(pages, descendantSavings.get(branch) ?? 0);
      let parent = branch.parent;
      while (parent && !eligibleBranches.has(parent)) parent = parent.parent;
      if (parent) descendantSavings.set(parent, (descendantSavings.get(parent) ?? 0) + savings);
      else potentialSavings += savings;
    }
    if (potentialSavings < deficit) return false;

    eligible.sort((a, b) => Number(a.highPriority) - Number(b.highPriority) || a.priority - b.priority);
    const choose = (candidates: BudgetDonor[]) => {
      const remaining = new Set(candidates.map(({ branch }) => branch));
      const chosen: BudgetDonor[] = [];
      let needed = 0, freed = 0, elements = this.staticElements + this.activeElements, unreservedCache = evictable;
      while (remaining.size && freed < deficit && chosen.length < maxTransitions) {
        const donor = candidates.find(({ branch }) => {
          if (!remaining.has(branch)) return false;
          for (let parent = branch.parent; parent; parent = parent.parent) if (remaining.has(parent)) return false;
          return true;
        })!;
        const { branch } = donor;
        remaining.delete(branch);
        const { pages, cached, removableCache } = this.uploadCost(branch.selfCut);
        const required = needed + pages - cached;
        if (elements + donor.elementGrowth > MAX_SCAN_ELEMENTS ||
            !this.canUpload(required, unreservedCache, removableCache)) continue;
        // If an ancestor cannot upload, leave its descendants available for the next iteration.
        for (const child of remaining) if (this.under(child, branch)) remaining.delete(child);
        chosen.push(donor);
        freed += donor.pages;
        elements += donor.elementGrowth;
        needed = required;
        unreservedCache -= removableCache;
      }
      return { chosen, freed };
    };
    let { chosen, freed } = choose(eligible.filter(({ direct }) => direct));
    if (freed < deficit) {
      const outer = choose(eligible);
      if (outer.freed > freed) ({ chosen, freed } = outer);
    }
    if (!chosen.length) return false;
    this.proposals.length = 0;
    for (const { branch, priority } of chosen) this.consider(branch, branch.selfCut, -priority);
    return true;
  }

  private under(entry: Branch, ancestor: Branch): boolean {
    for (let cursor: Branch | undefined = entry; cursor; cursor = cursor.parent) {
      if (cursor === ancestor) return true;
    }
    return false;
  }

  uploadStreamingPages(budget: number, stride: number,
    write: (page: SubPage, data: SogSlice, offset: number, count: number, layerSlot: number) => void): number {
    this.uploaded = 0;
    for (const branch of this.incoming) {
      const data = branch.data;
      if (!data) continue;
      while (branch.pages.length < branch.node.pages) {
        const offset = branch.pages.length * SUB_PAGE_ELEMENTS;
        const count = Math.min(SUB_PAGE_ELEMENTS, branch.node.range!.count - offset);
        const bytes = count * stride;
        if (bytes > budget - this.uploaded) {
          this.wake();
          return this.uploaded;
        }
        const page = this.allocator.allocate();
        if (!page) return this.uploaded;
        branch.pages.push(page);
        write(page, data, offset, count, branch.layer.layerSlot);
        this.uploaded += bytes;
        this.resident.add(branch);
      }
      branch.data = undefined;
    }
    return this.uploaded;
  }

  applyStreamingPlan(select: (page: SubPage, active: boolean) => void): boolean {
    let changed = false;
    for (let index = 0; index < this.admitted.length;) {
      const { incoming, outgoing, cacheOutgoing } = this.admitted[index]!;
      if (incoming.some((entry) => entry.pages.length !== entry.node.pages)) { index++; continue; }
      this.admitted.splice(index, 1);
      for (const branch of outgoing) {
        this.setSelected(branch, false, select);
        if (!cacheOutgoing) this.release(branch);
      }
      for (const branch of incoming) this.setSelected(branch, true, select);
      this.cutovers++;
      changed = true;
    }
    if (changed) this.wake();
    return changed || this.releasePending;
  }

  copyResidentsFrom(source: SplatStreaming, active: boolean, copy: (from: SubPage, to: SubPage) => void,
    select: (page: SubPage, active: boolean) => void): boolean {
    const matches = new Map<string, Map<SogNode, Branch>>();
    const roots = [...this.roots];
    for (const branch of roots) {
      let nodes = matches.get(branch.layer.id);
      if (!nodes) matches.set(branch.layer.id, nodes = new Map());
      nodes.set(branch.node, branch);
      for (const child of branch.children) roots.push(child);
    }
    let changed = false;
    for (const prior of active ? source.active : source.resident) {
      if (prior.selected !== active || prior.pages.length !== prior.node.pages) continue;
      const branch = matches.get(prior.layer.id)?.get(prior.node);
      if (!branch || branch.layer.dataset !== prior.layer.dataset || branch.pages.length) continue;
      if (prior.pages.length > this.allocator.free || (active &&
          (this.staticEntries + this.activeCount + prior.pages.length > MAX_ACTIVE_PAGES ||
          this.staticElements + this.activeElements + prior.node.range!.count > MAX_SCAN_ELEMENTS))) {
        if (active) throw new Error('The replacement splats and visible layers exceed the shared arena capacity.');
        continue;
      }
      branch.transform = prior.transform;
      branch.sphere = prior.sphere;
      for (const from of prior.pages) {
        const to = this.allocator.allocate()!;
        branch.pages.push(to);
        copy(from, to);
      }
      this.resident.add(branch);
      if (active) {
        this.setSelected(branch, true, select);
        changed = true;
      }
    }
    return changed;
  }

  canReplaceLayer(layer: StreamedSplatLayer, source: SplatStreaming): boolean {
    if (this.restreaming || source.restreaming) return false;
    let stalePages = 0, staleSplats = 0, nextPages = 0, nextSplats = 0;
    for (const branch of this.active) {
      if (branch.layer.id !== layer.id) continue;
      stalePages += branch.pages.length;
      staleSplats += branch.node.range!.count;
    }
    for (const branch of source.active) {
      nextPages += branch.pages.length;
      nextSplats += branch.node.range!.count;
    }
    return nextPages <= Math.min(this.allocator.free, this.allocator.logicalFreeCount) &&
      this.staticEntries + this.activeCount - stalePages + nextPages <= MAX_ACTIVE_PAGES &&
      this.staticElements + this.activeElements - staleSplats + nextSplats <= MAX_SCAN_ELEMENTS;
  }

  beginLayerReplacement(layer: StreamedSplatLayer, source: SplatStreaming, copy: (from: SubPage, to: SubPage) => void,
    select: (page: SubPage, active: boolean) => void): (committed: boolean) => void {
    const oldRoots = this.roots.filter((root) => root.layer.id === layer.id);
    const oldLayer = oldRoots[0]?.layer;
    const oldActive = [...this.active].filter((branch) => branch.layer === oldLayer);
    for (const branch of oldActive) this.setSelected(branch, false, select);
    const transition = (remove: StreamedSplatLayer | undefined, add: readonly Branch[]) => {
      for (let index = this.roots.length - 1; index >= 0; index--) {
        if (this.roots[index]!.layer === remove) this.roots.splice(index, 1);
      }
      for (const root of add) this.roots.push(root);
      this.rootsVersion++;
      this.admitted.length = this.proposals.length = this.incoming.length = 0;
      this.updateBudget();
    };
    const newRoots: Branch[] = [];
    this.build(layer.dataset.roots, layer, newRoots);
    transition(oldLayer, newRoots);
    const finish = (committed: boolean) => {
      if (!committed) {
        for (const branch of this.active) if (branch.layer === layer) this.setSelected(branch, false, select);
        transition(layer, oldRoots);
        for (const branch of oldActive) this.setSelected(branch, true, select);
      }
      const obsolete = committed ? oldLayer : layer;
      for (const branch of this.previousDemand) {
        if (branch.layer !== obsolete) continue;
        this.cancelDemand(branch);
        this.previousDemand.delete(branch);
      }
      this.abortCanceledBatches();
      for (const branch of this.retrying) {
        if (branch.layer !== obsolete) continue;
        clearTimeout(branch.retryTimer);
        this.retrying.delete(branch);
      }
      for (const branch of this.resident) if (branch.layer === obsolete) this.release(branch);
    };
    try {
      this.copyResidentsFrom(source, true, copy, select);
    } catch (error) {
      finish(false);
      throw error;
    }
    return finish;
  }

  private setSelected(branch: Branch, active: boolean, select: (page: SubPage, active: boolean) => void): void {
    if (active) {
      if (branch.activeBelow) throw new Error('REPLACE cutover would overlap an active descendant.');
      for (let parent = branch.parent; parent; parent = parent.parent) {
        if (parent.selected) throw new Error('REPLACE cutover would overlap an active ancestor.');
      }
    }
    branch.selected = active;
    this.activeBelowVersion++;
    if (active) this.active.add(branch);
    else this.active.delete(branch);
    const delta = active ? 1 : -1;
    this.activeCount += branch.node.pages * delta;
    this.activeElements += (branch.node.range?.count ?? 0) * delta;
    for (let cursor: Branch | undefined = branch; cursor; cursor = cursor.parent) cursor.activeBelow += delta;
    for (const page of branch.pages) select(page, active);
  }

  private release(branch: Branch): void {
    for (const page of branch.pages) this.allocator.release(page);
    this.releasePending ||= branch.pages.length > 0;
    this.resident.delete(branch);
    branch.pages.length = 0;
  }

  takeSortEpoch(): number {
    if (!this.releasePending) return 0;
    this.releasePending = false;
    return this.allocator.beginSort();
  }

  completeSort(epoch: number): void {
    this.allocator.completeSort(epoch);
    if (!this.disposed) this.wake();
  }

  hasLayerContent(id: string, view?: { camera: Camera64; aspect: number }): boolean {
    const covered = (branch: Branch): boolean => {
      if (view && !branch.node.alwaysVisible && !sphereInFrustum(branch.sphere, view.camera, view.aspect)) return true;
      return branch.selected || (branch.children.length > 0 && branch.children.every(covered));
    };
    for (const branch of this.active) {
      if (branch.layer.id !== id) continue;
      return !view || this.roots.every((root) => root.layer.id !== id || covered(root));
    }
    return false;
  }

  get elements(): number { return this.staticElements + this.activeElements; }

  stageQuality(layerId: string): void {
    this.qualityLayer = layerId;
    this.qualityView = undefined;
    this.priorityView.length = 0;
  }

  private viewKey(camera: Camera64): string {
    return [...camera.position, ...camera.target, camera.fovYRad].join(',');
  }

  retainQualityForView(camera: Camera64): void {
    if (this.qualityLayer) this.qualityView = this.viewKey(camera);
  }

  replacementQuality(layerId: string) {
    let residentSplats = 0;
    for (const branch of this.active) if (branch.layer.id === layerId) residentSplats += branch.node.range?.count ?? 0;
    return { residentSplats,
      plannedResidentSplats: Math.max(0, Math.floor(this.plannerBudgetSubPages * fillTarget) - this.staticSubPages) * SUB_PAGE_ELEMENTS,
      // Upload can commit a cut and empty the admitted queue after planning.
      // Give that new cut a planning pass before declaring refinement exhausted.
      remainingDetail: this.qualityPlannedVersion !== this.activeBelowVersion ||
        (this.remainingDetail && (this.admitted.some(({ branch }) => branch.layer.id === layerId) || this.allocator.retiring > 0)),
    };
  }

  private countOverlaps(): number {
    let overlaps = 0;
    for (const branch of this.active) {
      for (let parent = branch.parent; parent; parent = parent.parent) if (parent.selected) overlaps++;
    }
    return overlaps;
  }

  telemetry(): Partial<SplatTelemetry> {
    const inFlightRequests = this.inFlightBatches.size + Number(this.restreaming);
    return {
      datasetTotalSplats: this.datasetTotal, residentPages: this.allocator.resident,
      activePages: this.staticEntries + this.activeCount, streamingEvictionsTotal: this.evictions,
      cutoversTotal: this.cutovers,
      ancestorDescendantOverlaps: this.countOverlaps(),
      pendingRetirePages: this.allocator.retiring, logicalSlotsInUse: MAX_LOGICAL_PAGES - this.allocator.logicalFreeCount,
      inFlightRequests, streamingBudgetSplats: this.plannerBudgetSubPages * SUB_PAGE_ELEMENTS,
      streamingState: inFlightRequests || this.admitted.length ? 'streaming' : !this.visibleLayer ? 'idle'
        : this.budgetCapped ? 'budget-capped' : this.remainingDetail ? 'idle' : 'max-detail',
      refineBlockedByBudget: this.blocked, sortBackend: 'gpu',
    };
  }

  dispose(): void {
    this.disposed = true;
    this.cancelSh3Restream();
    for (const branch of this.retrying) clearTimeout(branch.retryTimer);
    this.retrying.clear();
    for (const entry of this.previousDemand) this.cancelDemand(entry);
    this.abortCanceledBatches();
  }
}
