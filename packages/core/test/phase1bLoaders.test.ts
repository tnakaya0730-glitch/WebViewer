import { readFile } from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { create as nodeLaz } from 'laz-perf/lib/node/index.js';
import { MeshoptEncoder } from 'meshoptimizer/encoder';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { Camera64 } from '../src/camera/camera64';
import { GlobalBudgetManager } from '../src/budget/globalBudgetManager';
import { GpuResourceTracker } from '../src/gpu/resourceTracker';
import { decodeGlb } from '../src/mesh/glbLoader';
import { MeshArena, splitMesh } from '../src/mesh/meshArena';
import { loadTileset, parseTileset, type MeshChunk } from '../src/mesh/tilesetLoader';
import { copcBounds, decodeCopcChunk, loadCopc, resolveCopcColorShift } from '../src/pointcloud/copcLoader';
import { imageDimensions } from '../src/scene/imageDimensions';
import { sniffAssetJson } from '../src/scene/assetFormat';
import type { LodNode } from '../src/scene/streamingGeometry';
import { loadSplatFile } from '../src/splat/loaders';
import { decodeSog, loadSog, SogDecodeGate } from '../src/splat/sogLoader';
import { SogFileCache } from '../src/splat/sogFileCache';
import { openSogZip } from '../src/splat/sogZip';
import { readStreamB } from '../src/splat/splatPacking';
import { createStreamedSplatSource } from '../src/splat/streamedSog';
import type { WebpDecoder } from '../src/splat/webp';
import { createDracoDecoder } from '../src/workers/dracoDecoder';
import { createLazDecoder } from '../src/workers/lazDecoder';

