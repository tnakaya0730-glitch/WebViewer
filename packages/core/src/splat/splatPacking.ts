export type Vec3 = [number, number, number];
export type Quaternion = [number, number, number, number];

export const SH_DC = 0.28209479177387814;
export const ANTIALIASED = 1;
export const MAX_SPLAT_CUTOFF = 3.35;
export const PROJECTED_SPLAT_WGSL = `const MAX_SPLAT_CUTOFF: f32 = ${MAX_SPLAT_CUTOFF};\n`;
export const PROJECTED_SPLAT = {
  stride: 24, centerX: 0, centerY: 4, depth: 8, majorAxis: 12, minorRadius: 16, cutMajor: 18, cutMinor: 19, rgba: 20,
} as const;

const scratch = new Float32Array(1);
const bits = new Uint32Array(scratch.buffer);
const SQRT_HALF = Math.SQRT1_2;
const rotationScratch = new Float64Array(3);

export function encodeF16(value: number): number {
  scratch[0] = value;
  const word = bits[0]!;
  const sign = (word >>> 16) & 0x8000;
  const exponent = (word >>> 23) & 255;
  const mantissa = word & 0x7fffff;
  if (exponent === 255) return sign | (mantissa ? 0x7e00 : 0x7c00);
  if (exponent > 142) return sign | 0x7c00;
  if (exponent < 102) return sign;
  if (exponent < 113) {
    const shift = 126 - exponent;
    const significand = mantissa | 0x800000;
    return sign | ((significand + (1 << (shift - 1)) - 1 + ((significand >>> shift) & 1)) >>> shift);
  }
  const rounded = (mantissa + 0xfff + ((mantissa >>> 13) & 1)) >>> 13;
  return sign | (((exponent - 112) << 10) + rounded);
}

export function decodeF16(word: number): number {
  const sign = word & 0x8000 ? -1 : 1;
  const exponent = (word >>> 10) & 31;
  const mantissa = word & 1023;
  if (exponent === 31) return mantissa ? NaN : sign * Infinity;
  return exponent === 0 ? sign * mantissa * 2 ** -24 : sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

function quantizedRotationError(x: number, y: number, z: number, omitted: number): number {
  const step = SQRT_HALF / 511;
  const a = x * step;
  const b = y * step;
  const c = z * step;
  const w = Math.sqrt(Math.max(0, 1 - a*a - b*b - c*c));
  return (a - rotationScratch[0]!) ** 2 + (b - rotationScratch[1]!) ** 2 + (c - rotationScratch[2]!) ** 2 + (w - omitted) ** 2;
}

function packSignedMagnitude(component: number): number {
  return (component < 0 ? 512 : 0) | Math.abs(component);
}

export function packQuaternion(q: Quaternion): number {
  let largest = 0;
  for (let i = 1; i < 4; i++) if (Math.abs(q[i]!) > Math.abs(q[largest]!)) largest = i;
  const length = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!length) return 0xc0000000;
  const scale = (q[largest]! < 0 ? -1 : 1) / length;
  const omitted = q[largest]! * scale;
  for (let i = 0, j = 0; i < 4; i++) if (i !== largest) rotationScratch[j++] = q[i]! * scale;
  const xUnits = rotationScratch[0]! * 511 / SQRT_HALF;
  const yUnits = rotationScratch[1]! * 511 / SQRT_HALF;
  const zUnits = rotationScratch[2]! * 511 / SQRT_HALF;
  let x = Math.round(xUnits);
  let y = Math.round(yUnits);
  let z = Math.round(zUnits);
  let error = quantizedRotationError(x, y, z, omitted);
  // Component-wise rounding can amplify error in the reconstructed component near a tie.
  // Try the surrounding quantization cells when the first encoding approaches 0.2 degrees.
  if (error > 3e-6) {
    const xLower = Math.max(-511, Math.floor(xUnits));
    const yLower = Math.max(-511, Math.floor(yUnits));
    const zLower = Math.max(-511, Math.floor(zUnits));
    const xUpper = Math.min(511, Math.ceil(xUnits));
    const yUpper = Math.min(511, Math.ceil(yUnits));
    const zUpper = Math.min(511, Math.ceil(zUnits));
    for (let i = 0; i < 8; i++) {
      const cx = i & 1 ? xLower : xUpper;
      const cy = i & 2 ? yLower : yUpper;
      const cz = i & 4 ? zLower : zUpper;
      const candidate = quantizedRotationError(cx, cy, cz, omitted);
      if (candidate < error) {
        error = candidate;
        x = cx;
        y = cy;
        z = cz;
      }
    }
  }
  return ((largest << 30) | (packSignedMagnitude(x) << 20) | (packSignedMagnitude(y) << 10) |
    packSignedMagnitude(z)) >>> 0;
}

