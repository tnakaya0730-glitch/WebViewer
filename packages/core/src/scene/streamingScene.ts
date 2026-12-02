import type { BudgetTelemetry, LayerState, ViewerSettings } from '../api/types';
import { GlobalBudgetManager, HIGH_WATERMARK, vramBudgetUsage, type StreamBackend, type Upload } from '../budget/globalBudgetManager';
import type { Camera64 } from '../camera/camera64';
import { CHUNK_TABLE_CAPACITY, ChunkTableManager } from '../gpu/chunkTableManager';
import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { FeatureIds, FeatureState, type FeatureReservation } from '../mesh/featureState';
import { MeshArena, splitMesh, type MeshBatch, type MeshPage } from '../mesh/meshArena';
import { chunkAt, closeMeshBitmaps, meshImages, prepareMeshBitmaps, type DecodedMesh, type MeshImage } from '../mesh/meshGeometry';
import { MeshPipeline } from '../mesh/meshPipeline';
import { MeshTextures, type TextureKind } from '../mesh/meshTextures';
import { createSyntheticCityHlod } from '../mesh/syntheticCityHlod';
import { MAX_TILE_NODES, type MeshChunk, type MeshNode } from '../mesh/tilesetLoader';
import { copcBounds, decodeCopcChunkResult, materializeCopcPage, MAX_COPC_NODES, observeCopcColorShift,
  type CopcDecodedChunk, type CopcHeader, type LazChunkDecoder } from '../pointcloud/copcLoader';
import type { PointChunk, PointOctree } from '../pointcloud/pointOctree';
import { clearProvisionalPointColors, pointTransform } from '../pointcloud/pointPacking';
import { PointPipeline, type PointBatch } from '../pointcloud/pointPipeline';
import { createSyntheticPointOctree } from '../pointcloud/syntheticPointOctree';
import type { DecodePool } from '../workers/decode';
import type { LodNode } from './streamingGeometry';
import type { StreamedSplatLayer, StreamLayer } from './layerManager';
import { worldPosition } from './layerTransform';
import { SceneAssetError } from './assetError';

export interface SceneAssets {
  point: PointOctree | null;
  mesh: MeshNode | null;
  layers?: readonly StreamLayer[];
  states?: ReadonlyMap<number, LayerState>;
}
type Content = PointChunk | MeshChunk;
type Decoded = Uint32Array<ArrayBuffer> | CopcDecodedChunk | DecodedMesh;
type Resident = { kind: 'point'; slot: number; batch: PointBatch } |
  { kind: 'mesh'; slot: number; batches: MeshBatch[]; parts: number; activate(): void; rgba: boolean; compressed: boolean };

export function usesStreaming(settings: ViewerSettings, assets: SceneAssets): boolean {
  if (assets.layers) return assets.layers.length > 0;
  return settings.scene === 'integrated' || settings.scene === 'point_octree' || settings.scene === 'city_hlod' ||
    assets.point !== null || assets.mesh !== null;
}

export interface StreamServices {
  decoder: DecodePool;
  laz?: LazChunkDecoder;
  ids: FeatureIds;
  ready(): void;
  error(content: Content | string, error: unknown, owner?: StreamLayer | StreamedSplatLayer): void;
  warning?(content: MeshChunk, message: string, owner?: StreamLayer): void;
}

interface TilesetMetrics { nodes: number; expanded: number; maxDepth: number; failures: number }
interface CopcMetrics { nodes: number; expanded: Map<LodNode<Content>, number> }
interface ProvisionalPointBatch { batch: PointBatch; pending?: Uint32Array<ArrayBuffer> }

