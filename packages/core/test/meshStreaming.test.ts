import { describe, expect, it, vi } from 'vitest';
import { FeatureIds } from '../src/mesh/featureState';
import { decodeGlb, loadGlb, unwrapB3dm } from '../src/mesh/glbLoader';
import { MeshPipeline } from '../src/mesh/meshPipeline';
import { geodeticToEcef, parseTileset } from '../src/mesh/tilesetLoader';
import { createSyntheticCityHlod, generateCityChunk } from '../src/mesh/syntheticCityHlod';
import { MESH_INDICES_PER_PAGE, MESH_VERTICES_PER_PAGE, MESH_VERTEX_BYTES, splitMesh } from '../src/mesh/meshArena';

function fixtureGlb(rtc?: { center: unknown }) {
  const bin = new Uint8Array(36), v = new DataView(bin.buffer);
  const points = [[0, 0, 0], [32767, 0, 0], [0, 32767, 0], [32767, 32767, 0]];
  points.forEach((p, i) => p.forEach((value, j) => v.setInt16(i * 8 + j * 2, value, true)));
  bin.set([0, 1, 2, 3], 32);
  const model = {
    asset: { version: '2.0' }, extensionsRequired: ['KHR_mesh_quantization', 'EXT_mesh_features'],
    ...(rtc && { extensions: { CESIUM_RTC: rtc } }),
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteLength: 32, byteStride: 8 }, { buffer: 0, byteOffset: 32, byteLength: 4 }],
    accessors: [
      { bufferView: 0, count: 4, componentType: 5122, type: 'VEC3', normalized: true },
      { bufferView: 1, count: 4, componentType: 5121, type: 'SCALAR' },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, _FEATURE_ID_0: 1 }, indices: 1, mode: 5,
      extensions: { EXT_mesh_features: { featureIds: [{ attribute: 0 }] } } }] }],
    nodes: [{ translation: [0, 5, 0], children: [1] }, { mesh: 0, translation: [0, 0, 6] }], scenes: [{ nodes: [0] }],
  };
  if (rtc) model.extensionsRequired.push('CESIUM_RTC');
  const code = JSON.stringify(model);
  const padded = new TextEncoder().encode(code.padEnd(Math.ceil(code.length / 4) * 4, ' '));
  const bytes = new Uint8Array(28 + padded.length + bin.length);
  const out = new DataView(bytes.buffer);
  out.setUint32(0, 0x46546c67, true); out.setUint32(4, 2, true); out.setUint32(8, bytes.length, true);
  out.setUint32(12, padded.length, true); out.setUint32(16, 0x4e4f534a, true);
  bytes.set(padded, 20);
  out.setUint32(20 + padded.length, bin.length, true); out.setUint32(24 + padded.length, 0x004e4942, true);
  bytes.set(bin, 28 + padded.length);
  return bytes;
}

function b3dm(glb: Uint8Array, old: boolean, rtc = [1, 2, 3]) {
  const header = old ? 20 : 28;
  const table = old ? new Uint8Array() : new TextEncoder().encode(JSON.stringify({ RTC_CENTER: rtc }));
  const start = Math.ceil((header + table.length) / 8) * 8;
  const bytes = new Uint8Array(start + glb.length);
  const v = new DataView(bytes.buffer);
  v.setUint32(0, 0x6d643362, true); v.setUint32(4, 1, true); v.setUint32(8, bytes.length, true);
  v.setUint32(12, old ? 4 : table.length, true);
  bytes.set(table, header); bytes.set(glb, start);
  return bytes;
}

