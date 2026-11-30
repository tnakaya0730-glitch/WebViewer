import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import type BasisFactory from '../vendor/basis/basis_transcoder.mjs';
import { decodeGlb } from '../src/mesh/glbLoader';
import { compressedTextureLayerBytes, textureLayerBytes } from '../src/mesh/meshTextures';
import { createKtx2Decoder, selectCompressedTextureFormat, validateKtx2 } from '../src/workers/ktx2Decoder';

const fixtures = new URL('./fixtures/phase1c/', import.meta.url);
const read = async (name: string) => new Uint8Array(await readFile(new URL(name, fixtures)));
const wasm = new Uint8Array(await readFile(new URL('../vendor/basis/basis_transcoder.wasm', import.meta.url)));
// Use Node ESM so the vendored UMD fallback does not see Vitest's module shim.
const { default: createBasis } = createRequire(import.meta.url)('../vendor/basis/basis_transcoder.mjs') as
  { default: typeof BasisFactory };

describe('vendored Basis KTX2 decoding', () => {
  it('selects enabled formats in preference order', () => {
    const select = (...names: GPUFeatureName[]) => selectCompressedTextureFormat(new Set(names));
    expect(select('texture-compression-etc2', 'texture-compression-bc', 'texture-compression-astc')).toBe('bc7-rgba-unorm');
    expect(select('texture-compression-etc2', 'texture-compression-astc')).toBe('astc-4x4-unorm');
    expect(select('texture-compression-etc2')).toBe('etc2-rgba8unorm');
    expect(select()).toBeNull();
  });

  it('round-trips UASTC/Zstd and ETC1S/BasisLZ with the real WASM, initializes once, and uses the mip tail', async () => {
    const factory = vi.fn(createBasis);
    const ktx2 = createKtx2Decoder(wasm, factory);
    const run = async (name: string, compressed = false) => {
      const mesh = await decodeGlb(await read(name + '.glb'), { ktx2, ktx2Target: compressed ? 'bc7-rgba-unorm' : null });
      expect(mesh.compression).toEqual(['ktx2']);
      expect(mesh.textureCount).toBe(1);
      return mesh.primitives[0]!.material!.image!;
    };
    for (const name of ['uastc-512', 'uastc-1024', 'uastc-256', 'uastc-mask', 'etc1s-512']) {
      const rgba = await run(name);
      if (rgba.kind !== 'rgba') throw new Error('Expected RGBA output.');
      expect(rgba.width).toBe(name === 'uastc-256' ? 256 : 512);
      expect(rgba.height).toBe(rgba.width);
      const first = rgba.bytes.slice(0, 4), last = rgba.bytes.slice(-4);
      expect([...first]).toEqual([128, 128, 128, name === 'uastc-mask' ? 0 : 255]);
      expect([...last]).toEqual([128, 128, 128, 255]);
    }
    const native = await run('uastc-512', true);
    const tail = await run('uastc-1024', true);
    expect(tail).toEqual(native);
    for (const image of [native, await run('etc1s-512', true), await run('uastc-mask', true)]) {
      if (image.kind !== 'compressed') throw new Error('Expected native compressed output.');
      expect(image.mipLevels.map((mip) => mip.byteLength)).toEqual([262144, 65536, 16384, 4096, 1024, 256, 64, 16, 16, 16]);
      expect(image.mipLevels.reduce((sum, mip) => sum + mip.byteLength, 0)).toBe(compressedTextureLayerBytes);
    }
    expect((await run('uastc-256', true)).kind).toBe('rgba');
    expect(factory).toHaveBeenCalledTimes(1);
    expect(textureLayerBytes).toBe(1_398_100);
  });

  it('rejects malformed headers and mip indices before WASM initialization', async () => {
    const original = await read('etc1s-seed.ktx2');
    expect(validateKtx2(original)).toEqual({ width: 512, height: 512, levels: 10 });
    const corrupt = [[12, 1], [16, 2], [20, 8193], [28, 1], [32, 1], [36, 6], [40, 0], [44, 3], [80, 0]];
    const factory = vi.fn(createBasis);
    const decode = createKtx2Decoder(wasm, factory);
    for (const [field, value] of corrupt) {
      const malformed = original.slice();
      new DataView(malformed.buffer).setUint32(field!, value!, true);
      await expect(decode(malformed, null)).rejects.toMatchObject({ code: 'bad_header' });
    }
    await expect(decode(original.slice(0, 110), null)).rejects.toMatchObject({ code: 'bad_header' });
    await expect(decode(new Uint8Array(32 * 1024 * 1024 + 1), null)).rejects.toMatchObject({ code: 'too_large' });
    expect(factory).not.toHaveBeenCalled();
  });

  it('reports required decode failures and deletes invalid Basis files', async () => {
    const refuse = vi.fn(async () => { throw new Error('Basis decode failed'); });
    await expect(decodeGlb(await read('uastc-512.glb'), { ktx2: refuse })).rejects.toMatchObject({ code: 'decoder_unavailable' });
    const close = vi.fn(), remove = vi.fn();
    const real = await createBasis({ wasmBinary: wasm });
    const ktx2 = createKtx2Decoder(wasm, async () => ({
      ...real,
      KTX2File: class {
        isValid = () => true;
        isHDR = () => true;
        getFaces = () => 1;
        getLayers = () => 0;
        startTranscoding = () => false;
        getImageTranscodedSizeInBytes = () => 0;
        transcodeImage = () => false;
        close = close;
        delete = remove;
      },
    }));
    await expect(ktx2(await read('etc1s-seed.ktx2'), null)).rejects.toMatchObject({ code: 'bad_header' });
    expect(close).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();
  });

  it('keeps geometry when a source image is KTX2 without the Basis extension', async () => {
    const bytes = await read('uastc-512.glb');
    const length = new DataView(bytes.buffer).getUint32(12, true);
    const json = bytes.subarray(20, 20 + length);
    const model = JSON.parse(new TextDecoder().decode(json));
    delete model.extensionsRequired;
    delete model.extensionsUsed;
    model.textures = [{ source: 0 }];
    json.fill(0x20);
    json.set(new TextEncoder().encode(JSON.stringify(model)));
    const ktx2 = vi.fn(createKtx2Decoder(wasm, createBasis));
    const mesh = await decodeGlb(bytes, { ktx2 });
    expect(mesh.primitives).toHaveLength(1);
    expect(mesh.textureCount).toBe(0);
    expect(mesh.warning).toContain('without KHR_texture_basisu');
    expect(ktx2).not.toHaveBeenCalled();
  });
});
