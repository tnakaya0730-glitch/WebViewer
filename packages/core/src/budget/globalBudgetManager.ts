import type { Camera64 } from '../camera/camera64';
import { screenSpaceError, sphereInFrustum, type LodNode } from '../scene/streamingGeometry';
import { SceneAssetError } from '../scene/assetError';
import { CHUNK_TABLE_BYTES } from '../gpu/chunkTableManager';
import { arenaByteLimit, PAGE_ELEMENTS } from '../gpu/arenaAllocator';
import { INITIAL_FEATURE_BUFFER_BYTES } from '../mesh/featureState';
import { meshArenaCapacity } from '../mesh/meshArena';
import { MESH_MATERIAL_TABLE_BYTES, MESH_TEXTURE_OVERAGE_BYTES, meshTextureBudgetBytes } from '../mesh/meshTextures';
import { POINT_PAGE_BYTES, pointArenaPages } from '../pointcloud/pointPacking';
import { fixedSplatCount, streamingSplatAllocationBytes, streamingSplatPageCapacity } from '../splat/subPageAllocator';
import { SplatLayoutConstants } from '../contracts/splat';

export const HIGH_WATERMARK = 0.90;
export const LOW_WATERMARK = 0.75;
export const UPLOAD_BYTES_PER_FRAME = 8 * 1024 * 1024;
const MAX_LOADS = 6;
const MAX_STAGED_LOADS = MAX_LOADS * 3;
export const RETRY_DELAY_MS = 5_000;
export const MAX_RETRIES = 3;

const mib = 1024 * 1024;

export function vramBudgetUsage(physicalBytes: number, budgetMb: number) {
  return { physicalBytes, vramBudgetBytes: Math.round(budgetMb * mib) };
}

interface VramPlanInput {
  budgetMb: number;
  width: number;
  height: number;
  targetBytesPerPixel: number;
  fixedBytes: number;
  geometry: boolean;
  streamingSplats: boolean;
  staticSplatChunks: number;
  limits: Parameters<typeof arenaByteLimit>[0];
}

export interface VramPlan {
  geometryBudgetMb: number;
  splatPages: number;
  aggregate?: { bytes: number; geometryBytes: number; featureBytes: number };
}

export function planVramAllocation(input: VramPlanInput): VramPlan {
  const { budgetMb, limits } = input;
  let geometryBudgetMb = Math.floor(budgetMb);
  const maximumPages = input.streamingSplats ? streamingSplatPageCapacity(fixedSplatCount(budgetMb), limits) : 0;
  if (!input.geometry || !input.streamingSplats) return { geometryBudgetMb, splatPages: maximumPages };

  const { vramBudgetBytes } = vramBudgetUsage(input.fixedBytes, budgetMb);
  // Targets stay at canvas resolution even when the internal viewport is scaled.
  const base = input.fixedBytes + input.width * input.height * input.targetBytesPerPixel;
  const available = vramBudgetBytes - base;
  const featureBytes = Math.max(INITIAL_FEATURE_BUFFER_BYTES, Math.floor(vramBudgetBytes / 128));
  const geometryUsage = (budget: number) => pointArenaPages(budget, limits) * POINT_PAGE_BYTES +
    meshArenaCapacity(budget, limits).bytes + meshTextureBudgetBytes(budget) + MESH_TEXTURE_OVERAGE_BYTES +
    CHUNK_TABLE_BYTES + MESH_MATERIAL_TABLE_BYTES + 4 + 3 * featureBytes;
  const splatUsage = (pages: number) => streamingSplatAllocationBytes(pages, input.staticSplatChunks);
  const streamCPageBytes = PAGE_ELEMENTS * SplatLayoutConstants.streamCSh3StrideBytes;
  // Streaming divides SH3 between at most two storage bindings.
  const maxPages = Math.min(maximumPages, 2 * Math.floor(arenaByteLimit(limits) / streamCPageBytes));
  if (maxPages < 1 || geometryUsage(0) + splatUsage(1) > available) {
    throw new SceneAssetError('too_large', 'The canvas targets and minimum streaming arenas exceed the aggregate VRAM budget.');
  }
  // Keep the existing geometry proportions and reduce that arena only if a splat page would otherwise not fit.
  if (geometryUsage(geometryBudgetMb) + splatUsage(1) > available) {
    let lower = 0, upper = geometryBudgetMb + 1;
    while (lower + 1 < upper) {
      const middle = Math.floor((lower + upper) / 2);
      if (geometryUsage(middle) + splatUsage(1) <= available) lower = middle;
      else upper = middle;
    }
    geometryBudgetMb = lower;
  }
  const geometryBytes = geometryUsage(geometryBudgetMb);
  let splatPages = 1, upper = maxPages + 1;
  while (splatPages + 1 < upper) {
    const middle = Math.floor((splatPages + upper) / 2);
    if (geometryBytes + splatUsage(middle) <= available) splatPages = middle;
    else upper = middle;
  }
  return { geometryBudgetMb, splatPages, aggregate: {
    bytes: base + geometryBytes + splatUsage(splatPages), geometryBytes, featureBytes,
  } };
}