const fixtures = new URL('./fixtures/phase1b/', import.meta.url);
const data = async (path: string) => new Uint8Array(await readFile(new URL(path, fixtures)));
const blob = async (path: string) => new Blob([await data(path)]);
const assetUrl = 'https://fixtures.invalid/';
const fetchFiles = () => vi.stubGlobal('fetch', vi.fn(async (value: string) => new Response(await blob(new URL(value).pathname.slice(1)))));
const signal = () => new AbortController().signal;
const invalid = (code: string) => expect.objectContaining({ code });

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('format detection and binary decoders', () => {
  it('recognizes asset metadata independent of URL naming', () => {
    expect(sniffAssetJson({ asset: { version: '1.1' } })).toBe('3dtiles');
    expect(sniffAssetJson({ means: {} })).toBe('sog');
    expect(sniffAssetJson({ tree: {}, filenames: [] })).toBe('streamed-sog');
    expect(() => sniffAssetJson({})).toThrow(invalid('unsupported_format'));
  });

  it('decodes PDRF 6, 7 and 8 with real LAZ and keeps the root sample', async () => {
    const wasm = new Uint8Array(await readFile(new URL('../../../node_modules/laz-perf/lib/node/laz-perf.wasm', import.meta.url)));
    for (const format of [6, 7, 8]) {
      const laz = createLazDecoder(wasm, nodeLaz);
      const decoder = vi.spyOn(laz, 'decode');
      const tree = await loadCopc({ kind: 'blob', blob: await blob('points-' + format + '.copc.laz') });
      await resolveCopcColorShift(tree, laz);
      const chunk = tree.root.content!;
      if (chunk.kind !== 'copc') throw new Error('Expected a COPC chunk.');
      const points = await decodeCopcChunk(chunk, copcBounds(chunk.header, chunk.entry), laz);
      expect(chunk.header.pointFormat).toBe(format);
      expect(chunk.header.recordLength).toBe(({ 6: 30, 7: 36, 8: 40 } as Record<number, number>)[format]);
      expect(points.length).toBe(9);
      expect(points[0]! & 0xffff).toBe(16384);
      expect(points[6]! & 0xffff).toBe(49151);
      if (format !== 6) {
        expect(points[2]! & 255).toBe(128);
        expect(points[5]! & 255).toBe(0);
      }
      expect(decoder).toHaveBeenCalledTimes(1);
    }
    await expect(loadCopc({ kind: 'blob', blob: await blob('non-copc.laz') })).rejects.toThrow(invalid('unsupported_format'));
    const binary = await data('non-copc.laz');
    vi.stubGlobal('fetch', async () => new Response(binary, {
      status: 206, headers: { 'Content-Range': 'bytes 0-' + (binary.length - 1) + '/' + binary.length },
    }));
    await expect(loadCopc(assetUrl + 'non-copc.laz')).rejects.toThrow(invalid('unsupported_format'));
  });

  it('reads local COPC through slices and maps revoked file access to network', async () => {
    const bytes = await data('points-6.copc.laz');
    class SliceOnlyBlob extends Blob {
      override async arrayBuffer(): Promise<ArrayBuffer> { throw new Error('Tried reading the whole file.'); }
    }
    class UnreadableBlob extends Blob {
      override slice(): Blob {
        return new class extends Blob {
          override async arrayBuffer(): Promise<ArrayBuffer> { throw new DOMException('File access revoked.', 'NotReadableError'); }
        }();
      }
    }
    const tree = await loadCopc({ kind: 'blob', blob: new SliceOnlyBlob([bytes]) });
    expect(tree.count).toBe(3);
    await expect(loadCopc({ kind: 'blob', blob: new UnreadableBlob([bytes]) })).rejects.toThrow(invalid('network'));
  });

  it('reports WASM initialization failures and copies output across a growing heap', async () => {
    const bytes = Uint8Array.of(91, 92, 93);
    const tree = await loadCopc({ kind: 'blob', blob: await blob('points-6.copc.laz') });
    const header = tree.copcHeader!;
    const report = vi.fn();
    const broken = createLazDecoder(bytes, async () => { throw new Error('cannot initialize'); }, report);
    await expect(broken.decode(bytes, header, 1)).rejects.toThrow(invalid('decoder_unavailable'));
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
    const memory = new WebAssembly.Memory({ initial: 1 });
    let heap = new Uint8Array(memory.buffer);
    const free = vi.fn();
    const remove = vi.fn();
    let pointer = 1;
    const laz = createLazDecoder(bytes, async () => ({
      get HEAPU8() { return heap; },
      _malloc: () => {
        memory.grow(1);
        heap = new Uint8Array(memory.buffer);
        return pointer++ * 32;
      },
      _free: free,
      ChunkDecoder: class {
        open(_format: number, _length: number, ptr: number) { expect(heap.slice(ptr, ptr + 3)).toEqual(bytes); }
        getPoint(ptr: number) {
          memory.grow(1);
          heap = new Uint8Array(memory.buffer);
          heap.fill(128, ptr, ptr + header.recordLength);
        }
        delete = remove;
      },
    }));
    const output = await laz.decode(bytes, header, 2);
    expect(output.every((n) => n === 128)).toBe(true);
    expect(output.buffer).not.toBe(memory.buffer);
    expect(free.mock.calls).toEqual([[64], [32]]);
    expect(remove).toHaveBeenCalledOnce();
  });

  it('decodes Draco positions before RTC origin selection and retains accessor fallbacks', async () => {
    const wasm = new Uint8Array(await readFile(new URL('../vendor/draco/draco_decoder_gltf.wasm', import.meta.url)));
    const draco = createDracoDecoder(wasm);
    const mesh = await decodeGlb(await data('draco.glb'), { draco });
    expect(mesh.compression).toEqual(['draco']);
    expect(mesh.origin[0]).toBeCloseTo(99);
    expect(mesh.bounds.max[0]).toBeCloseTo(101);
    expect(mesh.textureCount).toBe(1);
    expect(mesh.primitives[0]!.features).toEqual(Uint32Array.of(7, 7, 7));
    expect(mesh.primitives[0]!.colors).toEqual(Uint32Array.of(0xffffffff, 0xffffffff, 0xffffffff));
  });

  it('resolves KHR/EXT Meshopt fallback views, quantized data and texture transforms', async () => {
    for (const name of ['meshopt.glb', 'meshopt-khr.glb']) {
      const mesh = await decodeGlb(await data(name));
      expect(mesh.compression).toEqual(['meshopt']);
      expect(mesh.bounds).toEqual({ min: [-1, -1, 0], max: [1, 1, 0] });
      expect(mesh.textureCount).toBe(1);
      const [p] = mesh.primitives;
      expect(p!.uvs![0]).toBeCloseTo(2.7);
      expect(p!.uvs![1]).toBeCloseTo(0.2);
      expect(p!.uvs![3]).toBeCloseTo(-1.8);
      expect(p!.material!.uvScale[0]).toBeCloseTo(3);
      const page = splitMesh(mesh, 42, (id) => id, [31])[0]!;
      expect(page.vertices[6]).toBe(31 << 16 | 42);
      expect(page.vertices[7]).toBe(0xffffffff);
    }
    await MeshoptEncoder.ready;
    const values = Float32Array.of(0.5, 0.25, 0.75, 1);
    const filters = [
      ['OCTAHEDRAL', MeshoptEncoder.encodeFilterOct(Float32Array.of(0, 0, 1, 1), 1, 4, 8), 4],
      ['QUATERNION', MeshoptEncoder.encodeFilterQuat(Float32Array.of(0, 0, 0, 1), 1, 8, 12), 8],
      ['EXPONENTIAL', MeshoptEncoder.encodeFilterExp(values, 1, 16, 16), 16],
      ['COLOR', MeshoptEncoder.encodeFilterColor(values, 1, 4, 8), 4],
    ] as const;
    for (const [filter, input, stride] of filters) {
      const compressed = MeshoptEncoder.encodeGltfBuffer(input, 1, stride, 'ATTRIBUTES', 1);
      const out = new Uint8Array(stride);
      MeshoptDecoder.decodeGltfBuffer(out, 1, stride, compressed, 'ATTRIBUTES', filter);
      expect(out.some(Boolean)).toBe(true);
    }
  });

  it('decodes octahedral Meshopt normals through the GLB loader', async () => {
    const filtered = await decodeGlb(await data('meshopt-oct.glb'));
    const reference = await decodeGlb(await data('meshopt-oct-reference.glb'));
    expect(filtered.compression).toEqual(['meshopt']);
    expect(filtered.bounds).toEqual(reference.bounds);
    const actual = filtered.primitives[0]!, expected = reference.primitives[0]!;
    expect(actual.indices).toEqual(expected.indices);
    expect(actual.positions).toEqual(expected.positions);
    expect(actual.normals).toHaveLength(expected.normals.length);
    actual.normals.forEach((value, i) => expect(value).toBeCloseTo(expected.normals[i]!, 2));
  });

  it('handles optional Basis and WebP source extensions', async () => {
    const webp = await decodeGlb(await data('mask.glb'));
    expect(webp.primitives[0]!.material!.image).toMatchObject({ kind: 'rgba', mimeType: 'image/webp' });
    expect(webp.primitives[0]!.material!.flags & 16).toBe(16);
    const basis = await decodeGlb(await data('basis-used.glb'));
    expect(basis.textureCount).toBe(1);
    expect(basis.warning).toContain('KTX2');
    await expect(decodeGlb(await data('basis-required.glb'))).rejects.toThrow(invalid('decoder_unavailable'));
  });

  it('preserves every material slot when the mesh arena supplies a chunk slot', async () => {
    vi.stubGlobal('GPUBufferUsage', { VERTEX: 1, STORAGE: 2, COPY_DST: 4, INDEX: 8, INDIRECT: 16 });
    const write = vi.fn();
    const device = {
      limits: { maxStorageBufferBindingSize: 1_000_000, maxBufferSize: 1_000_000 },
      createBuffer: (descriptor: GPUBufferDescriptor) => ({ size: descriptor.size, destroy() {} }),
      queue: { writeBuffer: write },
    } as unknown as GPUDevice;
    const tracker = new GpuResourceTracker(device);
    const arena = await MeshArena.create(device, tracker, 1);
    try {
      const mesh = await decodeGlb(await data('textured.glb'));
      const pages = splitMesh(mesh, 9, (id) => id, [123]);
      const expectedUvs = [pages[0]!.vertices[7], pages[0]!.vertices[15], pages[0]!.vertices[23]];
      const upload = arena.reserve(pages, 82)!;
      upload.write(0, upload.bytes);
      const vertices = write.mock.calls[0]?.[2] as Uint32Array;
      expect([vertices[6], vertices[14], vertices[22]]).toEqual(Array(3).fill(123 << 16 | 82));
      expect([vertices[7], vertices[15], vertices[23]]).toEqual(expectedUvs);
      upload.release();
    } finally {
      arena.dispose();
      tracker.dispose();
    }
  });
});

