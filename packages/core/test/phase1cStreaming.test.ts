import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import type { LayerState } from '../src/api/types';
import { RETRY_DELAY_MS } from '../src/budget/globalBudgetManager';
import { Camera64 } from '../src/camera/camera64';
import { PAGE_ELEMENTS } from '../src/gpu/arenaAllocator';
import type { StreamedSplatLayer } from '../src/scene/layerManager';
import { identityLayerTransform } from '../src/scene/layerTransform';
import { allocate, addPosition, finish } from '../src/splat/loaders';
import { SogFileCache, type SogSlice } from '../src/splat/sogFileCache';
import { SplatStreaming } from '../src/splat/splatStreaming';
import { parseStreamedSog } from '../src/splat/streamedSog';
import { fixedSplatCount, SUB_PAGES_PER_PAGE, SUB_PAGE_ELEMENTS, SubPageAllocator } from '../src/splat/subPageAllocator';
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
  it('reserves physical page subslots and returns a logical/physical pair only after the excluding sort', () => {
    expect(PAGE_ELEMENTS).toBe(65_536);
    expect([512, 1024].map((mb) => Math.ceil(fixedSplatCount(mb) / PAGE_ELEMENTS) * SUB_PAGES_PER_PAGE)).toEqual([128, 312]);
    const pages = new SubPageAllocator(16, 8, 2);
    const slots = Array.from({ length: 8 }, () => pages.allocate()!);
    expect(slots.map(({ base }) => base)).toEqual([8, 9, 10, 11, 12, 13, 14, 15].map((slot) => slot * SUB_PAGE_ELEMENTS));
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
    const parsed = parseStreamedSog({ version: 1, hierarchical: true, lodLevels: 2,
      filenames: ['parent.json', 'left.json', 'right.json', 'back.json'],
      tree: { bound, level: 1, lods: { 1: { file: 0, count: 4 } }, children: [1, 2, 3].map((file) =>
        ({ bound, level: 0, lods: { 0: { file, count: 8192 } } })) } }, base.href);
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
    await complete('parent.json', 0, 4);
    expect(stream.uploadStreamingPages(128, 32, write)).toBe(128);
    expect(stream.applyStreamingPlan(select)).toBe(true);
    expect([...current.values()]).toEqual([0]);
    plan();
    await complete('left.json', 1, 8192);
    await complete('right.json', 2, 8192);
    await complete('back.json', 3, 8192);
    const pageBytes = SUB_PAGE_ELEMENTS * 32;
    expect(stream.uploadStreamingPages(pageBytes, 32, write)).toBe(pageBytes);
    expect(stream.applyStreamingPlan(select)).toBe(false);
    expect([...current.values()]).toEqual([0]);
    plan();
    expect(stream.uploadStreamingPages(pageBytes * 2, 32, write)).toBe(pageBytes * 2);
    expect(stream.applyStreamingPlan(select)).toBe(true);
    expect([...current.values()]).toEqual([1, 2, 3]);
    expect(stream.telemetry().pendingRetirePages).toBe(1);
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

  it('admits up to four disjoint groups, keeps in-flight requests during motion, and cuts over ready groups independently', async () => {
    const layers = Array.from({ length: 6 }, (_, i) => makeLayer(i, 1));
    const pending = new Map<string, { resolve(): void; signal: AbortSignal }>();
    const decode = vi.fn((request: FileRequest, signal: AbortSignal) => new Promise((resolve) => {
      pending.set(request.url, { resolve: () => resolve(slicesFor(request)), signal });
    }));
    const stream = new SplatStreaming(layers, 8, 0, 0, 0, { decode } as unknown as DecodePool, () => {}, () => {});
    const camera = new Camera64();
    const plan = () => stream.plan(camera, 512, 1, undefined);
    try {
      plan();
      expect(pending.size).toBe(4);
      camera.reset([0.25, 0, 0], 6);
      plan();
      expect(decode).toHaveBeenCalledTimes(4);
      expect([...pending.values()].every(({ signal }) => !signal.aborted)).toBe(true);
      pending.get(new URL('2.json', base).href)!.resolve();
      await flush();
      expect(stream.uploadStreamingPages(32, 32, () => {})).toBe(32);
      expect(stream.applyStreamingPlan(() => {})).toBe(true);
      expect(stream.elements).toBe(1);
      expect(stream.telemetry().ancestorDescendantOverlaps).toBe(0);
      plan();
      expect(decode).toHaveBeenCalledTimes(5);
      expect([...pending.values()].every(({ signal }) => !signal.aborted)).toBe(true);
    } finally { stream.dispose(); }
  });

  it('retries transient failures with backoff and reports each exhausted branch once', async () => {
    vi.useFakeTimers();
    const attempts = new Map<string, number>();
    const failure = new Error('temporary decode failure');
    const decode = vi.fn(async (request: FileRequest) => {
      const attempt = (attempts.get(request.url) ?? 0) + 1;
      attempts.set(request.url, attempt);
      if (request.url.endsWith('/1.json') || attempt === 1) throw failure;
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
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 10);
      plan();
      expect(decode).toHaveBeenCalledTimes(5);
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      stream.dispose();
      vi.useRealTimers();
    }
  });

  it('counts a budget-blocked refinement once until the camera leaves and requests it again', async () => {
    const parsed = parseStreamedSog({ hierarchical: true, lodLevels: 2, filenames: ['lod.json'],
      tree: { bound, level: 1, lods: { 1: range(1) }, children: Array.from({ length: 5 }, () =>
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
      camera.reset([0, 0, 0], 5000);
      plan();
      camera.reset();
      plan();
      expect(stream.telemetry().refineBlockedByBudget).toBe(2);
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
