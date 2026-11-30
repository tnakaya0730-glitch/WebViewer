import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { boundedResponse, fetchAsset, SceneAssetError } from '../scene/assetError';
import { imageDimensions } from '../scene/imageDimensions';
import type { Bounds, Vec3 } from '../scene/streamingGeometry';
import { rgba8 } from '../pointcloud/pointPacking';
import { decodeDraco, type DracoModule } from '../workers/dracoDecoder';
import { initializeDecoder } from '../workers/wasm';
import { createKtx2Decoder, MAX_KTX2_BYTES, type Ktx2Decoder } from '../workers/ktx2Decoder';
import type { CompressedTextureFormat, DecoderCapabilityEntry } from '../api/types';
import { emptyBounds, includePoint, multiply, transformPoint, translation, yUpToZUp,
  type DecodedMesh, type MeshImage, type MeshMaterial, type MeshPrimitive } from './meshGeometry';

const GLB = 0x46546c67;
const B3DM = 0x6d643362;
const jsonType = 0x4e4f534a;
const binType = 0x004e4942;
const unsupported = (message: string): never => { throw new SceneAssetError('unsupported_format', message); };
const invalid = (message: string): never => { throw new SceneAssetError('bad_header', message); };
const truncated = (message: string): never => { throw new SceneAssetError('truncated', message); };
const binaryView = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function json<T>(bytes: Uint8Array): T {
  try {
    return JSON.parse(new TextDecoder().decode(bytes).replace(/[\0\s]+$/, '')) as T;
  } catch {
    return invalid('Invalid mesh JSON.');
  }
}

export function unwrapB3dm(bytes: Uint8Array): { glb: Uint8Array; rtc: Vec3 } {
  if (bytes.byteLength < 20) return truncated('Truncated b3dm header.');
  const v = binaryView(bytes);
  if (v.getUint32(0, true) !== B3DM || v.getUint32(4, true) !== 1) return invalid('Expected b3dm version 1.');
  const size = v.getUint32(8, true);
  if (size > bytes.length || size < 20) return truncated('Invalid b3dm length.');
  const a = v.getUint32(12, true), b = v.getUint32(16, true);
  const legacy = 20 + b;
  const glbAt = (offset: number) => {
    for (let pad = 0; pad < 8 && offset + pad + 4 <= size; pad++) {
      if (v.getUint32(offset + pad, true) === GLB) return offset + pad;
      if (bytes[offset + pad] !== 0 && bytes[offset + pad] !== 32) break;
    }
    return -1;
  };
  if (size >= 28) {
    const offset = 28 + a + b + v.getUint32(20, true) + v.getUint32(24, true);
    const start = glbAt(offset);
    if (start >= 0) {
      const table = a ? json<{ RTC_CENTER?: Vec3 | { byteOffset: number } }>(bytes.subarray(28, 28 + a)) : {};
      const rtc = table.RTC_CENTER;
      if (Array.isArray(rtc) && rtc.length === 3 && rtc.every(Number.isFinite)) return { glb: bytes.subarray(start, size), rtc };
      if (rtc && 'byteOffset' in rtc && Number.isInteger(rtc.byteOffset) && rtc.byteOffset >= 0 && rtc.byteOffset + 12 <= b) {
        const p = 28 + a + rtc.byteOffset;
        const center: Vec3 = [v.getFloat32(p, true), v.getFloat32(p + 4, true), v.getFloat32(p + 8, true)];
        if (center.every(Number.isFinite)) return { glb: bytes.subarray(start, size), rtc: center };
      }
      if (rtc !== undefined) return invalid('Invalid b3dm RTC_CENTER.');
      return { glb: bytes.subarray(start, size), rtc: [0, 0, 0] };
    }
  }
  const start = glbAt(legacy);
  if (start >= 0) return { glb: bytes.subarray(start, size), rtc: [0, 0, 0] };
  return truncated('Could not locate the embedded b3dm GLB.');
}