export type StreamKind = 'point' | 'mesh';
interface Root<T> { node: LodNode<T>; kind: StreamKind }
export interface Upload<R> {
  value: R;
  bytes: number;
  write(offset: number, size: number): number | void;
  commit?(generation: number): void;
  release(generation: number): void;
}
export interface StreamBackend<T, D, R> {
  load(node: LodNode<T>, signal: AbortSignal): Promise<D>;
  expand?(node: LodNode<T>, signal: AbortSignal): Promise<void | 'deferred'>;
  visitCopcPage?(node: LodNode<T>, now: number): void;
  discard?(data: D): void;
  reserve(node: LodNode<T>, data: D): Upload<R> | null;
  occupancy(kind: StreamKind): number;
  preferEviction?(kind: StreamKind, value: R): boolean;
  canLoad(node: LodNode<T>): boolean;
  pointCount(node: LodNode<T>): number;
  ready(): void;
  error(node: LodNode<T>, error: unknown): void;
  geometry?(node: LodNode<T>): Pick<LodNode<T>, 'sphere' | 'error'>;
}
interface Entry<T, D, R> {
  node: LodNode<T>;
  kind: StreamKind;
  ancestors: readonly LodNode<T>[];
  phase: 'loading' | 'queued' | 'resident' | 'failed';
  abort: AbortController;
  data?: D;
  upload?: Upload<R>;
  resident?: Pick<Upload<R>, 'value' | 'release'>;
  uploaded: number;
  lastVisibleFrame: number;
  lastVisibleAt: number;
  attempts: number;
  retryAt: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}
interface Demand<T> extends Root<T> {
  ancestors: readonly LodNode<T>[];
  sse: number;
  pointCount?: number;
}
interface View {
  camera: Camera64;
  width: number;
  height: number;
  now: number;
  pointThreshold: number;
  tileThreshold: number;
}
export interface VisibleNode<T, R> {
  node: LodNode<T>;
  kind: StreamKind;
  value: R;
}

function compareDemand<T>(a: Demand<T>, b: Demand<T>): number {
  return b.sse - a.sse || a.node.lodLevel - b.node.lodLevel;
}

class PointQueue<T> {
  private readonly heap: Demand<T>[] = [];

  push(item: Demand<T>): void {
    let index = this.heap.length;
    this.heap.push(item);
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (compareDemand(this.heap[parent]!, item) <= 0) break;
      this.heap[index] = this.heap[parent]!;
      index = parent;
    }
    this.heap[index] = item;
  }

  pop(): Demand<T> | undefined {
    const first = this.heap[0];
    const last = this.heap.pop();
    if (!last || !this.heap.length) return first;
    let index = 0;
    while (index * 2 + 1 < this.heap.length) {
      let child = index * 2 + 1;
      if (child + 1 < this.heap.length && compareDemand(this.heap[child + 1]!, this.heap[child]!) < 0) child++;
      if (compareDemand(last, this.heap[child]!) <= 0) break;
      this.heap[index] = this.heap[child]!;
      index = child;
    }
    this.heap[index] = last;
    return first;
  }
}

