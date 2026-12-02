import { describe, expect, it } from 'vitest';
import { loadSplatFile, MAX_FILE_BYTES } from '../src/splat/loaders';
import { readStreamA, readStreamB, readStreamC, unpackColorOpacity } from '../src/splat/splatPacking';

const basicPlyNames = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
  'rot_0', 'rot_1', 'rot_2', 'rot_3'];

function plyHeader(names: string[], count: number): string {
  return ['ply', 'format binary_little_endian 1.0', 'comment sample', 'element vertex ' + count,
    ...names.map((name) => 'property float ' + name), 'end_header', ''].join('\r\n');
}

function ply(names: string[], rows: number[][]): Blob {
  const header = plyHeader(names, rows.length);
  const buffer = new ArrayBuffer(rows.length * names.length * 4);
  const view = new DataView(buffer);
  rows.flat().forEach((value, i) => view.setFloat32(i * 4, value, true));
  return new Blob([header, buffer]);
}

function gzip(bytes: BlobPart): Promise<Blob> {
  return new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
}

function spz(version: number, flags = 1, degree = 1): ArrayBuffer {
  const rotBytes = version === 2 ? 3 : 4;
  const bytes = new Uint8Array(16 + 16 + rotBytes + ((degree + 1) ** 2 - 1) * 3);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x5053474e, true);
  view.setUint32(4, version, true);
  view.setUint32(8, 1, true);
  bytes.set([degree, 2, flags, 0], 12);
  bytes.set([8, 0, 0, 252, 255, 255, 0, 2, 0], 16);
  bytes.set([204, 128, 0, 255, 128, 144, 160], 25);
  // Fixed legacy XYZ bytes and v3 word 0x68034a44, independently derived from the SPZ format.
  // The v3 word omits Y, with X = -128, Z = +210 and W = -68 in signed-magnitude order.
  if (version === 2) bytes.set([96, 176, 145], 32);
  else bytes.set([0x44, 0x4a, 0x03, 0x68], 32);
  if (degree > 0) bytes.set([192, 64, 128, 0, 255, 128, 128, 128, 128], 32 + rotBytes);
  return bytes.buffer;
}