type Extensions = Record<string, unknown>;
interface GltfView { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number; extensions?: Extensions }
interface MeshoptView { buffer: number; byteOffset?: number; byteLength: number; byteStride: number; count: number; mode: string; filter?: string }
interface Accessor {
  bufferView?: number; byteOffset?: number; count: number; componentType: number; type: string;
  normalized?: boolean; sparse?: unknown;
}
interface Primitive {
  attributes: Record<string, number>; indices?: number; mode?: number; material?: number;
  extensions?: Extensions & {
    EXT_mesh_features?: { featureIds: { attribute?: number; nullFeatureId?: number; texture?: unknown }[] };
    KHR_draco_mesh_compression?: { bufferView: number; attributes: Record<string, number> };
  };
}
interface Node { mesh?: number; children?: number[]; matrix?: number[]; translation?: Vec3; rotation?: number[]; scale?: Vec3 }
interface TextureTransform { offset?: number[]; scale?: number[]; rotation?: number; texCoord?: number }
interface TextureInfo { index: number; texCoord?: number; extensions?: { KHR_texture_transform?: TextureTransform } }
interface Material {
  pbrMetallicRoughness?: { baseColorFactor?: number[]; baseColorTexture?: TextureInfo };
  extensions?: Extensions;
  alphaMode?: string;
  alphaCutoff?: number;
}
interface GltfBuffer { uri?: string; byteLength: number; extensions?: Extensions }
interface Gltf {
  asset?: { version?: string };
  buffers?: GltfBuffer[];
  bufferViews?: GltfView[];
  accessors?: Accessor[];
  materials?: Material[];
  images?: { mimeType?: string; uri?: string; bufferView?: number }[];
  textures?: { source?: number; sampler?: number; extensions?: { EXT_texture_webp?: { source: number }; KHR_texture_basisu?: { source: number } } }[];
  samplers?: { wrapS?: number; wrapT?: number }[];
  meshes?: { primitives: Primitive[] }[];
  nodes?: Node[];
  scenes?: { nodes?: number[] }[];
  scene?: number;
  extensions?: Extensions;
  extensionsRequired?: string[];
  extensionsUsed?: string[];
}

function gltfChunks(bytes: Uint8Array): { model: Gltf; binary: Uint8Array } {
  if (bytes.length < 12) return truncated('Truncated GLB header.');
  const v = binaryView(bytes);
  const magic = v.getUint32(0, true);
  if (magic !== GLB) return unsupported('Expected a binary glTF 2.0 asset.');
  if (v.getUint32(4, true) !== 2) return unsupported('Only GLB version 2 is supported.');
  const size = v.getUint32(8, true);
  if (size > bytes.length || size < 20) return truncated('Invalid GLB length.');
  let model: Gltf | null = null;
  let binary: Uint8Array = new Uint8Array();
  for (let offset = 12; offset < size;) {
    if (offset + 8 > size) return truncated('Truncated GLB chunk header.');
    const length = v.getUint32(offset, true), type = v.getUint32(offset + 4, true);
    const end = offset + 8 + length;
    if (end > size) return truncated('Truncated GLB chunk.');
    if (type === jsonType && !model) model = json<Gltf>(bytes.subarray(offset + 8, end));
    else if (type === binType) binary = bytes.subarray(offset + 8, end);
    offset = end;
  }
  if (!model || model.asset?.version !== '2.0') return invalid('Missing glTF 2.0 JSON.');
  const required = model.extensionsRequired?.find((name) => !['KHR_mesh_quantization', 'EXT_mesh_features', 'EXT_structural_metadata',
    'KHR_materials_unlit', 'KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_meshopt_compression',
    'KHR_texture_transform', 'EXT_texture_webp', 'KHR_texture_basisu', 'CESIUM_RTC'].includes(name));
  if (required) return unsupported(required + ' is unsupported.');
  if (model.accessors?.some((a) => a.sparse)) return unsupported('Sparse glTF accessors are unsupported.');
  const embedded = model.buffers?.[0];
  if (embedded && !embedded.uri && !isFallback(embedded) && embedded.byteLength > binary.length) return truncated('Truncated glTF binary buffer.');
  return { model, binary };
}

