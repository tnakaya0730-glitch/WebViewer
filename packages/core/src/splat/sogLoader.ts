import { boundedResponse, fetchAsset, readAssetJson, SceneAssetError } from '../scene/assetError';
import { imageDimensions } from '../scene/imageDimensions';
import { MAX_FILE_BYTES } from './loaders';
import { addPosition, allocate, finish } from './splatFileData';
import { ANTIALIASED, encodeSh, packColorOpacity, packQuaternion, SH_DC, writeStreamB, type Quaternion, type Vec3 } from './splatPacking';
import { openSogZip } from './sogZip';
import type { SplatDataset } from './syntheticSplats';
import { decodeWebpRgba, type RgbaImage, type WebpDecoder } from './webp';

export const MAX_SOG_SPLAT_POINTS = 3_000_000;

type Files = { files: string[] };
type Codebook = Files & { codebook: number[] };
interface Meta {
  version: number;
  model?: string;
  count: number;
  means: Files & { mins: Vec3; maxs: Vec3 };
  scales: Codebook;
  quats: Files;
  sh0: Codebook;
  shN?: Codebook & { count: number; bands: number };
}

const invalid = (message: string): never => { throw new SceneAssetError('bad_header', message); };
const mib = 1024 * 1024;
const maxSide = 16_384;
const maxDecodeBytes = 640 * mib;
const metadataBytes = 64 * mib;
type FileReader = (name: string, maxBytes: number) => Promise<Blob>;
export type SogSource = { blob: Blob } | { url: string; meta?: unknown };

interface WaitingFile {
  bytes: number;
  admit(): void;
}

export class SogDecodeGate {
  private bytes = 0;
  private readonly waiting: WaitingFile[] = [];

  constructor(private readonly limit = 128 * mib) {}

  async run<T>(bytes: number, signal: AbortSignal | undefined, task: (shrink: (size: number) => void) => Promise<T>): Promise<T> {
    if (bytes > maxDecodeBytes) throw new SceneAssetError('too_large', 'SOG exceeds the per-file decode memory limit.');
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.waiting.splice(this.waiting.indexOf(file), 1);
        reject(signal?.reason);
        this.admit();
      };
      const file = { bytes, admit: () => {
        signal?.removeEventListener('abort', abort);
        resolve();
      } };
      this.waiting.push(file);
      signal?.addEventListener('abort', abort, { once: true });
      this.admit();
    });
    try {
      signal?.throwIfAborted();
      return await task((size) => {
        if (size > bytes) throw new RangeError('SOG memory estimate exceeded its reservation.');
        this.bytes -= bytes - size;
        bytes = size;
        this.admit();
      });
    } finally {
      this.bytes -= bytes;
      this.admit();
    }
  }

  private admit(): void {
    // FIFO prevents small files from indefinitely delaying an oversized file.
    while (this.waiting.length) {
      const file = this.waiting[0]!;
      if (this.bytes && this.bytes + file.bytes > this.limit) break;
      this.waiting.shift();
      this.bytes += file.bytes;
      file.admit();
    }
  }
}

// Each worker realm has its own gate. The one-job bulk lane and the eight-job splat-stream lane can each hold 128 MiB,
// or one oversized file up to the per-file cap. When both lanes fall back to the host they share this gate.
export const sogDecodeGate = new SogDecodeGate();

function sogUrlFiles(base: string, signal?: AbortSignal): FileReader {
  return async (name, maxBytes) => boundedResponse(await fetchAsset(new URL(name, base).href, signal), maxBytes, signal);
}

export async function openSogUrl(url: string, signal?: AbortSignal): Promise<{ meta: unknown; base: string; file: FileReader }> {
  const response = await fetchAsset(url, signal);
  const meta = await readAssetJson(await boundedResponse(response, metadataBytes, signal));
  const base = response.url || url;
  return { meta, base, file: sogUrlFiles(base, signal) };
}

