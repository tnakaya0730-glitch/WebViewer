import type { SplatShDegree } from '../api/types';
import { ArenaLayoutConstants, type PageSlot } from '../contracts/arena';
import { SplatLayoutConstants } from '../contracts/splat';
import type { GpuResourceTracker, ResourceCategory } from './resourceTracker';

export const PAGE_ELEMENTS = ArenaLayoutConstants.pageSizeElements;
export const SCAN_TILE = 2048;
export const MAX_STATIC_SCAN_ELEMENTS = SCAN_TILE * SCAN_TILE;
export const MAX_SCAN_ELEMENTS = MAX_STATIC_SCAN_ELEMENTS * 2;

type ArenaLimits = Pick<GPUSupportedLimits, 'maxStorageBufferBindingSize' | 'maxBufferSize'>;
interface ArenaOptions {
  pageElements?: number;
  usage?: GPUBufferUsageFlags;
  category?: ResourceCategory;
  fixed?: boolean;
  reallocated?: () => void;
}

export function arenaByteLimit(limits: ArenaLimits): number {
  return Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize, ArenaLayoutConstants.targetArenaBytes);
}

export function actualShDegree(requested: SplatShDegree, pages: number, limits: ArenaLimits): SplatShDegree {
  return requested === 3 && pages * PAGE_ELEMENTS * SplatLayoutConstants.streamCSh3StrideBytes <= arenaByteLimit(limits) ? 3 : 0;
}

export class ArenaPageAllocator {
  private readonly free: number[] = [];
  private readonly allocated = new Set<number>();
  private readonly pending: { slot: number; epoch: number }[] = [];
  private capacity = 0;
  private submittedEpoch = 0;
  private completedEpoch = 0;
  private current: GPUBuffer | null = null;
  private revision = 0;
  private reservation: Promise<void> = Promise.resolve();

  constructor(
    private readonly device: GPUDevice,
    private readonly tracker: GpuResourceTracker,
    private readonly label: string,
    private readonly stride: number,
    private readonly options: ArenaOptions = {},
  ) {
    if (!Number.isSafeInteger(stride) || stride <= 0 || stride * this.pageElements % 256 !== 0) {
      throw new RangeError('Invalid arena page stride.');
    }
  }

  get pageCapacity(): number { return this.capacity; }
  get reusablePages(): number { return this.free.length; }
  get pageElements(): number { return this.options.pageElements ?? PAGE_ELEMENTS; }

  get buffer(): GPUBuffer {
    if (!this.current) throw new Error('Arena storage has not been reserved.');
    return this.current;
  }

  reserve(pages: number): Promise<void> {
    const revision = this.revision;
    const pending = this.reservation.then(() => this.grow(pages, revision));
    this.reservation = pending.catch(() => {});
    return pending;
  }

  private async grow(pages: number, revision: number): Promise<void> {
    if (revision !== this.revision) throw new Error('Arena was reset during reservation.');
    const pageBytes = this.pageElements * this.stride;
    if (!Number.isSafeInteger(pages) || pages < 0 || pages * pageBytes > arenaByteLimit(this.device.limits)) {
      throw new RangeError(`${this.label} exceeds the arena limit.`);
    }
    if (pages <= this.capacity) return;
    if (this.capacity && this.options.fixed) throw new RangeError(`${this.label} has fixed capacity.`);
    const next = await this.tracker.createBuffer({
      label: this.label, size: pages * pageBytes,
      usage: this.options.usage ?? (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST),
    }, this.options.category ?? 'splat-arena');
    if (revision !== this.revision) {
      this.tracker.destroy(next);
      throw new Error('Arena was reset during reservation.');
    }
    const previous = this.current;
    if (previous) {
      const encoder = this.device.createCommandEncoder();
      encoder.copyBufferToBuffer(previous, 0, next, 0, this.capacity * pageBytes);
      this.device.queue.submit([encoder.finish()]);
      this.tracker.destroy(previous);
      this.options.reallocated?.();
    }
    for (let slot = pages - 1; slot >= this.capacity; slot--) this.free.push(slot);
    this.free.sort((a, b) => b - a);
    this.current = next;
    this.capacity = pages;
  }

  allocate(): PageSlot {
    const pageSlot = this.free.pop();
    if (pageSlot === undefined) throw new RangeError('No reusable arena page is available.');
    this.allocated.add(pageSlot);
    return { pageSlot, arenaIdx: 0, baseElementOffset: pageSlot * this.pageElements, capacity: this.pageElements };
  }

  releaseImmediately(pageSlot: number): void {
    if (!this.allocated.delete(pageSlot)) throw new RangeError('Arena page is not allocated.');
    this.free.push(pageSlot);
  }

  release(pageSlot: number): void {
    if (!this.allocated.delete(pageSlot)) throw new RangeError('Arena page is not allocated.');
    this.pending.push({ slot: pageSlot, epoch: this.submittedEpoch + 1 });
  }

  beginSort(): number {
    return ++this.submittedEpoch;
  }

  completeSort(epoch: number): void {
    if (epoch <= this.completedEpoch || epoch > this.submittedEpoch) return;
    this.completedEpoch = epoch;
    while (this.pending[0] && this.pending[0].epoch <= epoch) this.free.push(this.pending.shift()!.slot);
    this.free.sort((a, b) => b - a);
  }

  dispose(): void {
    this.revision++;
    if (this.current) this.tracker.destroy(this.current);
    this.current = null;
    this.capacity = 0;
    this.free.length = 0;
    this.pending.length = 0;
    this.allocated.clear();
  }
}
