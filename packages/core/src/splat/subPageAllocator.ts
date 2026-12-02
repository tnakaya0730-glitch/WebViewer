import { SplatLayoutConstants } from '../contracts/splat';
import { MAX_SCAN_ELEMENTS, MAX_STATIC_SCAN_ELEMENTS, PAGE_ELEMENTS, SCAN_TILE } from '../gpu/arenaAllocator';
import { CONTROL_BYTES, SPLAT_TILE } from './gpuRadixSort';
import { PROJECTED_SPLAT } from './splatPacking';

export const SUB_PAGE_ELEMENTS = 4096;
export const SUB_PAGES_PER_PAGE = PAGE_ELEMENTS / SUB_PAGE_ELEMENTS;
export const MAX_ACTIVE_PAGES = 2048;
// Static entries plus the scan-limited arena's live and retiring subpages fit in one 64 KiB table.
export const MAX_LOGICAL_PAGES = 4096;
export const STATIC_ACTIVE_PAGE_CAPACITY = 1024;

export function fixedSplatCount(budgetMb: number): number {
  return Math.floor(1_000_000 + Math.max(0, budgetMb - 512) / 512 * 1_500_000);
}

export function streamingSplatPageCapacity(count: number,
  limits: Pick<GPUSupportedLimits, 'maxStorageBufferBindingSize' | 'maxBufferSize'>): number {
  const bytes = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
  return Math.min(Math.ceil(count / PAGE_ELEMENTS), MAX_SCAN_ELEMENTS / PAGE_ELEMENTS,
    Math.floor(bytes / (PAGE_ELEMENTS * PROJECTED_SPLAT.stride)));
}

export function staticSplatAllocationBytes(pages: number, hasSh: boolean, {
  blocks = pages * PAGE_ELEMENTS / SPLAT_TILE,
  chunks = 1,
  arenaPages = pages,
  shPages = hasSh ? pages : 0,
} = {}): number {
  if (!pages) return 0;
  const capacity = pages * PAGE_ELEMENTS;
  const streams = PAGE_ELEMENTS * (arenaPages * SplatLayoutConstants.coreBytes +
    shPages * SplatLayoutConstants.streamCSh3StrideBytes);
  const radix = capacity * 20 + Math.ceil(capacity / SCAN_TILE) * 4 + 4 * 32;
  const cull = blocks * 40 + Math.ceil(blocks / SCAN_TILE) * 4;
  const tables = MAX_LOGICAL_PAGES * 16 + STATIC_ACTIVE_PAGE_CAPACITY * 16 + 256 * 16 + chunks * 48;
  const uniforms = 96 + 32 + 32 + 4 * CONTROL_BYTES;
  return streams + radix + cull + tables + uniforms + capacity * (PROJECTED_SPLAT.stride + 4);
}

export function streamingSplatAllocationBytes(pages: number, staticChunks: number): number {
  const capacity = pages * PAGE_ELEMENTS;
  const blocks = MAX_ACTIVE_PAGES * SUB_PAGE_ELEMENTS / SPLAT_TILE;
  // Reserve SH3 even at SH0. Toggling SH3 can allocate Stream C in place.
  const streams = capacity * (SplatLayoutConstants.coreBytes + SplatLayoutConstants.streamCSh3StrideBytes);
  const radix = capacity * 20 + Math.ceil(capacity / SCAN_TILE) * 4 + 4 * 32;
  const cull = blocks * 40 + Math.ceil(blocks / SCAN_TILE) * 4;
  const tables = MAX_LOGICAL_PAGES * 16 + MAX_ACTIVE_PAGES * 16 + 256 * 16 +
    Math.max(MAX_ACTIVE_PAGES, staticChunks + pages * SUB_PAGES_PER_PAGE) * 48;
  const uniforms = 96 + 32 + 32 + 4 + 4 * CONTROL_BYTES;
  const pick = capacity > MAX_STATIC_SCAN_ELEMENTS ? capacity / SPLAT_TILE * 4 : 0;
  return streams + radix + cull + tables + uniforms + capacity * PROJECTED_SPLAT.stride + pick;
}

export interface SubPage {
  readonly base: number;
  readonly logical: number;
  readonly physical: number;
}
type Slot = { base: number; logical: number; physical: number; state: 'free' | 'active' | 'retiring'; after: number };

// Each retired logical entry and its storage return to the free lists together.
export class SubPageAllocator {
  private readonly physicalFree: number[] = [];
  private readonly logicalFree: number[] = [];
  private readonly slots: Slot[];
  private readonly pending: Slot[];
  private retiredHead = 0;
  private retiredCount = 0;
  private live = 0;
  private epoch = 0;

  constructor(readonly capacity: number, staticSubPages = 0, staticEntries = 0) {
    if (!Number.isSafeInteger(capacity) || capacity < 0 || capacity * SUB_PAGE_ELEMENTS > MAX_SCAN_ELEMENTS ||
        !Number.isSafeInteger(staticSubPages) || staticSubPages < 0 || staticSubPages > capacity ||
        staticSubPages % SUB_PAGES_PER_PAGE !== 0 || !Number.isSafeInteger(staticEntries) ||
        staticEntries < 0 || staticEntries > MAX_ACTIVE_PAGES) throw new RangeError('Invalid streaming splat arena capacity.');
    this.slots = Array.from({ length: capacity }, (_, physical) => ({
      physical, base: physical * SUB_PAGE_ELEMENTS, logical: -1, state: 'free', after: 0,
    }));
    this.pending = new Array<Slot>(capacity);
    for (let i = capacity - 1; i >= staticSubPages; i--) this.physicalFree.push(i);
    for (let i = MAX_LOGICAL_PAGES - 1; i >= staticEntries; i--) this.logicalFree.push(i);
  }

  get free(): number { return this.physicalFree.length; }
  get logicalFreeCount(): number { return this.logicalFree.length; }
  get retiring(): number { return this.retiredCount; }
  get resident(): number { return this.live; }

  allocate(): SubPage | undefined {
    if (!this.free || !this.logicalFreeCount) return undefined;
    const page = this.slots[this.physicalFree.pop()!]!;
    page.logical = this.logicalFree.pop()!;
    page.state = 'active';
    this.live++;
    return page;
  }

  release(page: SubPage): void {
    const slot = this.slots[page.physical];
    if (slot !== page || slot.state !== 'active') throw new RangeError('Streaming splat page is not allocated.');
    slot.state = 'retiring';
    slot.after = this.epoch + 1;
    this.pending[(this.retiredHead + this.retiredCount++) % this.capacity] = slot;
    this.live--;
  }

  beginSort(): number { return ++this.epoch; }

  completeSort(epoch: number): void {
    if (epoch > this.epoch) return;
    while (this.retiredCount) {
      const slot = this.pending[this.retiredHead]!;
      if (slot.after > epoch) break;
      slot.state = 'free';
      this.physicalFree.push(slot.physical);
      this.logicalFree.push(slot.logical);
      this.retiredHead = (this.retiredHead + 1) % this.capacity;
      this.retiredCount--;
    }
  }
}
