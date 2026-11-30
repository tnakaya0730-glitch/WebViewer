// Deterministic synthetic inputs for the Phase 2B Rust optimizer golden fixtures.
// No Node-only imports: the browser E2E may import the constants as well.

/** LAS: 1000 clumps x 5 points so the ADD octree keeps one point per root voxel and pushes the rest down. */
export const CLOUD = { clumps: 1000, perClump: 5, count: 5000, scale: 0.001, recordLength: 36 };
/** PLY: 1000 splats with SH bands 1-3 (45 f_rest values). */
export const SPLATS = { count: 1000, restCount: 45 };
/**
 * GLB: one box per building on a doubling chain along +X (Y-up), alternating textured/colored materials.
 * Building 1 has no feature IDs: the optimizer synthesizes node index 1 above the explicit range
 * (largest explicit ID 108, so synthesized IDs start at 109).
 */
const SYNTHESIZED_BASE = 100 + 8 + 1;
export const BUILDINGS = [0, 1, 2, 4, 8, 16, 32, 64, 128].map((x, k) => ({
  x, node: k, material: k % 2, featureId: k === 1 ? SYNTHESIZED_BASE + k : 100 + k, synthesized: k === 1,
}));
export const BOX = { width: 0.8, height: 1, depth: 0.8 };

const fract = (v) => v - Math.floor(v);
/** Stateless hash noise in [0, 1). */
const noise = (i, salt) => fract(Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453);

export function makeLas() {
  const { clumps, perClump, count, scale, recordLength } = CLOUD;
  const header = new Uint8Array(375);
  const h = new DataView(header.buffer);
  header.set([76, 65, 83, 70], 0); // LASF
  h.setUint16(4, 42, true); // file source id
  header[24] = 1; header[25] = 4;
  const ascii = (text, at, len) => { for (let i = 0; i < Math.min(len, text.length); i++) header[at + i] = text.charCodeAt(i); };
  ascii('WebViewer Phase 2B fixture', 26, 32);
  ascii('phase2bSources.mjs', 58, 32);
  h.setUint16(90, 1, true); h.setUint16(92, 2026, true);
  h.setUint16(94, 375, true); h.setUint32(96, 375, true); h.setUint32(100, 0, true);
  header[104] = 7; h.setUint16(105, recordLength, true);
  [scale, scale, scale, 0, 0, 0].forEach((v, i) => h.setFloat64(131 + 8 * i, v, true));
  const records = new Uint8Array(count * recordLength);
  const r = new DataView(records.buffer);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let c = 0, i = 0; c < clumps; c++) {
    const u = c % 40, v = Math.floor(c / 40);
    const cx = -10 + u * 0.5, cy = -6 + v * 0.5, cz = 1.5 * Math.sin(cx / 3) * Math.cos(cy / 4);
    for (let p = 0; p < perClump; p++, i++) {
      const at = i * recordLength;
      const xyz = [cx + (noise(i, 1) - 0.5) * 0.004, cy + (noise(i, 2) - 0.5) * 0.004, cz + (noise(i, 3) - 0.5) * 0.004]
        .map((value) => Math.round(value / scale));
      xyz.forEach((value, axis) => {
        r.setInt32(at + axis * 4, value, true);
        min[axis] = Math.min(min[axis], value * scale);
        max[axis] = Math.max(max[axis], value * scale);
      });
      r.setUint16(at + 12, 1000 + (i % 3000), true); // intensity
      records[at + 14] = 1 | (1 << 4); // return 1 of 1
      records[at + 15] = 0;
      records[at + 16] = c % 3 === 0 ? 6 : 2; // building / ground
      records[at + 17] = p;
      r.setInt16(at + 18, (i % 200) - 100, true);
      r.setUint16(at + 20, 7, true);
      r.setFloat64(at + 22, 4.0e8 + i * 0.01, true);
      r.setUint16(at + 30, Math.round((cx + 10) / 20 * 65535), true);
      r.setUint16(at + 32, Math.round((cy + 6) / 12 * 65535), true);
      r.setUint16(at + 34, 30000 + (c % 7) * 5000 + p, true);
    }
  }
  h.setBigUint64(247, BigInt(count), true);
  h.setBigUint64(255, BigInt(count), true); // points by return 1
  for (let axis = 0; axis < 3; axis++) {
    h.setFloat64(179 + 16 * axis, max[axis], true);
    h.setFloat64(187 + 16 * axis, min[axis], true);
  }
  const out = new Uint8Array(375 + records.length);
  out.set(header);
  out.set(records, 375);
  return out;
}