const componentBytes: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const componentCount: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const getMeshopt = (view: GltfView) => (view.extensions?.KHR_meshopt_compression ?? view.extensions?.EXT_meshopt_compression) as MeshoptView | undefined;
const isFallback = (buffer: GltfBuffer) => Object.entries(buffer.extensions ?? {}).some(([name, value]) =>
  (name === 'KHR_meshopt_compression' || name === 'EXT_meshopt_compression') && (value as { fallback?: boolean } | null)?.fallback === true);
type Views = ReadonlyMap<number, Uint8Array>;

function viewBytes(view: GltfView, buffers: readonly (Uint8Array | undefined)[]): Uint8Array {
  const buffer = buffers[view.buffer];
  const start = view.byteOffset ?? 0, end = start + view.byteLength;
  if (!buffer || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > buffer.length) {
    return truncated('Invalid glTF buffer view range.');
  }
  return buffer.subarray(start, end);
}

export function readAccessor(model: Gltf, binary: Uint8Array, index: number, views?: Views): { values: Float64Array<ArrayBuffer>; components: number; type: number; count: number } {
  const a = model.accessors?.[index];
  if (!a) return invalid('Missing glTF accessor.');
  if (a.sparse) return unsupported('Sparse glTF accessors are unsupported.');
  const components = componentCount[a.type], width = componentBytes[a.componentType];
  if (!components || !width || !Number.isSafeInteger(a.count) || a.count < 0) return invalid('Invalid glTF accessor.');
  const view = a.bufferView === undefined ? null : model.bufferViews?.[a.bufferView];
  const offset = a.byteOffset ?? 0;
  const elementBytes = components * width;
  const stride = view ? view.byteStride ?? getMeshopt(view)?.byteStride ?? elementBytes : elementBytes;
  const end = offset + Math.max(0, a.count - 1) * stride + (a.count ? elementBytes : 0);
  const data = a.bufferView === undefined || !view ? undefined : views?.get(a.bufferView) ?? viewBytes(view, [binary]);
  if (a.bufferView !== undefined && (!view || !data || !Number.isInteger(stride) || stride < elementBytes ||
      !Number.isInteger(offset) || offset < 0 || end > data.length)) return truncated('glTF accessor exceeds its buffer view.');
  if (a.count * components > 20_000_000) throw new SceneAssetError('too_large', 'glTF accessor is too large.');
  const values = new Float64Array(a.count * components);
  const v = data ? binaryView(data) : null;
  function read(p: number): number {
    switch (a!.componentType) {
      case 5120: return a!.normalized ? Math.max(-1, v!.getInt8(p) / 127) : v!.getInt8(p);
      case 5121: return v!.getUint8(p) / (a!.normalized ? 255 : 1);
      case 5122: return a!.normalized ? Math.max(-1, v!.getInt16(p, true) / 32767) : v!.getInt16(p, true);
      case 5123: return v!.getUint16(p, true) / (a!.normalized ? 65535 : 1);
      case 5125: return v!.getUint32(p, true) / (a!.normalized ? 4294967295 : 1);
      default: return v!.getFloat32(p, true);
    }
  }
  if (view) for (let i = 0; i < a.count; i++) {
    for (let j = 0; j < components; j++) values[i * components + j] = read(offset + i * stride + j * width);
  }
  return { values, components, type: a.componentType, count: a.count };
}

export function triangulate(indices: ArrayLike<number>, mode: number): Uint32Array<ArrayBuffer> {
  if (mode === 4) {
    if (indices.length % 3) return invalid('Triangle-list index count is not divisible by three.');
    return Uint32Array.from(indices);
  }
  if (mode !== 5 && mode !== 6) return unsupported('Only glTF triangle primitives are supported.');
  const result = new Uint32Array(Math.max(0, indices.length - 2) * 3);
  let next = 0;
  for (let i = 2; i < indices.length; i++) {
    const a = indices[mode === 6 ? 0 : i - 2]!, b = indices[i - 1]!, c = indices[i]!;
    if (a === b || b === c || a === c) continue;
    result[next++] = mode === 5 && i % 2 ? b : a;
    result[next++] = mode === 5 && i % 2 ? a : b;
    result[next++] = c;
  }
  return result.slice(0, next);
}