export class StreamingScene {
  private readonly manager: GlobalBudgetManager<Content, Decoded, Resident>;
  private readonly staging: GlobalBudgetManager<Content, Decoded, Resident>;
  private stage: { layer: StreamLayer; state: LayerState; root: LodNode<Content>; drawable: boolean;
    error: (error: unknown) => void; warning: (message: string) => void; textureKinds: readonly TextureKind[];
    featureCount: number; featureReservation: FeatureReservation | null; reservingFeatures: boolean } | null = null;
  private pointTree: PointOctree | null = null;
  private cityTree: MeshNode | null = null;
  private pointTotal = 0;
  private sources: readonly StreamLayer[] | undefined;
  private layerStates: ReadonlyMap<number, LayerState> | undefined;
  private readonly owners = new WeakMap<LodNode<Content>, StreamLayer>();
  private readonly copies = new Map<StreamLayer, LodNode<Content>>();
  private cutoverRoots: readonly LodNode<Content>[] = [];
  private readonly geometry = new WeakMap<LodNode<Content>, { transform: LayerState['transform']; sphere: LodNode<Content>['sphere']; error: number }>();
  private visibleMeshes = new Set<MeshBatch>();
  private visiblePoints: Extract<Resident, { kind: 'point' }>[] = [];
  private readonly preparedMeshes = new WeakMap<DecodedMesh, MeshPage[]>();
  private readonly textureHolds = new WeakMap<DecodedMesh, () => void>();
  private readonly externalMetrics = new WeakMap<LodNode<Content>, TilesetMetrics>();
  private readonly copcMetrics = new WeakMap<LodNode<Content>, CopcMetrics>();
  private readonly provisionalPoints = new Map<CopcHeader, Set<ProvisionalPointBatch>>();

  private constructor(
    private readonly device: GPUDevice,
    private readonly tracker: GpuResourceTracker,
    private readonly chunks: ChunkTableManager,
    private readonly points: PointPipeline,
    private readonly mesh: MeshPipeline,
    private readonly arena: MeshArena,
    private readonly features: FeatureState,
    private readonly textures: MeshTextures,
    private readonly services: StreamServices,
    readonly budgetMb: number,
    private readonly maxCopcNodes = MAX_COPC_NODES,
    readonly featureBudgetBytes?: number,
  ) {
    const backend: StreamBackend<Content, Decoded, Resident> = {
      geometry: (node) => {
        const owner = this.owners.get(node);
        const transform = owner && (this.stage?.layer === owner ? this.stage.state : this.layerStates?.get(owner.layerSlot))?.transform;
        if (!transform) return node;
        const old = this.geometry.get(node);
        if (old?.transform === transform) return old;
        const next = { transform, sphere: { center: worldPosition(transform, node.sphere.center),
          radius: node.sphere.radius * transform.scale }, error: node.error * transform.scale };
        this.geometry.set(node, next);
        return next;
      },
      load: (node, signal) => this.decode(node, signal),
      expand: (node, signal) => this.expand(node, signal, this.manager),
      visitCopcPage: (node, now) => {
        if (node.externalState === 'expanded') this.copcMetrics.get(node)?.expanded.set(node, now);
      },
      discard: (data) => {
        if (data instanceof Uint32Array || 'points' in data) return;
        this.releaseTextureHold(data);
        closeMeshBitmaps(data);
      },
      reserve: (node, data) => this.reserve(node, data),
      canLoad: ({ content }) => content?.kind !== 'copc' || services.decoder.capabilities.laz.status !== 'error',
      pointCount: ({ content }) => content?.kind === 'copc' ? content.entry.pointCount :
        content?.kind === 'synthetic' && 'seed' in content ? content.count : 0,
      occupancy: (kind) => kind === 'point' ? this.points.occupancy : this.meshOccupancy,
      preferEviction: (kind, value) => {
        if (kind !== 'mesh' || value.kind !== 'mesh' || (!value.rgba && !value.compressed)) return false;
        const rgba = this.atlasOccupancy('rgba'), compressed = this.atlasOccupancy('compressed');
        const resident = Math.max(value.rgba ? rgba : 0, value.compressed ? compressed : 0);
        return resident >= Math.max(rgba, compressed, this.arena.occupancy);
      },
      ready: services.ready,
      error: (node, error) => {
        const owner = this.owners.get(node);
        if (node.externalState === 'failed' && node.copcPage) {
          const { source } = node.copcPage;
          const name = source.kind === 'url' ? source.url : 'Local COPC';
          services.error(`${name} (COPC hierarchy page ${node.id})`, error, owner);
        } else if (node.externalState === 'failed' && node.externalUri) services.error(node.externalUri, error, owner);
        else if (node.content) services.error(node.content, error, owner);
      },
    };
    this.manager = new GlobalBudgetManager(backend);
    this.staging = new GlobalBudgetManager({
      ...backend,
      expand: (node, signal) => this.expand(node, signal, this.staging),
      // Use free slots in the existing arenas. The staging manager cannot evict live content.
      reserve: (node, data) => backend.occupancy(data instanceof Uint32Array ? 'point' : 'mesh') < HIGH_WATERMARK
        ? this.reserve(node, data) : null,
      occupancy: () => 0,
      error: (_node, error) => this.stage?.error(error),
    });
  }

