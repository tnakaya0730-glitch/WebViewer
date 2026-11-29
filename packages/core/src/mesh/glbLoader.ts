import { SceneAssetError } from '../scene/assetError';
import type { Bounds, Vec3 } from '../scene/streamingGeometry';
import { rgba8 } from '../pointcloud/pointPacking';
import { emptyBounds, includePoint, multiply, transformPoint, translation, yUpToZUp, type DecodedMesh, type MeshPrimitive } from './meshGeometry';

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
interface Accessor {
  bufferView?: number; byteOffset?: number; count: number; componentType: number; type: string;
  normalized?: boolean; sparse?: unknown;
}
interface Primitive {
  attributes: Record<string, number>; indices?: number; mode?: number; material?: number;
  extensions?: Extensions & { EXT_mesh_features?: { featureIds: { attribute?: number; nullFeatureId?: number; texture?: unknown }[] } };
}
interface Node { mesh?: number; children?: number[]; matrix?: number[]; translation?: Vec3; rotation?: number[]; scale?: Vec3 }
interface Gltf {
  asset?: { version?: string };
  buffers?: { uri?: string; byteLength: number }[];
  bufferViews?: GltfView[];
  accessors?: Accessor[];
  materials?: { pbrMetallicRoughness?: { baseColorFactor?: number[] } }[];
  images?: { mimeType?: string; uri?: string }[];
  meshes?: { primitives: Primitive[] }[];
  nodes?: Node[];
  scenes?: { nodes?: number[] }[];
  scene?: number;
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
  const extensions = [...(model.extensionsUsed ?? []), ...(model.extensionsRequired ?? [])];
  for (const name of ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_texture_basisu']) {
    if (extensions.includes(name)) return unsupported(name + ' is unsupported.');
  }
  if (model.images?.some(({ mimeType, uri }) => mimeType === 'image/ktx2' || /\.ktx2(?:[?#]|$)/i.test(uri ?? ''))) {
    return unsupported('KTX2 textures are unsupported.');
  }
  const required = model.extensionsRequired?.find((name) => !['KHR_mesh_quantization', 'EXT_mesh_features', 'EXT_structural_metadata', 'KHR_materials_unlit'].includes(name));
  if (required) return unsupported(required + ' is unsupported.');
  if (model.accessors?.some((a) => a.sparse)) return unsupported('Sparse glTF accessors are unsupported.');
  if (model.buffers?.some((buffer, i) => buffer.uri || i > 0)) return unsupported('External glTF buffers are unsupported.');
  if ((model.buffers?.[0]?.byteLength ?? 0) > binary.length) return truncated('Truncated glTF binary buffer.');
  return { model, binary };
}

const componentBytes: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const componentCount: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

export function readAccessor(model: Gltf, binary: Uint8Array, index: number): { values: Float64Array<ArrayBuffer>; components: number; type: number; count: number } {
  const a = model.accessors?.[index];
  if (!a) return invalid('Missing glTF accessor.');
  if (a.sparse) return unsupported('Sparse glTF accessors are unsupported.');
  const components = componentCount[a.type], width = componentBytes[a.componentType];
  if (!components || !width || !Number.isSafeInteger(a.count) || a.count < 0) return invalid('Invalid glTF accessor.');
  const view = a.bufferView === undefined ? null : model.bufferViews?.[a.bufferView];
  if (view?.extensions?.EXT_meshopt_compression) return unsupported('EXT_meshopt_compression is unsupported.');
  const offset = (view?.byteOffset ?? 0) + (a.byteOffset ?? 0);
  const elementBytes = components * width;
  const stride = view?.byteStride ?? elementBytes;
  const end = offset + Math.max(0, a.count - 1) * stride + (a.count ? elementBytes : 0);
  if (a.bufferView !== undefined && (!view || view.buffer !== 0 || !Number.isInteger(stride) || stride < elementBytes ||
      !Number.isInteger(offset) || (a.byteOffset ?? 0) < 0 || offset < 0 ||
      end > (view.byteOffset ?? 0) + view.byteLength || end > binary.length)) return truncated('glTF accessor exceeds its buffer view.');
  if (a.count * components > 20_000_000) throw new SceneAssetError('too_large', 'glTF accessor is too large.');
  const values = new Float64Array(a.count * components);
  const v = binaryView(binary);
  function read(p: number): number {
    switch (a!.componentType) {
      case 5120: return a!.normalized ? Math.max(-1, v.getInt8(p) / 127) : v.getInt8(p);
      case 5121: return v.getUint8(p) / (a!.normalized ? 255 : 1);
      case 5122: return a!.normalized ? Math.max(-1, v.getInt16(p, true) / 32767) : v.getInt16(p, true);
      case 5123: return v.getUint16(p, true) / (a!.normalized ? 65535 : 1);
      case 5125: return v.getUint32(p, true) / (a!.normalized ? 4294967295 : 1);
      default: return v.getFloat32(p, true);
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

function makePrimitive(model: Gltf, binary: Uint8Array, primitive: Primitive,
  matrix: Float64Array, origin: Vec3, bounds: Bounds, defaultFeature: number): MeshPrimitive {
  if (primitive.extensions?.KHR_draco_mesh_compression) return unsupported('Draco compression is unsupported.');
  const read = (index: number) => readAccessor(model, binary, index);
  const p = read(primitive.attributes.POSITION ?? -1);
  if (p.components !== 3) return invalid('glTF POSITION must have three components.');
  const n = primitive.attributes.NORMAL === undefined ? null : read(primitive.attributes.NORMAL);
  const c = primitive.attributes.COLOR_0 === undefined ? null : read(primitive.attributes.COLOR_0);
  const feature = primitive.extensions?.EXT_mesh_features?.featureIds[0];
  if (feature?.texture) return unsupported('Feature ID textures are unsupported.');
  const attribute = feature?.attribute === undefined ? primitive.attributes._BATCHID : primitive.attributes['_FEATURE_ID_' + feature.attribute];
  if (feature?.attribute !== undefined && attribute === undefined) return invalid('Missing glTF feature ID attribute.');
  const f = attribute === undefined ? null : read(attribute);
  if ((n && (n.count !== p.count || n.components !== 3)) ||
      (c && (c.count !== p.count || ![3, 4].includes(c.components))) ||
      (f && (f.count !== p.count || f.components !== 1))) return invalid('glTF attribute sizes disagree.');
  const accessor = primitive.indices === undefined ? null : read(primitive.indices);
  if (accessor && (accessor.components !== 1 || ![5121, 5123, 5125].includes(accessor.type))) return invalid('Invalid glTF indices.');
  const source = accessor?.values ?? Uint32Array.from({ length: p.count }, (_, i) => i);
  if (source.some((index) => !Number.isInteger(index) || index < 0 || index >= p.count)) return invalid('glTF index is out of bounds.');
  const triangles = triangulate(source, primitive.mode ?? 4);
  const count = n ? p.count : triangles.length;
  const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3);
  const colors = new Uint32Array(count), features = new Uint32Array(count);
  const tint = model.materials?.[primitive.material ?? -1]?.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1, 1];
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
  return { positions, normals, colors, features, indices: n ? triangles : Uint32Array.from({ length: count }, (_, i) => i) };
}

export function loadGlb(bytes: Uint8Array, tile?: { transform: Float64Array<ArrayBuffer>; origin?: Vec3 }): DecodedMesh {
  const b3dm = bytes.length >= 4 && binaryView(bytes).getUint32(0, true) === B3DM ? unwrapB3dm(bytes) : null;
  const { model, binary } = gltfChunks(b3dm?.glb ?? bytes);
  const rtc = translation(b3dm?.rtc ?? [0, 0, 0]);
  const world = tile ? multiply(multiply(tile.transform, rtc), yUpToZUp) : rtc;
  const primitives: MeshPrimitive[] = [];
  const bounds = emptyBounds();
  const path = new Set<number>();
  let origin = tile?.origin;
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
          const position = readAccessor(model, binary, primitive.attributes.POSITION ?? -1).values;
          if (position.length >= 3) origin = transformPoint(transform, [position[0]!, position[1]!, position[2]!]);
        }
        const part = makePrimitive(model, binary, primitive, transform, origin ?? [0, 0, 0], bounds, index);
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
  return { primitives, origin, bounds, parts: features.size };
}