function nodeMatrix(node: Node): Float64Array<ArrayBuffer> {
  if (node.matrix) {
    if (node.matrix.length !== 16 || !node.matrix.every(Number.isFinite)) return invalid('Invalid glTF node matrix.');
    return new Float64Array(node.matrix);
  }
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  if ([x, y, z, w, sx, sy, sz, tx, ty, tz].some((value) => !Number.isFinite(value))) return invalid('Invalid glTF node transform.');
  return new Float64Array([
    (1 - 2 * (y! * y! + z! * z!)) * sx, 2 * (x! * y! + w! * z!) * sx, 2 * (x! * z! - w! * y!) * sx, 0,
    2 * (x! * y! - w! * z!) * sy, (1 - 2 * (x! * x! + z! * z!)) * sy, 2 * (y! * z! + w! * x!) * sy, 0,
    2 * (x! * z! + w! * y!) * sz, 2 * (y! * z! - w! * x!) * sz, (1 - 2 * (x! * x! + y! * y!)) * sz, 0,
    tx, ty, tz, 1,
  ]);
}

function normalTransform(m: Float64Array): (x: number, y: number, z: number) => Vec3 {
  const [a, d, g, , b, e, h, , c, f, i] = Array.from(m) as [number, number, number, number, number, number, number, number, number, number, number];
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
  const D = c * h - b * i, E = a * i - c * g, F = b * g - a * h;
  const G = b * f - c * e, H = c * d - a * f, I = a * e - b * d;
  const sign = Math.sign(a * A + b * B + c * C) || 1;
  return (x, y, z) => normalize(sign * (A * x + B * y + C * z), sign * (D * x + E * y + F * z), sign * (G * x + H * y + I * z));
}

function normalize(x: number, y: number, z: number): Vec3 {
  const length = Math.hypot(x, y, z);
  return length ? [x / length, y / length, z / length] : [0, 1, 0];
}

type DracoPrimitive = ReturnType<typeof decodeDraco>;
interface MeshInputs {
  views?: Views;
  draco?: Map<Primitive, DracoPrimitive>;
  images?: Map<number, MeshImage>;
  textureImages?: Map<number, number>;
  compression?: string[];
  warning?: string;
}

function attribute(model: Gltf, binary: Uint8Array, primitive: Primitive, inputs: MeshInputs, name: string) {
  const draco = inputs.draco?.get(primitive)?.values.get(name);
  const accessor = primitive.attributes[name];
  return draco ?? (accessor === undefined ? null : readAccessor(model, binary, accessor, inputs.views));
}

export const ALPHA_MASK = 1 << 4, ALPHA_BLEND = 1 << 5, UNLIT = 1 << 6;
const wrap = (n?: number) => n === 33071 ? 1 : n === 33648 ? 2 : 0;