export class GlobalBudgetManager<T, D, R> {
  private roots: readonly Root<T>[] = [];
  private retained: readonly LodNode<T>[] = [];
  private readonly entries = new Map<LodNode<T>, Entry<T, D, R>>();
  private readonly evictionTimes: number[] = [];
  private readonly draining = new Set<StreamKind>();
  private readonly visitedCopcPages = new Set<LodNode<T>>();
  private running = 0;
  private frame = 0;
  uploadBytesThisFrame = 0;
  lruEvictionsTotal = 0;

  constructor(private readonly backend: StreamBackend<T, D, R>) {}

  adoptResidents(staged: GlobalBudgetManager<T, D, R>, activate: (value: R) => void): void {
    for (const [node, entry] of staged.entries) {
      if (entry.phase !== 'resident') continue;
      staged.entries.delete(node);
      entry.lastVisibleFrame = this.frame;
      activate(entry.resident!.value);
      this.entries.set(node, entry);
    }
    staged.setRoots([]);
  }

  setRoots(roots: readonly Root<T>[], retained: readonly LodNode<T>[] = []): void {
    if (retained.length === this.retained.length && retained.every((node, i) => node === this.retained[i]) && roots.length === this.roots.length &&
        roots.every(({ node, kind }, i) => node === this.roots[i]?.node && kind === this.roots[i]?.kind)) return;
    this.retained = retained;
    const nodes = new Set([...roots.map((root) => root.node), ...retained]);
    const removed = [...this.entries.values()].filter((entry) => !nodes.has(entry.ancestors[0] ?? entry.node))
      .sort((a, b) => b.node.lodLevel - a.node.lodLevel);
    for (const entry of removed) this.release(entry);
    this.roots = roots;
    this.visitedCopcPages.clear();
  }

  protectedCopcPages(): ReadonlySet<LodNode<T>> {
    const protectedPages = new Set(this.visitedCopcPages);
    for (const entry of this.entries.values()) {
      if (entry.kind !== 'point' || entry.phase === 'failed') continue;
      if (entry.node.copcPage) protectedPages.add(entry.node);
      for (const ancestor of entry.ancestors) if (ancestor.copcPage) protectedPages.add(ancestor);
    }
    return protectedPages;
  }

  clearFailedNode(node: LodNode<T>): void {
    const entry = this.entries.get(node);
    if (entry?.phase === 'failed') this.release(entry);
  }