const injectWebp: WebpDecoder = async (file, width, height) => {
  const encoded = new Uint8Array(await file.arrayBuffer());
  const names = ['means_l', 'means_u', 'scales', 'quats', 'sh0', 'centroids', 'labels'];
  const planes = await Promise.all(names.map((name) => data('sog/' + name + '.webp')));
  const index = planes.findIndex((bytes) => bytes.length === encoded.length && bytes.every((byte, i) => byte === encoded[i]));
  const values = [0, 1, 2, 128, 252, 253, 254, 255];
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) rgba.set([
    [i * 36, 0, 0, 255], [i * 36, 0, 0, 255], [0, 1, 2, 255], [128, 128, 128, 252 + i % 4],
    [16 + i * 11, 32 + i * 13, 202 - i * 17, values[i]!], [1, 2, 3, 255], [0, 0, 0, 255],
  ][index]!, i * 4);
  return { width, height, rgba };
};

function webpHeader(width: number, height: number): Blob {
  // Only the dimensions are present. The decode tests supply pixels separately.
  const bytes = Uint8Array.of(82, 73, 70, 70, 22, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56, 88, 10, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  for (const [i, side] of [width, height].entries()) {
    bytes[24 + i * 3] = side - 1;
    bytes[25 + i * 3] = (side - 1) >>> 8;
  }
  return new Blob([bytes]);
}

describe('SOG v2 and LOD v1', () => {
  it('matches equivalent PLY streams, angles, log scales and padded spherical harmonics', async () => {
    const sog = await loadSog({ blob: await blob('example.sog') }, 'example.sog', signal(), injectWebp);
    const ply = await loadSplatFile('equivalent.ply', await blob('equivalent.ply'));
    expect(sog.a).toEqual(ply.a);
    expect(sog.b).toEqual(ply.b);
    expect(sog.c).toEqual(ply.c);
    expect(sog.chunks[0]!.linear).toEqual(ply.chunks[0]!.linear);
    expect(readStreamB(sog.b, 4).logScale[0]).toBe(-3);
  });

  it('refuses future SOG versions and 2D Gaussians', async () => {
    const meta = JSON.parse(await (await blob('sog/meta.json')).text());
    for (const override of [{ version: 3 }, { model: '2dgs' }]) {
      await expect(loadSog({ url: assetUrl, meta: { ...meta, ...override } }, '', signal(), injectWebp))
        .rejects.toThrow(invalid('unsupported_format'));
    }
  });

  it('retains file slices across REPLACE levels', async () => {
    const fetch = vi.fn(async (value: string) => new Response(await blob(new URL(value).pathname.slice(1))));
    vi.stubGlobal('fetch', fetch);
    const decode = vi.fn(injectWebp);
    const source = await createStreamedSplatSource(JSON.parse(await (await blob('lod-meta.json')).text()), assetUrl, 'lod', signal());
    const [environment, coarse] = source.roots;
    const fine = coarse!.children[0]!;
    expect(environment?.alwaysVisible).toBe(true);
    const cache = new SogFileCache(undefined, decode);
    const read = (node: typeof fine) => cache.slices(node.url!, [node.range!], signal());
    const [env, high] = await Promise.all([read(environment!), read(fine)]);
    expect(env[0]!.a.length / 4 + high[0]!.a.length / 4).toBe(9);
    expect(decode).toHaveBeenCalledTimes(14);
    fetch.mockClear();
    decode.mockClear();
    const low = await read(coarse!);
    expect(env[0]!.a.length / 4 + low[0]!.a.length / 4).toBe(3);
    expect(fetch.mock.calls.map(([url]) => url)).not.toContain(assetUrl + 'sog/environment.json');
    expect(fetch).toHaveBeenCalledTimes(8);
    expect(decode).toHaveBeenCalledTimes(7);
    fetch.mockClear();
    decode.mockClear();
    expect(await read(coarse!)).toEqual(low);
    expect(fetch).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
  });

  it('rejects excessive padding and mismatched SH palette or labels before calling any decoder', async () => {
    const meta = JSON.parse(await (await blob('sog/meta.json')).text());
    const decode = vi.fn(injectWebp);
    const oversized = webpHeader(8192, 8192);
    const normal = webpHeader(4, 2);
    const [palette, labels] = meta.shN.files as [string, string];
    await expect(decodeSog({ ...meta, shN: undefined }, async () => oversized, '', signal(), decode))
      .rejects.toMatchObject({ code: 'bad_header' });
    await expect(decodeSog(meta, async () => normal, '', signal(), decode)).rejects.toMatchObject({ code: 'bad_header' });
    await expect(decodeSog(meta, async (name) => name === palette ? webpHeader(192, 1) : name === labels ? webpHeader(2, 4) : normal,
      '', signal(), decode)).rejects.toMatchObject({ code: 'bad_header' });
    expect(decode).not.toHaveBeenCalled();
  });

  it('holds a weighted reservation from plane fetch through decode and releases it after abort', async () => {
    const { shN: _, ...meta } = JSON.parse(await (await blob('sog/meta.json')).text());
    const fetched = new Set<string>();
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const [, file, plane] = new URL(input).pathname.split('/');
      const large = file === 'large';
      if (plane === 'meta.json') return Response.json({ ...meta, count: large ? 600_000 : 8 });
      fetched.add(file!);
      return new Response(large ? webpHeader(1000, 600) : webpHeader(4, 2));
    }));
    let releaseSmall!: () => void, releaseLarge!: () => void;
    const small = new Promise<void>((resolve) => { releaseSmall = resolve; });
    const large = new Promise<void>((resolve) => { releaseLarge = resolve; });
    let smallDecodes = 0, largeDecodes = 0;
    const decode: WebpDecoder = async (_file, width, height) => {
      if (width === 1000) { largeDecodes++; await large; }
      else { smallDecodes++; await small; }
      const rgba = new Uint8Array(width * height * 4).fill(252);
      return { width, height, rgba };
    };
    const cache = new SogFileCache(undefined, decode, new SogDecodeGate(20 * 1024 ** 2));
    const read = (file: string, abort?: AbortSignal) =>
      cache.slices(`https://fixtures.invalid/${file}/meta.json`, [{ offset: 0, count: 1 }], abort ?? signal());
    const first = read('small-a'), second = read('small-b');
    const abort = new AbortController();
    try {
      await vi.waitFor(() => expect(smallDecodes).toBe(2));
      const big = read('large', abort.signal);
      const stopped = expect(big).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/large/meta.json'), expect.anything()));
      expect(fetched.has('large')).toBe(false);
      releaseSmall();
      await Promise.all([first, second]);
      await vi.waitFor(() => expect(largeDecodes).toBe(1));
      const queuedController = new AbortController();
      const queued = read('queued', queuedController.signal);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/queued/meta.json'), expect.anything()));
      expect(fetched.has('queued')).toBe(false);
      const cancelled = expect(queued).rejects.toMatchObject({ name: 'AbortError' });
      queuedController.abort();
      await cancelled;
      abort.abort();
      await stopped;
      const next = read('next');
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/next/meta.json'), expect.anything()));
      expect(fetched.has('next')).toBe(false);
      releaseLarge();
      await expect(next).resolves.toHaveLength(1);
      expect(fetched).toEqual(new Set(['small-a', 'small-b', 'large', 'next']));
    } finally {
      abort.abort();
      releaseSmall();
      releaseLarge();
    }
  });

  it('preflights oversized WebP and invalid image data', () => {
    const vp8x = Uint8Array.of(82, 73, 70, 70, 22, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56, 88, 10, 0, 0, 0,
      0, 0, 0, 0, 0, 32, 0, 0, 0, 0);
    expect(() => imageDimensions(vp8x, 'image/webp')).toThrow(invalid('too_large'));
    expect(() => imageDimensions(vp8x.subarray(0, 12), 'image/webp')).toThrow(invalid('bad_header'));
  });
});

