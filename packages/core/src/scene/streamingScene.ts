import type { BudgetTelemetry, LayerState, ViewerSettings } from '../api/types';
import { GlobalBudgetManager, type Upload } from '../budget/globalBudgetManager';
import type { Camera64 } from '../camera/camera64';
import { CHUNK_TABLE_CAPACITY, ChunkTableManager } from '../gpu/chunkTableManager';
import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { FeatureIds, FeatureState } from '../mesh/featureState';
import { MeshArena, splitMesh, type MeshBatch, type MeshPage } from '../mesh/meshArena';
import { chunkAt, closeMeshBitmaps, meshImages, prepareMeshBitmaps, type DecodedMesh, type MeshImage } from '../mesh/meshGeometry';
import { MeshPipeline } from '../mesh/meshPipeline';
import { MeshTextures } from '../mesh/meshTextures';
import { createSyntheticCityHlod } from '../mesh/syntheticCityHlod';
import { MAX_TILE_NODES, type MeshChunk, type MeshNode } from '../mesh/tilesetLoader';
import { copcBounds, decodeCopcChunk, type LazChunkDecoder } from '../pointcloud/copcLoader';
import type { PointChunk, PointOctree } from '../pointcloud/pointOctree';
import { pointTransform } from '../pointcloud/pointPacking';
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
type Decoded = Uint32Array<ArrayBuffer> | DecodedMesh;
type Resident = { kind: 'point'; slot: number; batch: PointBatch } |
  { kind: 'mesh'; slot: number; batches: MeshBatch[]; parts: number; generation: number; rgba: boolean; compressed: boolean };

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