export const plyProperties = () => ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2',
  ...Array.from({ length: SPLATS.restCount }, (_, i) => 'f_rest_' + i),
  'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];

/** Source splat values in PLY conventions (log scale, wxyz rotation, logit opacity, raw SH). */
export function splatValues(i) {
  const u = i % 40, v = Math.floor(i / 40);
  const x = -2 + u / 39 * 4, z = -2 + v / 24 * 4, y = 0.3 * Math.sin(x * 1.7) * Math.cos(z * 1.3) + (noise(i, 4) - 0.5) * 0.05;
  const rest = Array.from({ length: SPLATS.restCount }, (_, k) => 0.08 * Math.sin(i * 0.031 + k * 0.7) * (k < 9 ? 1 : 0.5));
  const q = [1 + 0.2 * Math.sin(i * 0.05), 0.3 * Math.cos(i * 0.07), 0.2 * Math.sin(i * 0.11), 0.1 * Math.cos(i * 0.13)];
  return {
    position: [x, y, z],
    dc: [0.8 * Math.sin(x), 0.8 * Math.cos(z), 0.5 * Math.sin(x + z)],
    rest,
    opacity: 1 + 2 * noise(i, 5),
    scale: [-4.5 + 1.5 * noise(i, 6), -4.5 + 1.5 * noise(i, 7), -4.8 + 1.2 * noise(i, 8)],
    rotation: q,
  };
}

