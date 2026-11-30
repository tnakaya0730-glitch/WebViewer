import type { LayerTransform } from '../api/types';
import type { ChunkTransform64 } from '../contracts/coordinates';

export type Vec3 = [number, number, number];
export interface Bounds { min: Vec3; max: Vec3 }

export function identityLayerTransform(): LayerTransform {
  return { pivot: [0, 0, 0], translation: [0, 0, 0], rotationDeg: [0, 0, 0], scale: 1 };
}

export function layerAffine(transform: LayerTransform): ChunkTransform64 {
  const [yaw, pitch, roll] = transform.rotationDeg.map((deg) => deg * (Math.PI / 180)) as Vec3;
  const [cy, sy, cx, sx, cz, sz] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch), Math.cos(roll), Math.sin(roll)] as const;
  const linear = new Float64Array([
    cy * cz + sy * sx * sz, -cy * sz + sy * sx * cz, sy * cx,
    cx * sz, cx * cz, -sx,
    -sy * cz + cy * sx * sz, sy * sz + cy * sx * cz, cy * cx,
  ].map((value) => value * transform.scale));
  const pivot = applyAffine({ linear, translation: new Float64Array(3) }, transform.pivot);
  return { linear, translation: new Float64Array(transform.pivot.map((value, i) => value + transform.translation[i]! - pivot[i]!)) };
}

export function applyAffine(affine: ChunkTransform64, p: ArrayLike<number>): Vec3 {
  const { linear: m, translation: t } = affine;
  return [0, 1, 2].map((i) => m[3*i]! * p[0]! + m[3*i+1]! * p[1]! + m[3*i+2]! * p[2]! + t[i]!) as Vec3;
}

export function worldPosition(transform: LayerTransform, p: Vec3): Vec3 {
  const affine = layerAffine(transform);
  const relative = p.map((value, i) => value - transform.pivot[i]!);
  return applyAffine({ linear: affine.linear, translation: new Float64Array(transform.pivot.map((value, i) => value + transform.translation[i]!)) }, relative);
}

export function localPosition(transform: LayerTransform, p: Vec3): Vec3 {
  const { linear: m } = layerAffine(transform);
  const [x, y, z] = p.map((value, i) => value - transform.pivot[i]! - transform.translation[i]!) as Vec3;
  const reciprocal = 1 / (transform.scale * transform.scale);
  return [0, 1, 2].map((i) => (m[i]! * x + m[i+3]! * y + m[i+6]! * z) * reciprocal + transform.pivot[i]!) as Vec3;
}

export function composeLayerTransform(transform: LayerTransform, base: ChunkTransform64): ChunkTransform64 {
  const { linear: m } = layerAffine(transform);
  const b = base.linear;
  const linear = new Float64Array(9);
  for (let row = 0; row < 9; row += 3) {
    for (let col = 0; col < 3; col++) {
      linear[row + col] = m[row]! * b[col]! + m[row+1]! * b[col+3]! + m[row+2]! * b[col+6]!;
    }
  }
  return { linear, translation: new Float64Array(worldPosition(transform, [base.translation[0]!, base.translation[1]!, base.translation[2]!])) };
}

export function transformBounds(transform: LayerTransform, bounds: Bounds): Bounds {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const x of [bounds.min[0], bounds.max[0]]) {
    for (const y of [bounds.min[1], bounds.max[1]]) {
      for (const z of [bounds.min[2], bounds.max[2]]) {
        const point = worldPosition(transform, [x, y, z]);
        for (let i = 0; i < 3; i++) {
          min[i] = Math.min(min[i]!, point[i]!);
          max[i] = Math.max(max[i]!, point[i]!);
        }
      }
    }
  }
  return { min, max };
}
