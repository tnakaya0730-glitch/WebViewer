import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import draco3dgltf from 'draco3dgltf';
import { MeshoptEncoder } from 'meshoptimizer/encoder';
import { imageSeeds, lazSeeds } from './phase1bSeeds.mjs';
import { encodeLosslessWebp } from './losslessWebp.mjs';

const root = fileURLToPath(new URL('./phase1b/', import.meta.url));
const files = (...paths) => join(root, ...paths);
const write = (name, data) => writeFile(files(name), data);
const json = (name, data) => write(name, JSON.stringify(data) + '\n');
await mkdir(files('sog'), { recursive: true });
await mkdir(files('tiles/deep'), { recursive: true });
const meta = {
  version: 2, count: 8,
  means: { mins: [-Math.log(2), Math.log(1.125), -Math.log(1.25)], maxs: [Math.log(2), Math.log(1.125), -Math.log(1.25)],
    files: ['means_l.webp', 'means_u.webp'] },
  scales: { files: ['scales.webp'], codebook: Array.from({ length: 256 }, (_, i) => i / 32 - 3) },
  quats: { files: ['quats.webp'] },
  sh0: { files: ['sh0.webp'], codebook: Array.from({ length: 256 }, (_, i) => (i - 128) / 128) },
  shN: { files: ['centroids.webp', 'labels.webp'], count: 1, bands: 1, codebook: Array.from({ length: 256 }, (_, i) => i / 32) },
};
await json('sog/meta.json', meta);
await json('sog/low.json', { ...meta, count: 2 });
await json('sog/environment.json', { ...meta, count: 1 });
const bound = { min: [-1, -1, -1], max: [1, 1, 1] };
await json('lod-meta.json', { version: 1, lodLevels: 2, counts: [8, 2], count: 10, environment: 'sog/environment.json',
  filenames: ['sog/meta.json', 'sog/low.json'],
  tree: { bound, children: [0, 1].map((i) => ({
    bound, lods: { 0: { file: 0, offset: i * 4, count: 4 }, 1: { file: 1, offset: i, count: 1 } },
  })) },
});

function makeCopc(source) {
  const header = Buffer.from(source.subarray(0, 375));
  const originalPointOffset = header.readUInt32LE(96);
  const pointOffset = originalPointOffset + 214;
  const tableOffset = source.readBigUInt64LE(originalPointOffset) + 214n;
  const evlrOffset = source.length + 214;
  header.writeUInt32LE(pointOffset, 96);
  header.writeUInt32LE(header.readUInt32LE(100) + 1, 100);
  header.writeBigUInt64LE(BigInt(evlrOffset), 235);
  header.writeUInt32LE(1, 243);
  const info = Buffer.alloc(214);
  info.write('copc', 2);
  info.writeUInt16LE(1, 18);
  info.writeUInt16LE(160, 20);
  info.write('COPC info', 22);
  info.writeDoubleLE(2, 54 + 24);
  info.writeDoubleLE(1, 54 + 32);
  info.writeBigUInt64LE(BigInt(evlrOffset + 60), 54 + 40);
  info.writeBigUInt64LE(32n, 54 + 48);
  const table = Buffer.alloc(8);
  table.writeBigUInt64LE(tableOffset);
  const hierarchy = Buffer.alloc(60 + 32);
  hierarchy.write('copc', 2);
  hierarchy.writeUInt16LE(1000, 18);
  hierarchy.writeBigUInt64LE(32n, 20);
  hierarchy.write('COPC hierarchy', 28);
  hierarchy.writeBigUInt64LE(BigInt(pointOffset + 8), 60 + 16);
  hierarchy.writeInt32LE(Number(tableOffset) - pointOffset - 8, 60 + 24);
  hierarchy.writeInt32LE(3, 60 + 28);
  return Buffer.concat([header, info, source.subarray(375, originalPointOffset), table,
    source.subarray(originalPointOffset + 8), hierarchy]);
}
for (const [format, encoded] of Object.entries(lazSeeds)) {
  const laz = Buffer.from(encoded, 'base64');
  if (format === '6') await write('non-copc.laz', laz);
  await write('points-' + format + '.copc.laz', makeCopc(laz));
}
for (const [name, encoded] of Object.entries(imageSeeds)) await write(name, Buffer.from(encoded, 'base64'));