export function makePly() {
  const names = plyProperties();
  const header = 'ply\nformat binary_little_endian 1.0\nelement vertex ' + SPLATS.count + '\n' +
    names.map((name) => 'property float ' + name + '\n').join('') + 'end_header\n';
  const head = new TextEncoder().encode(header);
  const body = new Float32Array(SPLATS.count * names.length);
  for (let i = 0; i < SPLATS.count; i++) {
    const s = splatValues(i);
    body.set([...s.position, ...s.dc, ...s.rest, s.opacity, ...s.scale, ...s.rotation], i * names.length);
  }
  const out = new Uint8Array(head.length + body.byteLength);
  out.set(head);
  out.set(new Uint8Array(body.buffer), head.length);
  return out;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** 8x8 RGBA checkerboard PNG (zlib stream with a single stored block). */
export function makePng() {
  const size = 8;
  const raw = new Uint8Array(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const at = y * (1 + size * 4) + 1 + x * 4;
      raw.set((x + y) % 2 ? [230, 120, 40, 255] : [40, 90, 200, 255], at);
    }
  }
  let a = 1, b = 0;
  for (const byte of raw) { a = (a + byte) % 65521; b = (b + a) % 65521; }
  const zlib = new Uint8Array(2 + 5 + raw.length + 4);
  zlib.set([0x78, 0x01, 1, raw.length & 255, raw.length >> 8, ~raw.length & 255, (~raw.length >> 8) & 255]);
  zlib.set(raw, 7);
  new DataView(zlib.buffer).setUint32(7 + raw.length, ((b << 16) | a) >>> 0);
  const chunk = (type, data) => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set([...type].map((c) => c.charCodeAt(0)), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, size);
  new DataView(ihdr.buffer).setUint32(4, size);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr), chunk('IDAT', zlib), chunk('IEND', new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/** Box with flat faces: 24 vertices, 12 counter-clockwise triangles, UVs per face. */
function box() {
  const { width: w, height: h, depth: d } = BOX;
  const faces = [
    [[1, 0, 0], [[w / 2, 0, d / 2], [w / 2, 0, -d / 2], [w / 2, h, -d / 2], [w / 2, h, d / 2]]],
    [[-1, 0, 0], [[-w / 2, 0, -d / 2], [-w / 2, 0, d / 2], [-w / 2, h, d / 2], [-w / 2, h, -d / 2]]],
    [[0, 1, 0], [[-w / 2, h, d / 2], [w / 2, h, d / 2], [w / 2, h, -d / 2], [-w / 2, h, -d / 2]]],
    [[0, -1, 0], [[-w / 2, 0, -d / 2], [w / 2, 0, -d / 2], [w / 2, 0, d / 2], [-w / 2, 0, d / 2]]],
    [[0, 0, 1], [[-w / 2, 0, d / 2], [w / 2, 0, d / 2], [w / 2, h, d / 2], [-w / 2, h, d / 2]]],
    [[0, 0, -1], [[w / 2, 0, -d / 2], [-w / 2, 0, -d / 2], [-w / 2, h, -d / 2], [w / 2, h, -d / 2]]],
  ];
  const positions = [], normals = [], uvs = [], indices = [];
  faces.forEach(([normal, corners], f) => {
    corners.forEach((corner, c) => {
      positions.push(...corner);
      normals.push(...normal);
      uvs.push(c === 1 || c === 2 ? 1 : 0, c >= 2 ? 0 : 1);
    });
    indices.push(f * 4, f * 4 + 1, f * 4 + 2, f * 4, f * 4 + 2, f * 4 + 3);
  });
  return { positions, normals, uvs, indices };
}

/** Multi-part textured GLB: per-building meshes with `_FEATURE_ID_0` + EXT_mesh_features (one building without). */
export function makeGlb() {
  const chunks = [];
  let length = 0;
  const views = [], accessors = [];
  const view = (bytes, target) => {
    const padding = (4 - (length % 4)) % 4;
    if (padding) { chunks.push(new Uint8Array(padding)); length += padding; }
    views.push({ buffer: 0, byteOffset: length, byteLength: bytes.byteLength, ...(target ? { target } : {}) });
    chunks.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    length += bytes.byteLength;
    return views.length - 1;
  };
  const accessor = (array, componentType, type, count, extra = {}) => {
    accessors.push({ bufferView: view(array, componentType === 5123 ? 34963 : 34962), componentType, count, type, ...extra });
    return accessors.length - 1;
  };
  const geometry = box();
  const meshes = [], nodes = [];
  for (const building of BUILDINGS) {
    const positions = new Float32Array(geometry.positions);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i++) {
      min[i % 3] = Math.min(min[i % 3], positions[i]);
      max[i % 3] = Math.max(max[i % 3], positions[i]);
    }
    const attributes = {
      POSITION: accessor(positions, 5126, 'VEC3', 24, { min, max }),
      NORMAL: accessor(new Float32Array(geometry.normals), 5126, 'VEC3', 24),
      TEXCOORD_0: accessor(new Float32Array(geometry.uvs), 5126, 'VEC2', 24),
    };
    const primitive = { attributes, indices: accessor(new Uint16Array(geometry.indices), 5123, 'SCALAR', 36), material: building.material, mode: 4 };
    if (!building.synthesized) {
      attributes._FEATURE_ID_0 = accessor(new Float32Array(24).fill(building.featureId), 5126, 'SCALAR', 24);
      primitive.extensions = { EXT_mesh_features: { featureIds: [{ attribute: 0, featureCount: 1 }] } };
    }
    meshes.push({ name: 'building-' + building.node, primitives: [primitive] });
    nodes.push({ name: 'building-' + building.node, mesh: building.node, translation: [building.x, 0, 0] });
  }
  const image = view(makePng());
  const doc = {
    asset: { version: '2.0', generator: 'phase2bSources.mjs' },
    extensionsUsed: ['EXT_mesh_features'],
    scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes,
    materials: [
      { name: 'textured', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], baseColorTexture: { index: 0 }, metallicFactor: 0 } },
      { name: 'painted', pbrMetallicRoughness: { baseColorFactor: [0.85, 0.3, 0.25, 1], metallicFactor: 0 } },
    ],
    textures: [{ sampler: 0, source: 0 }],
    samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }],
    images: [{ bufferView: image, mimeType: 'image/png' }],
    accessors, bufferViews: views, buffers: [{ byteLength: length }],
  };
  const binPadding = (4 - (length % 4)) % 4;
  const bin = new Uint8Array(length + binPadding);
  let at = 0;
  for (const part of chunks) { bin.set(part, at); at += part.length; }
  let json = new TextEncoder().encode(JSON.stringify(doc));
  const jsonPadded = new Uint8Array(Math.ceil(json.length / 4) * 4).fill(0x20);
  jsonPadded.set(json);
  json = jsonPadded;
  const total = 12 + 8 + json.length + 8 + bin.length;
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x46546c67, true); v.setUint32(4, 2, true); v.setUint32(8, total, true);
  v.setUint32(12, json.length, true); v.setUint32(16, 0x4e4f534a, true);
  out.set(json, 20);
  v.setUint32(20 + json.length, bin.length, true); v.setUint32(24 + json.length, 0x004e4942, true);
  out.set(bin, 28 + json.length);
  return out;
}
