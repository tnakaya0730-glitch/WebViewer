import { afterEach, describe, expect, it, vi } from 'vitest';
import { actualShDegree, ArenaPageAllocator, arenaByteLimit, PAGE_ELEMENTS } from '../src/gpu/arenaAllocator';
import type { GpuResourceTracker } from '../src/gpu/resourceTracker';

const mib = 1024 * 1024;
const limits = { maxStorageBufferBindingSize: 128 * mib, maxBufferSize: 256 * mib };
afterEach(() => vi.unstubAllGlobals());

describe('ArenaPageAllocator', () => {
  it('reserves aligned pages, grows in place logically and waits for the next completed sort before recycling', async () => {
    vi.stubGlobal('GPUBufferUsage', { STORAGE: 1, COPY_SRC: 2, COPY_DST: 4 });
    const copy = vi.fn();
    const submit = vi.fn();
    const device = { limits, createCommandEncoder: () => ({ copyBufferToBuffer: copy, finish: () => ({}) }),
      queue: { submit } } as unknown as GPUDevice;
    const createBuffer = vi.fn(async (desc: GPUBufferDescriptor) => ({ size: desc.size }));
    const destroy = vi.fn();
    const tracker = { createBuffer, destroy } as unknown as GpuResourceTracker;
    const arena = new ArenaPageAllocator(device, tracker, 'Stream A', 16);
    await arena.reserve(2);
    const first = arena.allocate();
    const second = arena.allocate();
    expect([first.pageSlot, second.pageSlot]).toEqual([0, 1]);
    expect(second.baseElementOffset * 16 % 256).toBe(0);
    expect(arena.buffer.size).toBe(2 * PAGE_ELEMENTS * 16);
    const beforeRelease = arena.beginSort();
    arena.release(first.pageSlot);
    arena.completeSort(beforeRelease);
    expect(() => arena.allocate()).toThrow();
    await arena.reserve(3);
    expect(copy).toHaveBeenCalledWith({ size: 2 * PAGE_ELEMENTS * 16 }, 0, arena.buffer, 0, 2 * PAGE_ELEMENTS * 16);
    expect(submit).toHaveBeenCalledOnce();
    expect(arena.allocate().pageSlot).toBe(2);
    const afterRelease = arena.beginSort();
    expect(() => arena.allocate()).toThrow();
    arena.completeSort(afterRelease);
    expect(arena.allocate().pageSlot).toBe(first.pageSlot);
    expect(createBuffer.mock.calls[1]?.[0].size).toBe(3 * PAGE_ELEMENTS * 16);
    await expect(arena.reserve(129)).rejects.toThrow('arena limit');
    arena.dispose();
    expect(destroy).toHaveBeenCalledTimes(2);
  });

  it('enforces the tightest limit and downgrades SH3 exactly at the next page', () => {
    expect(arenaByteLimit(limits)).toBe(128 * mib);
    expect(arenaByteLimit({ ...limits, maxBufferSize: 42 * mib })).toBe(42 * mib);
    expect(arenaByteLimit({ maxStorageBufferBindingSize: 512 * mib, maxBufferSize: 512 * mib })).toBe(256 * mib);
    expect(42 * PAGE_ELEMENTS).toBe(2_752_512);
    expect(actualShDegree(3, 42, limits)).toBe(3);
    expect(actualShDegree(3, 43, limits)).toBe(0);
    expect(actualShDegree(0, 42, limits)).toBe(0);
  });
});