const alphas = [0, 1, 2, 128, 252, 253, 254, 255];
const alphaPixels = alphas.map((a, i) => [16 + i * 11, 32 + i * 13, 202 - i * 17, a]);

async function bundleSog() {
  const segments = [], directory = [];
  let cursor = 0;
  const names = ['meta.json', ...Object.values(meta).flatMap((group) => group.files ?? [])].sort();
  for (const name of names) {
    const filename = Buffer.from(name);
    const bytes = await readFile(files('sog', name));
    const method = name.endsWith('.json') ? 8 : 0;
    const payload = method ? deflateRawSync(bytes, { level: 9 }) : bytes;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE((2020 - 1980) << 9 | 1 << 5 | 1, 12);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(3 << 8 | 20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(0o600 << 16, 38);
    central.writeUInt32LE(cursor, 42);
    segments.push(local, filename, payload);
    directory.push(central, filename);
    cursor += local.length + filename.length + payload.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.reduce((bytes, block) => bytes + block.length, 0), 12);
  end.writeUInt32LE(cursor, 16);
  return Buffer.concat([...segments, ...directory, end]);
}
const fields = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
  'rot_0', 'rot_1', 'rot_2', 'rot_3', ...Array.from({ length: 9 }, (_, i) => 'f_rest_' + i)];
const plyHeader = ['ply', 'format binary_little_endian 1.0', 'element vertex 8',
  ...fields.map((field) => 'property float ' + field), 'end_header', ''].join('\n');
const ply = Buffer.alloc(8 * fields.length * 4);
const tiny = (128 / 255 - 0.5) * Math.SQRT2;
for (const [i, [r, g, b, alpha]] of alphaPixels.entries()) {
  const n = ((i * 36) * 257) / 65535;
  const x = meta.means.mins[0] * (1 - n) + meta.means.maxs[0] * n;
  const q = [tiny, tiny, tiny, tiny];
  q[i % 4] = Math.sqrt(1 - 3 * tiny * tiny);
  const row = [Math.sign(x) * Math.expm1(Math.abs(x)), 0.125, -0.25,
    ...[r, g, b].map((p) => meta.sh0.codebook[p]),
    alpha === 0 ? -100 : alpha === 255 ? 100 : Math.log(alpha / (255 - alpha)),
    ...meta.scales.codebook.slice(0, 3), ...q, ...[1, 2, 3].flatMap((c) => Array(3).fill(meta.shN.codebook[c]))];
  row.forEach((n, j) => ply.writeFloatLE(n, (i * fields.length + j) * 4));
}
const plyFile = Buffer.concat([Buffer.from(plyHeader), ply]);
await write('equivalent.ply', plyFile);

const vertex = (i, field) => plyFile.readFloatLE(plyHeader.length + 4 * (i * fields.length + fields.indexOf(field)));
function codebookIndex(codebook, value) {
  const index = codebook.findIndex((candidate) => Math.abs(candidate - value) < 1e-7);
  assert.ok(index >= 0, 'PLY coefficient is missing from the SOG codebook');
  return index;
}
const plane = (pixel) => Uint8Array.from(Array.from({ length: meta.count }, (_, i) => pixel(i)).flat());
const means = (i, upper) => ['x', 'y', 'z'].map((field, c) => {
  const value = vertex(i, field);
  const n = Math.sign(value) * Math.log1p(Math.abs(value));
  const range = meta.means.maxs[c] - meta.means.mins[c];
  const q = range ? Math.round(65535 * (n - meta.means.mins[c]) / range) : 0;
  return upper ? q >>> 8 : q & 255;
});
const sh0 = plane((i) => [
  ...[0, 1, 2].map((c) => codebookIndex(meta.sh0.codebook, vertex(i, 'f_dc_' + c))),
  Math.round(255 / (1 + Math.exp(-vertex(i, 'opacity')))),
]);
const centroids = Array.from({ length: 192 }, (_, coefficient) => {
  const rgb = [0, 1, 2].map((c) => {
    const field = 'f_rest_' + (3 * c + coefficient % 3);
    const value = vertex(0, field);
    for (let i = 1; i < meta.count; i++) assert.equal(vertex(i, field), value);
    return codebookIndex(meta.shN.codebook, value);
  });
  return [...rgb, 255];
});
const webp = (name, width, height, rgba) => write(name, encodeLosslessWebp(width, height, rgba));
await webp('sog/means_l.webp', 4, 2, plane((i) => [...means(i, false), 255]));
await webp('sog/means_u.webp', 4, 2, plane((i) => [...means(i, true), 255]));
await webp('sog/scales.webp', 4, 2, plane((i) => [
  ...[0, 1, 2].map((c) => codebookIndex(meta.scales.codebook, vertex(i, 'scale_' + c))), 255,
]));
await webp('sog/quats.webp', 4, 2, plane((i) => {
  const q = [0, 1, 2, 3].map((c) => vertex(i, 'rot_' + c));
  const omitted = q.reduce((max, value, c) => Math.abs(value) > Math.abs(q[max]) ? c : max, 0);
  return [...q.filter((_, c) => c !== omitted).map((value) => Math.round(255 * (0.5 + value * Math.sign(q[omitted]) / Math.SQRT2))), 252 + omitted];
}));
await webp('sog/sh0.webp', 4, 2, sh0);
await webp('sog/centroids.webp', 192, 1, Uint8Array.from(centroids.flat()));
await webp('sog/labels.webp', 4, 2, plane(() => [0, 0, 0, 255]));
await webp('exact-alpha.webp', 4, 2, sh0);
await write('exact-alpha.rgba', sh0);
await webp('mask.webp', 2, 2, Uint8Array.from([0, 255, 0, 255].flatMap((a) => [128, 128, 128, a])));
await write('example.sog', await bundleSog());