  static async create(device: GPUDevice, parent: GpuResourceTracker, frame: GPUBuffer, color: GPUTextureFormat,
    budgetMb: number, services: StreamServices, featureBudgetBytes?: number): Promise<StreamingScene> {
    const tracker = parent.fork();
    let points: PointPipeline | undefined;
    let arena: MeshArena | undefined;
    let features: FeatureState | undefined;
    let mesh: MeshPipeline | undefined;
    let textures: MeshTextures | undefined;
    try {
      const chunks = await ChunkTableManager.create(tracker);
      points = await PointPipeline.create(device, tracker, frame, chunks.buffer, chunks.meta, budgetMb, color);
      arena = await MeshArena.create(device, tracker, budgetMb);
      features = await FeatureState.create(device, tracker, () => mesh?.invalidate(), featureBudgetBytes);
      textures = await MeshTextures.create(device, tracker, budgetMb, () => mesh?.textureBindingChanged());
      mesh = await MeshPipeline.create(device, color, frame, chunks.buffer, chunks.meta, features, arena, textures);
      return new StreamingScene(device, tracker, chunks, points, mesh, arena, features, textures, services, budgetMb,
        MAX_COPC_NODES, featureBudgetBytes);
    } catch (error) {
      textures?.dispose();
      features?.dispose();
      arena?.dispose();
      points?.dispose();
      tracker.dispose();
      throw error;
    }
  }

  private get meshOccupancy(): number {
    return Math.max(this.arena.occupancy, this.textureOccupancy);
  }

  private get textureOccupancy(): number {
    return Math.max(this.atlasOccupancy('rgba'), this.atlasOccupancy('compressed'));
  }

  private atlasOccupancy(kind: MeshImage['kind']): number {
    return this.textures.used(kind) / Math.max(1, this.textures.capacity(kind));
  }

  private registerTileset(node: LodNode<Content>, metrics: TilesetMetrics, owner?: StreamLayer): number {
    let count = 0;
    const visit = (tile: LodNode<Content>) => {
      count++;
      if (tile.externalContext || tile === node) this.externalMetrics.set(tile, metrics);
      if (owner) this.owners.set(tile, owner);
      for (const child of tile.children) visit(child);
    };
    visit(node);
    return count;
  }

  private initTileset(node: LodNode<Content>): void {
    if (!node.formatVersion?.startsWith('tileset-') || this.externalMetrics.has(node)) return;
    const metrics: TilesetMetrics = { nodes: 0, maxDepth: 0, expanded: 0, failures: 0 };
    metrics.nodes = this.registerTileset(node, metrics);
  }

  private registerCopcNodes(nodes: readonly LodNode<Content>[], metrics: CopcMetrics, owner?: StreamLayer): void {
    for (const node of nodes) {
      metrics.nodes++;
      if (node.copcPage) {
        // Structured cloning preserves the descriptor's references and drops its property attributes.
        Object.freeze(node.copcPage);
        this.copcMetrics.set(node, metrics);
        if (node.externalState === 'expanded') metrics.expanded.set(node, -Infinity);
      }
      if (owner) this.owners.set(node, owner);
      this.registerCopcNodes(node.children, metrics, owner);
    }
  }

  private initCopc(root: LodNode<Content>): void {
    if (this.copcMetrics.has(root)) return;
    const metrics: CopcMetrics = { nodes: 0, expanded: new Map() };
    this.registerCopcNodes([root], metrics);
    this.copcMetrics.set(root, metrics);
  }

