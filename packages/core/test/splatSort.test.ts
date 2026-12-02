import { splatBlockLayout } from '../src/splat/splatPipeline';
import { describe, expect, it } from 'vitest';
import { CpuRadixSort, CpuSplatSort, keyRange, splatSortKey } from '../src/splat/cpuSplatSort';
import { packColorOpacity, writeStreamA, writeStreamB } from '../src/splat/splatPacking';

describe('splat sorting', () => {
  it.each([16, 24, 32] as const)('maps %i-bit squared logarithmic depth monotonically and clamps both extremes', (bits) => {
    const [l0, l1] = keyRange(0.01, 100);
    const points = [0, 1e-8, 1e-4, 0.001, 0.01, 0.1, 1, 10, 100, 1e12];
    const keys = points.map((d) => splatSortKey(d, l0, l1, bits));
    expect(keys[0]).toBe(2 ** bits - 1);
    expect(keys.at(-1)).toBe(0);
    expect(keys).toEqual([...keys].sort((a, b) => b - a));
  });

  it.each([16, 24, 32] as const)('sorts %i-bit ties stably without duplicates or omissions', (bits) => {
    const n = 70_005;
    const keys = Uint32Array.from({ length: n }, (_, i) => i % 5 === 0 ? (i * 5731) >>> 0 : 0xffffffff);
    const refs = Uint32Array.from({ length: n }, (_, i) => i);
    const mask = 2 ** bits - 1;
    const expected = [...refs].sort((a, b) => ((keys[a]! & mask) >>> 0) - ((keys[b]! & mask) >>> 0));
    const actual = new CpuRadixSort(n).sort(keys, refs, n, bits);
    expect(actual.every((ref, i) => ref === expected[i])).toBe(true);
    expect(new Set(actual).size).toBe(n);
  });

  it('culls by guardband, near and opacity, and retains page/local reference ordering', () => {
    const source = new Uint32Array(20);
    const scales = new Uint32Array(20);
    for (let i = 0; i < 5; i++) writeStreamB(scales, i, 0xc0000000, [-5, -5, -5]);
    const floats = new Float32Array(source.buffer);
    const solid = packColorOpacity([1, 0, 0], 1);
    writeStreamA(source, floats, 0, [0, 0, -2], solid);
    writeStreamA(source, floats, 1, [0, 0, -4], solid);
    writeStreamA(source, floats, 2, [2.25, 0, -2], solid);
    writeStreamA(source, floats, 3, [0, 0, 1], solid);
    writeStreamA(source, floats, 4, [0, 0, -3], 0);
    const sort = new CpuSplatSort({ streamA: source, streamB: scales, pageChunks: Uint32Array.of(0), pageSlots: Uint32Array.of(2) });
    const view = {
      rows: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0),
      view: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1),
      near: 0.01, tanX: 1, tanY: 1, focalX: 128, focalY: 128, guardband: 1, l0: -8, l1: 10, keyBits: 16 as const,
    };
    expect([...sort.sort(view)]).toEqual([131073, 131072]);
    expect([...sort.sort({ ...view, guardband: 1.2 })]).toEqual([131073, 131074, 131072]);
  });
  it('keeps spheres crossing either side plane even when their centers are outside', () => {
    const source = new Uint32Array(16);
    const scales = new Uint32Array(16);
    const floats = new Float32Array(source.buffer);
    const solid = packColorOpacity([1, 0, 0], 1);
    writeStreamA(source, floats, 0, [1.35, 0, -2], solid);
    writeStreamA(source, floats, 1, [0, 2.7, -2], solid);
    writeStreamA(source, floats, 2, [1.9, 0, -2], solid);
    writeStreamA(source, floats, 3, [0, 0, 0.1], solid);
    for (let i = 0; i < 4; i++) writeStreamB(scales, i, 0xc0000000, [-5, -5, -2.1]);
    const sort = new CpuSplatSort({
      streamA: source, streamB: scales, pageChunks: Uint32Array.of(0), pageSlots: Uint32Array.of(3),
    });
    const sorted = sort.sort({
      rows: Float32Array.of(2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0),
      view: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1),
      near: 0.01, tanX: 1, tanY: 1, focalX: 128, focalY: 128, guardband: 1, l0: -8, l1: 10, keyBits: 16,
    });
    expect([...sorted]).toEqual([3 << 16, (3 << 16) + 1]);
  });

  it('retains splats whose filtered footprint reaches the viewport from outside the frustum', () => {
    const streamA = new Uint32Array(8);
    const streamB = new Uint32Array(8);
    const positions = new Float32Array(streamA.buffer);
    const solid = packColorOpacity([1, 0, 0], 1);
    writeStreamA(streamA, positions, 0, [2 + 2 / 128, 0, -2], solid);
    writeStreamA(streamA, positions, 1, [2.2, 0, -2], solid);
    for (let i = 0; i < 2; i++) writeStreamB(streamB, i, 0xc0000000, [-7, -7, -7]);
    const sort = new CpuSplatSort({ streamA, streamB, pageChunks: Uint32Array.of(0), pageSlots: Uint32Array.of(0) });
    const view = {
      rows: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0),
      view: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1),
      near: 0.01, tanX: 1, tanY: 1, focalX: 128, focalY: 128, guardband: 1, l0: -8, l1: 10, keyBits: 16 as const,
    };
    expect([...sort.sort(view)]).toEqual([0]);
    expect([...sort.sort({ ...view, focalX: 512, focalY: 512 })]).toEqual([]);
  });
});

it('allocates every cull block for 32,769 and 98,303 splats packed into two physical pages', () => {
  const blocks = splatBlockLayout([32769, 32767, 32769, 32767]);
  expect(blocks).toEqual({ blocks: 514, maxBlocks: 129, maskBytes: 16448, blockBytes: 2056, superBytes: 4 });
  expect(blocks.maskBytes).toBeGreaterThan((32769 + 98303) / 8);
});
