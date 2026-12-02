import { ANTIALIASED, SH_DC, encodeSh, packColorOpacity, packQuaternion, writeStreamB, type Quaternion, type Vec3 } from './splatPacking';
import { addPosition, allocate, fail, finish, SplatLoadError } from './splatFileData';
import { loadPlyFile, probePlyHeader } from './plyLoader';
import { planStaticSplatFileLoad } from './staticSplatPlan';
import type { SplatDataset } from './syntheticSplats';

export { addPosition, allocate, finish, SplatLoadError } from './splatFileData';
export const MAX_FILE_BYTES = 500 * 1024 * 1024;
export const MAX_SPZ_SPLAT_POINTS = 3_000_000;

const yieldDecode = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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
  if (count > MAX_SPZ_SPLAT_POINTS) fail('too_large', 'SPZ exceeds 3,000,000 splats.');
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
  if (format === 'ply' || (!format && /\.ply$/i.test(name))) {
    const header = await probePlyHeader(file);
    const plan = planStaticSplatFileLoad(header, { vramBudgetMb: 512 });
    return loadPlyFile(file, name, header, plan);
  }
  if (file.size > MAX_FILE_BYTES) fail('too_large', 'Splat files must be at most 500 MiB.');
  if (format === 'spz' || (!format && /\.spz$/i.test(name))) return loadSpz(file, name);
  fail('unsupported_format', 'Only .ply and .spz splat files are supported.');
}
