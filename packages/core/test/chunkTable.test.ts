import { expect, it, vi } from 'vitest';
import { CHUNK_SLOT_BYTES, ChunkTableManager } from '../src/gpu/chunkTableManager';
import { GpuResourceTracker } from '../src/gpu/resourceTracker';
import { chunkAt } from '../src/mesh/meshGeometry';

it('coalesces adjacent RTC writes and ignores unchanged and non-visible slots', async () => {
  vi.stubGlobal('GPUBufferUsage', { STORAGE: 128, COPY_DST: 8 });
  try {
    const buffer = {} as GPUBuffer, meta = {} as GPUBuffer;
    const tracker = new GpuResourceTracker({ createBuffer: (d: GPUBufferDescriptor) =>
      d.label?.endsWith('metadata') ? meta : buffer } as unknown as GPUDevice);
    const table = await ChunkTableManager.create(tracker);
    for (let slot = 0; slot < 4; slot++) expect(table.allocate(chunkAt([100_000_000 + slot, 0, 0]))).toBe(slot);
    const writeBuffer = vi.fn((_buffer: GPUBuffer, _offset: number, data: Float32Array, start: number, size: number) =>
      data.slice(start, start + size));
    const queue = { writeBuffer } as unknown as GPUQueue;
    table.update(queue, [100_000_000, 0, 0], [3, 1, 0]);
    const rtcCalls = () => writeBuffer.mock.calls.filter(([destination]) => destination === buffer);
    expect(rtcCalls().map(([, offset, , start, size]) => [offset, start, size])).toEqual([
      [0, 0, 24], [CHUNK_SLOT_BYTES * 3, 36, 12],
    ]);
    expect(writeBuffer.mock.results[2]?.value[15]).toBe(1);
    table.update(queue, [100_000_000, 0, 0], [0, 1, 3]);
    expect(rtcCalls()).toHaveLength(2);
    table.update(queue, [100_000_000.25, 0, 0], [1, 0]);
    expect(rtcCalls()).toHaveLength(3);
    expect(writeBuffer.mock.results.at(-1)?.value[3]).toBe(-0.25);
  } finally {
    vi.unstubAllGlobals();
  }
});