export async function loadSog(source: SogSource, name: string, signal?: AbortSignal,
  decode: WebpDecoder = decodeWebpRgba, modelOverride?: string, gate = sogDecodeGate): Promise<SplatDataset> {
  let meta: unknown, file: FileReader;
  if ('url' in source) {
    if (source.meta === undefined) ({ meta, file } = await openSogUrl(source.url, signal));
    else {
      meta = source.meta;
      file = sogUrlFiles(source.url, signal);
    }
  } else {
    if (source.blob.size > MAX_FILE_BYTES) throw new SceneAssetError('too_large', 'SOG exceeds 500 MiB.');
    file = await openSogZip(source.blob, signal);
    meta = await readAssetJson(await file('meta.json', metadataBytes));
  }
  return decodeSog(meta, file, name, signal, decode, modelOverride, gate);
}

interface Plane { blob: Blob; width: number; height: number }

function maxPlaneArea(count: number, width: number, height: number): number {
  return Math.max(count + 4 * (width + height) + 64, 2 * count + 65_536);
}

function decodeBytes(output: number, area: number, paletteArea: number, blobSizes: readonly number[]): number {
  const maxRgba = Math.max(2 * area, area + paletteArea) * 4;
  // A fetch, header probe, or ImageDecoder invocation can temporarily copy one compressed plane.
  return output + maxRgba + blobSizes.reduce((sum, size) => sum + size, 0) + Math.max(...blobSizes);
}

