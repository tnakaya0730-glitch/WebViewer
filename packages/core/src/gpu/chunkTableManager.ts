import type { ChunkTransform64 } from '../contracts/coordinates';
import { computeCameraRelativeMatrix } from '../scene/chunkTransform';
import type { GpuResourceTracker } from './resourceTracker';

export const CHUNK_TABLE_CAPACITY = 16_384;
export const CHUNK_SLOT_BYTES = 48;
const SLOT_FLOATS = CHUNK_SLOT_BYTES / Float32Array.BYTES_PER_ELEMENT;

export class ChunkTableManager {
  private readonly free = Array.from({ length: CHUNK_TABLE_CAPACITY }, (_, i) => CHUNK_TABLE_CAPACITY - i - 1);
  private readonly transforms = new Map<number, ChunkTransform64>();
  private readonly matrix = new Float32Array(SLOT_FLOATS);
  private readonly mirror = new Float32Array(CHUNK_TABLE_CAPACITY * SLOT_FLOATS);
  private readonly changed: number[] = [];

  private constructor(readonly buffer: GPUBuffer) {}

  static async create(tracker: GpuResourceTracker): Promise<ChunkTableManager> {
    return new ChunkTableManager(await tracker.createBuffer({
      label: 'Streaming ChunkTable', size: CHUNK_TABLE_CAPACITY * CHUNK_SLOT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    }, 'chunk-table'));
  }

  allocate(transform: ChunkTransform64): number | undefined {
    const slot = this.free.pop();
    if (slot !== undefined) this.transforms.set(slot, transform);
    return slot;
  }

  release(slot: number): void {
    if (this.transforms.delete(slot)) this.free.push(slot);
  }

  update(queue: GPUQueue, camera: ArrayLike<number>, visible: Iterable<number>): void {
    this.changed.length = 0;
    for (const slot of visible) {
      const transform = this.transforms.get(slot);
      if (!transform) continue;
      computeCameraRelativeMatrix(transform, camera, this.matrix);
      const offset = slot * SLOT_FLOATS;
      if (this.matrix.some((value, i) => value !== this.mirror[offset + i])) {
        this.mirror.set(this.matrix, offset);
        this.changed.push(slot);
      }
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
