import type { ChunkTransform64 } from '../contracts/coordinates';
import type { Bounds, Vec3 } from '../scene/streamingGeometry';

export const identityMatrix = () => new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
export const yUpToZUp = new Float64Array([1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1]);

export function multiply(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array<ArrayBuffer> {
  const result = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      for (let k = 0; k < 4; k++) result[col * 4 + row]! += a[k * 4 + row]! * b[col * 4 + k]!;
    }
  }
  return result;
}

export function transformPoint(m: ArrayLike<number>, [x, y, z]: Vec3): Vec3 {
  return [m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
    m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
    m[2]! * x + m[6]! * y + m[10]! * z + m[14]!];
}

export function translation(t: Vec3): Float64Array<ArrayBuffer> {
  const out = identityMatrix();
  out.set(t, 12);
  return out;
}

export function chunkAt(position: ArrayLike<number>): ChunkTransform64 {
  return { linear: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), translation: new Float64Array(position) };
}

export function emptyBounds(): Bounds {
  return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}

export function includePoint(bounds: Bounds, point: Vec3): void {
  for (const i of [0, 1, 2] as const) {
    bounds.min[i] = Math.min(bounds.min[i], point[i]);
    bounds.max[i] = Math.max(bounds.max[i], point[i]);
  }
}

export interface MeshPrimitive {
  positions: Float32Array<ArrayBuffer>;
  normals: Float32Array<ArrayBuffer>;
  colors: Uint32Array<ArrayBuffer>;
  features: Uint32Array<ArrayBuffer>;
  indices: Uint32Array<ArrayBuffer>;
}

export interface DecodedMesh {
  primitives: MeshPrimitive[];
  origin: Vec3;
  bounds: Bounds;
  parts: number;
}