describe('GLB and explicit 3D Tiles', () => {
  it('handles strided quantized accessors, u8 indices, triangle strips and generated flat normals', () => {
    const mesh = loadGlb(fixtureGlb());
    expect(mesh.origin).toEqual([0, 5, 6]);
    expect(mesh.bounds).toEqual({ min: [0, 5, 6], max: [1, 6, 6] });
    const p = mesh.primitives[0]!;
    expect([...p.indices]).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...p.features]).toEqual([0, 1, 2, 2, 1, 3]);
    expect(Array.from(p.normals, (component) => component || 0)).toEqual(Array.from({ length: 6 }, () => [0, 0, 1]).flat());
    const page = splitMesh(mesh, 12, (id) => id + 100)[0]!;
    expect(page.vertices.byteLength).toBe(6 * 32);
    expect(page.vertices.slice(5, 7)).toEqual(Uint32Array.of(100, 0xffff000c));
  });

  it('unpacks both b3dm headers and composes cumulative tile, up-axis, node and RTC transforms', () => {
    const bytes = fixtureGlb();
    expect(unwrapB3dm(b3dm(bytes, true)).glb).toEqual(bytes);
    expect(unwrapB3dm(b3dm(bytes, false)).rtc).toEqual([1, 2, 3]);
    const volume = { sphere: [0, 0, 0, 2] };
    const t = (x: number, y: number, z: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
    const root = parseTileset({ asset: { version: '1.1' }, root: { boundingVolume: volume, geometricError: 32, transform: t(10, 0, 0),
      children: [{ boundingVolume: volume, geometricError: 0, transform: t(0, 4, 0), content: { uri: 'test.b3dm' } }],
    } }, 'https://fixtures.invalid/tileset.json');
    const child = root.children[0]!.content;
    if (child?.kind !== 'tile') throw new Error('Expected child content.');
    const mesh = loadGlb(b3dm(bytes, false), child);
    expect(root.children[0]!.sphere.center).toEqual([10, 0, -4]);
    expect(mesh.bounds.min).toEqual([11, 8, 0]);
    expect(child.urls).toEqual(['https://fixtures.invalid/test.b3dm']);
  });

  it('applies RTC_CENTER in ECEF before anchoring the geometry in viewer coordinates', () => {
    const equator = 6_378_137;
    const root = parseTileset({ asset: { version: '1.0' }, root: {
      boundingVolume: { sphere: [equator, 0, 0, 32] }, geometricError: 0, content: { uri: 'test.b3dm' },
    } }, 'https://fixtures.invalid/tileset.json');
    const tile = root.content;
    if (tile?.kind !== 'tile') throw new Error('Expected ECEF tile content.');
    const mesh = loadGlb(b3dm(fixtureGlb(), false, [equator + 3, 4, 5]), tile);
    expect(mesh.bounds).toEqual({ min: [-2, 3, -11], max: [-2, 4, -10] });
  });

  it('ignores CESIUM_RTC with a warning in standalone GLBs', async () => {
    const mesh = await decodeGlb(fixtureGlb({ center: [6_378_137, 4, 5] }));
    expect(mesh.bounds).toEqual(loadGlb(fixtureGlb()).bounds);
    expect(mesh.warning).toContain('Ignored CESIUM_RTC.center');
  });

  it('combines CESIUM_RTC with b3dm RTC_CENTER in Float64 before converting the axes', () => {
    const equator = 6_378_137;
    const root = parseTileset({ asset: { version: '1.0' }, root: {
      boundingVolume: { sphere: [equator, 0, 0, 32] }, geometricError: 0, content: { uri: 'test.b3dm' },
    } }, 'https://fixtures.invalid/tileset.json');
    const tile = root.content;
    if (tile?.kind !== 'tile') throw new Error('Expected ECEF tile content.');
    const glb = fixtureGlb({ center: [equator + 0.00025, 4, 5] });
    const mesh = loadGlb(b3dm(glb, false, [3, 2, 1]), tile);
    expect(mesh.bounds.min[0]).toBe(0);
    expect(mesh.bounds.min[1]).toBeCloseTo(3.00025, 8);
    expect(mesh.bounds.min[2]).toBe(-12);
  });

  it.each([[{ center: [1, 2] }], [{ center: [1, '2', 3] }], [{ center: [Infinity, 2, 3] }]])(
    'rejects malformed CESIUM_RTC.center (%o)', async (rtc) => {
      await expect(decodeGlb(fixtureGlb(rtc))).rejects.toMatchObject({ code: 'bad_header' });
    },
  );

  it('skips glTF up-axis conversion for a Z-up tileset', () => {
    const root = parseTileset({ asset: { version: '1.0', gltfUpAxis: 'Z' }, root: {
      boundingVolume: { sphere: [0, 0, 0, 32] }, geometricError: 0, content: { uri: 'test.b3dm' },
    } }, 'https://fixtures.invalid/tileset.json');
    const tile = root.content;
    if (tile?.kind !== 'tile') throw new Error('Expected Z-up tile content.');
    const mesh = loadGlb(b3dm(fixtureGlb({ center: [10, 20, 30] }), false, [0, 0, 0]), tile);
    expect(mesh.bounds).toEqual({ min: [10, 36, -26], max: [11, 36, -25] });
  });

  it('keeps a local GLB upright and matches the standalone mesh axes', () => {
    const root = parseTileset({ asset: { version: '1.1' }, root: {
      boundingVolume: { sphere: [0, 0, 0, 30] }, geometricError: 0, content: { uri: 'test.glb' },
    } }, 'https://fixtures.invalid/tileset.json');
    const tile = root.content;
    if (tile?.kind !== 'tile') throw new Error('Expected local tile content.');
    const bytes = fixtureGlb();
    expect(loadGlb(bytes, tile).bounds).toEqual(loadGlb(bytes).bounds);
  });

  it('anchors region coordinates in ENU and rejects unsupported tiles', () => {
    const v = { region: [-0.00001, -0.00001, 0.00001, 0.00001, 0, 10] };
    const root = parseTileset({ asset: { version: '1.0' }, root: { boundingVolume: v, geometricError: 7 } }, 'https://fixtures.invalid/tileset.json');
    expect(geodeticToEcef(0, 0, 12)).toEqual([6_378_149, 0, 0]);
    expect(root.sphere.center.map((x) => Math.abs(x))).toEqual([0, 0, 0]);
    expect(root.sphere.radius).toBeGreaterThan(60);
    expect(() => parseTileset({ asset: { version: '1.1' }, root: {
      boundingVolume: v, geometricError: 7, content: { uri: 'cloud.pnts' },
    } }, 'https://fixtures.invalid/tileset.json')).toThrow(expect.objectContaining({ code: 'unsupported_format' }));
  });

  it('keeps tile-local feature IDs stable and the leaf city population at 50,000', () => {
    const ids = new FeatureIds();
    const one = ids.forTile('tile/first.glb')(30), two = ids.forTile('tile/second.glb')(30);
    expect(one).not.toBe(two);
    expect(ids.forTile('tile/first.glb')(30)).toBe(one);
    const root = createSyntheticCityHlod();
    const leaves = root.children.flatMap((a) => a.children.flatMap((b) => b.children));
    expect(leaves.reduce((total, leaf) => total + (leaf.content?.kind === 'synthetic' ? leaf.content.count : 0), 0)).toBe(50_000);
    const leaf = leaves[0]!;
    if (leaf.content?.kind !== 'synthetic') throw new Error('Expected synthetic leaf content.');
    const mesh = generateCityChunk(leaf.content, leaf.bounds);
    expect(mesh.parts).toBe(leaf.content.count);
    const pages = splitMesh(mesh, 0, (id) => id);
    expect(pages).toHaveLength(3);
    expect(pages.reduce((sum, page) => sum + page.indices.length, 0)).toBe(mesh.parts * 36);
    for (const { vertices, indices } of pages) {
      expect(vertices.byteLength / MESH_VERTEX_BYTES).toBeLessThanOrEqual(MESH_VERTICES_PER_PAGE);
      expect(indices.length).toBeLessThanOrEqual(MESH_INDICES_PER_PAGE);
    }
  });
});

