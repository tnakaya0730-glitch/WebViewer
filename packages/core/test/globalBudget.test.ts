import { describe, expect, it, vi } from 'vitest';
import { GlobalBudgetManager, planVramAllocation, UPLOAD_BYTES_PER_FRAME, vramBudgetUsage,
  type StreamKind } from '../src/budget/globalBudgetManager';
import { Camera64 } from '../src/camera/camera64';
import { initialSettings } from '../src/api/settings';
import { Renderer } from '../src/gpu/renderer';
import { PAGE_ELEMENTS } from '../src/gpu/arenaAllocator';
import { SplatLayoutConstants } from '../src/contracts/splat';
import { FEATURE_BYTES, FeatureState, INITIAL_FEATURE_BUFFER_BYTES } from '../src/mesh/featureState';
import type { GpuResourceTracker } from '../src/gpu/resourceTracker';
import type { SplatRenderLayer } from '../src/scene/layerManager';
import { fixedSplatCount, streamingSplatAllocationBytes, streamingSplatPageCapacity } from '../src/splat/subPageAllocator';
import { screenSpaceError, type LodNode } from '../src/scene/streamingGeometry';

function node(id: string, lodLevel: number, error: number, children: LodNode<string>[] = []): LodNode<string> {
  return { id, lodLevel, error, bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
    sphere: { center: [0, 0, 0], radius: 1 }, content: id, children };
}
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const camera = new Camera64();
const view = (now = 0, threshold = 1) => ({ camera, width: 600, height: 400, now, pointThreshold: threshold, tileThreshold: threshold });

const mib = 1024 ** 2;
const limits = { maxStorageBufferBindingSize: 256 * mib, maxBufferSize: 512 * mib };
const integrated = { width: 3840, height: 2160, fixedBytes: 2 * mib, targetBytesPerPixel: 12, staticSplatChunks: 4,
  geometry: true, streamingSplats: true, limits };