  get loadQueueLength(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.phase === 'loading' || entry.phase === 'queued') count++;
    return count;
  }

  get hasPendingUploads(): boolean {
    for (const entry of this.entries.values()) if (entry.phase === 'queued') return true;
    return false;
  }

  residentCount(kind: StreamKind): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.kind === kind && entry.phase === 'resident') count++;
    return count;
  }

  hasCoverage(node: LodNode<T>, camera: Camera64, aspect: number): boolean {
    if (!sphereInFrustum((this.backend.geometry?.(node) ?? node).sphere, camera, aspect)) return true;
    if (node.externalState && node.externalState !== 'expanded') return false;
    if (this.entries.get(node)?.phase === 'resident') return true;
    if (!node.children.length) return node.content === null;
    return node.children.every((child) => this.hasCoverage(child, camera, aspect));
  }

  evictionRate(now: number): number {
    while (this.evictionTimes[0] !== undefined && this.evictionTimes[0] <= now - 1000) this.evictionTimes.shift();
    return this.evictionTimes.length;
  }

  update(view: View, pointBudget: number, uploadBudget = UPLOAD_BYTES_PER_FRAME): VisibleNode<T, R>[] {
    ++this.frame;
    const { desired } = this.traverse(view, pointBudget);
    for (const entry of this.entries.values()) {
      if (this.retained.includes(entry.ancestors[0] ?? entry.node) || desired.has(entry.node) || (entry.phase !== 'loading' && entry.phase !== 'queued')) continue;
      this.release(entry);
      if (entry.attempts > 1) {
        // A canceled retry retains its failure history and can resume on demand.
        this.entries.set(entry.node, { ...entry, phase: 'failed', data: undefined, upload: undefined,
          attempts: entry.attempts - 1, retryAt: view.now });
      }
    }
    this.evict(view, 'point', desired);
    this.evict(view, 'mesh', desired);
    this.upload(desired, view, uploadBudget);
    this.visitedCopcPages.clear();
    const { selected, desired: next } = this.traverse(view, pointBudget, this.visitedCopcPages);
    for (const page of this.visitedCopcPages) this.backend.visitCopcPage?.(page, view.now);
    const draw: VisibleNode<T, R>[] = [];
    for (const entry of selected) {
      const value = entry.resident!.value;
      entry.lastVisibleFrame = this.frame;
      entry.lastVisibleAt = view.now;
      draw.push({ kind: entry.kind, node: entry.node, value });
    }
    let staged = this.loadQueueLength;
    for (const demand of [...next.values()].sort(compareDemand)) {
      if (this.running >= MAX_LOADS || staged >= MAX_STAGED_LOADS) break;
      const existing = this.entries.get(demand.node);
      const readyToRetry = existing?.phase === 'failed' && existing.retryAt <= view.now;
      const expandsWithoutUpload = demand.pointCount === 0 &&
        (demand.node.externalState === 'unexpanded' || demand.node.externalState === 'failed');
      if ((!existing || readyToRetry) && this.backend.canLoad(demand.node) &&
          (demand.node.lodLevel === 0 || !this.draining.has(demand.kind) || expandsWithoutUpload)) {
        this.load(demand, view.now, existing);
        staged++;
      }
    }
    return draw;
  }

  private traverse(view: View, pointBudget: number, visitedCopcPages?: Set<LodNode<T>>) {
    const desired = new Map<LodNode<T>, Demand<T>>();
    const selected: Entry<T, D, R>[] = [];
    const aspect = view.width / view.height;
    const ready = (node: LodNode<T>): boolean => (!node.externalState || node.externalState === 'expanded') &&
      (this.entries.get(node)?.phase === 'resident' || (node.content === null && node.children.every(ready)));
    const visitMesh = (node: LodNode<T>, ancestors: readonly LodNode<T>[],
      siblingPriority: number | null, drawAllowed: boolean) => {
      const visible = sphereInFrustum((this.backend.geometry?.(node) ?? node).sphere, view.camera, aspect);
      if (!visible && siblingPriority === null) return;
      const sse = visible ? this.sse(node, view) : 0;
      if (node.externalState && node.externalState !== 'expanded') {
        // Reaching an external child means its parent met the refinement test.
        desired.set(node, { node, kind: 'mesh', ancestors, sse: Math.max(sse, siblingPriority ?? 0), pointCount: 0 });
        return;
      }
      if (node.content) desired.set(node, { node, kind: 'mesh', ancestors, sse: Math.max(sse, siblingPriority ?? 0) });
      const entry = this.entries.get(node);
      const resident = entry?.phase === 'resident';
      if (node.content && !resident) return;
      if (!visible && node.content) return;
      const refine = node.children.length > 0 && (node.content === null || sse > view.tileThreshold);
      const replace = node.refine !== 'add';
      const replaced = refine && replace && node.children.every(ready);
      if (visible && drawAllowed && resident && !replaced) selected.push(entry);
      if (refine && (drawAllowed || !node.content)) {
        const path = [...ancestors, node];
        for (const child of node.children) {
          visitMesh(child, path, replace ? sse : siblingPriority,
            drawAllowed && (!resident || !replace || replaced));
        }
      }
    };
    const queue = new PointQueue<T>();
    const enqueue = (node: LodNode<T>, ancestors: readonly LodNode<T>[]) => {
      if (sphereInFrustum((this.backend.geometry?.(node) ?? node).sphere, view.camera, aspect)) {
        queue.push({ kind: 'point', node, ancestors, sse: this.sse(node, view) });
      }
    };
    for (const { node, kind } of this.roots) {
      if (kind === 'point') enqueue(node, []);
      else visitMesh(node, [], null, true);
    }
    let remaining = pointBudget;
    for (let demand = queue.pop(); demand; demand = queue.pop()) {
      const { node, ancestors, sse } = demand;
      if (node.copcPage) visitedCopcPages?.add(node);
      if (node.externalState && node.externalState !== 'expanded') {
        // Reaching a visible stub is enough to demand the page, even at zero remaining points.
        desired.set(node, { ...demand, pointCount: 0 });
        continue;
      }
      if (remaining <= 0) continue;
      let prefetchOnly = false;
      if (node.content) {
        const entry = this.entries.get(node);
        if (!this.backend.canLoad(node) || (entry?.phase === 'failed' && entry.retryAt > view.now)) continue;
        const count = this.backend.pointCount(node);
        if (count > remaining) continue;
        remaining -= count;
        desired.set(node, demand);
        if (entry?.phase !== 'resident') continue;
        selected.push(entry);
        prefetchOnly = sse <= view.pointThreshold || !remaining;
        if (prefetchOnly && sse <= view.pointThreshold * 0.5) continue;
      }
      const path = [...ancestors, node];
      for (const child of node.children) {
        if (!prefetchOnly || (child.externalState && child.externalState !== 'expanded')) enqueue(child, path);
      }
    }
    return { desired, selected };
  }

  private threshold(kind: StreamKind, view: View): number {
    return kind === 'point' ? view.pointThreshold : view.tileThreshold;
  }

  private sse(node: LodNode<T>, { camera, height }: View): number {
    const { error, sphere } = this.backend.geometry?.(node) ?? node;
    return screenSpaceError(error, sphere, camera.position, camera.near, height, camera.fovYRad);
  }

  private evict(view: View, kind: StreamKind, desired: ReadonlyMap<LodNode<T>, Demand<T>>): void {
    if (this.backend.occupancy(kind) > HIGH_WATERMARK) this.draining.add(kind);
    if (!this.draining.has(kind)) return;
    const descendants = new Map<LodNode<T>, number>();
    const ranked: { entry: Entry<T, D, R>; sse: number }[] = [];
    for (const entry of this.entries.values()) {
      if (entry.phase !== 'resident') continue;
      for (const ancestor of entry.ancestors) descendants.set(ancestor, (descendants.get(ancestor) ?? 0) + 1);
      if (entry.kind !== kind || (entry.node.lodLevel === 0 && !this.retained.includes(entry.node)) || desired.has(entry.node) ||
          this.frame - entry.lastVisibleFrame < 30 || view.now - entry.lastVisibleAt < 1000) continue;
      const sse = sphereInFrustum((this.backend.geometry?.(entry.node) ?? entry.node).sphere, view.camera, view.width / view.height) ? this.sse(entry.node, view) : 0;
      if (sse < 0.75 * this.threshold(kind, view)) ranked.push({ entry, sse });
    }
    ranked.sort((a, b) => a.entry.lastVisibleFrame - b.entry.lastVisibleFrame || a.sse - b.sse || b.entry.node.lodLevel - a.entry.node.lodLevel);
    while (this.backend.occupancy(kind) > LOW_WATERMARK) {
      const preferred = this.backend.preferEviction && ranked.findIndex(({ entry }) =>
        !descendants.get(entry.node) && this.backend.preferEviction!(kind, entry.resident!.value));
      const index = preferred !== undefined && preferred >= 0 ? preferred :
        ranked.findIndex(({ entry }) => !descendants.get(entry.node));
      if (index < 0) break;
      const { entry } = ranked.splice(index, 1)[0]!;
      this.release(entry);
      for (const ancestor of entry.ancestors) descendants.set(ancestor, descendants.get(ancestor)! - 1);
      this.lruEvictionsTotal++;
      this.evictionTimes.push(view.now);
    }
    this.draining.delete(kind);
  }

  private load(demand: Demand<T>, now: number, previous?: Entry<T, D, R>): void {
    if (previous?.retryTimer !== undefined) clearTimeout(previous.retryTimer);
    const entry: Entry<T, D, R> = {
      ...demand, phase: 'loading', abort: new AbortController(), uploaded: 0,
      lastVisibleAt: now, lastVisibleFrame: this.frame, attempts: (previous?.attempts ?? 0) + 1, retryAt: Infinity,
    };
    this.entries.set(entry.node, entry);
    ++this.running;
    if (this.backend.expand && entry.node.externalState && entry.node.externalState !== 'expanded') {
      entry.node.externalState = 'loading';
      void this.backend.expand(entry.node, entry.abort.signal).then((result) => {
        if (entry.abort.signal.aborted) return;
        if (result === 'deferred') {
          entry.node.externalState = 'unexpanded';
          entry.phase = 'failed';
          entry.attempts = previous?.attempts ?? 0;
          this.scheduleRetry(entry, RETRY_DELAY_MS);
          return;
        }
        entry.node.externalState = 'expanded';
        this.entries.delete(entry.node);
      }).catch((error: unknown) => {
        if (entry.abort.signal.aborted) return;
        entry.node.externalState = 'failed';
        this.fail(entry, error, !(error instanceof SceneAssetError) || error.code === 'network');
      }).finally(() => {
        --this.running;
        this.backend.ready();
      });
      return;
    }
    void this.backend.load(entry.node, entry.abort.signal).then((data) => {
      if (entry.abort.signal.aborted) {
        this.backend.discard?.(data);
        return;
      }
      entry.data = data;
      entry.phase = 'queued';
    }).catch((error: unknown) => {
      if (entry.abort.signal.aborted) return;
      this.fail(entry, error);
    }).finally(() => {
      --this.running;
      this.backend.ready();
    });
  }

  private fail(entry: Entry<T, D, R>, error: unknown, retry = true): void {
    entry.phase = 'failed';
    if (entry.data !== undefined) this.backend.discard?.(entry.data);
    entry.data = undefined;
    if (entry.attempts === 1) this.backend.error(entry.node, error);
    if (!retry || entry.attempts > MAX_RETRIES) return;
    this.scheduleRetry(entry, RETRY_DELAY_MS * 2 ** (entry.attempts - 1));
  }

  private scheduleRetry(entry: Entry<T, D, R>, delay: number): void {
    entry.retryAt = performance.now() + delay;
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = undefined;
      this.backend.ready();
    }, delay);
  }

  private upload(desired: ReadonlyMap<LodNode<T>, Demand<T>>, view: View, budget: number): void {
    this.uploadBytesThisFrame = 0;
    const ranked = [...this.entries.values()].filter((entry) => entry.phase === 'queued')
      .sort((a, b) => (desired.get(b.node)?.sse ?? 0) - (desired.get(a.node)?.sse ?? 0));
    for (const entry of ranked) {
      if (this.uploadBytesThisFrame === budget) break;
      if (!entry.upload) {
        this.evict(view, entry.kind, desired);
        if (this.draining.has(entry.kind) && entry.node.lodLevel > 0) continue;
        try {
          entry.upload = this.backend.reserve(entry.node, entry.data!) ?? undefined;
          if (!entry.upload) continue;
          entry.data = undefined;
        } catch (error) {
          this.fail(entry, error);
          continue;
        }
      }
      const bytes = Math.min(entry.upload.bytes - entry.uploaded, budget - this.uploadBytesThisFrame);
      try {
        const written = bytes ? entry.upload.write(entry.uploaded, bytes) ?? bytes : 0;
        entry.uploaded += written;
        this.uploadBytesThisFrame += written;
      } catch (error) {
        entry.upload.release(this.frame);
        entry.upload = undefined;
        this.fail(entry, error);
        continue;
      }
      if (entry.uploaded === entry.upload.bytes) {
        const { value, release, commit } = entry.upload;
        commit?.(this.frame);
        entry.resident = { value, release };
        entry.upload = undefined;
        entry.phase = 'resident';
        entry.lastVisibleFrame = this.frame;
        entry.lastVisibleAt = view.now;
      }
    }
    if ((this.uploadBytesThisFrame === budget && this.loadQueueLength > 0) ||
        ranked.some((entry) => entry.phase === 'queued' && entry.upload)) this.backend.ready();
  }

  private release(entry: Entry<T, D, R>): void {
    this.entries.delete(entry.node);
    entry.abort.abort();
    if (entry.node.externalState === 'loading') entry.node.externalState = 'unexpanded';
    if (entry.retryTimer !== undefined) clearTimeout(entry.retryTimer);
    if (entry.data !== undefined) this.backend.discard?.(entry.data);
    (entry.resident ?? entry.upload)?.release(this.frame);
  }
}
