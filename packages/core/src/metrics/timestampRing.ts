import type { PassTimingMs } from '../api/types';
import type { GpuResourceTracker } from '../gpu/resourceTracker';

const passNames = ['scene', 'upscale', 'overlay'] as const;
const queryCount = passNames.length * 2;
const queryBytes = queryCount * BigUint64Array.BYTES_PER_ELEMENT;

interface Slot {
  buffer: GPUBuffer;
  busy: boolean;
}

export class TimestampRing {
  private cursor = 0;

  private constructor(
    private readonly queries: GPUQuerySet,
    private readonly resolved: GPUBuffer,
    private readonly slots: Slot[],
  ) {}

  static async create(device: GPUDevice, tracker: GpuResourceTracker): Promise<TimestampRing> {
    const resolved = await tracker.createBuffer({
      label: 'Timestamp resolve', size: queryBytes, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
    }, 'metrics');
    const slots: Slot[] = [];
    for (let i = 0; i < 3; i++) {
      const buffer = await tracker.createBuffer({
        label: `Timestamp readback ${i}`, size: queryBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }, 'metrics');
      slots.push({ buffer, busy: false });
    }
    const queries = device.createQuerySet({ label: 'Frame pass timestamps', type: 'timestamp', count: queryCount });
    return new TimestampRing(queries, resolved, slots);
  }

  writes(pass: PassTimingMs['name']): GPURenderPassTimestampWrites {
    const i = passNames.indexOf(pass) * 2;
    return { querySet: this.queries, beginningOfPassWriteIndex: i, endOfPassWriteIndex: i + 1 };
  }

  encodeReadback(encoder: GPUCommandEncoder): Slot | null {
    for (let n = 0; n < this.slots.length; n++) {
      const slot = this.slots[this.cursor]!;
      this.cursor = (this.cursor + 1) % this.slots.length;
      if (slot.busy) continue;
      encoder.resolveQuerySet(this.queries, 0, queryCount, this.resolved, 0);
      encoder.copyBufferToBuffer(this.resolved, 0, slot.buffer, 0, queryBytes);
      return slot;
    }
    return null;
  }

  async read(slot: Slot): Promise<PassTimingMs[]> {
    slot.busy = true;
    try {
      await slot.buffer.mapAsync(GPUMapMode.READ);
      try {
        const data = new BigUint64Array(slot.buffer.getMappedRange());
        return passNames.map((name, i) => ({
          name, gpuMs: Math.max(0, Number(data[i * 2 + 1]! - data[i * 2]!)) / 1e6,
        }));
      } finally {
        slot.buffer.unmap();
      }
    } finally {
      slot.busy = false;
    }
  }

  dispose(): void {
    this.queries.destroy();
  }
}
