import type { ChunkTransform64 } from '../contracts/coordinates';
import { arenaByteLimit } from '../gpu/arenaAllocator';
import type { Bounds, Vec3 } from '../scene/streamingGeometry';

export const POINT_BYTES = 12;
export const POINTS_PER_PAGE = 8_192;
export const POINT_PAGE_BYTES = POINT_BYTES * POINTS_PER_PAGE;

export function pointArenaPages(budgetMb: number, limits: Parameters<typeof arenaByteLimit>[0]): number {
  const bytes = Math.min(96 * 1024 * 1024 * budgetMb / 512, arenaByteLimit(limits));
  return Math.max(1, Math.floor(bytes / POINT_PAGE_BYTES));
}

export function packPoint(words: Uint32Array, index: number, x: number, y: number, z: number, classification: number, flags: number, rgba: number): void {
  const i = index * 3;
  words[i] = (x & 65535) | ((y & 65535) << 16);
  words[i + 1] = (z & 65535) | ((classification & 255) << 16) | ((flags & 255) << 24);
  words[i + 2] = rgba;
}

export function quantizePoint(position: ArrayLike<number>, { min, max }: Bounds): Vec3 {
  const axis = (i: 0 | 1 | 2) => {
    const size = max[i] - min[i];
    return size > 0 ? Math.round(Math.min(1, Math.max(0, (position[i]! - min[i]) / size)) * 65535) : 0;
  };
  return [axis(0), axis(1), axis(2)];
}

export function pointTransform({ min, max }: Bounds, zUp = false): ChunkTransform64 {
  const x = (max[0] - min[0]) / 65535;
  const y = (max[1] - min[1]) / 65535;
  const z = (max[2] - min[2]) / 65535;
  return {
    linear: new Float64Array(zUp ? [x, 0, 0, 0, 0, z, 0, -y, 0] : [x, 0, 0, 0, y, 0, 0, 0, z]),
    translation: new Float64Array(zUp ? [min[0], min[2], -min[1]] : min),
  };
}

export function lasColorShift(colors: ArrayLike<number>): 0 | 8 {
  for (let i = 0; i < colors.length; i++) if (colors[i]! > 255) return 8;
  return 0;
}

export function lasChannel8(value: number, shift: 0 | 8): number {
  return Math.min(255, value >> shift);
}

export function clearProvisionalPointColors(points: Uint32Array): void {
  for (let i = 2; i < points.length; i += 3) points[i] = points[i]! & 0xff000000;
}

export function rgba8(r: number, g: number, b: number, a = 255): number {
  return ((r & 255) | ((g & 255) << 8) | ((b & 255) << 16) | ((a & 255) << 24)) >>> 0;
}