function makePrimitive(model: Gltf, binary: Uint8Array, primitive: Primitive, inputs: MeshInputs,
  matrix: Float64Array, origin: Vec3, bounds: Bounds, defaultFeature: number): MeshPrimitive {
  const read = (name: string) => attribute(model, binary, primitive, inputs, name);
  const p = read('POSITION');
  if (!p) return invalid('Missing glTF POSITION.');
  if (p.components !== 3) return invalid('glTF POSITION must have three components.');
  const n = read('NORMAL'), c = read('COLOR_0');
  const feature = primitive.extensions?.EXT_mesh_features?.featureIds[0];
  if (feature?.texture) return unsupported('Feature ID textures are unsupported.');
  const featureName = feature?.attribute !== undefined ? '_FEATURE_ID_' + feature.attribute :
    primitive.attributes._BATCHID !== undefined ? '_BATCHID' : Object.keys(primitive.attributes).find((name) => /^_FEATURE_ID_\d+$/.test(name));
  const f = featureName ? read(featureName) : null;
  if (feature?.attribute !== undefined && !f) return invalid('Missing glTF feature ID attribute.');
  const material = model.materials?.[primitive.material ?? -1];
  const texture = material?.pbrMetallicRoughness?.baseColorTexture;
  const transform = texture?.extensions?.KHR_texture_transform;
  const image = inputs.images?.get(inputs.textureImages?.get(texture?.index ?? -1) ?? -1);
  const uv = image ? read('TEXCOORD_' + (transform?.texCoord ?? texture?.texCoord ?? 0)) : null;
  if ((n && (n.count !== p.count || n.components !== 3)) ||
      (c && (c.count !== p.count || ![3, 4].includes(c.components))) ||
      (f && (f.count !== p.count || f.components !== 1)) ||
      (uv && (uv.count !== p.count || uv.components !== 2))) return invalid('glTF attribute sizes disagree.');
  const draco = inputs.draco?.get(primitive);
  const accessor = draco || primitive.indices === undefined ? null : readAccessor(model, binary, primitive.indices, inputs.views);
  if (accessor && (accessor.components !== 1 || ![5121, 5123, 5125].includes(accessor.type))) return invalid('Invalid glTF indices.');
  const source = draco?.indices ?? accessor?.values ?? Uint32Array.from({ length: p.count }, (_, i) => i);
  if (source.some((index) => !Number.isInteger(index) || index < 0 || index >= p.count)) return invalid('glTF index is out of bounds.');
  const triangles = triangulate(source, primitive.mode ?? 4);
  const count = n ? p.count : triangles.length;
  const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3);
  const colors = new Uint32Array(count), features = new Uint32Array(count);
  const tint = material?.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1, 1];
  const uvs = uv ? new Float32Array(count * 2) : undefined;
  const min: [number, number] = [Infinity, Infinity], max: [number, number] = [-Infinity, -Infinity];
  const [ox = 0, oy = 0] = transform?.offset ?? [], [sx = 1, sy = 1] = transform?.scale ?? [];
  const angle = transform?.rotation ?? 0, cos = Math.cos(angle), sin = Math.sin(angle);
  const normal = normalTransform(matrix);
  const channel = (i: number, j: number) => Math.round(255 * Math.min(1, Math.max(0,
    (tint[j] ?? 1) * (c && j < c.components ? c.values[i * c.components + j]! : 1))));
  for (let j = 0; j < count; j++) {
    const i = n ? j : triangles[j]!, a = i * 3;
    const point = transformPoint(matrix, [p.values[a]!, p.values[a + 1]!, p.values[a + 2]!]);
    if (!point.every(Number.isFinite)) return invalid('glTF contains a non-finite position.');
    includePoint(bounds, point);
    positions.set([point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]], j * 3);
    if (n) normals.set(normal(n.values[a]!, n.values[a + 1]!, n.values[a + 2]!), j * 3);
    colors[j] = rgba8(channel(i, 0), channel(i, 1), channel(i, 2), channel(i, 3));
    if (uv && uvs) {
      const u = uv.values[i * 2]! * sx, v = uv.values[i * 2 + 1]! * sy;
      const x = Math.fround(ox + cos * u + sin * v), y = Math.fround(oy - sin * u + cos * v);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return invalid('Invalid glTF texture coordinates.');
      uvs.set([x, y], j * 2);
      min[0] = Math.min(min[0], x); min[1] = Math.min(min[1], y);
      max[0] = Math.max(max[0], x); max[1] = Math.max(max[1], y);
    }
    const id = f?.values[i] ?? (feature ? i : defaultFeature);
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) return invalid('Invalid glTF feature ID.');
    features[j] = id === feature?.nullFeatureId ? defaultFeature : id;
  }
  if (!n) for (let j = 0; j < count * 3; j += 9) {
    const x = positions[j + 3]! - positions[j]!, y = positions[j + 4]! - positions[j + 1]!, z = positions[j + 5]! - positions[j + 2]!;
    const u = positions[j + 6]! - positions[j]!, v = positions[j + 7]! - positions[j + 1]!, w = positions[j + 8]! - positions[j + 2]!;
    const face = normalize(y * w - z * v, z * u - x * w, x * v - y * u);
    normals.set(face, j); normals.set(face, j + 3); normals.set(face, j + 6);
  }
  const sampler = model.samplers?.[model.textures?.[texture?.index ?? -1]?.sampler ?? -1];
  const flags = wrap(sampler?.wrapS) | wrap(sampler?.wrapT) << 2 |
    (material?.alphaMode === 'MASK' ? ALPHA_MASK : 0) | (material?.alphaMode === 'BLEND' ? ALPHA_BLEND : 0) |
    (material?.extensions?.KHR_materials_unlit ? UNLIT : 0);
  const uvScale: [number, number] = uvs?.length ? [max[0] - min[0], max[1] - min[1]] : [0, 0];
  const vertexMaterial: MeshMaterial | undefined = (image && uv) || (flags & (ALPHA_MASK | ALPHA_BLEND | UNLIT)) ? {
    image: uv ? image : undefined, flags, alphaCutoff: material?.alphaCutoff ?? 0.5, uvOffset: uvs?.length ? min : [0, 0], uvScale,
  } : undefined;
  return { positions, normals, colors, features, uvs, material: vertexMaterial,
    indices: n ? triangles : Uint32Array.from({ length: count }, (_, i) => i) };
}

