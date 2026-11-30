import type { DecoderCapabilityEntry } from '../api/types';
import { SceneAssetError } from '../scene/assetError';
import { initializeDecoder, wasmBytes } from './wasm';

interface DracoObject { ptr: number }
interface DracoMesh extends DracoObject { num_points(): number; num_faces(): number }
interface DracoStatus extends DracoObject { ok(): boolean; error_msg(): string }
interface DracoAttribute extends DracoObject { num_components(): number }
interface DracoDecoder extends DracoObject {
  DecodeArrayToMesh(bytes: Int8Array, size: number, mesh: DracoMesh): DracoStatus;
  GetAttributeByUniqueId(mesh: DracoMesh, id: number): DracoAttribute;
  GetAttributeDataArrayForAllPoints(mesh: DracoMesh, attribute: DracoAttribute, type: number, size: number, output: number): boolean;
  GetTrianglesUInt32Array(mesh: DracoMesh, size: number, output: number): boolean;
}
export interface DracoModule {
  Decoder: new () => DracoDecoder;
  Mesh: new () => DracoMesh;
  HEAPU8: Uint8Array;
  DT_INT8: number; DT_UINT8: number; DT_INT16: number; DT_UINT16: number; DT_UINT32: number; DT_FLOAT32: number;
  _malloc(bytes: number): number;
  _free(ptr: number): void;
  destroy(value: DracoObject): void;
}
export type DracoModuleFactory = (options: { wasmBinary: Uint8Array }) => Promise<DracoModule>;

export function createDracoDecoder(wasmBinary?: Uint8Array, factory?: DracoModuleFactory,
  report?: (entry: DecoderCapabilityEntry) => void): () => Promise<DracoModule> {
  let pending: Promise<DracoModule> | undefined;
  return () => pending ??= initializeDecoder('Draco', async () => {
    const create = factory ?? (await import('../../vendor/draco/draco_wasm_wrapper_gltf.mjs')).default;
    const binary = wasmBinary ?? await wasmBytes((await import('../../vendor/draco/draco_decoder_gltf.wasm?url')).default);
    return create({ wasmBinary: binary });
  }, report);
}

export interface DracoAttributeLayout { components: number; count: number; type: number; normalized?: boolean }
interface DracoAttributeSpec { uniqueId: number; layout: DracoAttributeLayout }

const invalid = (message: string): never => { throw new SceneAssetError('bad_header', message); };

export function decodeDraco(module: DracoModule, bytes: Uint8Array, attributes: ReadonlyMap<string, DracoAttributeSpec>) {
  let decoder: DracoDecoder | undefined, mesh: DracoMesh | undefined;
  const read = (size: number, write: (ptr: number) => boolean) => {
    if (!Number.isSafeInteger(size) || size <= 0 || size > 128 * 1024 * 1024) {
      throw new SceneAssetError('too_large', 'Draco decoded data exceeds its byte limit.');
    }
    const ptr = module._malloc(size);
    if (!ptr) throw new SceneAssetError('too_large', 'Draco heap allocation failed.');
    try {
      if (!write(ptr)) return invalid('Draco attribute decode failed.');
      return new DataView(new Uint8Array(module.HEAPU8.subarray(ptr, ptr + size)).buffer);
    } finally {
      module._free(ptr);
    }
  };
  try {
    decoder = new module.Decoder();
    mesh = new module.Mesh();
    // The returned status and point attributes are borrowed objects owned by the decoder or mesh.
    const status = decoder.DecodeArrayToMesh(new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), bytes.length, mesh);
    if (!status.ok()) return invalid('Draco: ' + status.error_msg());
    const count = mesh.num_points();
    const values = new Map<string, DracoAttributeLayout & { values: Float64Array<ArrayBuffer> }>();
    for (const [name, { uniqueId, layout }] of attributes) {
      const attribute = decoder.GetAttributeByUniqueId(mesh, uniqueId);
      const { components, type, normalized } = layout;
      if (!attribute.ptr || components !== attribute.num_components() || layout.count !== count) {
        return invalid('Invalid Draco attribute ' + name + '.');
      }
      const width = type === 5120 || type === 5121 ? 1 : type === 5122 || type === 5123 ? 2 : 4;
      const wasmType = ({ 5120: module.DT_INT8, 5121: module.DT_UINT8, 5122: module.DT_INT16,
        5123: module.DT_UINT16, 5125: module.DT_UINT32, 5126: module.DT_FLOAT32 })[type];
      if (wasmType === undefined || count * components > 20_000_000) return invalid('Invalid Draco accessor layout.');
      const size = count * components * width;
      const decoded = read(size, (ptr) => decoder!.GetAttributeDataArrayForAllPoints(mesh!, attribute, wasmType, size, ptr));
      const array = new Float64Array(count * components);
      for (let i = 0; i < array.length; i++) {
        const p = i * width;
        switch (type) {
          case 5120: array[i] = normalized ? Math.max(-1, decoded.getInt8(p) / 127) : decoded.getInt8(p); break;
          case 5121: array[i] = decoded.getUint8(p) / (normalized ? 255 : 1); break;
          case 5122: array[i] = normalized ? Math.max(-1, decoded.getInt16(p, true) / 32767) : decoded.getInt16(p, true); break;
          case 5123: array[i] = decoded.getUint16(p, true) / (normalized ? 65535 : 1); break;
          case 5125: array[i] = decoded.getUint32(p, true) / (normalized ? 4294967295 : 1); break;
          default: array[i] = decoded.getFloat32(p, true);
        }
      }
      values.set(name, { ...layout, values: array });
    }
    const indexCount = mesh.num_faces() * 3;
    if (!indexCount) return invalid('Draco mesh contains no faces.');
    const size = indexCount * 4;
    const decoded = read(size, (ptr) => decoder!.GetTrianglesUInt32Array(mesh!, size, ptr));
    return { values, indices: new Uint32Array(decoded.buffer as ArrayBuffer) };
  } finally {
    if (mesh) module.destroy(mesh);
    if (decoder) module.destroy(decoder);
  }
}