  private makeCopcRoom(metrics: CopcMetrics, incoming: number, manager: GlobalBudgetManager<Content, Decoded, Resident>): boolean {
    if (!incoming || metrics.nodes + incoming <= this.maxCopcNodes) return true;
    const protectedPages = manager.protectedCopcPages();
    const idle = [...metrics.expanded].filter(([node]) => node.children.length && !protectedPages.has(node));
    idle.sort(([, first], [, second]) => first === second ? 0 : first - second);
    const forget = (node: LodNode<Content>) => {
      manager.clearFailedNode(node);
      this.owners.delete(node);
      this.geometry.delete(node);
      this.copcMetrics.delete(node);
      metrics.expanded.delete(node);
      metrics.nodes--;
      for (const child of node.children) forget(child);
    };
    for (const [node] of idle) {
      // A previous collapse may already have removed this nested page.
      if (!metrics.expanded.delete(node)) continue;
      manager.clearFailedNode(node);
      for (const child of node.children) forget(child);
      node.children = [];
      node.content = null;
      node.externalState = 'unexpanded';
      if (metrics.nodes + incoming <= this.maxCopcNodes) return true;
    }
    return false;
  }

  private async expand(node: LodNode<Content>, signal: AbortSignal,
    manager: GlobalBudgetManager<Content, Decoded, Resident>): Promise<void | 'deferred'> {
    const page = node.copcPage;
    if (page) {
      const metrics = this.copcMetrics.get(node)!;
      const entries = await this.services.decoder.decode({ type: 'copc-hierarchy-page', page }, signal);
      signal.throwIfAborted();
      // The temporary root stands for the existing stub and does not increase the node count.
      const { root, nodeCount } = materializeCopcPage(page, entries);
      if (!this.makeCopcRoom(metrics, nodeCount - 1, manager)) return 'deferred';
      this.registerCopcNodes(root.children, metrics, this.owners.get(node));
      node.content = root.content;
      node.children = root.children;
      // Commit the state with the children before a cancellation can release the expansion entry.
      node.externalState = 'expanded';
      metrics.expanded.set(node, performance.now());
      return;
    }
    const context = node.externalContext!;
    const metrics = this.externalMetrics.get(node)!;
    try {
      const child = await this.services.decoder.decode({ type: 'tileset-external', context }, signal);
      signal.throwIfAborted();
      const added = this.registerTileset(child, metrics, this.owners.get(node));
      if (metrics.nodes + added > MAX_TILE_NODES) throw new SceneAssetError('too_large', '3D Tiles exceed 50,000 nodes.');
      node.children.push(child);
      metrics.nodes += added;
      metrics.expanded++;
      metrics.maxDepth = Math.max(metrics.maxDepth, context.externalDepth);
    } catch (error) {
      if (!signal.aborted) metrics.failures++;
      throw error;
    }
  }

  private async decode(node: LodNode<Content>, signal: AbortSignal): Promise<Decoded> {
    const content = node.content!;
    if (content.kind === 'copc') {
      if (content.entry.pointCount > this.points.capacity) throw new SceneAssetError('too_large', 'COPC node exceeds the point arena capacity.');
      const { header, sample } = content;
      const decoded = sample ? { points: sample, packedShift: header.colorShift, observedShift: header.colorShift } :
        this.services.laz ? await decodeCopcChunkResult(content, copcBounds(header, content.entry), this.services.laz, signal) :
          await this.services.decoder.decode({ type: 'copc-chunk', chunk: content }, signal);
      signal.throwIfAborted();
      observeCopcColorShift(header, decoded.observedShift);
      return decoded;
    }
    if (content.kind === 'synthetic' && 'seed' in content) {
      return this.services.decoder.decode({ type: 'point', chunk: content, bounds: node.bounds }, signal);
    }
    let data = content.kind === 'decoded' ? content.mesh :
      await this.services.decoder.decode({ type: 'mesh', chunk: content, bounds: node.bounds }, signal);
    if (content.kind === 'decoded') {
      const images = meshImages(data);
      if (images.size) {
        const copies = new Map<MeshImage, MeshImage>([...images].map((image) =>
          [image, image.kind === 'rgba' ? { ...image, bitmap: undefined } : image]));
        data = { ...data, primitives: data.primitives.map((p) => {
          const image = p.material?.image;
          return image ? { ...p, material: { ...p.material!, image: copies.get(image)! } } : p;
        }) };
      }
    }
    const owner = this.owners.get(node);
    const stage = this.stage?.layer === owner ? this.stage : null;
    try {
      signal.throwIfAborted();
      const featureId = this.services.ids.forTile(content.tileUri);
      let featureCount = 0;
      for (const primitive of data.primitives) {
        for (const local of primitive.features) featureCount = Math.max(featureCount, featureId(local) + 1);
      }
      if (stage) stage.featureCount = Math.max(stage.featureCount, featureCount);
      else await this.features.ensure(featureCount);
      const images = meshImages(data);
      if (images.size) {
        await prepareMeshBitmaps(data, signal);
        const kinds = [...new Set([...images].map((image) => image.kind))];
        const release = this.textures.hold(kinds);
        this.textureHolds.set(data, () => {
          release();
          if (stage && this.stage !== stage) this.textures.releaseUnused(stage.textureKinds);
        });
        for (const kind of kinds) await this.textures.prepare(kind);
        await this.mesh.prepareTextures();
      }
      signal.throwIfAborted();
      if (data.warning && content.kind !== 'decoded') this.warn(content, data.warning, this.owners.get(node));
      return data;
    } catch (error) {
      this.releaseTextureHold(data);
      closeMeshBitmaps(data);
      throw error;
    }
  }