function zip(specs: { name: string; flags?: number; size?: number; method?: number; extra?: number }[], eocdDisk = 0) {
  const locals: Uint8Array<ArrayBuffer>[] = [], directory: Uint8Array<ArrayBuffer>[] = [];
  const text = new TextEncoder();
  let start = 0;
  for (const { name, flags = 0, size = 5, method = 0, extra = 0 } of specs) {
    const data = text.encode('hello');
    const encoded = method === 8 ? deflateRawSync(data) : data;
    const filename = text.encode(name);
    const local = new Uint8Array(30 + filename.length + extra), l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true); l.setUint16(6, flags, true); l.setUint16(8, method, true);
    l.setUint16(26, filename.length, true); l.setUint16(28, extra, true); local.set(filename, 30);
    const cd = new Uint8Array(46 + filename.length), c = new DataView(cd.buffer);
    c.setUint32(0, 0x02014b50, true); c.setUint16(8, flags, true); c.setUint16(10, method, true);
    c.setUint32(20, encoded.length, true); c.setUint32(24, size, true); c.setUint16(28, filename.length, true);
    c.setUint32(42, start, true); cd.set(filename, 46);
    locals.push(local, encoded);
    start += local.length + encoded.length;
    directory.push(cd);
  }
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(4, eocdDisk, true);
  eocd.setUint16(8, specs.length, true); eocd.setUint16(10, specs.length, true);
  eocd.setUint32(12, directory.reduce((size, b) => size + b.length, 0), true);
  eocd.setUint32(16, start, true);
  return new Blob([...locals, ...directory, eocd.buffer]);
}

