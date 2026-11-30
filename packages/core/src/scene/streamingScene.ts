import type { BudgetTelemetry, LayerState, ViewerSettings } from '../api/types';
import { GlobalBudgetManager, type Upload } from '../budget/globalBudgetManager';
import type { Camera64 } from '../camera/camera64';
import { CHUNK_TABLE_CAPACITY, ChunkTableManager } from '../gpu/chunkTableManager';
import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { FeatureIds, FeatureState } from '../mesh/featureState';
import { MeshArena, splitMesh, type MeshBatch, type MeshPage } from '../mesh/meshArena';
import { chunkAt, type DecodedMesh } from '../mesh/meshGeometry';
import { MeshPipeline } from '../mesh/meshPipeline';
import { createSyntheticCityHlod } from '../mesh/syntheticCityHlod';
import type { MeshChunk, MeshNode } from '../mesh/tilesetLoader';
import { copcBounds, decodeCopcChunk, type LazChunkDecoder } from '../pointcloud/copcLoader';
import type { PointChunk, PointOctree } from '../pointcloud/pointOctree';
import { pointTransform } from '../pointcloud/pointPacking';
import { PointPipeline, type PointBatch } from '../pointcloud/pointPipeline';
import { createSyntheticPointOctree } from '../pointcloud/syntheticPointOctree';
import type { DecodePool } from '../workers/decode';
import type { LodNode } from './streamingGeometry';
import type { StreamLayer } from './layerManager';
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
  { kind: 'mesh'; slot: number; batches: MeshBatch[]; parts: number; generation: number };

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
  error(content: Content, error: unknown, owner?: StreamLayer): void;
}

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
  private visibleMeshes = new Set<MeshBatch>();
  private visiblePoints: Extract<Resident, { kind: 'point' }>[] = [];
  private readonly preparedMeshes = new WeakMap<DecodedMesh, MeshPage[]>();

  private constructor(
    private readonly device: GPUDevice,
    private readonly tracker: GpuResourceTracker,
    private readonly chunks: ChunkTableManager,
    private readonly points: PointPipeline,
    private readonly mesh: MeshPipeline,
    private readonly arena: MeshArena,
    private readonly features: FeatureState,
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
      reserve: (node, data) => this.reserve(node, data),
      canLoad: ({ content }) => content?.kind !== 'copc' || !!services.laz,
      pointCount: ({ content }) => content?.kind === 'copc' ? content.entry.pointCount :
        content?.kind === 'synthetic' && 'seed' in content ? content.count : 0,
      occupancy: (kind) => kind === 'point' ? this.points.occupancy : this.arena.occupancy,
      ready: services.ready,
      error: (node, error) => { if (node.content) services.error(node.content, error, this.owners.get(node)); },
    });
  }

  static async create(device: GPUDevice, tracker: GpuResourceTracker, frame: GPUBuffer, color: GPUTextureFormat,
    budgetMb: number, services: StreamServices): Promise<StreamingScene> {
    const chunks = await ChunkTableManager.create(tracker);
    let points: PointPipeline | undefined;
    let arena: MeshArena | undefined;
    let features: FeatureState | undefined;
    let mesh: MeshPipeline | undefined;
    try {
      points = await PointPipeline.create(device, tracker, frame, chunks.buffer, chunks.meta, budgetMb, color);
      arena = await MeshArena.create(device, tracker, budgetMb);
      features = await FeatureState.create(device, tracker, () => mesh?.invalidate());
      mesh = await MeshPipeline.create(device, color, frame, chunks.buffer, chunks.meta, features, arena);
      return new StreamingScene(device, tracker, chunks, points, mesh, arena, features, services, budgetMb);
    } catch (error) {
      features?.dispose();
      arena?.dispose();
      points?.dispose();
      tracker.destroy(chunks.buffer);
      tracker.destroy(chunks.meta);
      throw error;
    }
  }

  private async decode(node: LodNode<Content>, signal: AbortSignal): Promise<Decoded> {
    const content = node.content!;
    if (content.kind === 'copc') {
      if (content.entry.pointCount > this.points.capacity) throw new SceneAssetError('too_large', 'COPC node exceeds the point arena capacity.');
      return decodeCopcChunk(content, copcBounds(content.header, content.entry), this.services.laz!, signal);
    }
    if (content.kind === 'synthetic' && 'seed' in content) {
      return this.services.decoder.decode({ type: 'point', chunk: content, bounds: node.bounds }, signal);
    }
    const data = content.kind === 'decoded' ? content.mesh :
      await this.services.decoder.decode({ type: 'mesh', chunk: content, bounds: node.bounds }, signal);
    signal.throwIfAborted();
    const featureId = this.services.ids.forTile(content.tileUri);
    for (const primitive of data.primitives) for (const local of primitive.features) featureId(local);
    await this.features.ensure(this.services.ids.count);
    signal.throwIfAborted();
    return data;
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
        pages = splitMesh(data, 0, this.services.ids.forTile(content.tileUri));
        this.preparedMeshes.set(data, pages);
      }
      const upload = this.arena.reserve(pages, slot);
      if (!upload) return null;
      this.preparedMeshes.delete(data);
      reserved = true;
      const { release, bytes, write, batches } = upload;
      const value: Resident = { kind: 'mesh', slot, batches, parts: data.parts, generation: -1 };
      return {
        bytes, write, value,
        commit: (generation) => { value.generation = generation; this.mesh.add(batches); },
        release: (generation) => {
          if (value.generation >= 0 && value.generation <= generation) this.mesh.remove(batches);
          release();
          this.chunks.release(slot);
        },
      };
    } finally {
      if (!reserved) this.chunks.release(slot);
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
        next.set(entry, existing ?? copy('root' in entry.dataset ? entry.dataset.root : entry.dataset, entry));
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

  get hasPickGeometry(): boolean { return this.visibleMeshes.size > 0 || this.visiblePoints.length > 0; }

  draw(pass: GPURenderPassEncoder, camera: Camera64, settings: ViewerSettings, assets: SceneAssets, highlight: number | null,
    width: number, height: number, now: number, arenaReallocationCount: number) {
    if (assets.layers) this.setLayerRoots(assets.layers, assets.states);
    else {
      this.layerStates = undefined;
      const cloud = assets.point ?? (settings.scene === 'point_octree' || settings.scene === 'integrated'
      ? this.pointTree ??= createSyntheticPointOctree() : null);
    const city = assets.mesh ?? (settings.scene === 'city_hlod' || settings.scene === 'integrated'
      ? this.cityTree ??= createSyntheticCityHlod() : null);
    this.pointTotal = cloud?.count ?? 0;
    this.manager.setRoots([
      ...(cloud ? [{ kind: 'point' as const, node: cloud.root }] : []),
      ...(city ? [{ kind: 'mesh' as const, node: city }] : []),
    ]);
    }
    this.features.setFeatureHighlight(highlight);
    const selected = this.manager.update({ camera, width, height, now, pointThreshold: settings.pointSsePx,
      tileThreshold: settings.tileSsePx }, settings.pointBudget);
    this.chunks.update(this.device.queue, camera.position, selected.map(({ value }) => value.slot), this.layerStates);
    const visible = new Set<MeshBatch>();
    const points: Extract<Resident, { kind: 'point' }>[] = [];
    let renderedPoints = 0, renderedMeshParts = 0, meshVertices = 0, occlusionBoxes = 0;
    for (const { value, node } of selected) {
      if (value.kind === 'point') {
        points.push(value);
        renderedPoints += value.batch.count;
      } else {
        renderedMeshParts += value.parts;
        if (node.id === 'synthetic:occlusion-boxes') occlusionBoxes += value.parts;
        for (const batch of value.batches) {
          const owner = this.owners.get(node);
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
    const budget: BudgetTelemetry = {
      physicalBytes: this.tracker.bytes + width * height * 12,
      vramBudgetBytes: Math.round(this.budgetMb * 1024 * 1024),
      pointOccupancyRatio: this.points.occupancy,
      meshOccupancyRatio: this.arena.occupancy,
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
    };
    return { budget, drawCalls: pointDrawCalls + meshDrawCalls, vertices: meshVertices + 6 * renderedPoints, points: renderedPoints, occlusionBoxes };
  }

  clear(): void {
    this.manager.setRoots([]);
    this.visibleMeshes.clear();
    this.visiblePoints = [];
    this.sources = undefined;
    this.copies.clear();
  }

  dispose(): void {
    this.clear();
    this.features.dispose();
    this.points.dispose();
    this.arena.dispose();
    this.tracker.destroy(this.chunks.buffer);
    this.tracker.destroy(this.chunks.meta);
  }
}
