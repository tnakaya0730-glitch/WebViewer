import type { SplatSortKeyBits } from '../api/types';
import { PAGE_ELEMENTS } from '../gpu/arenaAllocator';
import { decodeF16, MAX_SPLAT_CUTOFF } from './splatPacking';

export function keyRange(near: number, farBoundSq: number): [number, number] {
  return [Math.fround(Math.log2(Math.max(near * near, 1e-6))),
    Math.fround(Math.log2(Math.max(farBoundSq, near * near * 4)))];
}

const f = Math.fround;

export function splatSortKey(d2: number, l0: number, l1: number, bits: SplatSortKeyBits): number {
  const mask = 2 ** bits - 1;
  const log = f(Math.log2(Math.max(f(d2), f(1e-12))));
  const t = Math.min(1, Math.max(0, f(f(log - l0) / Math.max(f(l1 - l0), f(1e-6)))));
  const scaled = f(t * f(mask));
  const integer = Math.floor(scaled);
  const fraction = scaled - integer;
  const rounded = integer + Number(fraction > 0.5 || (fraction === 0.5 && integer % 2 === 1));
  return mask - Math.min(mask, rounded);
}

export class CpuRadixSort {
  private readonly keys: Uint32Array<ArrayBuffer>;
  private readonly refs: Uint32Array<ArrayBuffer>;
  private readonly counts = new Uint32Array(256);

  constructor(capacity: number) {
    this.keys = new Uint32Array(capacity);
    this.refs = new Uint32Array(capacity);
  }

  sort(keys: Uint32Array, refs: Uint32Array, count: number, keyBits: SplatSortKeyBits): Uint32Array {
    let input = keys;
    let values = refs;
    let output: Uint32Array = this.keys;
    let outValues: Uint32Array = this.refs;
    for (let shift = 0; shift < keyBits; shift += 8) {
      this.counts.fill(0);
      for (let i = 0; i < count; i++) {
        const digit = (input[i]! >>> shift) & 255;
        this.counts[digit] = this.counts[digit]! + 1;
      }
      let offset = 0;
      for (let digit = 0; digit < 256; digit++) {
        const size = this.counts[digit]!;
        this.counts[digit] = offset;
        offset += size;
      }
      for (let i = 0; i < count; i++) {
        const key = input[i]!;
        const digit = (key >>> shift) & 255;
        const target = this.counts[digit]!;
        this.counts[digit] = target + 1;
        output[target] = key;
        outValues[target] = values[i]!;
      }
      [input, output] = [output, input];
      [values, outValues] = [outValues, values];
    }
    return values.subarray(0, count);
  }
}

export interface CpuSortData {
  streamA: Uint32Array;
  streamB: Uint32Array;
  pageSlots: Uint32Array;
  pageChunks: Uint32Array;
  pageBases?: Uint32Array;
  sharedOutput?: Uint32Array<SharedArrayBuffer>;
}

export interface CpuSortView {
  rows: Float32Array<ArrayBuffer>;
  view: Float32Array<ArrayBuffer>;
  near: number;
  tanX: number;
  tanY: number;
  focalX: number;
  focalY: number;
  guardband: number;
  l0: number;
  l1: number;
  keyBits: SplatSortKeyBits;
  pageVisibility?: Uint8Array;
  pageCounts?: number[];
}

export type CpuSortRequest =
  | { type: 'dataset'; generation: number; data: CpuSortData }
  | { type: 'clear'; generation: number }
  | { type: 'sort'; generation: number; frame: number; view: CpuSortView };

export interface CpuSortResult {
  generation: number;
  frame: number;
  sortMs: number;
  count: number;
  refs?: Uint32Array<ArrayBuffer>;
}

function dot3(a: number, b: number, c: number, x: number, y: number, z: number): number {
  return f(f(f(a * x) + f(b * y)) + f(c * z));
}

function chunkLinearMaxScale(rows: Float32Array, offset: number): number {
  const m00 = rows[offset]!, m01 = rows[offset + 1]!, m02 = rows[offset + 2]!;
  const m10 = rows[offset + 4]!, m11 = rows[offset + 5]!, m12 = rows[offset + 6]!;
  const m20 = rows[offset + 8]!, m21 = rows[offset + 9]!, m22 = rows[offset + 10]!;
  const xx = dot3(m00, m10, m20, m00, m10, m20);
  const yy = dot3(m01, m11, m21, m01, m11, m21);
  const zz = dot3(m02, m12, m22, m02, m12, m22);
  const xy = Math.abs(dot3(m00, m10, m20, m01, m11, m21));
  const xz = Math.abs(dot3(m00, m10, m20, m02, m12, m22));
  const yz = Math.abs(dot3(m01, m11, m21, m02, m12, m22));
  // The max absolute row sum of A^T A bounds the squared stretch, even under shear.
  return f(Math.sqrt(Math.max(f(f(xx + xy) + xz), f(f(yy + xy) + yz), f(f(zz + xz) + yz))));
}