export async function decodeSog(raw: unknown, file: FileReader, name: string, signal?: AbortSignal,
  decode: WebpDecoder = decodeWebpRgba, modelOverride?: string, gate = sogDecodeGate): Promise<SplatDataset> {
  if (!raw || typeof raw !== 'object') return invalid('Missing SOG metadata.');
  const meta = raw as Meta;
  const model = modelOverride ?? meta.model;
  if (meta.version !== 2) throw new SceneAssetError('unsupported_format', 'SOG v' + String(meta.version) + ' is not supported in this build.');
  if (model === '2dgs') throw new SceneAssetError('unsupported_format', '2D Gaussian SOG models are unsupported.');
  if (meta.count > MAX_SOG_SPLAT_POINTS) throw new SceneAssetError('too_large', 'SOG exceeds 3,000,000 splats.');
  const finite = (a: unknown, size: number) => Array.isArray(a) && a.length === size && a.every(Number.isFinite);
  const files = (group: Files | undefined, count: number) => Array.isArray(group?.files) && group.files.length === count &&
    group.files.every((file) => typeof file === 'string' && file.length > 0);
  const sh = meta.shN, coefficients = sh ? [3, 8, 15][sh.bands - 1] : 0;
  if (!Number.isInteger(meta.count) || meta.count <= 0 || !files(meta.means, 2) ||
      !finite(meta.means.mins, 3) || !finite(meta.means.maxs, 3) || meta.means.mins.some((n, i) => n > meta.means.maxs[i]!) ||
      !files(meta.scales, 1) || !finite(meta.scales.codebook, 256) || !files(meta.quats, 1) ||
      !files(meta.sh0, 1) || !finite(meta.sh0.codebook, 256) ||
      (sh !== undefined && (!sh || !coefficients || !Number.isInteger(sh.count) || sh.count <= 0 || sh.count > 65536 ||
        !finite(sh.codebook, 256) || !files(sh, 2)))) return invalid('Invalid SOG metadata.');
  const areaLimit = maxPlaneArea(meta.count, maxSide, maxSide);
  const paletteWidth = sh ? 64 * coefficients! : 0, paletteHeight = sh ? Math.ceil(sh.count / 64) : 0;
  const paletteArea = paletteWidth * paletteHeight;
  const paths = [...meta.means.files, ...meta.sh0.files, ...meta.quats.files, ...meta.scales.files];
  const paletteIndex = paths.length;
  if (sh) paths.push(...sh.files);
  // Reserve before downloading. The per-plane encoded allowances bound downloads even without Content-Length.
  const blobLimits = paths.map((_, i) => (i === paletteIndex ? paletteArea : areaLimit) * 4 + mib);
  const output = meta.count * (sh ? 80 : 32);
  return gate.run(decodeBytes(output, areaLimit, paletteArea, blobLimits), signal, async (shrink) => {
    const planes: Plane[] = [];
    for (const [i, path] of paths.entries()) {
      const maxBytes = blobLimits[i]!;
      signal?.throwIfAborted();
      const blob = await file(path, maxBytes);
      if (blob.size > maxBytes) throw new SceneAssetError('too_large', 'SOG compressed plane exceeds the byte limit.');
      const [width, height] = imageDimensions(new Uint8Array(await blob.arrayBuffer()), 'image/webp', maxSide);
      signal?.throwIfAborted();
      planes.push({ blob, width, height });
    }
    const { width, height } = planes[0]!;
    const area = width * height;
    if (area < meta.count || area > maxPlaneArea(meta.count, width, height) || planes.some((plane, i) =>
      i === paletteIndex ? plane.width !== paletteWidth || plane.height !== paletteHeight :
        plane.width !== width || plane.height !== height)) {
      return invalid('SOG texture dimensions disagree with the declared splat count or palette.');
    }
    shrink(decodeBytes(output, area, paletteArea, planes.map(({ blob }) => blob.size)));
    const image = async (index: number): Promise<RgbaImage> => {
      signal?.throwIfAborted();
      const { blob, width, height } = planes[index]!;
      const result = await decode(blob, width, height);
      signal?.throwIfAborted();
      if (result.width !== width || result.height !== height || result.rgba.length !== width * height * 4) {
        return invalid('Invalid SOG decoded image dimensions.');
      }
      return result;
    };
    const data = allocate(meta.count, coefficients ?? 0, name, true);
    data.formatVersion = 'sog-v2';
    const each = async (write: (i: number, p: number) => void) => {
      for (let i = 0; i < meta.count; i++) {
        if (i && i % 16_384 === 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          signal?.throwIfAborted();
        }
        write(i, i * 4);
      }
    };
    await (async () => {
      const low = (await image(0)).rgba, high = (await image(1)).rgba;
      const pos: Vec3 = [0, 0, 0], floats = new Float32Array(data.a.buffer);
      await each((_i, p) => {
        for (let c = 0; c < 3; c++) {
          const fraction = ((high[p + c]! << 8) | low[p + c]!) / 65535;
          const v = meta.means.mins[c]! * (1 - fraction) + meta.means.maxs[c]! * fraction;
          pos[c] = Math.sign(v) * Math.expm1(Math.abs(v));
        }
        if (!pos.every((v) => Number.isFinite(Math.fround(v)))) return invalid('SOG position is outside the supported range.');
        addPosition(data, floats, pos, 0);
      });
    })();
    await (async () => {
      const sh0 = (await image(2)).rgba;
      const rgb: Vec3 = [0, 0, 0];
      await each((_i, p) => {
        for (let c = 0; c < 3; c++) rgb[c] = 0.5 + SH_DC * meta.sh0.codebook[sh0[p + c]!]!;
        data.a[p + 3] = packColorOpacity(rgb, sh0[p + 3]! / 255);
      });
    })();
    await (async () => {
      const quats = (await image(3)).rgba, scales = (await image(4)).rgba;
      const scale: Vec3 = [0, 0, 0], q: Quaternion = [0, 0, 0, 0];
      const flags = model === 'antialiased' ? ANTIALIASED : 0;
      await each((i, p) => {
        const omitted = quats[p + 3]! - 252;
        if (omitted < 0 || omitted > 3) return invalid('Invalid SOG quaternion mode.');
        let component = 0, sum = 0;
        for (let wxyz = 0; wxyz < 4; wxyz++) {
          if (wxyz === omitted) continue;
          const value = (quats[p + component++]! / 255 - 0.5) * Math.SQRT2;
          q[(wxyz + 3) % 4] = value;
          sum += value * value;
        }
        q[(omitted + 3) % 4] = Math.sqrt(Math.max(0, 1 - sum));
        for (let c = 0; c < 3; c++) scale[c] = meta.scales.codebook[scales[p + c]!]!;
        writeStreamB(data.b, i, packQuaternion(q), scale, flags);
      });
    })();
    if (sh && data.c) {
      const colors = data.c;
      const palette = (await image(paletteIndex)).rgba, labels = (await image(paletteIndex + 1)).rgba;
      await each((i, p) => {
        const label = labels[p]! | labels[p + 1]! << 8;
        if (label >= sh.count) return invalid('SOG spherical harmonic label exceeds its palette.');
        const at = label * coefficients! * 4, target = i * 48;
        colors.fill(128, target, target + 45);
        for (let k = 0; k < coefficients!; k++) {
          for (let c = 0; c < 3; c++) colors[target + k * 3 + c] = encodeSh(sh.codebook[palette[at + k * 4 + c]!]!);
        }
      });
    }
    return finish(data);
  });
}