export function unpackQuaternion(packed: number): Quaternion {
  const largest = packed >>> 30;
  const result: Quaternion = [0, 0, 0, 0];
  let sum = 0;
  for (let i = 3; i >= 0; i--) {
    if (i === largest) continue;
    const value = ((packed & 511) * SQRT_HALF / 511) * (packed & 512 ? -1 : 1);
    result[i] = value;
    sum += value * value;
    packed >>>= 10;
  }
  result[largest] = Math.sqrt(Math.max(0, 1 - sum));
  return result;
}

function unorm8(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 255);
}

export function packColorOpacity(rgb: Vec3, alpha: number): number {
  return (unorm8((rgb[0] + 0.5) / 2) | (unorm8((rgb[1] + 0.5) / 2) << 8)
    | (unorm8((rgb[2] + 0.5) / 2) << 16) | (unorm8(alpha) << 24)) >>> 0;
}

export function unpackColorOpacity(word: number): [number, number, number, number] {
  return [(word & 255) / 127.5 - 0.5, ((word >>> 8) & 255) / 127.5 - 0.5,
    ((word >>> 16) & 255) / 127.5 - 0.5, (word >>> 24) / 255];
}

export function encodeSh(value: number): number {
  return Math.min(255, Math.max(0, Math.round(128 + value * (value < 0 ? 128 : 127))));
}

export function decodeSh(byte: number): number {
  return (byte - 128) / (byte < 128 ? 128 : 127);
}

export function writeStreamA(words: Uint32Array, floats: Float32Array, index: number, pos: Vec3, rgba: number): void {
  const offset = index * 4;
  floats[offset] = pos[0];
  floats[offset + 1] = pos[1];
  floats[offset + 2] = pos[2];
  words[offset + 3] = rgba;
}

export function readStreamA(words: Uint32Array, index: number): { pos: Vec3; colorOpacity: number } {
  const floats = new Float32Array(words.buffer, words.byteOffset, words.length);
  const offset = index * 4;
  return { pos: [floats[offset]!, floats[offset + 1]!, floats[offset + 2]!], colorOpacity: words[offset + 3]! };
}

export function writeStreamB(
  words: Uint32Array, index: number, rotation: number, logScale: Vec3, flags = 0, shIndex = 0,
): void {
  const offset = index * 4;
  words[offset] = rotation;
  words[offset + 1] = encodeF16(logScale[0]) | (encodeF16(logScale[1]) << 16);
  words[offset + 2] = encodeF16(logScale[2]) | (shIndex << 16);
  words[offset + 3] = flags;
}

export function readStreamB(words: Uint32Array, index: number) {
  const offset = index * 4;
  const xy = words[offset + 1]!;
  const z = words[offset + 2]!;
  return {
    rotation: unpackQuaternion(words[offset]!), logScale: [decodeF16(xy), decodeF16(xy >>> 16), decodeF16(z)] as Vec3,
    flags: words[offset + 3]!, shIndex: z >>> 16,
  };
}

export function writeStreamC(bytes: Uint8Array, index: number, coefficients: ArrayLike<number>): void {
  const offset = index * 48;
  for (let k = 0; k < 45; k++) bytes[offset + k] = encodeSh(coefficients[k] ?? 0);
  bytes.fill(0, offset + 45, offset + 48);
}

export function readStreamC(bytes: Uint8Array, index: number): Float32Array {
  return Float32Array.from(bytes.subarray(index * 48, index * 48 + 45), decodeSh);
}

export function writeProjectedSplat(
  view: DataView, index: number, center: Vec3, major: [number, number], minor: number, cut: [number, number], rgba: number,
): void {
  const o = index * PROJECTED_SPLAT.stride;
  view.setFloat32(o + PROJECTED_SPLAT.centerX, center[0], true);
  view.setFloat32(o + PROJECTED_SPLAT.centerY, center[1], true);
  view.setFloat32(o + PROJECTED_SPLAT.depth, center[2], true);
  view.setUint16(o + PROJECTED_SPLAT.majorAxis, encodeF16(major[0]), true);
  view.setUint16(o + PROJECTED_SPLAT.majorAxis + 2, encodeF16(major[1]), true);
  view.setUint16(o + PROJECTED_SPLAT.minorRadius, encodeF16(minor), true);
  const packCutoff = (value: number) => Math.ceil(Math.min(1, Math.max(0, value / MAX_SPLAT_CUTOFF)) * 255);
  view.setUint8(o + PROJECTED_SPLAT.cutMajor, packCutoff(cut[0]));
  view.setUint8(o + PROJECTED_SPLAT.cutMinor, packCutoff(cut[1]));
  view.setUint32(o + PROJECTED_SPLAT.rgba, rgba, true);
}