type TileTransform = { transform: Float64Array<ArrayBuffer>; origin?: Vec3; gltfUpAxis?: 'Y' | 'Z' };

function geometry(bytes: Uint8Array, tile?: TileTransform) {
  const b3dm = bytes.length >= 4 && binaryView(bytes).getUint32(0, true) === B3DM ? unwrapB3dm(bytes) : null;
  const chunks = gltfChunks(b3dm?.glb ?? bytes);
  const extension = chunks.model.extensions?.CESIUM_RTC;
  let rtcCenter: Vec3 | undefined;
  if (extension !== undefined || chunks.model.extensionsRequired?.includes('CESIUM_RTC')) {
    const center = (extension as { center?: unknown } | null)?.center;
    if (!Array.isArray(center) || center.length !== 3 || !center.every(Number.isFinite)) {
      return invalid('Invalid CESIUM_RTC.center.');
    }
    rtcCenter = center as Vec3;
  }
  let world = translation(b3dm?.rtc ?? [0, 0, 0]);
  if (tile) {
    world = multiply(tile.transform, world);
    if (rtcCenter) world = multiply(world, translation(rtcCenter));
    if (tile.gltfUpAxis !== 'Z') world = multiply(world, yUpToZUp);
  }
  const rtcWarning = !tile && rtcCenter ? 'Ignored CESIUM_RTC.center in standalone glTF.' : undefined;
  return { ...chunks, world, rtcWarning };
}

function assemble(model: Gltf, binary: Uint8Array, world: Float64Array<ArrayBuffer>, originStart: Vec3 | undefined, inputs: MeshInputs): DecodedMesh {
  const primitives: MeshPrimitive[] = [];
  const bounds = emptyBounds();
  const path = new Set<number>();
  let origin = originStart;
  const features = new Set<number>();
  function visit(index: number, parent: Float64Array<ArrayBuffer>): void {
    const node = model.nodes?.[index];
    if (!node || path.has(index)) return invalid('Invalid glTF node hierarchy.');
    path.add(index);
    const transform = multiply(parent, nodeMatrix(node));
    if (node.mesh !== undefined) {
      const mesh = model.meshes?.[node.mesh];
      if (!mesh) return invalid('Missing glTF mesh.');
      for (const primitive of mesh.primitives) {
        if (!origin) {
          const position = attribute(model, binary, primitive, inputs, 'POSITION')?.values;
          if (position && position.length >= 3) origin = transformPoint(transform, [position[0]!, position[1]!, position[2]!]);
        }
        const part = makePrimitive(model, binary, primitive, inputs, transform, origin ?? [0, 0, 0], bounds, index);
        if (part.indices.length) {
          primitives.push(part);
          for (const feature of part.features) features.add(feature);
        }
      }
    }
    for (const child of node.children ?? []) visit(child, transform);
    path.delete(index);
  }
  const children = new Set(model.nodes?.flatMap((node) => node.children ?? []));
  const roots = model.scenes ? model.scenes[model.scene ?? 0]?.nodes ?? [] :
    model.nodes?.map((_, i) => i).filter((i) => !children.has(i)) ?? [];
  for (const root of roots) visit(root, world);
  if (!primitives.length || !origin) return unsupported('The GLB contains no triangle geometry.');
  const textures = new Set(primitives.flatMap((part) => part.material?.image ? [part.material.image] : []));
  return { primitives, origin, bounds, parts: features.size, compression: inputs.compression, textureCount: textures.size,
    warning: inputs.warning };
}