const positions = Float32Array.of(-1, -1, 0, 1, -1, 0, 0, 1, 0);
const texcoords = Float32Array.of(0, 1, 1, 1, 0.5, 0);
const shaderNormal = Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1);
const indices = Uint16Array.of(0, 1, 2);
const attr = (type, componentType = 5126, bufferView, normalized) => ({ type, componentType, bufferView, normalized, count: 3 });
const modelFor = (attributes, indices, extensions) => ({ asset: { version: '2.0' }, scenes: [{ nodes: [0] }],
  nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes, indices, material: 0, extensions }] }] });

function packet(model) {
  const blocks = [];
  const views = [];
  let length = 0;
  const append = (data) => {
    const block = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const offset = length;
    blocks.push(block, Buffer.alloc((4 - block.length % 4) % 4));
    length += block.length + blocks.at(-1).length;
    return { buffer: 0, byteOffset: offset, byteLength: block.length };
  };
  const view = (data, fields = {}) => views.push({ ...append(data), ...fields }) - 1;
  const save = async (name, fallback) => {
    model.buffers = [{ byteLength: length }, ...(fallback ? [fallback] : [])];
    model.bufferViews = views;
    let document = Buffer.from(JSON.stringify(model));
    document = Buffer.concat([document, Buffer.alloc((4 - document.length % 4) % 4, 32)]);
    const prefix = Buffer.alloc(20), bin = Buffer.alloc(8);
    prefix.writeUInt32LE(0x46546c67, 0);
    prefix.writeUInt32LE(2, 4);
    prefix.writeUInt32LE(prefix.length + document.length + bin.length + length, 8);
    prefix.writeUInt32LE(document.length, 12);
    prefix.writeUInt32LE(0x4e4f534a, 16);
    bin.writeUInt32LE(length, 0);
    bin.writeUInt32LE(0x004e4942, 4);
    await write(name, Buffer.concat([prefix, document, bin, ...blocks]));
  };
  return { append, views, view, save };
}

const gray = await readFile(files('gray.png'));
const mask = await readFile(files('mask.webp'));
function withTexture(model, view, webp, transform) {
  const ext = [webp && 'EXT_texture_webp', transform && 'KHR_texture_transform', 'KHR_materials_unlit'].filter(Boolean);
  model.extensionsRequired = [...(model.extensionsRequired ?? []), ...ext];
  model.images = [{ bufferView: view, mimeType: webp ? 'image/webp' : 'image/png' }];
  model.textures = [webp ? { extensions: { EXT_texture_webp: { source: 0 } }, sampler: 0 } : { source: 0, sampler: 0 }];
  model.samplers = [{ wrapS: 33071, wrapT: 33071 }];
  model.materials = [{
    pbrMetallicRoughness: { baseColorTexture: { index: 0, extensions: transform ? { KHR_texture_transform: transform } : undefined } },
    extensions: { KHR_materials_unlit: {} },
    alphaMode: webp ? 'MASK' : 'OPAQUE', alphaCutoff: 0.5,
  }];
}