  private releaseTextureHold(data: DecodedMesh): void {
    this.textureHolds.get(data)?.();
    this.textureHolds.delete(data);
  }

  private reservePoint(node: LodNode<Content>, points: Uint32Array<ArrayBuffer>, packedShift?: 0 | 8): Upload<Resident> | null {
    const copc = node.content?.kind === 'copc' ? node.content : null;
    const owner = this.owners.get(node);
    const slot = this.chunks.allocate(pointTransform(copc ? copcBounds(copc.header, copc.entry) : node.bounds, !!copc),
      owner?.layerSlot, owner?.id);
    if (slot === undefined) return null;
    const header = copc?.header;
    let reserved = false;
    try {
      if (header?.colorShift === 8 && packedShift === 0) clearProvisionalPointColors(points);
      const upload = this.points.reserve(points);
      if (!upload) return null;
      reserved = true;
      const { release, bytes, write, batch } = upload;
      const provisional = header && !header.colorShiftSettled ? { batch, pending: points } as ProvisionalPointBatch : undefined;
      if (provisional && header) {
        let batches = this.provisionalPoints.get(header);
        if (!batches) this.provisionalPoints.set(header, batches = new Set());
        batches.add(provisional);
      }
      return {
        bytes, write, value: { kind: 'point', slot, batch },
        commit: () => { if (provisional) provisional.pending = undefined; },
        release: () => {
          if (provisional && header) {
            const batches = this.provisionalPoints.get(header);
            if (batches?.delete(provisional) && !batches.size) this.provisionalPoints.delete(header);
          }
          release();
          this.chunks.release(slot);
        },
      };
    } finally {
      if (!reserved) this.chunks.release(slot);
    }
  }

  private refreshPointColors(): void {
    for (const [header, provisional] of this.provisionalPoints) {
      if (header.colorShift !== 8) continue;
      const resident: PointBatch[] = [];
      for (const { batch, pending } of provisional) {
        if (pending) clearProvisionalPointColors(pending);
        resident.push(batch);
      }
      // Every provisional channel fit in eight bits, so shifting it right by eight yields zero.
      this.points.clearProvisionalColors(resident);
      this.provisionalPoints.delete(header);
    }
  }