it('keeps RenderBundles across visibility changes and invalidates before arena slot reuse', async () => {
  vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2 });
  const pipeline = { getBindGroupLayout: vi.fn() };
  const encoder = { setPipeline: vi.fn(), setVertexBuffer: vi.fn(), setIndexBuffer: vi.fn(),
    setBindGroup: vi.fn(), drawIndexedIndirect: vi.fn(), finish: vi.fn(() => ({})) };
  const writeBuffer = vi.fn((_buffer: GPUBuffer, _offset: number, data: Uint32Array) => data.slice());
  const device = { queue: { writeBuffer }, createShaderModule: vi.fn(() => ({ getCompilationInfo: async () => ({ messages: [] }) })), createRenderPipelineAsync: vi.fn(async () => pipeline),
    createBindGroup: vi.fn(), createBindGroupLayout: vi.fn(() => ({})), createPipelineLayout: vi.fn(), createRenderBundleEncoder: vi.fn(() => encoder) };
  const commands = { size: 200 } as GPUBuffer;
  const arena = { commands, vertices: { buffer: {} }, indices: { buffer: {} } };
  const mesh = await MeshPipeline.create(device as unknown as GPUDevice, 'rgba8unorm', {} as GPUBuffer, {} as GPUBuffer,
    {} as GPUBuffer, { buffer: {} } as Parameters<typeof MeshPipeline.create>[5], arena as Parameters<typeof MeshPipeline.create>[6],
    { table: {} as GPUBuffer, view: () => ({} as GPUTextureView), sampler: {} as GPUSampler } as Parameters<typeof MeshPipeline.create>[7]);
  vi.unstubAllGlobals();
  const pass = { executeBundles: vi.fn() } as unknown as GPURenderPassEncoder;
  const first = { command: 4, indexCount: 3 }, second = { command: 6, indexCount: 9 };
  mesh.add([first, second]);
  mesh.draw(pass, new Set([first]));
  mesh.draw(pass, new Set([first]));
  expect(writeBuffer).toHaveBeenCalledTimes(1);
  mesh.draw(pass, new Set([second]));
  expect(mesh.bundleRecordCount).toBe(1);
  expect(encoder.drawIndexedIndirect.mock.calls).toEqual([[commands, 80], [commands, 120]]);
  mesh.remove([second]);
  expect(writeBuffer.mock.calls.at(-1)?.slice(0, 2)).toEqual([commands, 124]);
  expect(writeBuffer.mock.results.at(-1)?.value).toEqual(Uint32Array.of(0));
  mesh.draw(pass, new Set([second]));
  expect(mesh.bundleRecordCount).toBe(2);
  expect(encoder.drawIndexedIndirect.mock.calls.at(-1)).toEqual([commands, 80]);
  mesh.invalidate();
  mesh.draw(pass, new Set());
  expect(mesh.bundleRecordCount).toBe(3);
});
