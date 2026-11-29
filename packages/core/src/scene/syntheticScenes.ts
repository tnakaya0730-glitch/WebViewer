import type { ViewerSettings } from '../api/types';
import type { Camera64 } from '../camera/camera64';
import type { ChunkTransform64 } from '../contracts/coordinates';
import { computeCameraRelativeMatrix } from './chunkTransform';

const identity = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
const origin = [0, 0, 0] as const;
export const SceneIds = {
  boxes: 0, points: 1, jitter: 2, zfight: 3, splats: 4, splats_occluded: 5,
  point_octree: 6, city_hlod: 7, integrated: 8,
} as const;
export const ChunkCount = 2;
export const OcclusionBoxes = new Float32Array([
  -1.15, -0.42, 2.85, 0.85,
  1.45, 0.55, 2.55, 0.73,
  0.12, -0.65, -2.95, 0.72,
  2.85, -0.32, -0.15, 0.74,
  -2.9, 0.28, 0.2, 0.65,
]);
export const InstanceBytes = 4 * Float32Array.BYTES_PER_ELEMENT;
export const JitterGridQuadCount = 1 + 2 * 21;

const zeroChunk = chunkAt(origin);
const jitterChunks = {
  100_000: chunkAt([1e5, 1e5, 0]),
  10_000_000: chunkAt([1e7, 1e7, 0]),
};
const nearPlane = chunkAt([0, 0, -5_000]);
const farPlane = chunkAt([0, 0, -5_000.01]);

function chunkAt(position: readonly number[]): ChunkTransform64 {
  return { linear: identity, translation: new Float64Array(position) };
}

type SceneSettings = Pick<ViewerSettings, 'scene' | 'jitterOffsetMeters'>;

export function resetSyntheticCamera(camera: Camera64, settings: SceneSettings): void {
  switch (settings.scene) {
    case 'boxes': camera.reset(origin, 40, 0.45, 0.4); break;
    case 'points': camera.reset(origin, 32, 0.25, 0.22); break;
    case 'jitter': camera.reset(jitterChunks[settings.jitterOffsetMeters].translation, 0.1); break;
    case 'zfight': camera.reset(nearPlane.translation, 5_000); break;
    case 'splats':
    case 'splats_occluded': camera.reset(origin, 9, 0.18, 0.12); break;
    case 'point_octree':
    case 'city_hlod':
    case 'integrated': camera.reset(origin, 15, 0.35, 0.32); break;
  }
}

export function writeSceneChunks(
  settings: SceneSettings & Pick<ViewerSettings, 'useRtc'>, camera: Camera64, target: Float32Array<ArrayBuffer>,
): void {
  if (settings.scene === 'zfight') {
    computeCameraRelativeMatrix(nearPlane, camera.position, target);
    computeCameraRelativeMatrix(farPlane, camera.position, target, 12);
  } else {
    // Jitter mode intentionally leaves the world translation in f32 for the shader to subtract.
    const jitter = settings.scene === 'jitter';
    const subtract = jitter && !settings.useRtc ? origin : camera.position;
    computeCameraRelativeMatrix(jitter ? jitterChunks[settings.jitterOffsetMeters] : zeroChunk, subtract, target);
  }
}

function randomSource(seed: number): () => number {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

export function writePointInstances(data: Float32Array): void {
  const random = randomSource(1387);
  for (let i = 0; i < data.length; i += 4) {
    const x = (random() - 0.5) * 36;
    const z = (random() - 0.5) * 36;
    const height = 2 * Math.sin(x * 0.24) * Math.cos(z * 0.22) + 1.6 * Math.sin((x + z) * 0.16);
    const jitter = random();
    data[i] = x;
    data[i + 1] = height + (jitter - 0.5) * 2.5;
    data[i + 2] = z;
    data[i + 3] = jitter;
  }
}

export function writeBoxInstances(data: Float32Array): void {
  const random = randomSource(2453);
  for (let i = 0; i < data.length; i += 4) {
    const x = (random() - 0.5) * 42;
    const z = (random() - 0.5) * 42;
    const size = 0.04 + random() * 0.36;
    data[i] = x;
    data[i + 1] = 1.5 * Math.sin((x + z) * 0.22) + (random() - 0.5) * 5;
    data[i + 2] = z;
    data[i + 3] = size;
  }
}
