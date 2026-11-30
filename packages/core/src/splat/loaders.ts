import type { AssetLoadErrorCode } from '../api/types';
import { PAGE_ELEMENTS } from '../gpu/arenaAllocator';
import { SceneAssetError } from '../scene/assetError';
import { ANTIALIASED, SH_DC, encodeSh, packColorOpacity, packQuaternion, writeStreamA, writeStreamB,
  writeStreamC, type Quaternion, type Vec3 } from './splatPacking';
import type { SplatDataset } from './syntheticSplats';

export const MAX_FILE_BYTES = 500 * 1024 * 1024;
export const MAX_SPLAT_POINTS = 3_000_000;
const MAX_HEADER_BYTES = 1024 * 1024;

export class SplatLoadError extends SceneAssetError {
  constructor(code: AssetLoadErrorCode, message: string) {
    super(code, message);
    this.name = 'SplatLoadError';
  }
}

function fail(code: AssetLoadErrorCode, message: string): never {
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

const yieldDecode = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface PlyElement {
  name: string;
  count: number;
  properties: Map<string, number>;
}

const plyNames = [
  'x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
  'rot_1', 'rot_2', 'rot_3', 'rot_0',
];

function readPlyHeader(header: Uint8Array) {
  const decoded = new TextDecoder('utf-8', { ignoreBOM: true }).decode(header);
  if (!/^ply\r?\n/.test(decoded)) fail('bad_header', 'Missing PLY magic.');
  const end = /^end_header\r?\n/m.exec(decoded);
  if (!end) fail('bad_header', 'Missing PLY end_header.');
  const body = new TextEncoder().encode(decoded.slice(0, end.index + end[0].length)).length;
  const lines = decoded.slice(0, end.index).split(/\r?\n/);
  if (!/^format binary_little_endian 1\.0\s*$/.test(lines[1] ?? '')) {
    fail('unsupported_format', 'Only PLY binary_little_endian 1.0 is supported.');
  }
  const elements: PlyElement[] = [];
  let element: PlyElement | undefined;
  for (const line of lines.slice(2)) {
    const [kind, first, second, ...rest] = line.trim().split(/\s+/);
    if (!kind || kind === 'comment' || kind === 'obj_info') continue;
    if (kind === 'element' && first && /^[0-9]+$/.test(second ?? '') && !rest.length) {
      const count = Number(second);
      if (!Number.isSafeInteger(count)) fail('bad_header', 'Invalid PLY element count.');
      element = { name: first, count, properties: new Map() };
      elements.push(element);
    } else if (kind === 'property' && element) {
      if (first !== 'float' && first !== 'float32') fail('unsupported_format', 'Only float PLY properties are supported.');
      if (!second || element.properties.has(second) || rest.length) fail('bad_header', 'Invalid PLY property.');
      element.properties.set(second, element.properties.size * 4);
    } else {
      fail('bad_header', 'Malformed PLY header.');
    }
  }
  let offset = body;
  let vertex: PlyElement | undefined;
  let vertexOffset = 0;
  for (const e of elements) {
    if (e.name === 'vertex') {
      if (vertex) fail('bad_header', 'Multiple PLY vertex elements.');
      vertex = e;
      vertexOffset = offset;
    }
    offset += e.count * e.properties.size * 4;
  }
  if (!vertex || !vertex.count || plyNames.some((name) => !vertex.properties.has(name))) {
    fail('bad_header', 'Missing PLY splat attributes.');
  }
  if (vertex.count > MAX_SPLAT_POINTS) fail('too_large', 'PLY exceeds 3,000,000 splats.');
  const restNames = [...vertex.properties.keys()].filter((name) => name.startsWith('f_rest_'));
  const channels = restNames.length / 3;
  if (![0, 3, 8, 15].includes(channels)) fail('bad_header', 'Invalid PLY spherical harmonics degree.');
  const sh = Array.from({ length: channels * 3 }, (_, i) => vertex.properties.get('f_rest_' + i));
  if (sh.some((value) => value === undefined)) fail('bad_header', 'Non-contiguous PLY spherical harmonics attributes.');
  return { vertex, vertexOffset, requiredBytes: offset, sh, channels };
}

async function loadPly(file: Blob, name: string): Promise<SplatDataset> {
  const { vertex, vertexOffset, requiredBytes, sh, channels } = readPlyHeader(
    new Uint8Array(await file.slice(0, MAX_HEADER_BYTES).arrayBuffer()),
  );
  if (requiredBytes > file.size) fail('truncated', 'PLY element data is incomplete.');
  const data = allocate(vertex.count, channels, name, true);
  data.formatVersion = 'ply-1.0';
  const floats = new Float32Array(data.a.buffer);
  const fields = plyNames.map((key) => vertex.properties.get(key)!);
  const stride = vertex.properties.size * 4;
  const coeffs = new Float32Array(45);
  const values = new Float32Array(fields.length);
  for (let start = 0; start < vertex.count; start += 16384) {
    const end = Math.min(start + 16384, vertex.count);
    const view = new DataView(await file.slice(vertexOffset + start * stride, vertexOffset + end * stride).arrayBuffer());
    for (let offset = 0; offset < view.byteLength; offset += stride) {
      for (let i = 0; i < fields.length; i++) values[i] = view.getFloat32(offset + fields[i]!, true);
      if (!values.every(Number.isFinite)) continue;
      let finite = true;
      for (let k = 0; k < channels; k++) {
        for (let channel = 0; channel < 3; channel++) {
          const value = view.getFloat32(offset + sh[channel * channels + k]!, true);
          coeffs[k * 3 + channel] = value;
          finite &&= Number.isFinite(value);
        }
      }
      if (!finite) continue;
      const rgb: Vec3 = [0.5 + SH_DC * values[3]!, 0.5 + SH_DC * values[4]!, 0.5 + SH_DC * values[5]!];
      const index = addPosition(data, floats, [values[0]!, values[1]!, values[2]!],
        packColorOpacity(rgb, 1 / (1 + Math.exp(-values[6]!))));
      writeStreamB(data.b, index, packQuaternion([values[10]!, values[11]!, values[12]!, values[13]!]),
        [values[7]!, values[8]!, values[9]!]);
      if (data.c) writeStreamC(data.c, index, coeffs);
    }
    await yieldDecode();
  }
  return finish(data);
}

function spzHeader(view: DataView) {
  if (view.getUint32(0, true) !== 0x5053474e) fail('bad_header', 'Missing NGSP magic.');
  const version = view.getUint32(4, true);
  const count = view.getUint32(8, true);
  const degree = view.getUint8(12);
  const fractionalBits = view.getUint8(13);
  const flags = view.getUint8(14);
  if ((version !== 2 && version !== 3) || (flags & ~ANTIALIASED) || view.getUint8(15) !== 0) {
    fail('unsupported_format', 'Unsupported SPZ version or flags.');
  }
  if (count > MAX_SPLAT_POINTS) fail('too_large', 'SPZ exceeds 3,000,000 splats.');
  if (!count || degree > 3 || fractionalBits > 23) fail('bad_header', 'Invalid SPZ header values.');
  const shBytes = ((degree + 1) ** 2 - 1) * 3;
  const rotationBytes = version === 2 ? 3 : 4;
  return { count, degree, version, fractionalBits, flags, shBytes, rotationBytes,
    byteLength: 16 + count * (16 + rotationBytes + shBytes) };
}

async function decompressSpz(file: Blob) {
  const reader = file.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const header = new Uint8Array(16);
  let headerSize = 0;
  let bytes: Uint8Array<ArrayBuffer> | null = null;
  let used = 16;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      let chunk = value;
      if (!bytes) {
        const remaining = Math.min(16 - headerSize, chunk.length);
        header.set(chunk.subarray(0, remaining), headerSize);
        headerSize += remaining;
        if (headerSize < 16) continue;
        bytes = new Uint8Array(spzHeader(new DataView(header.buffer)).byteLength);
        bytes.set(header);
        chunk = chunk.subarray(remaining);
      }
      if (used + chunk.length > bytes.length) fail('unsupported_format', 'Unexpected trailing SPZ data.');
      bytes.set(chunk, used);
      used += chunk.length;
    }
    if (!bytes || used !== bytes.length) fail('truncated', 'SPZ payload is incomplete.');
    return bytes;
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof SplatLoadError) throw error;
    fail('truncated', 'Could not decompress SPZ data.');
  } finally {
    reader.releaseLock();
  }
}

