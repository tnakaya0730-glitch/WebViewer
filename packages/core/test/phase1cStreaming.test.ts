import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { initialSettings } from '../src/api/settings';
import type { LayerState } from '../src/api/types';
import { RETRY_DELAY_MS } from '../src/budget/globalBudgetManager';
import { Camera64 } from '../src/camera/camera64';
import { MAX_SCAN_ELEMENTS, PAGE_ELEMENTS } from '../src/gpu/arenaAllocator';
import type { StreamedSplatLayer } from '../src/scene/layerManager';
import { identityLayerTransform } from '../src/scene/layerTransform';
import { screenSpaceError, sphereInFrustum } from '../src/scene/streamingGeometry';
import { allocate, addPosition, finish } from '../src/splat/loaders';
import { SogFileCache, type SogSlice } from '../src/splat/sogFileCache';
import { refinementPriority, SplatStreaming } from '../src/splat/splatStreaming';
import { parseStreamedSog } from '../src/splat/streamedSog';
import { fixedSplatCount, MAX_ACTIVE_PAGES, MAX_LOGICAL_PAGES, streamingSplatPageCapacity, SUB_PAGES_PER_PAGE, SUB_PAGE_ELEMENTS,
  SubPageAllocator } from '../src/splat/subPageAllocator';
import { plyUpgradeQualityReady } from '../src/splat/plyUpgradePlan';
import type { DecodePool } from '../src/workers/decode';

const base = new URL('https://example.com/lod-meta.json');
const fixture = async (name: string) =>
  JSON.parse(new TextDecoder().decode(await readFile(new URL('fixtures/phase1c/' + name, import.meta.url))));
const bound = { min: [-1, -1, -1], max: [1, 1, 1] };
const range = (count: number, file = 0) => ({ file, offset: 0, count });
const makeLayer = (slot: number, count: number): StreamedSplatLayer => ({
  id: String(slot), layerSlot: slot, legacy: false, preset: false,
  dataset: { ...parseStreamedSog({ lodLevels: 1, filenames: [slot + '.json'], tree: { bound, lods: { 0: range(count) } } },
    base.href), name: String(slot), kind: 'streamed-sog', formatVersion: 'streamed-sog-v1' },
});
const state = (layer: StreamedSplatLayer, visible: boolean): LayerState => ({
  id: layer.id, name: layer.id, kind: 'splats', source: 'url', status: 'ready', bounds: null,
  visible, pickable: true, opacity: 1, transform: identityLayerTransform(), capabilities: { opacity: true, transform: true, pick: true },
});
type FileRequest = { url: string; ranges: { count: number }[] };
const slicesFor = ({ ranges, url }: FileRequest) => ({ slices: ranges.map(({ count }): SogSlice => {
  const { a, b, c, chunks } = allocate(count, 0, url, false);
  return { a, b, c, chunk: chunks[0]! };
}) });
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe('Streamed SOG trees', () => {
  it('accepts an explicit null environment and validates non-null entries', () => {
    const index = { lodLevels: 1, filenames: ['main/meta.json'], tree: { bound, lods: { 0: range(10) } } };
    expect(parseStreamedSog({ ...index, environment: null }, base.href)).toEqual(parseStreamedSog(index, base.href));
    expect(parseStreamedSog({ ...index, environment: 'env/meta.json' }, base.href).environment)
      .toBe(new URL('env/meta.json', base).href);
    expect(() => parseStreamedSog({ ...index, environment: '' }, base.href)).toThrow('Invalid Streamed SOG index.');
    expect(() => parseStreamedSog({ ...index, environment: 42 }, base.href)).toThrow('Invalid Streamed SOG index.');
  });

  it('merges large contiguous coarse ranges while keeping finer or disjoint ranges separate', () => {
    const count = 10_000;
    const flat = { lodLevels: 2, filenames: ['fine.json', 'coarse.json'], tree: { bound,
      children: [0, 1, 2].map((i) => ({ bound, lods: {
        0: { file: 0, offset: 20_000 * i, count: 20_000 }, 1: { file: 1, offset: count * i, count },
      } })),
    } };
    const index = parseStreamedSog(flat, base.href);
    expect(index.roots).toHaveLength(1);
    expect(index.roots[0]?.range?.count).toBe(30_000);
    expect(index.roots[0]?.pages).toBe(Math.ceil(30_000 / SUB_PAGE_ELEMENTS));
    expect(index.roots[0]?.children).toHaveLength(3);
    flat.tree.children[2]!.lods[1].offset++;
    expect(parseStreamedSog(flat, base.href).roots).toHaveLength(3);
  });

  it('promotes contiguous flat ranges and keeps separate chains for the other regions', async () => {
    const flat = await fixture('flat-lod-meta.json');
    const contiguous = parseStreamedSog(flat, base.href);
    expect(contiguous.count).toBe(11);
    expect(contiguous.roots[0]).toMatchObject({ level: 1, range: { offset: 0, count: 3 },
      children: [{ level: 0, range: { offset: 0, count: 8 } }] });
    flat.tree.children[1].lods[1] = { count: 0 };
    flat.tree.children[2].lods[1].offset = 5;
    const split = parseStreamedSog(flat, base.href);
    expect(split.roots).toHaveLength(3);
    expect(split.roots[1]).toMatchObject({ level: 1, pages: 0, children: [{ pages: 1 }] });
    expect(split.roots[1]?.range).toBeUndefined();
    const empty = parseStreamedSog({ lodLevels: 1, filenames: [], tree: { bound, lods: { 0: { count: 0 } }, children: [] } }, base.href);
    expect(empty.count).toBe(0);
  });

  it('accepts native REPLACE trees and validates versions and dimensionality', async () => {
    const explicit = await fixture('hierarchical-lod-meta.json');
    const native = parseStreamedSog(explicit, base.href);
    expect(native.roots[0]?.children).toHaveLength(3);
    expect(native.roots[0]?.range?.count).toBe(3);
    expect(() => parseStreamedSog({ ...explicit, version: 2 }, base.href)).toThrow(expect.objectContaining({ code: 'unsupported_format' }));
    expect(() => parseStreamedSog({ ...explicit, model: '2dgs' }, base.href)).toThrow(expect.objectContaining({ code: 'unsupported_format' }));
    expect(parseStreamedSog(await fixture('synthetic-lod-meta.json'), base.href).count).toBe(12_000_000);
  });
});