describe('SOG ZIP limits', () => {
  it('uses central sizes with local extra fields and data descriptors', async () => {
    const read = await openSogZip(zip([{ name: 'a', flags: 8, method: 8, extra: 8 }]));
    expect(await (await read('a')).text()).toBe('hello');
  });

  it('rejects disallowed layouts and caps both announced and actual expansion', async () => {
    for (const spec of [[{ name: 'a', flags: 1 }], [{ name: 'a', method: 9 }], [{ name: 'a', size: 0xffffffff }]]) {
      await expect(openSogZip(zip(spec))).rejects.toThrow(invalid('unsupported_format'));
    }
    await expect(openSogZip(zip([{ name: 'a' }], 1))).rejects.toThrow(invalid('unsupported_format'));
    for (const spec of [[{ name: 'a/b' }], [{ name: 'a\\b' }], [{ name: 'a' }, { name: 'a' }]]) {
      await expect(openSogZip(zip(spec))).rejects.toThrow(invalid('bad_header'));
    }
    await expect(openSogZip(zip(Array.from({ length: 257 }, (_, i) => ({ name: String(i) }))))).rejects.toThrow(invalid('too_large'));
    await expect(openSogZip(zip([{ name: 'a', method: 8, size: 500 * 1024 * 1024 + 1 }]))).rejects.toThrow(invalid('too_large'));
    const read = await openSogZip(zip([{ name: 'a', method: 8, size: 3 }]));
    await expect(read('a')).rejects.toThrow(invalid('too_large'));
  });
});

