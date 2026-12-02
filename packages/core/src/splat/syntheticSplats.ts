import type { SplatShDegree } from '../api/types';
import type { ChunkTransform64 } from '../contracts/coordinates';
import { PAGE_ELEMENTS } from '../gpu/arenaAllocator';
import { packColorOpacity, packQuaternion, writeStreamA, writeStreamB, writeStreamC, type Vec3 } from './splatPacking';

export interface SplatDataset {
  count: number;
  a: Uint32Array<ArrayBuffer>;
  b: Uint32Array<ArrayBuffer>;
  c: Uint8Array<ArrayBuffer> | null;
  chunks: ChunkTransform64[];
  pageChunks: number[];
  bounds: { min: Vec3; max: Vec3 };
  name: string | null;
  warning?: string;
  formatVersion?: string;
  sourceSplatCount?: number;
  preview?: boolean;
  shDowngraded?: boolean;
  plyUpgradeReady?: boolean;
  sourceShDegree?: number;
}

export function isSplatScene(scene: string): boolean {
  return scene === 'splats' || scene === 'splats_occluded' || scene === 'integrated';
}

export function createSyntheticSplats(count: number, degree: SplatShDegree): SplatDataset {
  const a = new Uint32Array(count * 4);
  const b = new Uint32Array(count * 4);
  const c = degree === 3 ? new Uint8Array(count * 48) : null;
  const floats = new Float32Array(a.buffer);
  const chunks: ChunkTransform64[] = [];
  const pageChunks: number[] = [];
  const logScale: Vec3 = [0, 0, 0];
  const pos: Vec3 = [0, 0, 0];
  const rgb: Vec3 = [0, 0, 0];
  const sh = new Float32Array(45);
  const sizeFactor = Math.sqrt(100_000 / count);
  let seed = 27931;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < count; i++) {
    const page = i >>> 16;
    const azimuth = 2 * Math.PI * (page + random()) / Math.ceil(count / PAGE_ELEMENTS);
    const height = 2 * random() - 1;
    const radial = Math.sqrt(Math.max(0, 1 - height ** 2));
    const shell = Math.floor(random() * 4);
    const radius = 2.3 + 0.43 * shell + (random() - 0.5) * 0.32;
    if (i % PAGE_ELEMENTS === 0) {
      const angle = 2 * Math.PI * (page + 0.5) / Math.ceil(count / PAGE_ELEMENTS);
      chunks.push({
        linear: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
        translation: new Float64Array([1.8 * Math.cos(angle), 0, 1.8 * Math.sin(angle)]),
      });
      pageChunks.push(page);
    }
    const translation = chunks[page]!.translation;
    pos[0] = radius * radial * Math.cos(azimuth) - translation[0]!;
    pos[1] = height * radius * 0.8;
    pos[2] = radius * radial * Math.sin(azimuth) - translation[2]!;
    rgb[0] = 0.51 + 0.41 * Math.cos(azimuth + 0.25 * shell);
    rgb[1] = 0.53 + 0.36 * Math.cos(azimuth + 2.0);
    rgb[2] = 0.64 + 0.29 * Math.cos(azimuth + 4.0 + height);
    writeStreamA(a, floats, i, pos, packColorOpacity(rgb, 0.14 + 0.29 * random()));
    const scale = (0.65 + 0.8 * random()) * sizeFactor;
    logScale[0] = Math.log(scale * 0.072);
    logScale[1] = Math.log(scale * 0.025);
    logScale[2] = Math.log(scale * 0.011);
    const angle = Math.PI * random();
    writeStreamB(b, i, packQuaternion([Math.sin(angle) * 0.6, 0, Math.sin(angle) * 0.8, Math.cos(angle)]), logScale);
    if (c) {
      for (let k = 0; k < 45; k++) sh[k] = (random() - 0.5) * 0.24;
      writeStreamC(c, i, sh);
    }
    // Keep positions identical in SH0 and SH3.
    else for (let k = 0; k < 45; k++) random();
  }
  return { count, a, b, c, chunks, pageChunks, bounds: { min: [-4, -4, -4], max: [4, 4, 4] }, name: null };
}
