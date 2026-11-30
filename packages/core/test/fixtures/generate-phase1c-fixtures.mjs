import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { zstdCompressSync } from 'node:zlib';
import { encodeLosslessWebp } from './losslessWebp.mjs';

const root = new URL('./phase1c/', import.meta.url);
await mkdir(new URL('sog/', root), { recursive: true });
const write = (path, bytes) => writeFile(new URL(path, root), bytes);
const json = (path, value) => write(path, JSON.stringify(value) + '\n');

// Encode constant-color UASTC blocks with Basis Universal v1.16.3, then
// assemble and Zstd-compress all level payloads using Node 24.
const gray = Buffer.from('171010f01f4008010000000000000000', 'hex');
const transparent = Buffer.from('17101010004008010000000000000000', 'hex');
const dfdBytes = '2c0000000000000002002800a601010003030000100000000000000000007f000000000000000000ffffffff';
function uastc(size, masked = false) {
  const count = Math.log2(size) + 1;
  const index = Buffer.alloc(80 + count * 24);
  Buffer.from('ab4b5458203230bb0d0a1a0a', 'hex').copy(index);
  [0, 1, size, size, 0, 0, 1, count, 2, index.length, 44].forEach((value, i) => index.writeUInt32LE(value, 12 + i * 4));
  const dfd = Buffer.from(dfdBytes, 'hex');
  if (masked) dfd[31] = 3;
  const payloads = [];
  let offset = index.length + dfd.length;
  for (let level = count - 1; level >= 0; level--) {
    const wide = Math.ceil((size >> level) / 4);
    const blocks = Buffer.alloc(wide ** 2 * 16);
    for (let i = 0; i < wide ** 2; i++) {
      (masked && i % wide < wide / 2 ? transparent : gray).copy(blocks, i * 16);
    }
    const packed = zstdCompressSync(blocks);
    const entry = 80 + level * 24;
    index.writeBigUInt64LE(BigInt(offset), entry);
    index.writeBigUInt64LE(BigInt(packed.length), entry + 8);
    index.writeBigUInt64LE(BigInt(blocks.length), entry + 16);
    offset += packed.length;
    payloads.push(packed);
  }
  return Buffer.concat([index, dfd, ...payloads]);
}

function glb(ktx2, masked) {
  const blocks = [
    new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]),
    new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    new Float32Array([0, 1, 1, 1, 0.5, 0]),
    new Uint16Array([0, 1, 2]),
    ktx2,
  ];
  const bin = [];
  let length = 0;
  const bufferViews = blocks.map((data) => {
    const view = { buffer: 0, byteOffset: length, byteLength: data.byteLength };
    const padding = (4 - data.byteLength % 4) % 4;
    bin.push(Buffer.from(data.buffer, data.byteOffset, data.byteLength), Buffer.alloc(padding));
    length += data.byteLength + padding;
    return view;
  });
  const extensions = ['KHR_texture_basisu', 'KHR_materials_unlit'];
  const packet = Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, extensionsRequired: extensions, extensionsUsed: extensions,
    scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }] }],
    accessors: ['VEC3', 'VEC3', 'VEC2', 'SCALAR'].map((type, bufferView) =>
      ({ type, bufferView, count: 3, componentType: bufferView === 3 ? 5123 : 5126 })),
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, extensions: { KHR_materials_unlit: {} },
      alphaMode: masked ? 'MASK' : 'OPAQUE', alphaCutoff: 0.5 }],
    textures: [{ extensions: { KHR_texture_basisu: { source: 0 } } }],
    images: [{ bufferView: 4, mimeType: 'image/ktx2' }],
    buffers: [{ byteLength: length }], bufferViews,
  }));
  const document = Buffer.concat([packet, Buffer.alloc((4 - packet.length % 4) % 4, 32)]);
  const header = Buffer.alloc(20), binary = Buffer.alloc(8);
  [0x46546c67, 2, 28 + document.length + length, document.length, 0x4e4f534a]
    .forEach((value, i) => header.writeUInt32LE(value, i * 4));
  binary.writeUInt32LE(length, 0);
  binary.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, document, binary, ...bin]);
}