async function loadSpz(file: Blob, name: string): Promise<SplatDataset> {
  const magic = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  if (magic.length < 2) fail('truncated', 'SPZ gzip header is incomplete.');
  if (magic[0] !== 0x1f || magic[1] !== 0x8b) fail('unsupported_format', 'SPZ must use gzip.');
  const bytes = await decompressSpz(file);
  const view = new DataView(bytes.buffer);
  const { count, degree, version, fractionalBits, flags, shBytes, rotationBytes } = spzHeader(view);
  const data = allocate(count, degree, name, false);
  data.formatVersion = 'spz-v' + version;
  const floats = new Float32Array(data.a.buffer);
  const alphaOffset = 16 + count * 9;
  const colorOffset = alphaOffset + count;
  const scaleOffset = colorOffset + count * 3;
  const rotationOffset = scaleOffset + count * 3;
  const shOffset = rotationOffset + count * rotationBytes;
  const pos: Vec3 = [0, 0, 0];
  const rgb: Vec3 = [0, 0, 0];
  const scale: Vec3 = [0, 0, 0];
  const q: Quaternion = [0, 0, 0, 0];
  const factor = 2 ** -fractionalBits;
  for (let i = 0; i < count; i++) {
    if (i && i % 16384 === 0) await yieldDecode();
    const p = 16 + i * 9;
    const c = colorOffset + i * 3;
    const s = scaleOffset + i * 3;
    const r = rotationOffset + i * rotationBytes;
    for (let k = 0; k < 3; k++) {
      const byte = p + 3 * k;
      pos[k] = (((bytes[byte]! | (bytes[byte + 1]! << 8) | (bytes[byte + 2]! << 16)) << 8) >> 8) * factor;
      rgb[k] = 0.5 + SH_DC * ((bytes[c + k]! / 255 - 0.5) / 0.15);
      scale[k] = bytes[s + k]! / 16 - 10;
    }
    let packedRotation: number;
    if (version === 2) {
      for (let k = 0; k < 3; k++) q[k] = bytes[r + k]! / 127.5 - 1;
      q[3] = Math.sqrt(Math.max(0, 1 - q[0] ** 2 - q[1] ** 2 - q[2] ** 2));
      packedRotation = packQuaternion(q);
    } else {
      // SPZ v3 matches Stream B: largest index in bits 30–31, then three signed magnitudes.
      // The least-significant group encodes the last non-omitted component in XYZW order.
      packedRotation = view.getUint32(r, true);
    }
    addPosition(data, floats, pos, packColorOpacity(rgb, bytes[alphaOffset + i]! / 255));
    writeStreamB(data.b, i, packedRotation, scale, flags);
    if (data.c) {
      const target = i * 48;
      data.c.fill(128, target, target + 45);
      for (let k = 0; k < shBytes; k++) data.c[target + k] = encodeSh((bytes[shOffset + i * shBytes + k]! - 128) / 128);
    }
  }
  return finish(data);
}

export async function loadSplatFile(name: string, file: Blob, format?: 'ply' | 'spz'): Promise<SplatDataset> {
  if (file.size > MAX_FILE_BYTES) fail('too_large', 'Splat files must be at most 500 MiB.');
  if (format === 'ply' || (!format && /\.ply$/i.test(name))) return loadPly(file, name);
  if (format === 'spz' || (!format && /\.spz$/i.test(name))) return loadSpz(file, name);
  fail('unsupported_format', 'Only .ply and .spz splat files are supported.');
}