export class StreamingScene {
  private readonly manager: GlobalBudgetManager<Content, Decoded, Resident>;
  private pointTree: PointOctree | null = null;
  private cityTree: MeshNode | null = null;
  private pointTotal = 0;
  private sources: readonly StreamLayer[] | undefined;
  private layerStates: ReadonlyMap<number, LayerState> | undefined;
  private readonly owners = new WeakMap<LodNode<Content>, StreamLayer>();
  private readonly copies = new Map<StreamLayer, LodNode<Content>>();
  private readonly geometry = new WeakMap<LodNode<Content>, { transform: LayerState['transform']; sphere: LodNode<Content>['sphere']; error: number }>();
  private readonly drawnLayers = new Set<string>();
  private visibleMeshes = new Set<MeshBatch>();
  private visiblePoints: Extract<Resident, { kind: 'point' }>[] = [];
  private readonly preparedMeshes = new WeakMap<DecodedMesh, MeshPage[]>();
  private readonly externalMetrics = new WeakMap<LodNode<Content>, TilesetMetrics>();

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
  ) {
    this.manager = new GlobalBudgetManager({
      geometry: (node) => {
        const owner = this.owners.get(node);
        const transform = owner && this.layerStates?.get(owner.layerSlot)?.transform;
        if (!transform) return node;
        const old = this.geometry.get(node);
        if (old?.transform === transform) return old;
        const next = { transform, sphere: { center: worldPosition(transform, node.sphere.center),
          radius: node.sphere.radius * transform.scale }, error: node.error * transform.scale };
        this.geometry.set(node, next);
        return next;
      },
      load: (node, signal) => this.decode(node, signal),
      expand: (node, signal) => this.expand(node, signal),
      discard: (data) => { if (!(data instanceof Uint32Array)) closeMeshBitmaps(data); },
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
        if (node.externalState === 'failed') services.error(node.externalUri!, error, this.owners.get(node));
        else if (node.content) services.error(node.content, error, this.owners.get(node));
      },
    });
  }

  static async create(device: GPUDevice, tracker: GpuResourceTracker, frame: GPUBuffer, color: GPUTextureFormat,
    budgetMb: number, services: StreamServices): Promise<StreamingScene> {
    const chunks = await ChunkTableManager.create(tracker);
    let points: PointPipeline | undefined;
    let arena: MeshArena | undefined;
    let features: FeatureState | undefined;
    let mesh: MeshPipeline | undefined;
    let textures: MeshTextures | undefined;
    try {
      points = await PointPipeline.create(device, tracker, frame, chunks.buffer, chunks.meta, budgetMb, color);
      arena = await MeshArena.create(device, tracker, budgetMb);
      features = await FeatureState.create(device, tracker, () => mesh?.invalidate());
      textures = await MeshTextures.create(device, tracker, budgetMb, () => mesh?.textureBindingChanged());
      mesh = await MeshPipeline.create(device, color, frame, chunks.buffer, chunks.meta, features, arena, textures);
      return new StreamingScene(device, tracker, chunks, points, mesh, arena, features, textures, services, budgetMb);
    } catch (error) {
      textures?.dispose();
      features?.dispose();
      arena?.dispose();
      points?.dispose();
      tracker.destroy(chunks.buffer);
      tracker.destroy(chunks.meta);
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

  private async expand(node: LodNode<Content>, signal: AbortSignal): Promise<void> {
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
      if (content.sample) return content.sample;
      if (this.services.laz) return decodeCopcChunk(content, copcBounds(content.header, content.entry), this.services.laz, signal);
      return this.services.decoder.decode({ type: 'copc-chunk', chunk: content, colorShift: content.header.colorShift }, signal);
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
    try {
      signal.throwIfAborted();
      const featureId = this.services.ids.forTile(content.tileUri);
      for (const primitive of data.primitives) for (const local of primitive.features) featureId(local);
      await this.features.ensure(this.services.ids.count);
      const images = meshImages(data);
      if (images.size) {
        await prepareMeshBitmaps(data, signal);
        for (const kind of new Set([...images].map((image) => image.kind))) await this.textures.prepare(kind);
        await this.mesh.prepareTextures();
      }
      signal.throwIfAborted();
      if (data.warning && content.kind !== 'decoded') this.services.warning?.(content, data.warning, this.owners.get(node));
      return data;
    } catch (error) {
      closeMeshBitmaps(data);
      throw error;
    }
  }

  private reserve(node: LodNode<Content>, data: Decoded): Upload<Resident> | null {
    const point = data instanceof Uint32Array;
    const copc = node.content?.kind === 'copc' ? node.content : null;
    const owner = this.owners.get(node);
    const slot = this.chunks.allocate(point
      ? pointTransform(copc ? copcBounds(copc.header, copc.entry) : node.bounds, !!copc)
      : chunkAt(data.origin), owner?.layerSlot, owner?.id);
    if (slot === undefined) return null;
    let reserved = false;
    let texture: ReturnType<MeshTextures['reserve']> | undefined;
    try {
      if (point) {
        const upload = this.points.reserve(data);
        if (!upload) return null;
        reserved = true;
        const { release, bytes, write, batch } = upload;
        return {
          bytes, write, value: { kind: 'point', slot, batch },
          release: () => { release(); this.chunks.release(slot); },
        };
      }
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
      reserved = true;
      const { release, bytes, write, batches } = upload;
      const material = texture;
      if (material.warning) this.services.warning?.(content, material.warning, owner);
      const value: Resident = { kind: 'mesh', slot, batches, parts: data.parts, generation: -1,
        rgba: material.rgba, compressed: material.compressed };
      return {
        bytes: bytes + material.bytes, value,
        write: (offset, size) => {
          const geometry = Math.max(0, Math.min(size, bytes - offset));
          if (geometry) write(offset, geometry);
          return geometry + material.upload(size - geometry);
        },
        commit: (generation) => { value.generation = generation; material.activate(); this.mesh.add(batches); },
        release: (generation) => {
          if (value.generation >= 0 && value.generation <= generation) this.mesh.remove(batches);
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

  private setLayerRoots(layers: readonly StreamLayer[], states: ReadonlyMap<number, LayerState> | undefined) {
    this.layerStates = states;
    const copy = (node: LodNode<Content>, owner: StreamLayer): LodNode<Content> => {
      const cloned = { ...node, children: node.children.map((child) => copy(child, owner)) };
      this.owners.set(cloned, owner);
      return cloned;
    };
    if (this.sources !== layers) {
      // A structural change may replace the list while leaving an existing root and its residency intact.
      const next = new Map<StreamLayer, LodNode<Content>>();
      for (const entry of layers) {
        const existing = [...this.copies].find(([old]) => old.id === entry.id && old.dataset === entry.dataset && old.layerSlot === entry.layerSlot)?.[1];
        const root = existing ?? copy('root' in entry.dataset ? entry.dataset.root : entry.dataset, entry);
        this.initTileset(root);
        next.set(entry, root);
      }
      this.copies.clear();
      for (const [entry, node] of next) this.copies.set(entry, node);
      this.sources = layers;
    }
    const roots: { kind: 'point' | 'mesh'; node: LodNode<Content> }[] = [];
    const hidden: LodNode<Content>[] = [];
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

  hasLayerContent(id: string, view?: { camera: Camera64; aspect: number }): boolean {
    if (!this.drawnLayers.has(id)) return false;
    if (!view) return true;
    for (const [layer, root] of this.copies) {
      if (layer.id === id) return this.manager.hasCoverage(root, view.camera, view.aspect);
    }
    return false;
  }

  get hasPickGeometry(): boolean { return this.visibleMeshes.size > 0 || this.visiblePoints.length > 0; }
  get hasPendingUploads(): boolean { return this.manager.hasPendingUploads; }

  draw(pass: GPURenderPassEncoder, camera: Camera64, settings: ViewerSettings, assets: SceneAssets, highlight: number | null,
    width: number, height: number, now: number, arenaReallocationCount: number, uploadBudget?: number) {
    if (assets.layers) this.setLayerRoots(assets.layers, assets.states);
    else {
      this.layerStates = undefined;
      const cloud = assets.point ?? (settings.scene === 'point_octree' || settings.scene === 'integrated'
      ? this.pointTree ??= createSyntheticPointOctree() : null);
    const city = assets.mesh ?? (settings.scene === 'city_hlod' || settings.scene === 'integrated'
      ? this.cityTree ??= createSyntheticCityHlod() : null);
    this.pointTotal = cloud?.count ?? 0;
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
    this.drawnLayers.clear();
    for (const { value, node } of selected) {
      const owner = this.owners.get(node);
      if (owner) this.drawnLayers.add(owner.id);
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
      physicalBytes: this.tracker.bytes + width * height * 12,
      vramBudgetBytes: Math.round(this.budgetMb * 1024 * 1024),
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
    this.manager.setRoots([]);
    this.visibleMeshes.clear();
    this.drawnLayers.clear();
    this.visiblePoints = [];
    this.sources = undefined;
    this.copies.clear();
  }

  dispose(): void {
    this.clear();
    this.features.dispose();
    this.textures.dispose();
    this.points.dispose();
    this.arena.dispose();
    this.tracker.destroy(this.chunks.buffer);
    this.tracker.destroy(this.chunks.meta);
  }
}