export function loadGlb(bytes: Uint8Array, tile?: TileTransform): DecodedMesh {
  const { model, binary, world, rtcWarning } = geometry(bytes, tile);
  if (model.bufferViews?.some(getMeshopt) || model.meshes?.some((mesh) => mesh.primitives.some((p) => p.extensions?.KHR_draco_mesh_compression))) {
    return unsupported('Compressed glTF requires the asynchronous decoder.');
  }
  return assemble(model, binary, world, tile?.origin, { warning: rtcWarning });
}

const maxBytes = 128 * 1024 * 1024;
export interface GlbDecodeOptions {
  tile?: TileTransform;
  url?: string;
  signal?: AbortSignal;
  draco?: () => Promise<DracoModule>;
  meshopt?: () => Promise<void>;
  ktx2?: Ktx2Decoder;
  ktx2Target?: CompressedTextureFormat | null;
}

const decodeKtx2 = createKtx2Decoder();

export function prepareMeshopt(report?: (status: DecoderCapabilityEntry) => void): () => Promise<void> {
  let ready: Promise<void> | undefined;
  return () => ready ??= initializeDecoder('Meshopt', async () => {
    if (!MeshoptDecoder.supported) throw new Error('WebAssembly is unavailable.');
    await MeshoptDecoder.ready;
  }, report);
}