  private reserve(node: LodNode<Content>, data: Decoded): Upload<Resident> | null {
    if (data instanceof Uint32Array) return this.reservePoint(node, data);
    if ('points' in data) return this.reservePoint(node, data.points, data.packedShift);
    const owner = this.owners.get(node);
    const slot = this.chunks.allocate(chunkAt(data.origin), owner?.layerSlot, owner?.id);
    if (slot === undefined) return null;
    let reserved = false;
    let texture: ReturnType<MeshTextures['reserve']> | undefined;
    try {
      const content = node.content as MeshChunk;
      let pages = this.preparedMeshes.get(data);
      if (!pages) {
        pages = splitMesh(data, 0, this.services.ids.forTile(content.tileUri),
          data.primitives.map(({ material }, index) => material ? Math.min(index, 0xffff) : 0xffff));
        this.preparedMeshes.set(data, pages);
      }
      if (!this.arena.canReserve(pages.length)) return null;
      texture = this.textures.reserve(data);
      for (const { vertices } of pages) {
        for (let i = 6; i < vertices.length; i += 8) {
          const material = vertices[i]! >>> 16;
          vertices[i] = ((material === 0xffff ? 0xffff : texture.materials[material]!) << 16) >>> 0;
        }
      }
      const upload = this.arena.reserve(pages, slot);
      if (!upload) return null;
      this.preparedMeshes.delete(data);
      this.releaseTextureHold(data);
      reserved = true;
      const { release, bytes, write, batches } = upload;
      const material = texture;
      if (material.warning) this.warn(content, material.warning, owner);
      let active = false;
      const activate = () => { active = true; material.activate(); this.mesh.add(batches); };
      const value: Resident = { kind: 'mesh', slot, batches, parts: data.parts, activate,
        rgba: material.rgba, compressed: material.compressed };
      return {
        bytes: bytes + material.bytes, value,
        write: (offset, size) => {
          const geometry = Math.max(0, Math.min(size, bytes - offset));
          if (geometry) write(offset, geometry);
          return geometry + material.upload(size - geometry);
        },
        commit: () => { if (!this.stage || this.stage.layer !== owner) activate(); },
        release: () => {
          if (active) this.mesh.remove(batches);
          release();
          material.release();
          this.chunks.release(slot);
        },
      };
    } finally {
      if (!reserved) {
        texture?.release();
        this.chunks.release(slot);
      }
    }
  }

  private warn(content: MeshChunk, message: string, owner?: StreamLayer): void {
    if (owner && this.stage?.layer === owner) this.stage.warning(message);
    else this.services.warning?.(content, message, owner);
  }

  private copyRoot(entry: StreamLayer): LodNode<Content> {
    const copy = (node: LodNode<Content>): LodNode<Content> => {
      const cloned = { ...node, children: node.children.map(copy) };
      this.owners.set(cloned, entry);
      return cloned;
    };
    const root = copy('root' in entry.dataset ? entry.dataset.root : entry.dataset);
    if ('root' in entry.dataset) {
      if (entry.dataset.copcHeader) this.initCopc(root);
    } else this.initTileset(root);
    return root;
  }

  prepareStage(layer: StreamLayer, state: LayerState, error: (error: unknown) => void, warning: (message: string) => void): void {
    if (this.stage?.layer.dataset === layer.dataset && this.stage.layer.id === layer.id) {
      this.stage.state = state;
      return;
    }
    this.discardStage();
    const root = this.copyRoot(layer);
    const kinds = ['rgba', 'compressed'] as const;
    this.stage = { layer, state, root, drawable: false, error, warning,
      textureKinds: kinds.filter((kind) => !this.textures.capacity(kind)),
      featureCount: 0, featureReservation: null, reservingFeatures: false };
    this.staging.setRoots([{ node: root, kind: 'root' in layer.dataset ? 'point' : 'mesh' }]);
  }

  advanceStage(camera: Camera64, settings: ViewerSettings, width: number, height: number, now: number, budget: number): number {
    const stage = this.stage;
    if (!stage?.state.visible) return 0;
    this.refreshPointColors();
    const selected = this.staging.update({ camera, width, height, now, pointThreshold: settings.pointSsePx,
      tileThreshold: settings.tileSsePx }, settings.pointBudget, budget);
    stage.drawable = selected.length > 0 && this.staging.hasCoverage(stage.root, camera, width / height);
    if (stage.drawable && !this.stageDrawable && !stage.reservingFeatures) {
      stage.reservingFeatures = true;
      void this.features.reserve(stage.featureCount).then((reserved) => {
        if (this.stage !== stage) { this.features.discard(reserved); return; }
        this.features.discard(stage.featureReservation);
        stage.featureReservation = reserved;
        stage.reservingFeatures = false;
        this.services.ready();
      }).catch((error: unknown) => { if (this.stage === stage) stage.error(error); });
    }
    return this.staging.uploadBytesThisFrame;
  }