async function plain(name, texture, webp = false, basis) {
  const model = modelFor({ POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, 3);
  const { view, save } = packet(model);
  model.accessors = [attr('VEC3', 5126, view(positions)), attr('VEC3', 5126, view(shaderNormal)),
    attr('VEC2', 5126, view(texcoords)), attr('SCALAR', 5123, view(indices))];
  if (texture) withTexture(model, view(texture), webp);
  if (basis) {
    model.extensionsUsed = ['KHR_texture_basisu'];
    model.textures[0].extensions = { KHR_texture_basisu: { source: 0 } };
    if (basis === 'required') model.extensionsRequired.push('KHR_texture_basisu');
  }
  await save(name);
}
await plain('textured.glb', gray);
await plain('mask.glb', mask, true);
await plain('plain.glb');
await plain('basis-used.glb', gray, false, 'used');
await plain('basis-required.glb', gray, false, 'required');

const d = await draco3dgltf.createEncoderModule({});
const mesh = new d.Mesh(), builder = new d.MeshBuilder(), encoder = new d.Encoder(), encoded = new d.DracoInt8Array();
try {
  builder.AddFacesToMesh(mesh, 1, Uint32Array.from(indices));
  const attributes = {
    POSITION: builder.AddFloatAttributeToMesh(mesh, d.POSITION, 3, 3, positions.map((n, i) => i % 3 === 0 ? n + 100 : n)),
    NORMAL: builder.AddFloatAttributeToMesh(mesh, d.NORMAL, 3, 3, shaderNormal),
    TEXCOORD_0: builder.AddFloatAttributeToMesh(mesh, d.TEX_COORD, 3, 2, texcoords),
    _FEATURE_ID_0: builder.AddUInt16Attribute(mesh, d.GENERIC, 3, 1, Uint16Array.of(7, 7, 7)),
  };
  assert.ok(Object.values(attributes).every((id) => id >= 0));
  encoder.SetEncodingMethod(d.MESH_SEQUENTIAL_ENCODING);
  encoder.SetAttributeQuantization(d.POSITION, 14);
  const count = encoder.EncodeMeshToDracoBuffer(mesh, encoded);
  assert.ok(count > 0);
  const model = modelFor({ POSITION: 0, NORMAL: 1, TEXCOORD_0: 2, _FEATURE_ID_0: 3, COLOR_0: 5 }, 4);
  const { view, save } = packet(model);
  model.extensionsRequired = ['KHR_draco_mesh_compression', 'EXT_mesh_features'];
  model.meshes[0].primitives[0].extensions = {
    KHR_draco_mesh_compression: { bufferView: view(Uint8Array.from({ length: count }, (_, i) => encoded.GetValue(i))), attributes },
    EXT_mesh_features: { featureIds: [{ attribute: 0, featureCount: 8 }] },
  };
  model.accessors = [attr('VEC3'), attr('VEC3'), attr('VEC2'), attr('SCALAR', 5123), attr('SCALAR', 5123),
    attr('VEC4', 5121, view(Uint8Array.of(255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255)), true)];
  withTexture(model, view(gray), false);
  await save('draco.glb');
} finally {
  for (const item of [encoded, encoder, builder, mesh]) d.destroy(item);
}

await MeshoptEncoder.ready;
const octNormals = Float32Array.of(0.6, 0, 0.8, 0.6, 0, 0.8, 0.6, 0, 0.8);
for (const compressed of [false, true]) {
  const model = modelFor({ POSITION: 0, NORMAL: 1 }, 2);
  const { append, view, views, save } = packet(model);
  const position = view(positions), triangles = view(indices);
  const extension = 'EXT_meshopt_compression';
  let normal;
  if (compressed) {
    const filtered = MeshoptEncoder.encodeFilterOct(Float32Array.of(0.6, 0, 0.8, 0, 0.6, 0, 0.8, 0, 0.6, 0, 0.8, 0), 3, 4, 8);
    const encoded = append(MeshoptEncoder.encodeGltfBuffer(filtered, 3, 4, 'ATTRIBUTES', 0));
    normal = views.push({ buffer: 1, byteLength: 12, byteStride: 4,
      extensions: { [extension]: { ...encoded, byteStride: 4, count: 3, mode: 'ATTRIBUTES', filter: 'OCTAHEDRAL' } } }) - 1;
    model.extensionsRequired = [extension, 'KHR_mesh_quantization'];
  } else normal = view(octNormals);
  model.accessors = [attr('VEC3', 5126, position), attr('VEC3', compressed ? 5120 : 5126, normal, compressed || undefined),
    attr('SCALAR', 5123, triangles)];
  await save(compressed ? 'meshopt-oct.glb' : 'meshopt-oct-reference.glb',
    compressed ? { byteLength: 12, extensions: { [extension]: { fallback: true } } } : undefined);
}
for (const extension of ['EXT_meshopt_compression', 'KHR_meshopt_compression']) {
  const model = modelFor({ POSITION: 0, TEXCOORD_0: 1 }, 2);
  const { append, views, view, save } = packet(model);
  model.extensionsRequired = [extension, 'KHR_mesh_quantization'];
  let fallback = 0;
  const opt = (raw, stride, mode) => {
    const source = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    const packed = append(MeshoptEncoder.encodeGltfBuffer(source, 3, stride, mode, extension.startsWith('EXT') ? 0 : 1));
    const id = views.push({ buffer: 1, byteOffset: fallback, byteLength: source.length,
      byteStride: mode === 'ATTRIBUTES' ? stride : undefined,
      extensions: { [extension]: { ...packed, byteStride: stride, count: 3, mode, filter: 'NONE' } } }) - 1;
    fallback = Math.ceil((fallback + source.length) / 4) * 4;
    return id;
  };
  const packed = Int16Array.of(-32767, -32767, 0, 0, 32767, -32767, 0, 0, 0, 32767, 0, 0);
  const uv = Uint16Array.of(0, 65535, 65535, 65535, 32768, 0);
  model.accessors = [attr('VEC3', 5122, opt(packed, 8, 'ATTRIBUTES'), true),
    attr('VEC2', 5123, opt(uv, 4, 'ATTRIBUTES'), true), attr('SCALAR', 5123, opt(indices, 2, 'TRIANGLES'))];
  withTexture(model, view(gray), false, { offset: [-0.3, 0.2], scale: [2, 3], rotation: Math.PI / 2 });
  await save(extension.startsWith('EXT') ? 'meshopt.glb' : 'meshopt-khr.glb',
    { byteLength: fallback, extensions: { [extension]: { fallback: true } } });
}

const t = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
const tile = (uri, extras = {}) => ({ boundingVolume: { sphere: [0, 0, 0, 4] }, geometricError: 32,
  ...(uri ? { content: { uri } } : {}), ...extras });
const tileset = (rootTile) => ({ asset: { version: '1.1' }, geometricError: 32, root: rootTile });
await json('tiles/tileset.json', tileset(tile('../plain.glb', { refine: 'REPLACE', children: [tile('deep/first.json')] })));
await json('tiles/deep/first.json', tileset(tile('second.json')));
await json('tiles/deep/second.json', tileset(tile('../../plain.glb', { geometricError: 0 })));
await json('tiles/ecef.json', tileset(tile('deep/anchor.json', { transform: t(6378137, 10, 0), refine: 'ADD' })));
await json('tiles/deep/anchor.json', tileset(tile('../../plain.glb', { transform: t(5, 20, 0) })));
await json('tiles/cycle.json', tileset(tile('deep/cycle.json')));
await json('tiles/deep/cycle.json', tileset(tile('../cycle.json')));
await json('tiles/self.json', tileset(tile('self.json')));
await json('tiles/diamond.json', tileset(tile(undefined, { children: [tile('diamond-left.json'), tile('diamond-right.json')] })));
await json('tiles/diamond-left.json', tileset(tile('deep/second.json', { transform: t(-2, 0, 0) })));
await json('tiles/diamond-right.json', tileset(tile('deep/second.json', { transform: t(2, 0, 0) })));
for (let i = 0; i <= 17; i++) await json('tiles/deep/depth-' + i + '.json', tileset(tile(i === 17 ? '../../plain.glb' : 'depth-' + (i + 1) + '.json')));
for (const path of await readdir(root, { recursive: true })) {
  const item = await stat(files(path));
  assert.ok(item.isDirectory() || item.size <= 1024 * 1024, path + ' exceeds 1 MiB');
}