// Original 512x512 opaque RGB (128,128,128) PNG encoded by the Windows
// basisu v1.16.3 from @gpu-tex-enc/basis@1.16.4:
// basisu -ktx2 -mipmap -linear -file gray.png -output_file etc1s.ktx2
const seed = await readFile(new URL('etc1s-seed.ktx2', root));
assert.equal(createHash('sha256').update(seed).digest('hex'), '060f3561d8bccf1931985daa5a835015ca5b45732b0be3b099cdad4533e2eab0');
for (const [name, image, masked] of [
  ['uastc-512', uastc(512)], ['uastc-1024', uastc(1024)], ['uastc-256', uastc(256)],
  ['uastc-mask', uastc(512, true), true], ['etc1s-512', seed],
]) await write(name + '.glb', glb(image, masked));

const from = [0, 1, 2, 3, 4, 5, 6, 7];
for (const [name, pixel] of [
  ['means_l', (i) => [i * 9, i * 3, 0, 255]], ['means_u', (i) => [i * 36, 128, 128, 255]],
  ['scales', () => [0, 0, 0, 255]], ['quats', () => [128, 128, 128, 252]], ['sh0', () => [32, 64, 128, 192]],
]) await write('sog/' + name + '.webp', encodeLosslessWebp(4, 2, Uint8Array.from(from.flatMap(pixel))));

const meta = {
  version: 2, count: 8,
  means: { mins: [-Math.log(2), -Math.log(2), -.01], maxs: [Math.log(2), Math.log(2), .01], files: ['means_l.webp', 'means_u.webp'] },
  scales: { files: ['scales.webp'], codebook: Array(256).fill(-3.5) },
  quats: { files: ['quats.webp'] }, sh0: { files: ['sh0.webp'], codebook: from.flatMap(() => from.flatMap(() => [0, 1, 2, 3])) },
};
await json('sog/high.json', meta);
await json('sog/low.json', { ...meta, count: 3 });
await json('sog/environment.json', { ...meta, count: 1 });
const bound = { min: [-1, -1, -1], max: [1, 1, 1] };
const filenames = ['sog/high.json', 'sog/low.json'];
const ranges = [2, 3, 3].map((count, i) => ({ file: 0, offset: [0, 2, 5][i], count }));
await json('flat-lod-meta.json', { lodLevels: 2, filenames, environment: 'sog/environment.json',
  tree: { bound, children: ranges.map((range, i) => ({ bound, lods: { 0: range, 1: { file: 1, offset: i, count: 1 } } })) } });
await json('hierarchical-lod-meta.json', { version: 1, hierarchical: true, lodLevels: 2, filenames, environment: 'sog/environment.json',
  tree: { bound, level: 1, lods: { 1: { file: 1, offset: 0, count: 3 } },
    children: ranges.map((range) => ({ bound, level: 0, lods: { 0: range } })) } });

const syntheticFiles = [];
function syntheticNode(bound, level, count, children = []) {
  const file = syntheticFiles.length;
  const { min, max } = bound;
  syntheticFiles.push('data:application/vnd.webviewer.synthetic-sog+json,' +
    encodeURIComponent(JSON.stringify([file, level, count, [min[0], -max[1], -max[2]], [max[0], -min[1], -min[2]]])));
  return { bound, level, lods: { [level]: { file, offset: 0, count } }, children };
}
const children = [];
for (let i = 0; i < 32; i++) {
  const x = (i % 8) * 16, y = Math.floor(i / 8) * 16;
  const region = { min: [x, y, -.25], max: [x + 12, y + 12, .25] };
  const fine = Array.from({ length: 4 }, (_, k) => {
    const a = x + (k % 2) * 6, b = y + (k >> 1) * 6;
    return syntheticNode({ min: [a, b, -.25], max: [a + 6, b + 6, .25] }, 0, 84_534);
  });
  children.push(syntheticNode(region, 2, 4096, [syntheticNode(region, 1, 32_768, fine)]));
}
assert.equal(32 * (4096 + 32_768 + 4 * 84_534), 12_000_000);
await json('synthetic-lod-meta.json', { version: 1, hierarchical: true, lodLevels: 3, filenames: syntheticFiles,
  tree: { bound: { min: [0, 0, -.25], max: [124, 60, .25] }, children } });
