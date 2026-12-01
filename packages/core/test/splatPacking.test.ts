import { describe, expect, it } from 'vitest';
import {
  decodeF16, decodeSh, encodeF16, packColorOpacity, packQuaternion, PROJECTED_SPLAT, readStreamA, readStreamB,
  readStreamC, unpackColorOpacity, unpackQuaternion, writeProjectedSplat, writeStreamA, writeStreamB, writeStreamC,
  type Quaternion,
} from '../src/splat/splatPacking';

describe('3DGS stream packing', () => {
  it('keeps rotation error below 0.2 degrees and canonicalizes signs and ties', () => {
    let seed = 93759355;
    function random() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 31 - 1;
    }
    const samples: Quaternion[] = [[1, 1, 1, 1], [1, -1, 1, -1], [0, -1, 0, 1], [0, 0, 0, 1]];
    for (let i = 0; i < 10000; i++) samples.push([random(), random(), random(), random()]);
    expect(packQuaternion(samples[0]!) >>> 30).toBe(0);
    for (const q of samples) {
      const packed = packQuaternion(q);
      expect(packed).toBe(packQuaternion([-q[0], -q[1], -q[2], -q[3]]));
      const decoded = unpackQuaternion(packed);
      const dot = Math.abs(decoded.reduce((sum, v, i) => sum + v * q[i]!, 0) / Math.hypot(...q));
      const degrees = 2 * Math.acos(Math.min(1, dot)) * 180 / Math.PI;
      expect(degrees).toBeLessThan(0.2);
    }
  });

  it('stores positions, the wide SH0 range, half scales, 16-bit SH index, flags and coefficient-major SH', () => {
    const a = new Uint32Array(4);
    const b = new Uint32Array(4);
    const c = new Uint8Array(48);
    const rgba = packColorOpacity([-0.5, 1.5, 0.5], 0.8);
    writeStreamA(a, new Float32Array(a.buffer), 0, [0.25, -2, 255], rgba);
    expect(readStreamA(a, 0)).toEqual({ pos: [0.25, -2, 255], colorOpacity: rgba });
    expect(unpackColorOpacity(rgba).slice(0, 2)).toEqual([-0.5, 1.5]);
    expect(unpackColorOpacity(rgba)[3]).toBe(0.8);
    writeStreamB(b, 0, packQuaternion([0, 0, 0, 1]), [-10, -0.125, 1.25], 0xa5, 0xbeef);
    expect(readStreamB(b, 0)).toEqual({ rotation: [0, 0, 0, 1], logScale: [-10, -0.125, 1.25],
      flags: 0xa5, shIndex: 0xbeef });
    writeStreamC(c, 0, [1, -1, 0, 0.5, 0.25, -0.25]);
    expect([...c.slice(0, 3)]).toEqual([255, 0, 128]);
    expect([...c.slice(45)]).toEqual([0, 0, 0]);
    expect([...readStreamC(c, 0).slice(0, 3)]).toEqual([1, -1, 0]);
    expect(decodeSh(c[3]!)).toBeCloseTo(0.5, 2);
    expect(decodeF16(encodeF16(2 ** -24))).toBe(2 ** -24);
    expect(encodeF16(1 + 2 ** -11)).toBe(0x3c00);
  });

  it('packs independent axis cutoffs into word 4 of the 24-byte ProjectedSplat', () => {
    expect(PROJECTED_SPLAT).toEqual({
      stride: 24, centerX: 0, centerY: 4, depth: 8, majorAxis: 12, minorRadius: 16, cutMajor: 18, cutMinor: 19, rgba: 20,
    });
    const view = new DataView(new ArrayBuffer(48));
    writeProjectedSplat(view, 1, [0.25, -0.5, 0.125], [-12, 4], 2.5, [0.9, 2.75], 0x11223344);
    expect([0, 4, 8].map((offset) => view.getFloat32(24 + offset, true))).toEqual([0.25, -0.5, 0.125]);
    expect([12, 14, 16].map((offset) => decodeF16(view.getUint16(24 + offset, true)))).toEqual([-12, 4, 2.5]);
    expect(view.getUint32(40, true)).toBe(0xd2454100);
    expect(view.getUint32(44, true)).toBe(0x11223344);
  });
});