export async function decodeGlb(bytes: Uint8Array, options: GlbDecodeOptions = {}): Promise<DecodedMesh> {
  const { model, binary, world, rtcWarning } = geometry(bytes, options.tile);
  const { signal } = options;
  const views = new Map<number, Uint8Array>();
  const draco = new Map<Primitive, DracoPrimitive>();
  const images = new Map<number, MeshImage>();
  const textureImages = new Map<number, number>();
  const compression: string[] = [];
  const asset = async (uri: string, limit: number) => {
    if (!options.url && !uri.startsWith('data:')) return unsupported('A base URL is required for external glTF assets.');
    const url = options.url ? new URL(uri, options.url).href : uri;
    return new Uint8Array(await (await boundedResponse(await fetchAsset(url, signal), limit, signal)).arrayBuffer());
  };
  const buffers: (Uint8Array | undefined)[] = [];
  for (const [i, buffer] of (model.buffers ?? []).entries()) {
    if (!Number.isSafeInteger(buffer.byteLength) || buffer.byteLength < 0 || buffer.byteLength > maxBytes) {
      throw new SceneAssetError('too_large', 'Invalid or oversized glTF buffer.');
    }
    if (isFallback(buffer)) continue;
    const content = buffer.uri ? await asset(buffer.uri, maxBytes) : i === 0 ? binary : undefined;
    if (!content || content.length < buffer.byteLength) return truncated('Missing or truncated glTF buffer.');
    buffers[i] = content.subarray(0, buffer.byteLength);
  }
  let outputBytes = 0;
  for (const [i, view] of (model.bufferViews ?? []).entries()) {
    const decoder = getMeshopt(view);
    if (!decoder) {
      views.set(i, viewBytes(view, buffers));
      continue;
    }
    const { count, byteStride, mode, filter } = decoder;
    const size = count * byteStride;
    if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(byteStride) || byteStride < 1 ||
        size !== view.byteLength || !['ATTRIBUTES', 'TRIANGLES', 'INDICES'].includes(mode) ||
        !['NONE', 'OCTAHEDRAL', 'QUATERNION', 'EXPONENTIAL', 'COLOR'].includes(filter ?? 'NONE')) {
      return invalid('Invalid Meshopt buffer view.');
    }
    outputBytes += size;
    if (outputBytes > maxBytes) throw new SceneAssetError('too_large', 'Meshopt output exceeds 128 MiB.');
    if (!compression.includes('meshopt')) {
      await (options.meshopt ?? prepareMeshopt())();
      compression.push('meshopt');
    }
    signal?.throwIfAborted();
    const packed = viewBytes(decoder, buffers);
    const result = new Uint8Array(size);
    MeshoptDecoder.decodeGltfBuffer(result, count, byteStride, packed, mode, filter);
    views.set(i, result);
  }
  for (const mesh of model.meshes ?? []) for (const primitive of mesh.primitives) {
    const ext = primitive.extensions?.KHR_draco_mesh_compression;
    if (!ext) continue;
    if (!options.draco) throw new SceneAssetError('decoder_unavailable', 'Draco decoder is unavailable.');
    const data = views.get(ext.bufferView);
    if (!data) return invalid('Missing Draco compressed buffer view.');
    const specification = new Map<string, { uniqueId: number; layout: { components: number; type: number; count: number; normalized?: boolean } }>();
    for (const [name, uniqueId] of Object.entries(ext.attributes)) {
      const a = model.accessors?.[primitive.attributes[name] ?? -1];
      const components = a && componentCount[a.type];
      if (!a || !components || !Number.isInteger(uniqueId) || uniqueId < 0) return invalid('Invalid Draco attribute map.');
      specification.set(name, { uniqueId, layout: { components, type: a.componentType, count: a.count, normalized: a.normalized } });
    }
    const module = await options.draco();
    signal?.throwIfAborted();
    draco.set(primitive, decodeDraco(module, data, specification));
    if (!compression.includes('draco')) compression.push('draco');
  }
  const readImage = async (index: number, basis: boolean): Promise<MeshImage> => {
    const cached = images.get(index);
    if (cached) return cached;
    const image = model.images?.[index];
    if (!image) return invalid('Missing glTF base-color image.');
    const type = image.mimeType;
    const data = image.uri ? await asset(image.uri, basis ? MAX_KTX2_BYTES : maxBytes) : views.get(image.bufferView ?? -1);
    if (!data) return invalid('Missing glTF base-color image data.');
    let result: MeshImage;
    if (basis) {
      result = await (options.ktx2 ?? decodeKtx2)(data, options.ktx2Target ?? null);
      if (!compression.includes('ktx2')) compression.push('ktx2');
    } else {
      imageDimensions(data, type);
      result = { kind: 'rgba', bytes: new Uint8Array(data), mimeType: type };
    }
    images.set(index, result);
    return result;
  };
  let warning: string | undefined;
  for (const material of model.materials ?? []) {
    const index = material.pbrMetallicRoughness?.baseColorTexture?.index;
    if (index === undefined || textureImages.has(index)) continue;
    const texture = model.textures?.[index];
    const basis = texture?.extensions?.KHR_texture_basisu;
    if (basis) {
      try {
        await readImage(basis.source, true);
        textureImages.set(index, basis.source);
        continue;
      } catch (error) {
        signal?.throwIfAborted();
        if (model.extensionsRequired?.includes('KHR_texture_basisu')) {
          throw new SceneAssetError('decoder_unavailable', 'Required KTX2/Basis texture could not be decoded: ' + String(error));
        }
        warning = 'Could not decode an optional KTX2/Basis texture.';
      }
    }
    const fallback = texture?.extensions?.EXT_texture_webp?.source ?? texture?.source;
    if (fallback === undefined) continue;
    const fallbackImage = model.images?.[fallback];
    if (fallbackImage?.mimeType === 'image/ktx2' || /\.ktx2(?:[?#]|$)/i.test(fallbackImage?.uri ?? '')) {
      warning ??= 'Skipped a KTX2 texture without KHR_texture_basisu.';
      continue;
    }
    await readImage(fallback, false);
    textureImages.set(index, fallback);
  }
  signal?.throwIfAborted();
  return assemble(model, binary, world, options.tile?.origin, { views, draco, images, textureImages, compression,
    warning: [rtcWarning, warning].filter(Boolean).join(' ') || undefined });
}