describe('external 3D Tiles', () => {
  const fetchTiles = (name: string) => loadTileset(assetUrl + 'tiles/' + name);
  const expand = (node: LodNode<MeshChunk>) => loadTileset(node.externalUri!, signal(), node.externalContext!);
  it('inherits ECEF/ENU, cumulative transforms and refinement, resolving redirected URLs', async () => {
    fetchFiles();
    const root = await fetchTiles('ecef.json');
    const child = await expand(root);
    expect(child.id).toBe('root/0');
    expect(child.refine).toBe('add');
    expect(Math.hypot(...child.sphere.center)).toBeCloseTo(Math.hypot(5, 20));
    expect(child.content).toMatchObject({ urls: [assetUrl + 'plain.glb'] });
    const response = new Response(await blob('tiles/deep/second.json'));
    Object.defineProperty(response, 'url', { value: assetUrl + 'redirect/sub/deep/second.json' });
    vi.stubGlobal('fetch', vi.fn(async () => response));
    const redirected = await expand(root);
    expect(redirected.content).toMatchObject({ urls: [assetUrl + 'redirect/plain.glb'] });
  });

  it('rejects ancestor cycles, self-links, unsupported formats, excessive depth and node count, but allows diamonds', async () => {
    fetchFiles();
    const root = await fetchTiles('diamond.json');
    const leaves = await Promise.all(root.children.map(async (node) => expand(await expand(node))));
    expect(leaves.map((leaf) => leaf.id)).toEqual(['root/0/0/0', 'root/1/0/0']);
    expect(leaves.map((leaf) => leaf.sphere.center[0])).toEqual([-2, 2]);
    await expect(expand(await expand(await fetchTiles('cycle.json')))).rejects.toThrow(invalid('bad_header'));
    await expect(expand(await fetchTiles('self.json'))).rejects.toThrow(invalid('bad_header'));
    let deep = await fetchTiles('deep/depth-0.json');
    for (let i = 0; i < 16; i++) deep = await expand(deep);
    await expect(expand(deep)).rejects.toThrow(invalid('too_large'));
    const boundingVolume = { sphere: [0, 0, 0, 1] }, tile = { boundingVolume, geometricError: 1 };
    expect(() => parseTileset({ asset: { version: '1.1' }, extensionsRequired: ['unknown'], root: tile }, assetUrl))
      .toThrow(invalid('unsupported_format'));
    expect(() => parseTileset({ asset: { version: '1.1' }, root: { ...tile, children: Array(50_000).fill(tile) } }, assetUrl))
      .toThrow(invalid('too_large'));
  });

  it('holds REPLACE geometry until expansion and child upload, and resets aborted expansion', async () => {
    fetchFiles();
    const root = await fetchTiles('tileset.json');
    const external = root.children[0]!;
    const child = await expand(external);
    const payload = await expand(child);
    let attach: (() => void) | undefined;
    let aborted = false;
    const manager = new GlobalBudgetManager<MeshChunk, string, string>({
      load: async (node) => node.id,
      expand: (node, signal) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
        attach = () => { node.children.push(node === external ? child : payload); resolve(); };
      }),
      reserve: (_node, id) => ({ bytes: 4, value: id, write() {}, release() {} }),
      occupancy: () => 0, canLoad: () => true, pointCount: () => 0, ready() {}, error() {},
    });
    const camera = new Camera64();
    const frame = () => manager.update({ camera, width: 600, height: 400, now: 0, pointThreshold: 1, tileThreshold: 1 }, 100)
      .map(({ value }) => value);
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    manager.setRoots([{ node: root, kind: 'mesh' }]);
    expect(frame()).toEqual([]);
    await flush();
    expect(frame()).toEqual(['root']);
    expect(external.externalState).toBe('loading');
    manager.setRoots([]);
    expect(external.externalState).toBe('unexpanded');
    expect(aborted).toBe(true);
    await flush();
    manager.setRoots([{ node: root, kind: 'mesh' }]);
    frame(); await flush(); frame();
    attach!(); await flush();
    expect(frame()).toEqual(['root']);
    attach!(); await flush();
    expect(frame()).toEqual(['root']);
    await flush();
    expect(frame()).toEqual(['root/0/0/0']);
    manager.setRoots([]);
  });
});
