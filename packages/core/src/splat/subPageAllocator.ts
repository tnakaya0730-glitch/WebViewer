import { MAX_SCAN_ELEMENTS, PAGE_ELEMENTS } from '../gpu/arenaAllocator';
import { PROJECTED_SPLAT } from './splatPacking';

export const SUB_PAGE_ELEMENTS = 4096;
export const SUB_PAGES_PER_PAGE = PAGE_ELEMENTS / SUB_PAGE_ELEMENTS;
export const MAX_ACTIVE_PAGES = 2048;
// Static entries plus the scan-limited arena's live and retiring subpages fit in one 64 KiB table.
export const MAX_LOGICAL_PAGES = 4096;

export function fixedSplatCount(budgetMb: number): number {
  return Math.floor(1_000_000 + Math.max(0, budgetMb - 512) / 512 * 1_500_000);
}

export function streamingSplatPageCapacity(count: number,
  limits: Pick<GPUSupportedLimits, 'maxStorageBufferBindingSize' | 'maxBufferSize'>): number {
  const bytes = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
  return Math.min(Math.ceil(count / PAGE_ELEMENTS), MAX_SCAN_ELEMENTS / PAGE_ELEMENTS,
    Math.floor(bytes / (PAGE_ELEMENTS * PROJECTED_SPLAT.stride)));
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
