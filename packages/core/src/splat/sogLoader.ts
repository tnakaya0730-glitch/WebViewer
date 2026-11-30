import { boundedResponse, fetchAsset, readAssetJson, SceneAssetError } from '../scene/assetError';
import { imageDimensions } from '../scene/imageDimensions';
import { addPosition, allocate, finish, MAX_FILE_BYTES, MAX_SPLAT_POINTS } from './loaders';
import { ANTIALIASED, encodeSh, packColorOpacity, packQuaternion, SH_DC, writeStreamB, type Quaternion, type Vec3 } from './splatPacking';
import { openSogZip } from './sogZip';
import type { SplatDataset } from './syntheticSplats';
import { decodeWebpRgba, type RgbaImage, type WebpDecoder } from './webp';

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
type FileReader = (name: string) => Promise<Blob>;
export type ScheduleFetch = <T>(task: () => Promise<T>) => Promise<T>;
const immediately: ScheduleFetch = (task) => task();
export type SogSource = { blob: Blob } | { url: string; meta?: unknown };

export function sogUrlFiles(base: string, signal?: AbortSignal, schedule: ScheduleFetch = immediately): FileReader {
  return (name) => schedule(async () =>
    boundedResponse(await fetchAsset(new URL(name, base).href, signal), MAX_FILE_BYTES, signal));
}

export async function openSogUrl(url: string, signal?: AbortSignal,
  schedule: ScheduleFetch = immediately): Promise<{ meta: unknown; base: string; file: FileReader }> {
  const { meta, base } = await schedule(async () => {
    const response = await fetchAsset(url, signal);
    return { meta: await readAssetJson(await boundedResponse(response, 64 * 1024 * 1024, signal)), base: response.url || url };
  });
  return { meta, base, file: sogUrlFiles(base, signal, schedule) };
}

export async function loadSog(source: SogSource, name: string, signal?: AbortSignal,
  decode: WebpDecoder = decodeWebpRgba, modelOverride?: string, schedule: ScheduleFetch = immediately): Promise<SplatDataset> {
  let meta: unknown, file: FileReader;
  if ('url' in source) {
    if (source.meta === undefined) ({ meta, file } = await openSogUrl(source.url, signal, schedule));
    else {
      meta = source.meta;
      file = sogUrlFiles(source.url, signal, schedule);
    }
  } else {
    if (source.blob.size > MAX_FILE_BYTES) throw new SceneAssetError('too_large', 'SOG exceeds 500 MiB.');
    file = await openSogZip(source.blob, signal);
    meta = await readAssetJson(await file('meta.json'));
  }
  return decodeSog(meta, file, name, signal, decode, modelOverride);
}

export async function decodeSog(raw: unknown, file: FileReader, name: string, signal?: AbortSignal,
  decode: WebpDecoder = decodeWebpRgba, modelOverride?: string): Promise<SplatDataset> {
  if (!raw || typeof raw !== 'object') return invalid('Missing SOG metadata.');
  const meta = raw as Meta;
  const model = modelOverride ?? meta.model;
  if (meta.version !== 2) throw new SceneAssetError('unsupported_format', 'SOG v' + String(meta.version) + ' is not supported in this build.');
  if (model === '2dgs') throw new SceneAssetError('unsupported_format', '2D Gaussian SOG models are unsupported.');
  if (meta.count > MAX_SPLAT_POINTS) throw new SceneAssetError('too_large', 'SOG exceeds 3,000,000 splats.');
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
  const image = async (path: string): Promise<RgbaImage> => {
    const blob = await file(path);
    const buffer = await blob.arrayBuffer();
    const [width, height] = imageDimensions(new Uint8Array(buffer), 'image/webp');
    signal?.throwIfAborted();
    const result = await decode(blob, width, height);
    signal?.throwIfAborted();
    if (result.width !== width || result.height !== height || result.rgba.length !== width * height * 4) {
      return invalid('Invalid SOG decoded image dimensions.');
    }
    return result;
  };
  const [low, high, scales, quats, sh0] = await Promise.all([
    image(meta.means.files[0]!), image(meta.means.files[1]!), image(meta.scales.files[0]!),
    image(meta.quats.files[0]!), image(meta.sh0.files[0]!),
  ]);
  const [palette, labels] = sh ? await Promise.all([image(sh.files[0]!), image(sh.files[1]!)]) : [null, null];
  if (meta.count > low.width * low.height || [high, scales, quats, sh0, ...(labels ? [labels] : [])]
    .some((plane) => plane.width !== low.width || plane.height !== low.height) ||
      (sh && palette && (palette.width !== 64 * coefficients! || palette.height !== Math.ceil(sh.count / 64)))) {
    return invalid('SOG texture dimensions disagree.');
  }
  const data = allocate(meta.count, coefficients ?? 0, name, true);
  data.formatVersion = 'sog-v2';
  const floats = new Float32Array(data.a.buffer);
  const pos: Vec3 = [0, 0, 0], scale: Vec3 = [0, 0, 0], rgb: Vec3 = [0, 0, 0];
  const q: Quaternion = [0, 0, 0, 0];
  const flags = model === 'antialiased' ? ANTIALIASED : 0;
  for (let i = 0; i < meta.count; i++) {
    if (i && i % 16384 === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal?.throwIfAborted();
    }
    const p = i * 4;
    for (let c = 0; c < 3; c++) {
      const fraction = ((high.rgba[p + c]! << 8) | low.rgba[p + c]!) / 65535;
      const v = meta.means.mins[c]! * (1 - fraction) + meta.means.maxs[c]! * fraction;
      pos[c] = Math.sign(v) * Math.expm1(Math.abs(v));
      scale[c] = meta.scales.codebook[scales.rgba[p + c]!]!;
      rgb[c] = 0.5 + SH_DC * meta.sh0.codebook[sh0.rgba[p + c]!]!;
    }
    if (!pos.every((v) => Number.isFinite(Math.fround(v)))) return invalid('SOG position is outside the supported range.');
    const omitted = quats.rgba[p + 3]! - 252;
    if (omitted < 0 || omitted > 3) return invalid('Invalid SOG quaternion mode.');
    let component = 0, sum = 0;
    for (let wxyz = 0; wxyz < 4; wxyz++) {
      if (wxyz === omitted) continue;
      const value = (quats.rgba[p + component++]! / 255 - 0.5) * Math.SQRT2;
      q[(wxyz + 3) % 4] = value;
      sum += value * value;
    }
    q[(omitted + 3) % 4] = Math.sqrt(Math.max(0, 1 - sum));
    addPosition(data, floats, pos, packColorOpacity(rgb, sh0.rgba[p + 3]! / 255));
    writeStreamB(data.b, i, packQuaternion(q), scale, flags);
    if (sh && labels && palette && data.c) {
      const label = labels.rgba[p]! | labels.rgba[p + 1]! << 8;
      if (label >= sh.count) return invalid('SOG spherical harmonic label exceeds its palette.');
      const at = label * coefficients! * 4, target = i * 48;
      data.c.fill(128, target, target + 45);
      for (let k = 0; k < coefficients!; k++) {
        for (let c = 0; c < 3; c++) data.c[target + k * 3 + c] = encodeSh(sh.codebook[palette.rgba[at + k * 4 + c]!]!);
      }
    }
  }
  return finish(data);
}
