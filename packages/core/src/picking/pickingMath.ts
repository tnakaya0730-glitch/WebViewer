import { unprojectReversedZ } from '../camera/projection';
import type { Vec3 } from '../scene/layerTransform';

export interface FrameSnapshot {
  frameId: number;
  cameraPos64: Float64Array;
  cameraRot64: Float64Array;
  fovYRad: number;
  near: number;
  canvasW: number;
  canvasH: number;
  internalW: number;
  internalH: number;
  activeScale: number;
  splatGeneration: number;
  targetsGeneration: number;
}

export function pickPixel(u: number, v: number, width: number, height: number): [number, number] {
  return [Math.max(0, Math.min(width - 1, Math.floor(u * width))), Math.max(0, Math.min(height - 1, Math.floor(v * height)))];
}

export function pickMatrix(x: number, y: number, width: number, height: number): Float32Array<ArrayBuffer> {
  return new Float32Array([width, height, width - 2 * x - 1, 2 * y + 1 - height]);
}

export function chooseDepth(depths: ArrayLike<number>): number {
  if (depths[4]! > 0) return 4;
  let index = -1;
  for (let i = 0; i < 9; i++) if (depths[i]! > (index < 0 ? 0 : depths[index]!)) index = i;
  return index;
}

export function rotateQuaternion(rotation: ArrayLike<number>, p: ArrayLike<number>): Vec3 {
  const [x, y, z, w] = [rotation[0]!, rotation[1]!, rotation[2]!, rotation[3]!];
  const [px, py, pz] = [p[0]!, p[1]!, p[2]!];
  const tx = 2 * (y * pz - z * py), ty = 2 * (z * px - x * pz), tz = 2 * (x * py - y * px);
  return [px + w*tx + y*tz - z*ty, py + w*ty + z*tx - x*tz, pz + w*tz + x*ty - y*tx];
}

export function unprojectPixel(frame: FrameSnapshot, x: number, y: number, depth: number) {
  const ndcX = ((x + 0.5) / frame.internalW) * 2 - 1;
  const ndcY = 1 - ((y + 0.5) / frame.internalH) * 2;
  const view = unprojectReversedZ(ndcX, ndcY, depth, frame.fovYRad, frame.canvasW / frame.canvasH, frame.near);
  const offset = rotateQuaternion(frame.cameraRot64, view);
  return {
    worldPosition: offset.map((value, i) => value + frame.cameraPos64[i]!) as Vec3,
    distanceM: Math.hypot(...offset),
  };
}

export function splatPickReference(alphas: readonly number[], depths: readonly number[], opaqueDepth: number): number {
  let logT = 0;
  for (let i = alphas.length - 1; i >= 0; i--) {
    const alpha = Math.min(0.99, alphas[i]!);
    if (alpha < 1 / 255 || depths[i]! <= opaqueDepth) continue;
    logT += Math.log1p(-alpha);
    if (logT < Math.log(0.5)) return i;
  }
  return -1;
}
