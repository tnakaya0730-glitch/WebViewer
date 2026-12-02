import type { AssetLoadErrorCode } from '../api/types';
import { PAGE_ELEMENTS } from '../gpu/arenaAllocator';
import { SceneAssetError } from '../scene/assetError';
import { writeStreamA, type Vec3 } from './splatPacking';
import type { SplatDataset } from './syntheticSplats';

export class SplatLoadError extends SceneAssetError {
  constructor(code: AssetLoadErrorCode, message: string) {
    super(code, message);
    this.name = 'SplatLoadError';
  }
}

export function fail(code: AssetLoadErrorCode, message: string): never {
  throw new SplatLoadError(code, message);
}

export function allocate(count: number, degree: number, name: string, ply: boolean): SplatDataset {
  return {
    count: 0, a: new Uint32Array(count * 4), b: new Uint32Array(count * 4),
    c: degree ? new Uint8Array(count * 48) : null,
    chunks: [{
      linear: new Float64Array([1, 0, 0, 0, ply ? -1 : 1, 0, 0, 0, ply ? -1 : 1]),
      translation: new Float64Array(3),
    }],
    pageChunks: [],
    bounds: { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] },
    name,
  };
}

export function addPosition(data: SplatDataset, floats: Float32Array, pos: Vec3, rgba: number): number {
  const index = data.count++;
  writeStreamA(data.a, floats, index, pos, rgba);
  const linear = data.chunks[0]!.linear;
  for (let i = 0; i < 3; i++) {
    const world = pos[i]! * linear[i * 4]!;
    data.bounds.min[i] = Math.min(data.bounds.min[i]!, world);
    data.bounds.max[i] = Math.max(data.bounds.max[i]!, world);
  }
  return index;
}

export function finish(data: SplatDataset): SplatDataset {
  if (data.count === 0) fail('bad_header', 'The file contains no finite splats.');
  data.a = data.a.subarray(0, data.count * 4);
  data.b = data.b.subarray(0, data.count * 4);
  data.c = data.c?.subarray(0, data.count * 48) ?? null;
  data.pageChunks = Array<number>(Math.ceil(data.count / PAGE_ELEMENTS)).fill(0);
  if (data.bounds.max.some((v, i) => Math.max(Math.abs(v), Math.abs(data.bounds.min[i]!), v - data.bounds.min[i]!) > 4096)) {
    data.warning = 'The scene exceeds the 4,096-meter chunk-local range. Large coordinates may lose precision.';
  }
  return data;
}