  get stageDrawable(): boolean {
    const stage = this.stage;
    return !!stage?.drawable && (this.features.covers(stage.featureCount) ||
      (stage.featureReservation?.capacity ?? 0) >= stage.featureCount);
  }

  beginCutover(assets: SceneAssets): (committed: boolean) => void {
    const previous = [...this.copies];
    const sources = this.sources ?? [];
    const states = this.layerStates;
    this.cutoverRoots = previous.map(([, root]) => root);
    const stage = this.stage;
    const finishFeatures = this.features.activate(stage?.featureReservation ?? null);
    if (stage) {
      this.manager.adoptResidents(this.staging, (value) => { if (value.kind === 'mesh') value.activate(); });
      this.copies.set(stage.layer, stage.root);
      this.stage = null;
    }
    if (assets.layers) this.setLayerRoots(assets.layers, assets.states);
    return (committed) => {
      this.cutoverRoots = [];
      finishFeatures?.(committed);
      if (committed) {
        if (assets.layers) this.setLayerRoots(assets.layers, assets.states);
      } else {
        this.copies.clear();
        for (const [layer, root] of previous) this.copies.set(layer, root);
        this.sources = undefined;
        this.setLayerRoots(sources, states);
        this.textures.releaseUnused(stage?.textureKinds ?? []);
      }
    };
  }

  discardStage(): void {
    const stage = this.stage;
    if (!stage) return;
    this.staging.setRoots([]);
    this.stage = null;
    this.features.discard(stage.featureReservation);
    this.textures.releaseUnused(stage.textureKinds);
  }

  private setLayerRoots(layers: readonly StreamLayer[], states: ReadonlyMap<number, LayerState> | undefined) {
    this.layerStates = states;
    if (this.sources !== layers) {
      // A structural change may replace the list while leaving an existing root and its residency intact.
      const next = new Map<StreamLayer, LodNode<Content>>();
      for (const entry of layers) {
        const existing = [...this.copies].find(([old]) => old.id === entry.id && old.dataset === entry.dataset && old.layerSlot === entry.layerSlot)?.[1];
        const root = existing ?? this.copyRoot(entry);
        next.set(entry, root);
      }
      this.copies.clear();
      for (const [entry, node] of next) this.copies.set(entry, node);
      this.sources = layers;
    }
    const roots: { kind: 'point' | 'mesh'; node: LodNode<Content> }[] = [];
    const hidden = [...this.cutoverRoots];
    this.pointTotal = 0;
    for (const [entry, node] of this.copies) {
      if (states?.get(entry.layerSlot)?.visible === false) {
        hidden.push(node);
        continue;
      }
      const cloud = 'root' in entry.dataset;
      roots.push({ node, kind: cloud ? 'point' : 'mesh' });
      if (cloud) this.pointTotal += (entry.dataset as PointOctree).count;
    }
    this.manager.setRoots(roots, hidden);
  }

  drawPick(pass: GPURenderPassEncoder, matrix: GPUBindGroup): void {
    this.mesh.drawPick(pass, matrix, this.visibleMeshes);
    this.points.draw(pass, this.visiblePoints, matrix);
  }

  get hasPickGeometry(): boolean { return this.visibleMeshes.size > 0 || this.visiblePoints.length > 0; }
  get hasPendingUploads(): boolean { return this.manager.hasPendingUploads; }
  get allocationBytes(): number { return this.tracker.bytes; }
  afterSubmit(): void { this.textures.afterSubmit(); }

