import { SceneAssetError } from '../scene/assetError';
import type { ChunkTransform64 } from '../contracts/coordinates';
import { loadSog } from './sogLoader';
import type { SogRange } from './streamedSog';
import type { SplatDataset } from './syntheticSplats';
import { addPosition, allocate, finish } from './loaders';
import { ANTIALIASED, packColorOpacity, packQuaternion, writeStreamB, type Vec3 } from './splatPacking';
import type { WebpDecoder } from './webp';

const maxCacheBytes = 64 * 1024 * 1024;

export interface SogSlice {
  a: Uint32Array<ArrayBuffer>;
  b: Uint32Array<ArrayBuffer>;
  c: Uint8Array<ArrayBuffer> | null;
  chunk: ChunkTransform64;
}

const syntheticPrefix = 'data:application/vnd.webviewer.synthetic-sog+json,';
async function syntheticFile(url: string, signal: AbortSignal): Promise<SplatDataset> {
  const [id, level, count, min, max] = JSON.parse(decodeURIComponent(url.slice(syntheticPrefix.length))) as
    [number, number, number, Vec3, Vec3];
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(level) || !Number.isInteger(count) || count < 1 || count > 1_000_000 ||
      min?.length !== 3 || max?.length !== 3 || min.some((value, i) => !Number.isFinite(value) ||
        !Number.isFinite(max[i]) || value > max[i]!)) {
    throw new SceneAssetError('bad_header', 'Invalid synthetic SOG file.');
  }
  const data = allocate(count, 0, 'Synthetic Streamed SOG', false);
  const floats = new Float32Array(data.a.buffer);
  const scale: Vec3 = [-5, -5, -5], position: Vec3 = [0, 0, 0];
  const rotation = packQuaternion([0, 0, 0, 1]);
  const color = packColorOpacity([0.48, 0.65, 0.95], 0.64);
  let seed = Math.imul(id + 1, 0x9e3779b9) ^ Math.imul(level + 1, 0x85ebca6b);
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < count; i++) {
    if (i && i % 16_384 === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
    }
    for (let axis = 0; axis < 3; axis++) position[axis] = min[axis]! + random() * (max[axis]! - min[axis]!);
    addPosition(data, floats, position, color);
    writeStreamB(data.b, i, rotation, scale);
  }
  return finish(data);
}

interface Loading {
  readonly controller: AbortController;
  readonly result: Promise<SplatDataset>;
  demands: number;
}

// Transferred slices never detach the cached file.
export class SogFileCache {
  private readonly files = new Map<string, { data: SplatDataset; bytes: number }>();
  private readonly loading = new Map<string, Loading>();
  private bytes = 0;
  private fetching = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly loadOverride?: (url: string, signal: AbortSignal) => Promise<SplatDataset>,
    private readonly decodeWebp?: WebpDecoder) {}

  private async fetch<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (this.fetching >= 6) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.fetching++;
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.fetching--;
    }
  }

  private load(url: string, signal: AbortSignal): Promise<SplatDataset> {
    if (this.loadOverride) return this.loadOverride(url, signal);
    if (url.startsWith(syntheticPrefix)) return syntheticFile(url, signal);
    return loadSog({ url }, url, signal, this.decodeWebp, undefined, (task) => this.fetch(task, signal));
  }

  get residentBytes(): number { return this.bytes; }

  async slices(url: string, ranges: readonly SogRange[], signal: AbortSignal, model?: string): Promise<SogSlice[]> {
    signal.throwIfAborted();
    const cached = this.files.get(url);
    if (cached) {
      this.files.delete(url);
      this.files.set(url, cached);
      return this.copy(cached.data, ranges, model);
    }
    let job = this.loading.get(url);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const result = this.load(url, controller.signal).then((data) => {
        controller.signal.throwIfAborted();
        const bytes = data.a.buffer.byteLength + data.b.buffer.byteLength + (data.c?.buffer.byteLength ?? 0);
        if (bytes <= maxCacheBytes) {
          while (this.bytes + bytes > maxCacheBytes) {
            const [oldUrl, old] = this.files.entries().next().value!;
            this.files.delete(oldUrl);
            this.bytes -= old.bytes;
          }
          this.files.set(url, { data, bytes });
          this.bytes += bytes;
        }
        return data;
      }).finally(() => {
        if (this.loading.get(url)?.controller === controller) this.loading.delete(url);
      });
      job = { controller, result, demands: 0 };
      this.loading.set(url, job);
    }
    const demand = job;
    demand.demands++;
    return new Promise<SogSlice[]>((resolve, reject) => {
      const abort = () => {
        if (--demand.demands === 0) demand.controller.abort();
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      void demand.result.then((data) => {
        if (!signal.aborted) resolve(this.copy(data, ranges, model));
      }).catch(reject).finally(() => {
        signal.removeEventListener('abort', abort);
        if (!signal.aborted) demand.demands--;
      });
    });
  }

  private copy(data: SplatDataset, ranges: readonly SogRange[], model?: string): SogSlice[] {
    return ranges.map(({ offset, count }) => {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(count) || offset < 0 || count < 1 || offset + count > data.count) {
        throw new SceneAssetError('bad_header', 'Streamed SOG range exceeds its decoded file.');
      }
      const b = data.b.slice(offset * 4, (offset + count) * 4);
      if (model !== undefined) {
        const flag = model === 'antialiased' ? ANTIALIASED : 0;
        for (let i = 3; i < b.length; i += 4) b[i] = (b[i]! & ~ANTIALIASED) | flag;
      }
      return { a: data.a.slice(offset * 4, (offset + count) * 4), b,
        c: data.c?.slice(offset * 48, (offset + count) * 48) ?? null, chunk: data.chunks[0]! };
    });
  }
}