describe('3DGS asset loading', () => {
  it('uses PLY property offsets, handles CRLF, transposes channel-major SH, and removes non-finite rows', async () => {
    const names = ['rot_0', 'z', 'x', 'f_dc_0', 'y', 'rot_1', 'rot_2', 'rot_3', 'scale_0', 'scale_1', 'scale_2',
      'f_dc_1', 'f_dc_2', 'opacity', ...Array.from({ length: 9 }, (_, i) => 'f_rest_' + i)];
    const row = [1, 3, 1, 0, 2, 0, 0, 0, -3, -2, -1, 0, 0, 0, 0.2, 0.7, 0.1, 0.3, -0.4, 0.6, -1, -0.1, 1];
    const data = await loadSplatFile('one.PLY', ply(names, [row, row.map((x, i) => i === 2 ? NaN : x)]));
    expect(data.count).toBe(1);
    expect(readStreamA(data.a, 0).pos).toEqual([1, 2, 3]);
    expect(data.bounds).toEqual({ min: [1, -2, -3], max: [1, -2, -3] });
    expect([...data.chunks[0]!.linear]).toEqual([1, 0, 0, 0, -1, 0, 0, 0, -1]);
    expect(readStreamB(data.b, 0).rotation).toEqual([0, 0, 0, 1]);
    expect(readStreamB(data.b, 0).logScale).toEqual([-3, -2, -1]);
    const coeffs = readStreamC(data.c!, 0);
    expect([...coeffs.slice(0, 9)].map((value) => Math.round(value * 10))).toEqual([2, 3, -10, 7, -4, -1, 1, 6, 10]);
    expect([...coeffs.slice(9)].every((value) => value === 0)).toBe(true);
  });

  it.each([2, 3])('decodes gzip SPZ v%i SoA positions, scale, rotation, opacity, and antialias flag', async (version) => {
    const data = await loadSplatFile('one.spz', await gzip(spz(version)));
    expect(data.count).toBe(1);
    expect(data.bounds.min).toEqual([2, -1, 128]);
    const a = readStreamA(data.a, 0);
    const b = readStreamB(data.b, 0);
    expect(a.pos).toEqual([2, -1, 128]);
    const rgba = unpackColorOpacity(a.colorOpacity);
    expect(rgba[0]).toBeCloseTo(0.5, 2);
    expect(rgba[1]).toBeCloseTo(-0.44, 2);
    expect(rgba[2]).toBeCloseTo(1.44, 2);
    expect(rgba[3]).toBe(0.8);
    expect(b.flags).toBe(1);
    expect(b.logScale).toEqual([-2, -1, 0]);
    const expectedRotation = version === 2
      ? [96 / 127.5 - 1, 176 / 127.5 - 1, 145 / 127.5 - 1]
      : [-128 * Math.SQRT1_2 / 511, 210 * Math.SQRT1_2 / 511, -68 * Math.SQRT1_2 / 511];
    const omitted = Math.sqrt(1 - expectedRotation.reduce((sum, value) => sum + value ** 2, 0));
    expectedRotation.splice(version === 2 ? 3 : 1, 0, omitted);
    expectedRotation.forEach((value, i) => {
      expect(Math.abs(b.rotation[i]! - value)).toBeLessThan(version === 2 ? 0.001 : 1e-7);
    });
    if (version === 3) expect(data.b[0]).toBe(0x68034a44);
    const sh = readStreamC(data.c!, 0);
    expect(sh[0]).toBeCloseTo(0.5, 2);
    expect(sh[1]).toBe(-0.5);
    expect(sh[2]).toBe(0);
    expect(sh[3]).toBe(-1);
    expect(sh[4]).toBeCloseTo(127 / 128, 2);
    expect(sh[5]).toBe(0);
    expect([...sh.slice(9)].every((value) => value === 0)).toBe(true);
  });

  it('accepts exactly three bytes for the trailing SPZ v2 rotation without SH', async () => {
    const data = await loadSplatFile('one.spz', await gzip(spz(2, 0, 0)));
    expect(data.c).toBeNull();
    expect(data.count).toBe(1);
  });

  it('places equivalent PLY RDF and SPZ RUB positions and rotations in the same viewer coordinates', async () => {
    const spzData = await loadSplatFile('one.spz', await gzip(spz(3)));
    // Same world pose as the fixed SPZ fixture, expressed in PLY RDF local axes.
    const p = Math.SQRT1_2 / 511;
    const x = -128 * p;
    const z = 210 * p;
    const w = -68 * p;
    const y = Math.sqrt(1 - x*x - z*z - w*w);
    const plyData = await loadSplatFile('one.ply', ply(basicPlyNames, [
      [2, 1, -128, 0, 0, 0, 0, -2, -1, 0, w, x, -y, -z],
    ]));
    const worldPosition = (data: typeof spzData) => {
      const pos = readStreamA(data.a, 0).pos;
      const linear = data.chunks[0]!.linear;
      return pos.map((_, row) => pos.reduce((sum, value, col) => sum + linear[3 * row + col]! * value, 0));
    };
    expect(readStreamA(plyData.a, 0).pos).toEqual([2, 1, -128]);
    expect(worldPosition(plyData)).toEqual(worldPosition(spzData));
    expect(plyData.bounds).toEqual(spzData.bounds);
    const plyQ = readStreamB(plyData.b, 0).rotation;
    const spzQ = readStreamB(spzData.b, 0).rotation;
    const inRub = [plyQ[0], -plyQ[1], -plyQ[2], plyQ[3]];
    const dot = inRub.reduce((sum, value, i) => sum + value * spzQ[i]!, 0);
    expect(Math.abs(dot)).toBeCloseTo(1, 6);
  });

  it('checks payload length even for PLY headers above the old point cap', async () => {
    await expect(loadSplatFile('over.ply', new Blob([plyHeader(basicPlyNames, 10_000_000)])))
      .rejects.toMatchObject({ code: 'truncated' });
  });

  it('caps SPZ at 3,000,000 splats before allocating its payload', async () => {
    const bytes = spz(3);
    new DataView(bytes).setUint32(8, 3_000_001, true);
    await expect(loadSplatFile('over.spz', await gzip(bytes))).rejects.toMatchObject({ code: 'too_large' });
  });

  it('returns the four contract error codes', async () => {
    const oversized = { size: MAX_FILE_BYTES + 1 } as Blob;
    await expect(loadSplatFile('big.spz', oversized)).rejects.toMatchObject({ code: 'too_large' });
    await expect(loadSplatFile('bad.ply', new Blob(['ply\n']))).rejects.toMatchObject({ code: 'bad_header' });
    const invalid = await gzip(spz(4));
    await expect(loadSplatFile('unsupported.spz', invalid)).rejects.toMatchObject({ code: 'unsupported_format' });
    const invalidFlags = await gzip(spz(3, 2));
    await expect(loadSplatFile('unsupported.spz', invalidFlags)).rejects.toMatchObject({ code: 'unsupported_format' });
    const truncated = await gzip(spz(3).slice(0, 29));
    await expect(loadSplatFile('truncated.spz', truncated)).rejects.toMatchObject({ code: 'truncated' });
    const ascii = new Blob(['ply\nformat ascii 1.0\nelement vertex 1\nend_header\n']);
    await expect(loadSplatFile('unsupported.ply', ascii)).rejects.toMatchObject({ code: 'unsupported_format' });
  });
});
