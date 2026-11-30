import type { CompressedTextureFormat, DecoderCapabilityEntry } from '../api/types';
import type { MeshImage } from '../mesh/meshGeometry';
import { SceneAssetError } from '../scene/assetError';
import type createBasis from '../../vendor/basis/basis_transcoder.mjs';
import { initializeDecoder, wasmBytes } from './wasm';

export const MAX_KTX2_BYTES = 32 * 1024 * 1024;
const magic = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];
const formats = { cTFETC2_RGBA: 1, cTFBC7_RGBA: 6, cTFASTC_4x4_RGBA: 10, cTFRGBA32: 13 };
const targets = { 'bc7-rgba-unorm': formats.cTFBC7_RGBA, 'astc-4x4-unorm': formats.cTFASTC_4x4_RGBA,
  'etc2-rgba8unorm': formats.cTFETC2_RGBA };
const invalid = (): never => { throw new SceneAssetError('bad_header', 'Invalid or unsupported Basis KTX2 texture.'); };

export function validateKtx2(data: Uint8Array): { width: number; height: number; levels: number } {
  if (data.length > MAX_KTX2_BYTES) throw new SceneAssetError('too_large', 'KTX2 exceeds 32 MiB.');
  if (data.length < 104 || magic.some((value, i) => value !== data[i])) return invalid();
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u32 = (offset: number) => view.getUint32(offset, true);
  const width = u32(20), height = u32(24), levels = u32(40);
  const end = 80 + 24 * levels;
  const dfd = u32(48), dfdLength = u32(52);
  const kvd = u32(56), kvdLength = u32(60);
  const sgd = view.getBigUint64(64, true), sgdLength = view.getBigUint64(72, true);
  if (u32(12) !== 0 || u32(16) !== 1 || width < 1 || width > 8192 || height < 1 || height > 8192 ||
      u32(28) !== 0 || u32(32) !== 0 || u32(36) !== 1 || levels < 1 || levels > 14 ||
      levels > 1 + Math.floor(Math.log2(Math.max(width, height))) || u32(44) > 2 || end > data.length ||
      dfd < end || dfdLength < 16 || dfd + dfdLength > data.length || u32(dfd) !== dfdLength ||
      (data[dfd + 12] !== 163 && data[dfd + 12] !== 166)) return invalid();
  if ((kvdLength && (kvd < dfd + dfdLength || kvd + kvdLength > data.length)) ||
      (sgdLength && (sgd < BigInt(Math.max(dfd + dfdLength, kvd + kvdLength)) || sgd + sgdLength > BigInt(data.length)))) return invalid();
  const metadataEnd = BigInt(Math.max(dfd + dfdLength, kvdLength ? kvd + kvdLength : 0,
    sgdLength ? Number(sgd + sgdLength) : 0));
  for (let level = 0; level < levels; level++) {
    const offset = view.getBigUint64(80 + level * 24, true);
    const length = view.getBigUint64(88 + level * 24, true);
    if (offset < metadataEnd || length === 0n || offset + length > BigInt(data.length)) return invalid();
  }
  return { width, height, levels };
}

export function selectCompressedTextureFormat(features: Pick<GPUSupportedFeatures, 'has'>): CompressedTextureFormat | null {
  if (features.has('texture-compression-bc')) return 'bc7-rgba-unorm';
  if (features.has('texture-compression-astc')) return 'astc-4x4-unorm';
  if (features.has('texture-compression-etc2')) return 'etc2-rgba8unorm';
  return null;
}

export type Ktx2Decoder = (data: Uint8Array, target: CompressedTextureFormat | null) => Promise<MeshImage>;
export function createKtx2Decoder(wasmBinary?: Uint8Array, factory?: typeof createBasis,
  report?: (entry: DecoderCapabilityEntry) => void): Ktx2Decoder {
  let ready: ReturnType<typeof createBasis> | undefined;
  return async (data, target) => {
    const { width, height, levels } = validateKtx2(data);
    const module = await (ready ??= initializeDecoder('Basis KTX2', async () => {
      const create = factory ?? (await import('../../vendor/basis/basis_transcoder.mjs')).default;
      const binary = wasmBinary ?? await wasmBytes((await import('../../vendor/basis/basis_transcoder.wasm?url')).default);
      const result = await create({ wasmBinary: binary });
      result.initializeBasis();
      for (const [key, value] of Object.entries(formats)) {
        if (result.transcoder_texture_format[key]?.value !== value) throw new Error('Unexpected Basis texture format ' + key);
      }
      return result;
    }, report));
    const file = new module.KTX2File(data);
    try {
      if (!file.isValid() || file.isHDR() || file.getFaces() !== 1 || file.getLayers() !== 0 || !file.startTranscoding()) {
        return invalid();
      }
      const transcode = (level: number, format: number, size: number) => {
        if (file.getImageTranscodedSizeInBytes(level, 0, 0, format) !== size) return invalid();
        const bytes = new Uint8Array(size);
        if (!file.transcodeImage(bytes, level, 0, 0, format, 0, -1, -1)) return invalid();
        return bytes;
      };
      const tail = Math.floor(Math.log2(width / 512));
      if (target && width === height && tail >= 0 && width >> tail === 512 && levels === tail + 10) {
        const mipLevels = Array.from({ length: 10 }, (_, mip) =>
          transcode(tail + mip, targets[target], Math.ceil((512 >> mip) / 4) ** 2 * 16));
        return { kind: 'compressed', format: target, width: 512, height: 512, mipLevels };
      }
      const level = Math.max(0, Math.min(levels - 1, Math.floor(Math.log2(Math.min(width, height) / 512))));
      const w = Math.max(1, width >> level), h = Math.max(1, height >> level);
      return { kind: 'rgba', width: w, height: h, bytes: transcode(level, formats.cTFRGBA32, w * h * 4) };
    } finally {
      try { file.close(); } finally { file.delete(); }
    }
  };
}