export class CpuSplatSort {
  private readonly positions: Float32Array;
  private readonly keys: Uint32Array<ArrayBuffer>;
  private readonly refs: Uint32Array<ArrayBuffer>;
  private readonly radix: CpuRadixSort;

  constructor(private readonly data: CpuSortData) {
    const words = data.streamA;
    this.positions = new Float32Array(words.buffer, words.byteOffset, words.length);
    this.keys = new Uint32Array(words.length / 4);
    this.refs = new Uint32Array(words.length / 4);
    this.radix = new CpuRadixSort(words.length / 4);
  }

  sort({ rows, view, near, tanX, tanY, focalX, focalY, guardband, l0, l1, keyBits, pageVisibility, pageCounts }: CpuSortView): Uint32Array {
    const { streamA, streamB, pageSlots, pageChunks, pageBases } = this.data;
    const slopeX = f(tanX * guardband);
    const slopeY = f(tanY * guardband);
    const normalX = f(Math.sqrt(f(1 + f(tanX * tanX))));
    const normalY = f(Math.sqrt(f(1 + f(tanY * tanY))));
    const cutoff = f(MAX_SPLAT_CUTOFF);
    const filter = f(cutoff * f(Math.sqrt(f(0.3))));
    const focal = Math.min(focalX, focalY);
    let count = 0;
    for (let page = 0; page < pageSlots.length; page++) {
      if (pageVisibility?.[page] === 0) continue;
      const r = pageChunks[page]! * 12;
      const maxScale = chunkLinearMaxScale(rows, r);
      const start = (pageBases?.[page] ?? page * PAGE_ELEMENTS) * 4;
      const end = Math.min(streamA.length, start + (pageCounts?.[page] ?? PAGE_ELEMENTS) * 4);
      for (let i = start; i < end; i += 4) {
        if (!(streamA[i + 3]! >>> 24)) continue;
        const x = this.positions[i]!;
        const y = this.positions[i + 1]!;
        const z = this.positions[i + 2]!;
        const wx = f(dot3(rows[r]!, rows[r + 1]!, rows[r + 2]!, x, y, z) + rows[r + 3]!);
        const wy = f(dot3(rows[r + 4]!, rows[r + 5]!, rows[r + 6]!, x, y, z) + rows[r + 7]!);
        const wz = f(dot3(rows[r + 8]!, rows[r + 9]!, rows[r + 10]!, x, y, z) + rows[r + 11]!);
        const cz = dot3(view[2]!, view[6]!, view[10]!, wx, wy, wz);
        const distance = -cz;
        if (distance <= near) continue;
        const cx = dot3(view[0]!, view[4]!, view[8]!, wx, wy, wz);
        const cy = dot3(view[1]!, view[5]!, view[9]!, wx, wy, wz);
        const extentX = f(distance * slopeX);
        const extentY = f(distance * slopeY);
        if (Math.abs(cx) > extentX || Math.abs(cy) > extentY) {
          const scaleXY = streamB[i + 1]!;
          const logScale = Math.max(decodeF16(scaleXY), decodeF16(scaleXY >>> 16), decodeF16(streamB[i + 2]!));
          const worldRadius = f(f(cutoff * f(Math.exp(Math.max(-40, Math.min(20, logScale))))) * maxScale);
          const filterRadius = f(f(filter * distance) / focal);
          const radius = f(worldRadius + filterRadius);
          if (Math.abs(cx) > f(extentX + f(radius * normalX)) || Math.abs(cy) > f(extentY + f(radius * normalY))) continue;
        }
        this.keys[count] = splatSortKey(dot3(cx, cy, cz, cx, cy, cz), l0, l1, keyBits);
        this.refs[count++] = (pageSlots[page]! << 16) | ((i - start) >>> 2);
      }
    }
    return this.radix.sort(this.keys, this.refs, count, keyBits);
  }
}