describe('streaming page lifetime and selection', () => {
  it('gives a just-committed preview replacement cut another planning pass before finishing', async () => {
    const layer = makeLayer(0, 1);
    const stream = new SplatStreaming([layer], 16, 0, 0, 0, {
      decode: async (request: FileRequest) => slicesFor(request),
    } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const layers = new Map([[layer.layerSlot, state(layer, true)]]);
    try {
      stream.stageQuality(layer.id);
      stream.plan(camera, 480, 1, layers);
      await flush();
      stream.uploadStreamingPages(Infinity, 32, () => {});
      expect(stream.applyStreamingPlan(() => {})).toBe(true);
      const quality = stream.replacementQuality(layer.id);
      expect(quality).toMatchObject({ residentSplats: 1, remainingDetail: true });
      expect(plyUpgradeQualityReady(16 * PAGE_ELEMENTS, quality)).toBe(false);
      stream.plan(camera, 480, 1, layers);
      expect(stream.replacementQuality(layer.id).remainingDetail).toBe(false);
    } finally { stream.dispose(); }
  });

  it('clamps the desktop budget to 2048 MiB and fits its rounded arena in the GPU tables', () => {
    expect(initialSettings({}).vramBudgetMb).toBe(512);
    expect(initialSettings({ vramBudgetMb: 2048 }).vramBudgetMb).toBe(2048);
    const { vramBudgetMb } = initialSettings({ vramBudgetMb: 4096 });
    expect(vramBudgetMb).toBe(2048);
    const count = fixedSplatCount(vramBudgetMb);
    expect(count).toBe(5_500_000);
    const capacity = Math.ceil(count / PAGE_ELEMENTS) * SUB_PAGES_PER_PAGE;
    expect(capacity).toBe(1344);
    expect(capacity).toBeLessThanOrEqual(MAX_ACTIVE_PAGES);
    expect(MAX_SCAN_ELEMENTS).toBe(8_388_608);
    expect(capacity * SUB_PAGE_ELEMENTS).toBeLessThanOrEqual(MAX_SCAN_ELEMENTS);
    expect(MAX_LOGICAL_PAGES * 16).toBe(64 * 1024);
    const pages = new SubPageAllocator(capacity);
    const last = Array.from({ length: capacity }, () => pages.allocate()).at(-1);
    expect(last).toMatchObject({ logical: capacity - 1, base: (capacity - 1) * SUB_PAGE_ELEMENTS });
    expect(pages.logicalFreeCount).toBe(MAX_LOGICAL_PAGES - capacity);
    expect(pages.allocate()).toBeUndefined();
  });

  it('bounds streaming projection pages by both device limits and the scan capacity', () => {
    const count = fixedSplatCount(2048), mib = 1024 ** 2;
    const limits = { maxStorageBufferBindingSize: 128 * mib, maxBufferSize: 256 * mib };
    expect(streamingSplatPageCapacity(count, limits)).toBe(84);
    expect(streamingSplatPageCapacity(count, { ...limits, maxStorageBufferBindingSize: 64 * mib })).toBe(42);
    expect(streamingSplatPageCapacity(count, { ...limits, maxBufferSize: 64 * mib })).toBe(42);
    expect(streamingSplatPageCapacity(10_000_000, { maxStorageBufferBindingSize: 256 * mib, maxBufferSize: 256 * mib }))
      .toBe(MAX_SCAN_ELEMENTS / PAGE_ELEMENTS);
  });

  it('reserves physical page subslots and returns a logical/physical pair only after the excluding sort', () => {
    expect(PAGE_ELEMENTS).toBe(65_536);
    expect(SUB_PAGES_PER_PAGE).toBe(16);
    expect([512, 1024].map((mb) => Math.ceil(fixedSplatCount(mb) / PAGE_ELEMENTS) * SUB_PAGES_PER_PAGE)).toEqual([256, 624]);
    const pages = new SubPageAllocator(SUB_PAGES_PER_PAGE + 8, SUB_PAGES_PER_PAGE, 2);
    const slots = Array.from({ length: 8 }, () => pages.allocate()!);
    expect(slots.map(({ base }) => base)).toEqual(Array.from({ length: 8 }, (_, i) => PAGE_ELEMENTS + i * SUB_PAGE_ELEMENTS));
    const stale = pages.beginSort();
    for (const slot of slots) pages.release(slot);
    pages.completeSort(stale);
    expect(pages.retiring).toBe(8);
    expect(pages.allocate()).toBeUndefined();
    const excluding = pages.beginSort();
    pages.completeSort(excluding);
    expect(pages.retiring).toBe(0);
    expect(pages.allocate()).toEqual(slots[7]);
  });

  it('keeps a parent active until all children upload and retires every outgoing allocation', async () => {
    const parentCount = 2 * SUB_PAGE_ELEMENTS + 1;
    const parsed = parseStreamedSog({ version: 1, hierarchical: true, lodLevels: 2,
      filenames: ['parent.json', 'left.json', 'right.json', 'back.json'],
      tree: { bound, level: 1, lods: { 1: { file: 0, count: parentCount } }, children: [1, 2, 3].map((file) =>
        ({ bound, level: 0, lods: { 0: { file, count: SUB_PAGE_ELEMENTS } } })) } }, base.href);
    const pending = new Map<string, (value: { slices: SogSlice[] }) => void>();
    const decoder = { decode: vi.fn(({ url }: { url: string }) => new Promise((resolve) => { pending.set(url, resolve); })) };
    const layer: StreamedSplatLayer = { layerSlot: 1, id: 'sog', legacy: false, preset: false,
      dataset: { ...parsed, name: 'SOG', kind: 'streamed-sog', formatVersion: 'streamed-sog-v1' } };
    const stream = new SplatStreaming([layer], 8, 0, 0, 0, decoder as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const current = new Map<number, number>(), written = new Map<number, number>();
    const write: Parameters<SplatStreaming['uploadStreamingPages']>[2] = (page, data) => { written.set(page.logical, data.a[0]!); };
    const select: Parameters<SplatStreaming['applyStreamingPlan']>[0] = (page, active) => {
      if (active) current.set(page.logical, written.get(page.logical)!);
      else current.delete(page.logical);
    };
    const complete = async (name: string, id: number, count: number) => {
      const chunk = allocate(count, 0, name, false).chunks[0]!;
      const a = new Uint32Array(count * 4);
      a[0] = id;
      pending.get(new URL(name, base).href)!({ slices: [{ a, b: new Uint32Array(count * 4), c: null, chunk }] });
      for (let i = 0; i < 4; i++) await Promise.resolve();
    };
    const plan = () => stream.plan(camera, 512, 1, undefined);
    plan();
    await complete('parent.json', 0, parentCount);
    expect(stream.uploadStreamingPages(parentCount * 32, 32, write)).toBe(parentCount * 32);
    expect(stream.applyStreamingPlan(select)).toBe(true);
    expect([...current.values()]).toEqual([0, 0, 0]);
    plan();
    await complete('left.json', 1, SUB_PAGE_ELEMENTS);
    await complete('right.json', 2, SUB_PAGE_ELEMENTS);
    await complete('back.json', 3, SUB_PAGE_ELEMENTS);
    const pageBytes = SUB_PAGE_ELEMENTS * 32;
    expect(stream.uploadStreamingPages(pageBytes, 32, write)).toBe(pageBytes);
    expect(stream.applyStreamingPlan(select)).toBe(false);
    expect([...current.values()]).toEqual([0, 0, 0]);
    plan();
    expect(stream.uploadStreamingPages(pageBytes * 2, 32, write)).toBe(pageBytes * 2);
    expect(stream.applyStreamingPlan(select)).toBe(true);
    expect([...current.values()]).toEqual([1, 2, 3]);
    expect(stream.telemetry().pendingRetirePages).toBe(3);
    stream.completeSort(stream.takeSortEpoch());
    expect(stream.telemetry().pendingRetirePages).toBe(0);
    expect(stream.elements).toBe(3 * SUB_PAGE_ELEMENTS);
    stream.dispose();
  });

  it('evicts only the oldest page on a one-page shortfall, even across frames awaiting retirement', async () => {
    const layers = Array.from({ length: 8 }, (_, i) => makeLayer(i, i < 7 ? 1 : SUB_PAGE_ELEMENTS + 1));
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const stream = new SplatStreaming(layers, 8, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const plan = (visible: number) => stream.plan(camera, 512, 1, new Map(layers.map((layer) =>
      [layer.layerSlot, state(layer, layer.layerSlot === visible)])));
    try {
      for (let i = 0; i < 7; i++) {
        plan(i);
        await flush();
        stream.uploadStreamingPages(32, 32, () => {});
        stream.applyStreamingPlan(() => {});
        plan(-1);
        stream.applyStreamingPlan(() => {});
      }
      expect(stream.allocator.resident).toBe(7);
      expect(stream.allocator.free).toBe(1);
      plan(7);
      plan(7);
      expect(stream.telemetry().streamingEvictionsTotal).toBe(1);
      expect(stream.allocator.resident).toBe(6);
      expect(stream.allocator.retiring).toBe(1);
      stream.completeSort(stream.takeSortEpoch());
      expect(stream.allocator.free).toBe(2);
      plan(-1);
      plan(1);
      expect(decode.mock.calls.filter(([request]) => request.url.endsWith('/1.json'))).toHaveLength(1);
    } finally { stream.dispose(); }
  });

  it('admits up to twelve disjoint groups, keeps in-flight requests during motion, and cuts over ready groups independently', async () => {
    const layers = Array.from({ length: 14 }, (_, i) => makeLayer(i, 1));
    const pending = new Map<string, { resolve(): void; signal: AbortSignal }>();
    const decode = vi.fn((request: FileRequest, signal: AbortSignal) => new Promise((resolve) => {
      pending.set(request.url, { resolve: () => resolve(slicesFor(request)), signal });
    }));
    const stream = new SplatStreaming(layers, 16, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const plan = () => stream.plan(camera, 512, 1, undefined);
    try {
      plan();
      expect(pending.size).toBe(12);
      expect(stream.telemetry()).toMatchObject({ inFlightRequests: 12, streamingState: 'streaming' });
      camera.reset([0.25, 0, 0], 6);
      plan();
      expect(decode).toHaveBeenCalledTimes(12);
      expect([...pending.values()].every(({ signal }) => !signal.aborted)).toBe(true);
      pending.get(new URL('2.json', base).href)!.resolve();
      await flush();
      expect(stream.uploadStreamingPages(32, 32, () => {})).toBe(32);
      expect(stream.applyStreamingPlan(() => {})).toBe(true);
      expect(stream.elements).toBe(1);
      expect(stream.telemetry().ancestorDescendantOverlaps).toBe(0);
      plan();
      expect(decode).toHaveBeenCalledTimes(13);
      expect([...pending.values()].every(({ signal }) => !signal.aborted)).toBe(true);
    } finally { stream.dispose(); }
  });

  it('retries transient failures with backoff and recovers exhausted branches after the cooldown', async () => {
    vi.useFakeTimers();
    const attempts = new Map<string, number>();
    const failure = new Error('temporary decode failure');
    const decode = vi.fn(async (request: FileRequest) => {
      const attempt = (attempts.get(request.url) ?? 0) + 1;
      attempts.set(request.url, attempt);
      if (request.url.endsWith('/1.json') ? attempt <= 7 : attempt === 1) throw failure;
      return slicesFor(request);
    });
    const wake = vi.fn(), error = vi.fn();
    const stream = new SplatStreaming([makeLayer(0, 1), makeLayer(1, 1)], 8, 0, 0, 0,
      { decode } as unknown as DecodePool, wake, error);
    const camera = new Camera64();
    const plan = () => stream.plan(camera, 512, 1, undefined);
    try {
      plan();
      await flush();
      expect(decode).toHaveBeenCalledTimes(2);
      expect(error).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
      plan();
      expect(decode).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      plan();
      await flush();
      expect(decode).toHaveBeenCalledTimes(4);
      stream.uploadStreamingPages(32, 32, () => {});
      stream.applyStreamingPlan(() => {});
      expect(stream.elements).toBe(1);
      expect(error).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 2);
      plan();
      await flush();
      expect(decode).toHaveBeenCalledTimes(5);
      expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: '1' }), failure);
      for (const [i, delay] of [15_000, 30_000, 60_000, 120_000, 120_000].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        plan();
        expect(decode).toHaveBeenCalledTimes(5 + i);
        await vi.advanceTimersByTimeAsync(1);
        plan();
        expect(stream.telemetry()).toMatchObject({ inFlightRequests: 1, streamingState: 'streaming' });
        await flush();
        expect(decode).toHaveBeenCalledTimes(6 + i);
      }
      stream.uploadStreamingPages(32, 32, () => {});
      expect(stream.applyStreamingPlan(() => {})).toBe(true);
      plan();
      expect(stream.elements).toBe(2);
      expect(stream.telemetry()).toMatchObject({ inFlightRequests: 0, streamingState: 'max-detail' });
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      stream.dispose();
      vi.useRealTimers();
    }
  });

  it('counts a budget-blocked refinement once until the camera leaves and requests it again', async () => {
    const parsed = parseStreamedSog({ hierarchical: true, lodLevels: 2, filenames: ['lod.json'],
      tree: { bound, level: 1, lods: { 1: range(1) }, children: Array.from({ length: 8 }, () =>
        ({ bound, level: 0, lods: { 0: range(1) } })) } }, base.href);
    const layer = makeLayer(0, 1);
    Object.assign(layer.dataset, parsed);
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const stream = new SplatStreaming([layer], 8, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const plan = () => stream.plan(camera, 512, 1, undefined);
    try {
      plan();
      await flush();
      stream.uploadStreamingPages(32, 32, () => {});
      stream.applyStreamingPlan(() => {});
      for (let i = 0; i < 5; i++) plan();
      expect(stream.telemetry().refineBlockedByBudget).toBe(1);
      camera.reset([0, 0, 0], 50_000);
      plan();
      camera.reset();
      plan();
      expect(stream.telemetry().refineBlockedByBudget).toBe(2);
    } finally { stream.dispose(); }
  });

  it('refines eight 16-subpage leaves with one static physical page in a 256-subpage arena', async () => {
    const layer = makeLayer(0, 1);
    Object.assign(layer.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 2, filenames: ['lod.json'],
      tree: { bound, level: 1, lods: { 1: range(1) }, children: Array.from({ length: 8 }, () =>
        ({ bound, level: 0, lods: { 0: range(16 * SUB_PAGE_ELEMENTS) } })) } }, base.href));
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const stream = new SplatStreaming([layer], 256, SUB_PAGES_PER_PAGE, 1, PAGE_ELEMENTS,
      { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const tick = async () => {
      stream.plan(camera, 512, 1, undefined);
      await flush();
      stream.uploadStreamingPages(Infinity, 32, () => {});
      const changed = stream.applyStreamingPlan(() => {});
      const epoch = stream.takeSortEpoch();
      if (epoch) stream.completeSort(epoch);
      return changed;
    };
    try {
      expect(await tick()).toBe(true);
      expect(stream.telemetry().activePages).toBe(2);
      expect(await tick()).toBe(true);
      expect(await tick()).toBe(false);
      expect(stream.telemetry()).toMatchObject({ activePages: 129, ancestorDescendantOverlaps: 0,
        refineBlockedByBudget: 0, streamingBudgetSplats: 224 * SUB_PAGE_ELEMENTS, streamingState: 'max-detail' });
      camera.reset([0, 0, 0], 50_000);
      expect(await tick()).toBe(true);
      expect(stream.telemetry().activePages).toBe(2);
    } finally { stream.dispose(); }
  });

  it('reuses stationary priorities and invalidates on cutover, failure, retry, visibility and resize', async () => {
    vi.useFakeTimers();
    const layers = [makeLayer(0, 1), makeLayer(1, 1)];
    const states = new Map(layers.map((layer) => [layer.layerSlot, state(layer, true)]));
    let reject: (error: Error) => void = () => {};
    const decode = vi.fn((request: FileRequest) => request.url.endsWith('/1.json')
      ? new Promise<ReturnType<typeof slicesFor>>((_, rejectRequest) => { reject = rejectRequest; })
      : Promise.resolve(slicesFor(request)));
    const stream = new SplatStreaming(layers, 16, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const depth = vi.spyOn(camera, 'forwardDepth');
    const plan = (height = 512) => stream.plan(camera, height, 1, states);
    const expectRefresh = (height = 512) => {
      depth.mockClear();
      plan(height);
      expect(depth).toHaveBeenCalled();
      depth.mockClear();
      plan(height);
      expect(depth).not.toHaveBeenCalled();
    };
    try {
      expectRefresh();
      await flush();
      stream.uploadStreamingPages(32, 32, () => {});
      expect(stream.applyStreamingPlan(() => {})).toBe(true);
      expectRefresh();
      reject(new Error('transient download error'));
      await flush();
      expectRefresh();
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
      expectRefresh();
      states.set(1, { ...states.get(1)!, visible: false });
      expectRefresh();
      expectRefresh(640);
      states.set(0, { ...states.get(0)!, transform: identityLayerTransform() });
      expectRefresh(640);
    } finally {
      stream.dispose();
      vi.useRealTimers();
    }
  });

  it.each([[12, 7, 'budget-capped'], [16, 9, 'max-detail']] as const)(
    'fills visible sub-threshold cuts in a %i-page arena and settles at %i pages (%s)', async (capacity, activePages, streamingState) => {
      const layers = Array.from({ length: 3 }, (_, slot) => {
        const layer = makeLayer(slot, 1);
        Object.assign(layer.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 2,
          filenames: [`coarse${slot}.json`, `fine${slot}.json`],
          tree: { bound, level: 1, lods: { 1: range(1) }, children: [
            { bound, level: 0, lods: { 0: range(3 * SUB_PAGE_ELEMENTS, 1) } },
          ] },
        }, base.href));
        return layer;
      });
      const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
      const stream = new SplatStreaming(layers, capacity, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
      const camera = new Camera64();
      camera.reset([0, 0, 0], 3000);
      const root = layers[0]!.dataset.roots[0]!;
      const sse = () => screenSpaceError(root.error, root.sphere, camera.position, camera.near, 512, camera.fovYRad);
      const tick = async () => {
        stream.plan(camera, 512, 1, undefined);
        await flush();
        stream.uploadStreamingPages(9 * SUB_PAGE_ELEMENTS * 32, 32, () => {});
        const changed = stream.applyStreamingPlan(() => {});
        const epoch = stream.takeSortEpoch();
        if (epoch) stream.completeSort(epoch);
        return changed;
      };
      try {
        expect(sse()).toBeGreaterThan(0.25);
        expect(sse()).toBeLessThan(1.2);
        expect(await tick()).toBe(true);
        expect(stream.elements).toBe(3);
        expect(await tick()).toBe(true);
        const { cutoversTotal } = stream.telemetry();
        for (let frame = 0; frame < 30; frame++) expect(await tick()).toBe(false);
        expect(stream.telemetry()).toMatchObject({ activePages, cutoversTotal, inFlightRequests: 0,
          streamingBudgetSplats: (capacity - 3) * SUB_PAGE_ELEMENTS, streamingState, ancestorDescendantOverlaps: 0 });
        camera.reset([0, 0, 0], 7000);
        expect(sse()).toBeGreaterThan(0.18);
        expect(sse()).toBeLessThan(0.25);
        for (let frame = 0; frame < 10; frame++) expect(await tick()).toBe(false);
        expect(stream.telemetry()).toMatchObject({ activePages, cutoversTotal });
      } finally { stream.dispose(); }
    },
  );

  it('settles a stationary frustum-edge cut and refines once a child enters view', async () => {
    const layer = makeLayer(0, 1);
    const away = (x: number) => ({ min: [x - 1, -1, -1], max: [x + 1, 1, 1] });
    const parsed = parseStreamedSog({ hierarchical: true, lodLevels: 3,
      filenames: ['coarse.json', 'left.json', 'right.json'],
      tree: { bound: { min: [-11, -1, -1], max: [11, 1, 1] }, level: 2, lods: { 2: range(1) },
        children: [{ bound: away(-10), level: 1, children: [
          { bound: away(-10), level: 0, lods: { 0: range(2, 1) } },
        ] }, { bound: away(10), level: 0, lods: { 0: range(3, 2) } }] },
    }, base.href);
    Object.assign(layer.dataset, parsed);
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const wake = vi.fn();
    const stream = new SplatStreaming([layer], 8, 0, 0, 0, { decode } as unknown as DecodePool, wake, () => {});
    const camera = new Camera64();
    const tick = async () => {
      stream.plan(camera, 512, 1, undefined);
      await flush();
      stream.uploadStreamingPages(256, 32, () => {});
      const changed = stream.applyStreamingPlan(() => {});
      const epoch = stream.takeSortEpoch();
      if (epoch) stream.completeSort(epoch);
      return changed;
    };
    try {
      expect(await tick()).toBe(true);
      wake.mockClear();
      for (let frame = 0; frame < 20; frame++) expect(await tick()).toBe(false);
      expect(stream.elements).toBe(1);
      expect(stream.telemetry().cutoversTotal).toBe(1);
      expect(decode).toHaveBeenCalledTimes(1);
      expect(wake).not.toHaveBeenCalled();

      camera.reset([-10, 0, 0]);
      expect(await tick()).toBe(true);
      for (let frame = 0; frame < 20; frame++) expect(await tick()).toBe(false);
      expect(stream.elements).toBe(2);
      expect(stream.telemetry()).toMatchObject({ cutoversTotal: 2, ancestorDescendantOverlaps: 0, pendingRetirePages: 0 });
      expect(decode.mock.calls.map(([{ url }]) => url)).toEqual(['coarse.json', 'left.json'].map((name) => new URL(name, base).href));

      camera.reset();
      expect(await tick()).toBe(true);
      expect(stream.elements).toBe(1);
      expect(await tick()).toBe(false);
      expect(decode).toHaveBeenCalledTimes(2);
    } finally { stream.dispose(); }
  });

  it.each(['failed', 'oversized'])('replaces an off-screen child when its wide parent is %s', async (reason) => {
    const layer = makeLayer(0, 1);
    const region = (x: number) => ({ min: [x - 1, -1, -1], max: [x + 1, 1, 1] });
    const coarseCount = reason === 'oversized' ? 8 * SUB_PAGE_ELEMENTS : 1;
    Object.assign(layer.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 2,
      filenames: ['coarse.json', 'left.json', 'right.json'],
      tree: { bound: { min: [-11, -1, -1], max: [11, 1, 1] }, level: 1, lods: { 1: range(coarseCount) },
        children: [{ bound: region(-10), level: 0, lods: { 0: range(2, 1) } },
          { bound: region(10), level: 0, lods: { 0: range(3, 2) } }] },
    }, base.href));
    const decode = vi.fn(async (request: FileRequest) => {
      if (request.url.endsWith('/coarse.json')) throw new Error('Coarse tile unavailable');
      return slicesFor(request);
    });
    const stream = new SplatStreaming([layer], 8, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const tick = async () => {
      stream.plan(camera, 512, 1, undefined);
      await flush();
      stream.uploadStreamingPages(256, 32, () => {});
      return stream.applyStreamingPlan(() => {});
    };
    vi.useFakeTimers();
    try {
      camera.reset([-10, 0, 0]);
      if (reason === 'failed') {
        expect(await tick()).toBe(false);
        await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
        expect(await tick()).toBe(false);
        await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 2);
        expect(await tick()).toBe(false);
      }
      expect(await tick()).toBe(true);
      expect(stream.elements).toBe(2);
      camera.reset([10, 0, 0]);
      expect(await tick()).toBe(true);
      expect(stream.elements).toBe(3);
      expect(stream.hasLayerContent(layer.id, { camera, aspect: 1 })).toBe(true);
      expect(decode.mock.calls.at(-1)?.[0].url).toBe(new URL('right.json', base).href);
      expect(await tick()).toBe(false);
      expect(stream.telemetry()).toMatchObject({ ancestorDescendantOverlaps: 0, inFlightRequests: 0 });
    } finally {
      stream.dispose();
      vi.useRealTimers();
    }
  });

  it('holds active detail in the guard band and keeps an affordable coarse root beyond it', async () => {
    const layer = makeLayer(0, 1);
    const small = { min: [-0.1, -0.1, -0.1], max: [0.1, 0.1, 0.1] };
    Object.assign(layer.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 2, filenames: ['coarse.json', 'fine.json'],
      tree: { bound: small, level: 1, lods: { 1: range(1) }, children: [
        { bound: small, level: 0, lods: { 0: range(2, 1) } },
      ] } }, base.href));
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const stream = new SplatStreaming([layer], 8, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const tick = async (visible = true) => {
      stream.plan(camera, 512, 1, new Map([[0, state(layer, visible)]]));
      await flush();
      stream.uploadStreamingPages(128, 32, () => {});
      const changed = stream.applyStreamingPlan(() => {});
      const epoch = stream.takeSortEpoch();
      if (epoch) stream.completeSort(epoch);
      return changed;
    };
    try {
      const sphere = layer.dataset.roots[0]!.sphere;
      camera.reset([4, 0, 0], 6);
      expect(sphereInFrustum(sphere, camera, 1)).toBe(false);
      expect(sphereInFrustum(sphere, camera, 1, 1.25)).toBe(true);
      expect(await tick()).toBe(false);
      expect(decode).not.toHaveBeenCalled();
      camera.reset([0, 0, 0], 6);
      expect(await tick()).toBe(true);
      expect(await tick()).toBe(true);
      expect(stream.elements).toBe(2);
      camera.reset([4, 0, 0], 6);
      expect(await tick()).toBe(false);
      expect(stream.elements).toBe(2);
      camera.reset([0, 0, 0], 6);
      expect(await tick()).toBe(false);
      expect(decode).toHaveBeenCalledTimes(2);
      camera.reset([12, 0, 0], 6);
      expect(await tick()).toBe(true);
      expect(stream.elements).toBe(1);
      expect(await tick()).toBe(false);
      expect(decode).toHaveBeenCalledTimes(2);
      expect(await tick(false)).toBe(true);
      expect(stream.elements).toBe(0);
      expect(stream.telemetry()).toMatchObject({ ancestorDescendantOverlaps: 0, streamingState: 'idle' });
    } finally { stream.dispose(); }
  });

  it('jumps five LOD levels in one operation and settles after two refinements', async () => {
    const layer = makeLayer(0, 1);
    const tree = (level: number): unknown => ({ bound, level, lods: { [level]: range(10 - level, level) },
      children: level ? [tree(level - 1)] : [] });
    Object.assign(layer.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 10,
      filenames: Array.from({ length: 10 }, (_, level) => `lod${level}.json`), tree: tree(9),
    }, base.href));
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const stream = new SplatStreaming([layer], 8, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const tick = async () => {
      stream.plan(camera, 512, 1, undefined);
      await flush();
      stream.uploadStreamingPages(512, 32, () => {});
      const changed = stream.applyStreamingPlan(() => {});
      const epoch = stream.takeSortEpoch();
      if (epoch) stream.completeSort(epoch);
      expect(stream.telemetry().ancestorDescendantOverlaps).toBe(0);
      return changed;
    };
    try {
      for (const count of [1, 6, 10]) {
        expect(await tick()).toBe(true);
        expect(stream.elements).toBe(count);
      }
      expect(decode.mock.calls.map(([request]) => request.url)).toEqual([9, 4, 0].map((i) => new URL(`lod${i}.json`, base).href));
      for (let i = 0; i < 20; i++) expect(await tick()).toBe(false);
      expect(stream.telemetry()).toMatchObject({ cutoversTotal: 3, streamingState: 'max-detail', inFlightRequests: 0 });
    } finally { stream.dispose(); }
  });

  it('frees pages across distant LOD steps for a closer refinement and holds the resulting cut', async () => {
    const count = 5 * SUB_PAGE_ELEMENTS + 1;
    const layers = [-5, 5].map((x, slot) => {
      const layer = makeLayer(slot, 1);
      const region = { min: [x - 1, -1, -1], max: [x + 1, 1, 1] };
      const fine = { bound: region, level: 0, lods: { 0: range(count, 1) } };
      const parsed = parseStreamedSog({ hierarchical: true, lodLevels: 3,
        filenames: [`coarse${slot}.json`, `fine${slot}.json`, `middle${slot}.json`],
        tree: { bound: region, level: 2, lods: { 2: range(1) }, children: slot === 0
          ? [{ bound: region, level: 1, lods: { 1: range(4 * SUB_PAGE_ELEMENTS, 2) }, children: [fine] }]
          : [fine] },
      }, base.href);
      Object.assign(layer.dataset, parsed);
      return layer;
    });
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const stream = new SplatStreaming(layers, 15, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const written = new Map<number, number>(), active = new Map<number, number>();
    let height = 512;
    const tick = async () => {
      stream.plan(camera, height, 4, undefined);
      await flush();
      stream.uploadStreamingPages(count * 32, 32, (page, _, __, ___, layer) => { written.set(page.logical, layer); });
      const changed = stream.applyStreamingPlan((page, selected) => {
        if (selected) active.set(page.logical, written.get(page.logical)!);
        else active.delete(page.logical);
      });
      const epoch = stream.takeSortEpoch();
      if (epoch) stream.completeSort(epoch);
      return changed;
    };
    try {
      camera.reset([-5, 0, 0], 6);
      const middle = layers[0]!.dataset.roots[0]!.children[0]!;
      const middleError = middle.error;
      middle.error = 0;
      await tick();
      await tick();
      middle.error = middleError;
      await tick();
      expect([...active.values()].filter((slot) => slot === 0)).toHaveLength(6);
      expect(await tick()).toBe(false);

      camera.reset([5, 0, 0], 6);
      const closer = layers[1]!.dataset.roots[0]!;
      const highError = closer.error;
      closer.error *= 0.001;
      for (let frame = 0; frame < 10; frame++) expect(await tick()).toBe(false);
      expect([...active.values()].filter((slot) => slot === 0)).toHaveLength(6);
      closer.error = highError;
      height++;
      expect(await tick()).toBe(true);
      expect(await tick()).toBe(true);
      expect([...active.values()].filter((slot) => slot === 1)).toHaveLength(6);
      expect(stream.elements).toBe(count + 1);
      for (let frame = 0; frame < 20; frame++) expect(await tick()).toBe(false);
      expect(stream.telemetry()).toMatchObject({ cutoversTotal: 6, ancestorDescendantOverlaps: 0, pendingRetirePages: 0 });
    } finally { stream.dispose(); }
  });

  it('falls back to an uploadable inner donor when the outermost donor cannot stage its pages', async () => {
    const donor = makeLayer(0, 1), pressured = makeLayer(1, 1), filler = makeLayer(2, 4 * SUB_PAGE_ELEMENTS);
    const region = (x: number) => ({ min: [x - 1, -1, -1], max: [x + 1, 1, 1] });
    const away = region(-5), focus = region(5);
    Object.assign(donor.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 4,
      filenames: ['outer.json', 'inner.json', 'bridge.json', 'detail.json'],
      tree: { bound: away, level: 3, lods: { 3: range(7 * SUB_PAGE_ELEMENTS) }, children: [
        { bound: away, level: 2, lods: { 2: range(2 * SUB_PAGE_ELEMENTS, 1) }, children: [
          { bound: away, level: 1, lods: { 1: range(12 * SUB_PAGE_ELEMENTS, 2) }, children: [
            { bound: away, level: 0, lods: { 0: range(11 * SUB_PAGE_ELEMENTS, 3) } },
          ] },
        ] },
      ] },
    }, base.href));
    Object.assign(pressured.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 2,
      filenames: ['focus.json', 'focus-fine.json'],
      tree: { bound: focus, level: 1, lods: { 1: range(1) }, children: [
        { bound: focus, level: 0, lods: { 0: range(4 * SUB_PAGE_ELEMENTS, 1) } },
      ] },
    }, base.href));
    const wanted = pressured.dataset.roots[0]!;
    const highError = wanted.error;
    wanted.error = 0;
    const states = new Map([[0, state(donor, true)], [1, state(pressured, false)], [2, state(filler, false)]]);
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const stream = new SplatStreaming([donor, pressured, filler], 20, 0, 0, 0,
      { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const tick = async (height = 512) => {
      stream.plan(camera, height, 4, states);
      await flush();
      stream.uploadStreamingPages(Infinity, 32, () => {});
      const changed = stream.applyStreamingPlan(() => {});
      const epoch = stream.takeSortEpoch();
      if (epoch) stream.completeSort(epoch);
      return changed;
    };
    const requests = () => decode.mock.calls.map(([request]) => new URL(request.url).pathname);
    try {
      camera.reset([-5, 0, 0], 6);
      expect(await tick()).toBe(true);
      expect(await tick()).toBe(true);
      expect(requests()).toEqual(['/outer.json', '/detail.json']);
      states.set(1, { ...states.get(1)!, visible: true });
      states.set(2, { ...states.get(2)!, visible: true });
      camera.reset([5, 0, 0], 6);
      await tick();
      await tick();
      expect(stream.telemetry().activePages).toBe(16);
      expect(stream.allocator.free).toBe(4);
      wanted.error = highError;
      expect(await tick(513)).toBe(true);
      expect(requests().at(-1)).toBe('/inner.json');
      expect(await tick(513)).toBe(true);
      expect(requests().at(-1)).toBe('/focus-fine.json');
      expect(requests().filter((url) => url === '/outer.json')).toHaveLength(1);
      expect(stream.telemetry().ancestorDescendantOverlaps).toBe(0);
    } finally { stream.dispose(); }
  });

  it('keeps the cut stable when all eligible donors cannot cover the deficit', async () => {
    const makeBranch = (slot: number, x: number, parentPages: number, childPages: number) => {
      const layer = makeLayer(slot, 1);
      const region = { min: [x - 1, -1, -1], max: [x + 1, 1, 1] };
      Object.assign(layer.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 2,
        filenames: [`parent${slot}.json`, `fine${slot}.json`],
        tree: { bound: region, level: 1, lods: { 1: range(parentPages * SUB_PAGE_ELEMENTS) }, children: [
          { bound: region, level: 0, lods: { 0: range(childPages * SUB_PAGE_ELEMENTS, 1) } },
        ] },
      }, base.href));
      return layer;
    };
    const donor = makeBranch(0, -5, 2, 3);
    const focus = makeBranch(1, 5, 1, 5);
    const filler = makeLayer(2, 7 * SUB_PAGE_ELEMENTS);
    const layers = [donor, focus, filler];
    const states = new Map(layers.map((layer) => [layer.layerSlot, state(layer, layer === donor)]));
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const stream = new SplatStreaming(layers, 16, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const wanted = focus.dataset.roots[0]!;
    const targetError = wanted.error;
    wanted.error = 0;
    const tick = async (height = 512) => {
      stream.plan(camera, height, 4, states);
      await flush();
      stream.uploadStreamingPages(Infinity, 32, () => {});
      const changed = stream.applyStreamingPlan(() => {});
      const epoch = stream.takeSortEpoch();
      if (epoch) stream.completeSort(epoch);
      return changed;
    };
    const requests = () => decode.mock.calls.map(([request]) => new URL(request.url).pathname);
    try {
      camera.reset([-5, 0, 0], 6);
      expect(await tick()).toBe(true);
      expect(await tick()).toBe(true);
      expect(requests()).toEqual(['/parent0.json', '/fine0.json']);
      for (const layer of [focus, filler]) states.set(layer.layerSlot, { ...states.get(layer.layerSlot)!, visible: true });
      camera.reset([5, 0, 0], 6);
      expect(await tick()).toBe(true);
      expect(stream.telemetry().activePages).toBe(11);
      const { cutoversTotal } = stream.telemetry();
      const initialRequests = requests();
      wanted.error = targetError;
      // The focused cut needs four more pages, but the only donor saves one.
      for (let i = 0; i < 30; i++) expect(await tick(513)).toBe(false);
      expect(stream.telemetry()).toMatchObject({ cutoversTotal, activePages: 11, refineBlockedByBudget: 1 });
      expect(requests()).toEqual(initialRequests);
    } finally { stream.dispose(); }
  });

  it('makes room in a full skybox cut for a focused leaf through oversized ancestors', async () => {
    type Node = { bound: { min: number[]; max: number[] }; level: number; lods: Record<number, ReturnType<typeof range>>;
      children: Node[] };
    const filenames: string[] = [];
    const node = (x: number, radius: number, level: number, pages: number, children: Node[] = []): Node => {
      const half = radius / Math.sqrt(3);
      const file = filenames.length;
      filenames.push(file + '.json');
      return { bound: { min: [x - half, -half, -half], max: [x + half, half, half] },
        level, lods: { [level]: range(pages * SUB_PAGE_ELEMENTS, file) }, children };
    };
    const sky = Array.from({ length: 7 }, (_, i) => node(12 + i, 250, 4, 1, [node(12 + i, 250, 0, 3)]));
    const leaf = node(0, 2, 0, 8);
    const focus = node(50, 190, 4, 2, [node(46, 95, 3, 6, [node(24, 47, 2, 6, [node(2, 8, 1, 7, [leaf])])])]);
    const tree = node(0, 320, 5, 1, [...sky, focus]);
    const layer = makeLayer(0, 1);
    Object.assign(layer.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 6, filenames, tree }, base.href));
    const fileOf = (entry: Node) => entry.lods[entry.level]!.file;
    const skyCoarseFiles = new Set(sky.map(fileOf));
    const delayedDonors: (() => void)[] = [];
    let delayDonors = false, firstDonor: number | undefined;
    const decode = vi.fn(async (request: FileRequest) => {
      const file = Number(new URL(request.url).pathname.slice(1, -5));
      if (delayDonors && skyCoarseFiles.has(file) && file !== (firstDonor ??= file)) {
        await new Promise<void>((resolve) => delayedDonors.push(resolve));
      }
      const data = slicesFor(request);
      for (const slice of data.slices) slice.a[0] = file;
      return data;
    });
    const stream = new SplatStreaming([layer], 33, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const written = new Map<number, number>(), active = new Map<number, number>();
    const activePagesFor = (entry: Node) => [...active.values()].filter((file) => file === fileOf(entry)).length;
    const tick = async () => {
      stream.plan(camera, 512, 1, undefined);
      await flush();
      stream.uploadStreamingPages(Infinity, 32, (page, data) => { written.set(page.logical, data.a[0]!); });
      const changed = stream.applyStreamingPlan((page, selected) => {
        if (selected) active.set(page.logical, written.get(page.logical)!);
        else active.delete(page.logical);
      });
      const epoch = stream.takeSortEpoch();
      if (epoch) stream.completeSort(epoch);
      return changed;
    };
    try {
      camera.reset([-240, 0, 0], 6);
      for (let frame = 0; frame < 16; frame++) await tick();
      expect(sky.map((entry) => activePagesFor(entry.children[0]!))).toEqual(Array(7).fill(3));
      expect(activePagesFor(focus)).toBe(0);
      expect(stream.telemetry().streamingBudgetSplats).toBe(24 * SUB_PAGE_ELEMENTS);

      camera.reset([0, 0, 0], 4);
      const parsedFocus = layer.dataset.roots[0]!.children[7]!;
      const donor = layer.dataset.roots[0]!.children[0]!;
      const priority = (entry: typeof donor) => refinementPriority(
        screenSpaceError(entry.error, entry.sphere, camera.position, camera.near, 512, camera.fovYRad), entry.sphere, camera,
      );
      expect(Math.max(priority(parsedFocus), priority(parsedFocus.children[0]!))).toBeLessThan(priority(donor));
      // The first donor alone cannot fund the focused cut. Keep its pages free
      // while the second donor is still decoding.
      delayDonors = true;
      for (let frame = 0; frame < 16 && !delayedDonors.length; frame++) await tick();
      expect(delayedDonors.length).toBeGreaterThan(0);
      for (let frame = 0; frame < 5; frame++) {
        expect([...active.values()]).toContain(firstDonor);
        await tick();
      }
      delayDonors = false;
      for (const finish of delayedDonors) finish();
      for (let frame = 0; frame < 24; frame++) await tick();
      expect(activePagesFor(leaf)).toBe(8);
      expect(sky.some((entry) => activePagesFor(entry) === 1)).toBe(true);
      const { cutoversTotal } = stream.telemetry();
      for (let frame = 0; frame < 30; frame++) expect(await tick()).toBe(false);
      expect(activePagesFor(leaf)).toBe(8);
      expect(stream.telemetry()).toMatchObject({ cutoversTotal, ancestorDescendantOverlaps: 0, pendingRetirePages: 0 });
    } finally {
      stream.dispose();
      for (const finish of delayedDonors) finish();
    }
  });

  it('keeps the focus priority continuous across the camera plane', () => {
    const camera = new Camera64();
    camera.reset([0, 0, 0], 4);
    const samples = [-1e-4, 0, 1e-4].map((z) =>
      refinementPriority(8, { center: [20, 0, camera.position[2]! + z], radius: 50 }, camera));
    expect(samples[1]).toBeGreaterThan(0);
    expect(samples[1]).toBeLessThan(0.005);
    expect(Math.abs(samples[0]! - samples[1]!)).toBeLessThan(samples[1]! * 1e-5);
    expect(Math.abs(samples[2]! - samples[1]!)).toBeLessThan(samples[1]! * 1e-5);
  });

  it.each([false, true])('prunes inactive low-error descendants only when the coarse coverage fits (%s)', (oversized) => {
    const layer = makeLayer(0, 1);
    const count = oversized ? 9 * SUB_PAGE_ELEMENTS : 1;
    Object.assign(layer.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 3,
      filenames: ['coarse.json', 'middle.json', 'fine.json'],
      tree: { bound, level: 2, lods: { 2: range(count) }, children: [
        { bound, level: 1, lods: { 1: range(1, 1) }, children: [{ bound, level: 0, lods: { 0: range(1, 2) } }] },
      ] },
    }, base.href));
    const root = layer.dataset.roots[0]!;
    root.error = root.children[0]!.error = 0;
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const stream = new SplatStreaming([layer], 8, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const visited = vi.spyOn(camera, 'forwardDepth');
    try {
      stream.plan(camera, 512, 1, undefined);
      expect(visited).toHaveBeenCalledTimes(oversized ? 2 : 1);
      expect(decode.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual(
        [oversized ? '/middle.json' : '/coarse.json'],
      );
    } finally { stream.dispose(); }
  });

  it('keeps a stationary parent cut when refining its child would exceed the budget', async () => {
    const childBound = (x: number) => ({ min: [x - 1, -1, -1], max: [x + 1, 1, 1] });
    const layer = makeLayer(0, 1);
    Object.assign(layer.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 3,
      filenames: ['parent.json', 'child.json', 'sibling.json', 'fine.json'],
      tree: { bound: { min: [-20, -1, -1], max: [20, 1, 1] }, level: 2, lods: { 2: range(1) }, children: [
        { bound: childBound(18), level: 1, lods: { 1: range(1, 1) }, children: [
          { bound: childBound(18), level: 0, lods: { 0: range(4 * SUB_PAGE_ELEMENTS, 3) } },
        ] },
        { bound: childBound(15), level: 1, lods: { 1: range(2, 2) } },
      ] },
    }, base.href));
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const stream = new SplatStreaming([layer], 8, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    camera.reset([18, 0, 0], 6);
    const tick = async () => {
      stream.plan(camera, 512, 1, undefined);
      await flush();
      stream.uploadStreamingPages(4 * SUB_PAGE_ELEMENTS * 32, 32, () => {});
      const changed = stream.applyStreamingPlan(() => {});
      const epoch = stream.takeSortEpoch();
      if (epoch) stream.completeSort(epoch);
      return changed;
    };
    try {
      expect(await tick()).toBe(true);
      expect(await tick()).toBe(true);
      expect(stream.elements).toBe(3);
      const decodes = decode.mock.calls.length;
      for (let frame = 0; frame < 40; frame++) await tick();
      expect(stream.telemetry()).toMatchObject({ cutoversTotal: 2, refineBlockedByBudget: 1,
        ancestorDescendantOverlaps: 0, pendingRetirePages: 0 });
      expect(decode).toHaveBeenCalledTimes(decodes);
      expect(decodes).toBe(3);
      expect(stream.elements).toBe(3);
    } finally { stream.dispose(); }
  });

  it('rebalances a full budget to fill a newly visible branch and stays settled', async () => {
    const detail = makeLayer(0, 1);
    const missing = makeLayer(1, SUB_PAGE_ELEMENTS + 1);
    const near = { min: [17, -1, -1], max: [19, 1, 1] };
    const distant = { min: [14, -1, -1], max: [16, 1, 1] };
    Object.assign(detail.dataset, parseStreamedSog({ hierarchical: true, lodLevels: 2,
      filenames: ['coarse.json', 'fine.json'], tree: { bound: distant, level: 1, lods: { 1: range(1) }, children: [
        { bound: distant, level: 0, lods: { 0: range(4 * SUB_PAGE_ELEMENTS, 1) } },
      ] },
    }, base.href));
    Object.assign(missing.dataset, parseStreamedSog({ lodLevels: 1, filenames: ['missing.json'],
      tree: { bound: near, lods: { 0: range(SUB_PAGE_ELEMENTS + 1) } },
    }, base.href));
    const decode = vi.fn(async (request: FileRequest) => slicesFor(request));
    const stream = new SplatStreaming([detail, missing], 8, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    camera.reset([18, 0, 0], 6);
    const tick = async (visible: boolean) => {
      stream.plan(camera, 512, 1, new Map([[1, state(missing, visible)]]));
      await flush();
      stream.uploadStreamingPages(4 * SUB_PAGE_ELEMENTS * 32, 32, () => {});
      const changed = stream.applyStreamingPlan(() => {});
      const epoch = stream.takeSortEpoch();
      if (epoch) stream.completeSort(epoch);
      return changed;
    };
    try {
      expect(await tick(false)).toBe(true);
      expect(await tick(false)).toBe(true);
      expect(stream.elements).toBe(4 * SUB_PAGE_ELEMENTS);
      expect(stream.hasLayerContent(missing.id)).toBe(false);
      await tick(true);
      expect(stream.hasLayerContent(detail.id, { camera, aspect: 1 })).toBe(true);
      await tick(true);
      expect(stream.hasLayerContent(missing.id)).toBe(true);
      expect(stream.hasLayerContent(detail.id, { camera, aspect: 1 })).toBe(true);
      expect(stream.elements).toBe(SUB_PAGE_ELEMENTS + 2);
      for (let frame = 0; frame < 20; frame++) expect(await tick(true)).toBe(false);
      expect(stream.telemetry()).toMatchObject({ cutoversTotal: 4, ancestorDescendantOverlaps: 0, pendingRetirePages: 0 });
      expect(decode).toHaveBeenCalledTimes(3);
    } finally { stream.dispose(); }
  });

  it('shares a file fetch across demands and copies independent transfer ranges', async () => {
    const first = new AbortController(), second = new AbortController();
    const data = allocate(3, 0, 'example', false);
    const floats = new Float32Array(data.a.buffer);
    for (let i = 0; i < 3; i++) addPosition(data, floats, [i, 0, 0], i);
    let resolve!: (dataset: typeof data) => void;
    let fetchSignal: AbortSignal | undefined;
    const load = vi.fn((_url: string, signal: AbortSignal) => {
      fetchSignal = signal;
      return new Promise<typeof data>((done) => { resolve = done; });
    });
    const cache = new SogFileCache(load);
    const canceled = cache.slices('example', [{ offset: 0, count: 1 }], first.signal);
    const stillNeeded = cache.slices('example', [{ offset: 1, count: 2 }], second.signal);
    first.abort(new Error('removed node'));
    await expect(canceled).rejects.toThrow('removed node');
    expect(fetchSignal?.aborted).toBe(false);
    resolve(finish(data));
    const [slice] = await stillNeeded;
    expect(slice!.a[3]).toBe(1);
    structuredClone(slice, { transfer: [slice!.a.buffer, slice!.b.buffer] });
    const [fresh] = await cache.slices('example', [{ offset: 2, count: 1 }], second.signal);
    expect(fresh!.a[3]).toBe(2);
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.residentBytes).toBe(96);
  });

  it('keeps only the most recently demanded files within the 64 MiB limit', async () => {
    const count = 1_048_576;
    const load = vi.fn(async (name: string) => {
      const data = allocate(count, 0, name, false);
      addPosition(data, new Float32Array(data.a.buffer), [0, 0, 0], 0);
      return finish(data);
    });
    const cache = new SogFileCache(load);
    const read = (url: string) => cache.slices(url, [{ offset: 0, count: 1 }], new AbortController().signal);
    await read('first');
    await read('second');
    await read('first');
    await read('third');
    expect(cache.residentBytes).toBe(64 * 1024 * 1024);
    await read('first');
    await read('second');
    expect(load.mock.calls.map(([url]) => url)).toEqual(['first', 'second', 'third', 'second']);
  });
});