describe('aggregate streaming VRAM planning', () => {
  it.each([256, 512, 2048])('fits both subsystems, fixed work and full canvas targets in %i MiB', (budgetMb) => {
    const plan = planVramAllocation({ ...integrated, budgetMb });
    const { aggregate, splatPages, geometryBudgetMb } = plan;
    expect(Number.isInteger(geometryBudgetMb)).toBe(true);
    expect(geometryBudgetMb).toBeGreaterThan(0);
    expect(geometryBudgetMb).toBeLessThanOrEqual(budgetMb);
    expect(splatPages).toBeGreaterThan(0);
    const full = streamingSplatPageCapacity(fixedSplatCount(budgetMb), limits);
    expect(splatPages).toBeLessThanOrEqual(full);
    const fixed = integrated.fixedBytes + integrated.width * integrated.height * integrated.targetBytesPerPixel;
    expect(aggregate!.bytes).toBe(fixed + aggregate!.geometryBytes + streamingSplatAllocationBytes(splatPages, 4));
    expect(aggregate!.bytes).toBeLessThanOrEqual(budgetMb * mib);
    if (splatPages < full) expect(fixed + aggregate!.geometryBytes + streamingSplatAllocationBytes(splatPages + 1, 4))
      .toBeGreaterThan(budgetMb * mib);
  });

  it('preserves the legacy allocations for either streaming subsystem alone', () => {
    expect(planVramAllocation({ ...integrated, budgetMb: 256, streamingSplats: false }))
      .toEqual({ geometryBudgetMb: 256, splatPages: 0 });
    for (const budgetMb of [256, 512, 2048]) {
      expect(planVramAllocation({ ...integrated, budgetMb, geometry: false })).toEqual({
        geometryBudgetMb: budgetMb, splatPages: streamingSplatPageCapacity(fixedSplatCount(budgetMb), limits),
      });
    }
  });

  it('rejects a canvas and minimum arena configuration that cannot fit', () => {
    expect(() => planVramAllocation({ ...integrated, width: 8192, height: 8192, budgetMb: 256 }))
      .toThrow(expect.objectContaining({ code: 'too_large' }));
  });

  it('reports tracked render targets once as part of physical allocation', () => {
    const canvasTargets = integrated.width * integrated.height * integrated.targetBytesPerPixel;
    const tracked = 125 * mib + canvasTargets;
    expect(vramBudgetUsage(tracked, 256)).toEqual({ physicalBytes: tracked, vramBudgetBytes: 256 * mib });
  });

  it('keeps live arenas when resizing across a splat page threshold in either direction', async () => {
    const small = { width: 1920, height: 1080 }, large = { width: 2560, height: 1440 };
    const settings = initialSettings({ scene: 'integrated', vramBudgetMb: 256 });
    const input = { ...integrated, budgetMb: settings.vramBudgetMb, staticSplatChunks: 0 };
    const plan = planVramAllocation({ ...input, ...small });
    expect(planVramAllocation({ ...input, ...large }).splatPages).toBeLessThan(plan.splatPages);
    const geometryBytes = plan.aggregate!.geometryBytes;
    const splatBytes = streamingSplatAllocationBytes(plan.splatPages, 0) -
      plan.splatPages * PAGE_ELEMENTS * SplatLayoutConstants.streamCSh3StrideBytes;
    expect(input.fixedBytes + geometryBytes + splatBytes + large.width * large.height * input.targetBytesPerPixel)
      .toBeLessThan(input.budgetMb * mib);
    let size = small;
    const renderer = new Renderer({ limits } as GPUDevice, 'rgba8unorm', null, false, () => {});
    vi.spyOn(renderer.tracker, 'localBytes', 'get').mockImplementation(() =>
      input.fixedBytes + size.width * size.height * input.targetBytesPerPixel);
    const streaming = { budgetMb: plan.geometryBudgetMb, featureBudgetBytes: plan.aggregate!.featureBytes,
      allocationBytes: geometryBytes, dispose: vi.fn() };
    const splats = { arenaBudgetMb: input.budgetMb, streamingMode: true, plannedStreamingPages: plan.splatPages,
      prepareStatic: vi.fn(), dispose: vi.fn() };
    Object.assign(renderer, { targets: small, streaming, splats, ownedSplat: { tracker: { bytes: splatBytes }, sort: null } });
    renderer['ensureTargets'] = vi.fn(async (width, height) => {
      size = { width, height };
      Object.assign(renderer, { targets: size });
      return true;
    });
    const canvas = { ...small, getContext: () => null };
    const loaded = [{ dataset: { kind: 'streamed-sog' } }] as SplatRenderLayer[];
    await renderer.prepare(small.width, small.height, settings, canvas, loaded, []);
    const allocated = renderer['activeVramPlan']!.value;
    await renderer.prepare(large.width, large.height, settings, canvas, loaded, []);
    expect(renderer['activeVramPlan']?.value).toBe(allocated);
    await renderer.prepare(small.width, small.height, settings, canvas, loaded, []);
    expect(renderer['activeVramPlan']?.value).toBe(allocated);
    expect(renderer['streaming']).toBe(streaming);
    expect(renderer['splats']).toBe(splats);
    expect(streaming.dispose).not.toHaveBeenCalled();
    expect(splats.dispose).not.toHaveBeenCalled();
    expect(renderer.arenaReallocationCount).toBe(0);
  });

  it('reports the mixed VRAM feature limit separately from the device limit', async () => {
    vi.stubGlobal('GPUBufferUsage', { STORAGE: 1, COPY_DST: 2 });
    try {
      const device = { limits } as GPUDevice;
      const allocate = vi.fn(async () => ({} as GPUBuffer));
      const tracker = { createBuffer: allocate } as unknown as GpuResourceTracker;
      const mixed = await FeatureState.create(device, tracker, () => {}, INITIAL_FEATURE_BUFFER_BYTES);
      await expect(mixed.reserve(INITIAL_FEATURE_BUFFER_BYTES / FEATURE_BYTES + 1)).rejects.toMatchObject({
        code: 'too_large', message: expect.stringContaining('VRAM budget'),
      });
      const ordinary = await FeatureState.create(device, tracker, () => {});
      await expect(ordinary.reserve(limits.maxStorageBufferBindingSize / FEATURE_BYTES + 1))
        .rejects.toThrow('FeatureState exceeds the storage buffer limit.');
      expect(allocate).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

function setup(root: LodNode<string>, kind: StreamKind, capacity = 12, bytes = 4,
  preferEviction?: (kind: StreamKind, id: string) => boolean) {
  const reserved = new Set<string>();
  const released: string[] = [];
  const load = vi.fn(async (node: LodNode<string>) => node.id);
  const write = vi.fn();
  const ready = vi.fn();
  const manager = new GlobalBudgetManager({
    load, occupancy: (arena) => arena === kind ? reserved.size / capacity : 0,
    canLoad: () => true, pointCount: () => 1, ready, preferEviction,
    error(error, detail) { throw new Error(error.id + ': ' + detail); },
    reserve: (node) => {
      if (reserved.size >= capacity) return null;
      reserved.add(node.id);
      return { bytes, value: node.id, write: (offset, length) => write(node.id, offset, length),
        release: () => { reserved.delete(node.id); released.push(node.id); } };
    },
  });
  manager.setRoots([{ node: root, kind }]);
  const frame = (now = 0, threshold = 1, budget = 100) =>
    manager.update(view(now, threshold), budget).map(({ value }) => value);
  return { manager, reserved, released, load, write, ready, frame };
}

describe('Global Budget Manager', () => {
  it('keeps ADD ancestry available and within the point limit', async () => {
    const root = node('root', 0, 2, [node('branch', 1, 1, [node('leaf', 2, 0)])]);
    const { frame } = setup(root, 'point');
    expect(frame()).toEqual([]);
    await tick();
    expect(frame()).toEqual(['root']);
    await tick();
    expect(frame()).toEqual(['root', 'branch']);
    await tick();
    expect(frame()).toEqual(['root', 'branch', 'leaf']);
    expect(frame(0, 1, 2)).toEqual(['root', 'branch']);
  });

  it('takes the highest-SSE ADD branch within the point budget and stops descendant demand', async () => {
    const left = node('left', 1, 2, [node('left-leaf', 2, 1)]);
    const right = node('right', 1, 8, [node('right-leaf', 2, 5, [node('right-detail', 3, 4)])]);
    const { frame, load } = setup(node('root', 0, 10, [left, right]), 'point');
    for (let i = 0; i < 4; i++) {
      frame(0, 1, 3);
      await tick();
    }
    expect(frame(0, 1, 3)).toEqual(['root', 'right', 'right-leaf']);
    expect(load.mock.calls.map(([node]) => node.id)).toEqual(['root', 'right', 'left', 'right-leaf']);
  });

  it('prefetches only external point children near refinement with no remaining points', async () => {
    const stub: LodNode<string> = { ...node('page', 1, 0), content: null, externalState: 'unexpanded' };
    const ordinary = node('ordinary', 1, 1);
    const root = node('root', 0, 1, [stub, ordinary]);
    const load = vi.fn(async (node: LodNode<string>) => node.id);
    const expand = vi.fn(async () => {});
    const manager = new GlobalBudgetManager({
      load, expand, occupancy: () => 1, canLoad: () => true, pointCount: (node) => node.content === null ? 0 : 1,
      ready() {}, error() {}, reserve: (node) => ({ value: node.id, bytes: 4, write() {}, release() {} }),
    });
    manager.setRoots([{ node: root, kind: 'point' }]);
    const threshold = 1.5 * screenSpaceError(root.error, root.sphere, camera.position, camera.near, 400, camera.fovYRad);
    manager.update(view(0, 2 * threshold), 1);
    await tick();
    manager.update(view(0, 2 * threshold), 1);
    expect(expand).not.toHaveBeenCalled();
    expect(manager.update(view(0, threshold), 1).map(({ value }) => value)).toEqual(['root']);
    expect(expand).toHaveBeenCalledOnce();
    expect(expand).toHaveBeenCalledWith(stub, expect.any(AbortSignal));
    expect(load).toHaveBeenCalledExactlyOnceWith(root, expect.any(AbortSignal));
    await tick();
    expect(stub.externalState).toBe('expanded');
  });

  it('loads REPLACE siblings together and keeps the parent until all uploads complete', async () => {
    const root = node('root', 0, 2, [node('a', 1, 0), node('b', 1, 0)]);
    const { frame, load, manager, write } = setup(root, 'mesh', 12, 5 * 1024 * 1024);
    frame();
    await tick();
    expect(frame()).toEqual(['root']);
    expect(load.mock.calls.map(([node]) => node.id)).toEqual(['root', 'a', 'b']);
    await tick();
    expect(frame()).toEqual(['root']);
    expect(manager.uploadBytesThisFrame).toBe(UPLOAD_BYTES_PER_FRAME);
    expect(write.mock.calls.at(-1)).toEqual(['b', 0, 3 * 1024 * 1024]);
    expect(frame()).toEqual(['a', 'b']);
    expect(write.mock.calls.at(-1)).toEqual(['b', 3 * 1024 * 1024, 2 * 1024 * 1024]);
    expect(manager.residentCount('mesh')).toBe(3);
  });

  it('splits a single upload across frames and releases a partially uploaded tile on cancellation', async () => {
    const root = node('root', 0, 0);
    const { manager, frame, write, released } = setup(root, 'mesh', 12, 10 * 1024 * 1024);
    frame();
    await tick();
    expect(frame()).toEqual([]);
    expect(manager.residentCount('mesh')).toBe(0);
    expect(write.mock.calls).toEqual([['root', 0, UPLOAD_BYTES_PER_FRAME]]);
    manager.setRoots([]);
    expect(released).toEqual(['root']);
    frame();
    expect(write.mock.calls).toHaveLength(1);
  });

  it('re-arms an on-demand frame when a whole upload fills the frame budget', async () => {
    const root = node('root', 0, 2, [node('a', 1, 0), node('b', 1, 0)]);
    const { frame, manager, ready } = setup(root, 'mesh', 12, UPLOAD_BYTES_PER_FRAME);
    frame(); await tick(); frame(); await tick();
    ready.mockClear();
    expect(frame()).toEqual(['root']);
    expect(manager.uploadBytesThisFrame).toBe(UPLOAD_BYTES_PER_FRAME);
    expect(manager.loadQueueLength).toBe(1);
    expect(ready).toHaveBeenCalledOnce();
    expect(frame()).toEqual(['a', 'b']);
  });

  it('reclaims a preferred textured leaf ahead of an otherwise higher-ranked untextured leaf', async () => {
    const root = node('root', 0, 2, [node('untextured', 1, 0), node('textured', 1, 0.05)]);
    const { frame, released } = setup(root, 'mesh', 3, 4, (kind, id) => kind === 'mesh' && id === 'textured');
    frame(); await tick(); frame(); await tick();
    expect(frame()).toEqual(['untextured', 'textured']);
    for (let i = 0; i < 31; i++) frame(1600, 1000);
    expect(released).toEqual(['textured']);
  });

  it('evicts stale leaves only after both time gates and hysteresis, and stops at the low watermark', async () => {
    const root = node('root', 0, 2, [node('branch', 1, 1, [node('leaf', 2, 0)]), node('other', 1, 0.9)]);
    const { frame, manager, reserved, released } = setup(root, 'point', 4);
    frame();
    await tick();
    frame();
    await tick();
    frame();
    await tick();
    expect(frame()).toEqual(['root', 'branch', 'other', 'leaf']);
    frame(500, 1000);
    expect(manager.lruEvictionsTotal).toBe(0);
    for (let i = 0; i < 31; i++) frame(900, 1000);
    expect(manager.lruEvictionsTotal).toBe(0);
    frame(1600, 1000);
    expect(released).toEqual(['leaf']);
    expect([...reserved]).toEqual(['root', 'branch', 'other']);
    expect(manager.lruEvictionsTotal).toBe(1);
    expect(manager.evictionRate(1600)).toBe(1);
    expect(manager.evictionRate(2601)).toBe(0);
  });

  it('retains a stale leaf inside the SSE hysteresis interval', async () => {
    const root = node('root', 0, 1, [node('leaf', 1, 2)]);
    const { frame, manager } = setup(root, 'point', 2);
    frame();
    await tick();
    frame();
    await tick();
    expect(frame()).toEqual(['root', 'leaf']);
    for (let i = 0; i < 29; i++) frame(1500, 100);
    expect(manager.lruEvictionsTotal).toBe(0);
    frame(1500, 100);
    expect(manager.lruEvictionsTotal).toBe(0);
    frame(1501, 140);
    expect(manager.lruEvictionsTotal).toBe(1);
  });

  it('caps concurrent loads at six and aborts them when the root disappears', async () => {
    const root = node('root', 0, 2, Array.from({ length: 10 }, (_, i) => node('child' + i, 1, i)));
    const signals: AbortSignal[] = [];
    const load = vi.fn((node: LodNode<string>, signal: AbortSignal) => {
      if (node.lodLevel === 0) return Promise.resolve(node.id);
      signals.push(signal);
      return new Promise<string>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const manager = new GlobalBudgetManager({
      load, occupancy: () => 0,
      canLoad: () => true, pointCount: () => 1, ready() {}, error() {},
      reserve: (node) => ({ value: node.id, bytes: 4, write() {}, release() {} }),
    });
    manager.setRoots([{ node: root, kind: 'point' }]);
    manager.update(view(), 100);
    await tick();
    manager.update(view(), 100);
    expect(load.mock.calls.slice(1).map(([node]) => node.id)).toEqual(['child9', 'child8', 'child7', 'child6', 'child5', 'child4']);
    expect(signals).toHaveLength(6);
    manager.setRoots([]);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await tick();
    expect(manager.loadQueueLength).toBe(0);
  });

  it('finishes a REPLACE sibling set when there is space above the high watermark', async () => {
    const children = Array.from({ length: 11 }, (_, i) => node('child' + i, 1, 0));
    const { frame, manager } = setup(node('root', 0, 2, children), 'mesh', 12);
    for (let i = 0; i < 5; i++) {
      frame();
      await tick();
    }
    expect(frame()).toEqual(children.map(({ id }) => id));
    expect(manager.lruEvictionsTotal).toBe(0);
  });

  it('backs off for 5, 10 and 20 seconds and reports a repeating failure once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const load = vi.fn(async () => { throw new Error('Unavailable'); });
    const error = vi.fn();
    const wake = vi.fn();
    const manager = new GlobalBudgetManager({
      load, error, ready: wake, occupancy: () => 0, canLoad: () => true, pointCount: () => 1, reserve: () => null,
    });
    manager.setRoots([{ node: node('root', 0, 0), kind: 'mesh' }]);
    const render = () => manager.update(view(performance.now()), 100);
    try {
      render();
      await tick();
      for (const [i, delay] of [5_000, 10_000, 20_000].entries()) {
        vi.advanceTimersByTime(delay - 1);
        render();
        expect(load).toHaveBeenCalledTimes(i + 1);
        vi.advanceTimersByTime(1);
        render();
        await tick();
        expect(load).toHaveBeenCalledTimes(i + 2);
      }
      vi.advanceTimersByTime(40_000);
      render();
      expect(load).toHaveBeenCalledTimes(4);
      expect(error).toHaveBeenCalledTimes(1);
      expect(wake).toHaveBeenCalledTimes(7);
    } finally {
      manager.setRoots([]);
      vi.useRealTimers();
    }
  });
});