  draw(pass: GPURenderPassEncoder, camera: Camera64, settings: ViewerSettings, assets: SceneAssets, highlight: number | null,
    width: number, height: number, now: number, arenaReallocationCount: number, uploadBudget?: number) {
    this.refreshPointColors();
    if (assets.layers) this.setLayerRoots(assets.layers, assets.states);
    else {
      this.layerStates = undefined;
      const cloud = assets.point ?? (settings.scene === 'point_octree' || settings.scene === 'integrated'
        ? this.pointTree ??= createSyntheticPointOctree() : null);
      const city = assets.mesh ?? (settings.scene === 'city_hlod' || settings.scene === 'integrated'
        ? this.cityTree ??= createSyntheticCityHlod() : null);
      this.pointTotal = cloud?.count ?? 0;
      if (cloud?.copcHeader) this.initCopc(cloud.root);
      if (city) this.initTileset(city);
      this.manager.setRoots([
        ...(cloud ? [{ kind: 'point' as const, node: cloud.root }] : []),
        ...(city ? [{ kind: 'mesh' as const, node: city }] : []),
      ]);
    }
    this.features.setFeatureHighlight(highlight);
    const selected = this.manager.update({ camera, width, height, now, pointThreshold: settings.pointSsePx,
      tileThreshold: settings.tileSsePx }, settings.pointBudget, uploadBudget);
    this.chunks.update(this.device.queue, camera.position, selected.map(({ value }) => value.slot), this.layerStates);
    const visible = new Set<MeshBatch>();
    const points: Extract<Resident, { kind: 'point' }>[] = [];
    let renderedPoints = 0, renderedMeshParts = 0, meshVertices = 0, occlusionBoxes = 0;
    for (const { value, node } of selected) {
      const owner = this.owners.get(node);
      if (value.kind === 'point') {
        points.push(value);
        renderedPoints += value.batch.count;
      } else {
        renderedMeshParts += value.parts;
        if (node.id === 'synthetic:occlusion-boxes') occlusionBoxes += value.parts;
        for (const batch of value.batches) {

          this.mesh.setDither(batch, (owner ? this.layerStates?.get(owner.layerSlot)?.opacity ?? 1 : 1) < 1);
          visible.add(batch);
          meshVertices += batch.indexCount;
        }
      }
    }
    this.visibleMeshes = visible;
    this.visiblePoints = points;
    const meshDrawCalls = this.mesh.draw(pass, visible);
    const pointDrawCalls = this.points.draw(pass, points);
    const tileStats = assets.layers ? [...this.copies.values()].map((node) => this.externalMetrics.get(node)) :
      [assets.mesh ? this.externalMetrics.get(assets.mesh) : undefined];
    const budget: BudgetTelemetry = {
      ...vramBudgetUsage(this.tracker.bytes, this.budgetMb),
      pointOccupancyRatio: this.points.occupancy,
      meshOccupancyRatio: this.meshOccupancy,
      residentPointNodes: this.manager.residentCount('point'),
      renderedPoints, pointDatasetTotal: this.pointTotal,
      residentMeshTiles: this.manager.residentCount('mesh'),
      renderedMeshParts, meshDrawCalls,
      loadQueueLength: this.manager.loadQueueLength,
      lruEvictionsTotal: this.manager.lruEvictionsTotal,
      lruEvictionsPerSec: this.manager.evictionRate(now),
      uploadBytesThisFrame: this.manager.uploadBytesThisFrame,
      bundleRecordCount: this.mesh.bundleRecordCount,
      bundleReuseRatio: this.mesh.bundleReuseRatio,
      chunkTableUsed: this.chunks.used,
      chunkTableCapacity: CHUNK_TABLE_CAPACITY,
      arenaReallocationCount,
      textureLayersUsed: this.textures.used('rgba'),
      textureLayersCapacity: this.textures.capacity('rgba'),
      compressedTextureLayersUsed: this.textures.used('compressed'),
      compressedTextureLayersCapacity: this.textures.capacity('compressed'),
      externalTilesetsExpanded: tileStats.reduce((sum, stats) => sum + (stats?.expanded ?? 0), 0),
      externalTilesetMaxDepth: tileStats.reduce((depth, stats) => Math.max(depth, stats?.maxDepth ?? 0), 0),
      externalTilesetFailures: tileStats.reduce((sum, stats) => sum + (stats?.failures ?? 0), 0),
    };
    return { budget, drawCalls: pointDrawCalls + meshDrawCalls, vertices: meshVertices + 6 * renderedPoints, points: renderedPoints, occlusionBoxes };
  }

  clear(): void {
    if (this.cutoverRoots.length) return;
    this.manager.setRoots([]);
    this.visibleMeshes.clear();
    this.visiblePoints = [];
    this.sources = undefined;
    this.copies.clear();
  }

  dispose(): void {
    this.discardStage();
    this.cutoverRoots = [];
    this.clear();
    this.features.dispose();
    this.textures.dispose();
    this.points.dispose();
    this.arena.dispose();
    this.tracker.dispose();
  }
}
