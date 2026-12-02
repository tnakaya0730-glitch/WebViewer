import type { LayerState } from '../api/types';
import { composeLayerTransform } from '../scene/layerTransform';
import type { ChunkTransform64 } from '../contracts/coordinates';
import { computeCameraRelativeMatrix } from '../scene/chunkTransform';
import type { GpuResourceTracker } from './resourceTracker';

export const CHUNK_TABLE_CAPACITY = 16_384;
export const CHUNK_SLOT_BYTES = 48;
export const CHUNK_TABLE_BYTES = CHUNK_TABLE_CAPACITY * (CHUNK_SLOT_BYTES + 16);
const SLOT_FLOATS = CHUNK_SLOT_BYTES / Float32Array.BYTES_PER_ELEMENT;

export class ChunkTableManager {
  private readonly free = Array.from({ length: CHUNK_TABLE_CAPACITY }, (_, i) => CHUNK_TABLE_CAPACITY - i - 1);
  private readonly transforms = new Map<number, { base: ChunkTransform64; layerSlot: number; layerId: string | null; layerTransform?: LayerState['transform']; composed?: ChunkTransform64 }>();
  private readonly matrix = new Float32Array(SLOT_FLOATS);
  private readonly mirror = new Float32Array(CHUNK_TABLE_CAPACITY * SLOT_FLOATS);
  private readonly changed: number[] = [];

  private readonly metaWords = new Uint32Array(CHUNK_TABLE_CAPACITY * 4);
  private readonly metaFloats = new Float32Array(this.metaWords.buffer);
  private readonly dirtyMeta: number[] = [];
  private constructor(readonly buffer: GPUBuffer, readonly meta: GPUBuffer) {}

  static async create(tracker: GpuResourceTracker): Promise<ChunkTableManager> {
    const buffer = await tracker.createBuffer({
      label: 'Streaming ChunkTable', size: CHUNK_TABLE_CAPACITY * CHUNK_SLOT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    }, 'chunk-table');
    try {
      const meta = await tracker.createBuffer({
        label: 'Streaming chunk metadata', size: CHUNK_TABLE_CAPACITY * 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      }, 'chunk-table');
      return new ChunkTableManager(buffer, meta);
    } catch (error) {
      tracker.destroy(buffer);
      throw error;
    }
  }

  allocate(base: ChunkTransform64, layerSlot = 0, layerId: string | null = null): number | undefined {
    const slot = this.free.pop();
    if (slot !== undefined) this.transforms.set(slot, { base, layerSlot, layerId });
    return slot;
  }

  release(slot: number): void {
    if (this.transforms.delete(slot)) this.free.push(slot);
  }

  update(queue: GPUQueue, camera: ArrayLike<number>, visible: Iterable<number>, layers?: ReadonlyMap<number, LayerState>): void {
    this.changed.length = 0;
    this.dirtyMeta.length = 0;
    for (const slot of visible) {
      const transform = this.transforms.get(slot);
      if (!transform) continue;
      const layer = transform.layerId === null ? undefined : layers?.get(transform.layerSlot);
      if (layer?.transform !== transform.layerTransform) {
        transform.layerTransform = layer?.transform;
        transform.composed = layer && composeLayerTransform(layer.transform, transform.base);
      }
      computeCameraRelativeMatrix(transform.composed ?? transform.base, camera, this.matrix);
      const i = slot * 4;
      const opacity = Math.fround(layer?.opacity ?? 1);
      const flags = Number(layer?.pickable ?? true);
      if (this.metaWords[i] !== transform.layerSlot || this.metaFloats[i + 1] !== opacity || this.metaWords[i + 2] !== flags) {
        this.metaWords[i] = transform.layerSlot;
        this.metaFloats[i + 1] = opacity;
        this.metaWords[i + 2] = flags;
        this.dirtyMeta.push(slot);
      }
      const offset = slot * SLOT_FLOATS;
      if (this.matrix.some((value, i) => value !== this.mirror[offset + i])) {
        this.mirror.set(this.matrix, offset);
        this.changed.push(slot);
      }
    }
    this.dirtyMeta.sort((a, b) => a - b);
    for (let i = 0; i < this.dirtyMeta.length;) {
      const start = this.dirtyMeta[i++]!;
      let end = start + 1;
      while (this.dirtyMeta[i] === end) { i++; end++; }
      queue.writeBuffer(this.meta, start * 16, this.metaWords, start * 4, (end - start) * 4);
    }
    this.changed.sort((a, b) => a - b);
    for (let i = 0; i < this.changed.length;) {
      const start = this.changed[i++]!;
      let end = start + 1;
      while (this.changed[i] === end) { i++; end++; }
      queue.writeBuffer(this.buffer, start * CHUNK_SLOT_BYTES, this.mirror, start * SLOT_FLOATS, (end - start) * SLOT_FLOATS);
    }
  }

  get used(): number { return this.transforms.size; }
}
