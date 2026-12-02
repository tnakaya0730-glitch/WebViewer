import { SceneAssetError } from '../scene/assetError';
import { boundingSphere, boundsFromZUp, type Bounds, type Vec3 } from '../scene/streamingGeometry';
import type { PointNode, PointOctree } from './pointOctree';
import { clearProvisionalPointColors, lasChannel8, packPoint, quantizePoint, rgba8 } from './pointPacking';

const decoder = new TextDecoder();
const text = (bytes: Uint8Array, start: number, count: number) =>
  decoder.decode(bytes.subarray(start, start + count)).split('\0', 1)[0]!.trim();
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export interface CopcHeader {
  center: Vec3;
  halfSize: number;
  spacing: number;
  rootOffset: number;
  rootSize: number;
  count: number;
  pointFormat: 6 | 7 | 8;
  recordLength: number;
  scale: Vec3;
  offset: Vec3;
  pointOffset: number;
  vlrCount: number;
  wkt?: string;
  lazVlr?: Uint8Array<ArrayBuffer>;
  colorShift: 0 | 8;
  colorShiftSettled: boolean;
}

export interface CopcLoadOptions { colorWidth?: 'auto' | '16' | '8' }

export interface CopcEntry {
  depth: number;
  x: number;
  y: number;
  z: number;
  offset: number;
  byteSize: number;
  pointCount: number;
}

export type CopcSource = { kind: 'url'; url: string } | { kind: 'blob'; blob: Blob };

type CopcKey = Pick<CopcEntry, 'depth' | 'x' | 'y' | 'z'>;

export interface CopcPage extends Readonly<CopcKey> {
  readonly offset: number;
  readonly size: number;
  readonly source: CopcSource;
  readonly header: CopcHeader;
}

export const MAX_COPC_NODES = 250_000;
const MAX_ROOT_PAGE_ENTRIES = 1_000_000;
const MAX_ROOT_MATERIALIZED_NODES = 1_250_000;
const rootNodeLimit = () => new SceneAssetError('too_large', 'COPC root hierarchy exceeds 1,250,000 materialized nodes.');

export interface CopcChunk {
  kind: 'copc';
  source: CopcSource;
  entry: CopcEntry;
  header: CopcHeader;
  sample?: Uint32Array<ArrayBuffer>;
}

export interface CopcDecodedChunk {
  points: Uint32Array<ArrayBuffer>;
  packedShift: 0 | 8;
  observedShift: 0 | 8;
}

const rootSamples = new WeakMap<CopcHeader, CopcChunk>();

export function rememberCopcRoot(tree: PointOctree): void {
  const root = tree.root.content;
  if (root?.kind === 'copc') rootSamples.set(root.header, root);
}

export interface LazChunkDecoder {
  /** Decode one independent COPC chunk into interleaved LAS point records. */
  decode(compressed: Uint8Array<ArrayBuffer>, header: CopcHeader, count: number, signal?: AbortSignal):
    Promise<Uint8Array<ArrayBuffer>>;
  /** Optional dataset-wide RGB precision supplied by the decoder. */
  colorShift?: 0 | 8;
}

export type RangeReader = (offset: number, size: number, signal?: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>;

function safeInteger(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new SceneAssetError('too_large', 'COPC offset or count exceeds integer precision.');
  return Number(value);
}

function requireBytes(bytes: Uint8Array, length: number): void {
  if (bytes.byteLength < length) throw new SceneAssetError('truncated', 'COPC section is truncated.');
}

export function parseCopcHeader(bytes: Uint8Array): CopcHeader {
  const v = viewOf(bytes);
  if (bytes.length >= 26 && text(bytes, 0, 4) === 'LASF' &&
      (bytes[24] !== 1 || bytes[25] !== 4 || (bytes.length >= 375 && v.getUint32(100, true) === 0) ||
        (bytes.length >= 431 && text(bytes, 377, 16) !== 'copc'))) {
    throw new SceneAssetError('unsupported_format', 'Only COPC 1.0 is supported. This is a non-COPC LAS/LAZ file.');
  }
  requireBytes(bytes, 589);
  if (text(bytes, 0, 4) !== 'LASF' || v.getUint8(24) !== 1 || v.getUint8(25) !== 4 ||
      v.getUint16(94, true) !== 375 || v.getUint32(100, true) < 1 ||
      text(bytes, 377, 16) !== 'copc' || v.getUint16(393, true) !== 1 || v.getUint16(395, true) !== 160) {
    throw new SceneAssetError('bad_header', 'Expected a LAS 1.4 header and a 160-byte COPC Info VLR.');
  }
  const pointFormat = v.getUint8(104) & 63;
  if (pointFormat !== 6 && pointFormat !== 7 && pointFormat !== 8) {
    throw new SceneAssetError('unsupported_format', 'COPC requires point format 6, 7 or 8.');
  }
  const vector = (i: number): Vec3 => [v.getFloat64(i, true), v.getFloat64(i + 8, true), v.getFloat64(i + 16, true)];
  const header: CopcHeader = {
    center: vector(429), halfSize: v.getFloat64(453, true), spacing: v.getFloat64(461, true),
    rootOffset: safeInteger(v.getBigUint64(469, true)), rootSize: safeInteger(v.getBigUint64(477, true)),
    count: safeInteger(v.getBigUint64(247, true)), pointFormat, recordLength: v.getUint16(105, true),
    scale: vector(131), offset: vector(155), pointOffset: v.getUint32(96, true), vlrCount: v.getUint32(100, true),
    colorShift: 0, colorShiftSettled: pointFormat === 6,
  };
  if (![...header.center, ...header.offset].every(Number.isFinite) ||
      ![header.halfSize, header.spacing, ...header.scale].every((n) => n > 0 && Number.isFinite(n)) ||
      header.pointOffset < 589 || header.rootOffset < header.pointOffset ||
      header.rootSize < 32 || header.rootSize % 32 !== 0 ||
      header.recordLength < ({ 6: 30, 7: 36, 8: 38 }[pointFormat])) {
    throw new SceneAssetError('bad_header', 'Invalid COPC bounds, offsets or record layout.');
  }
  return header;
}

export function parseCopcHierarchy(bytes: Uint8Array): CopcEntry[] {
  if (bytes.byteLength % 32 !== 0) throw new SceneAssetError('truncated', 'A COPC hierarchy entry occupies 32 bytes.');
  const v = viewOf(bytes);
  const entries: CopcEntry[] = [];
  for (let i = 0; i < bytes.byteLength; i += 32) {
    const depth = v.getInt32(i, true), x = v.getInt32(i + 4, true), y = v.getInt32(i + 8, true), z = v.getInt32(i + 12, true);
    const offset = safeInteger(v.getBigUint64(i + 16, true));
    const byteSize = v.getInt32(i + 24, true), pointCount = v.getInt32(i + 28, true);
    if (depth < 0 || depth > 31 || [x, y, z].some((n) => n < 0 || n >= 2 ** depth) ||
        pointCount < -1 || byteSize < 0 || (pointCount !== 0 && (offset === 0 || byteSize === 0))) {
      throw new SceneAssetError('bad_header', 'Invalid COPC hierarchy entry.');
    }
    entries.push({ depth, x, y, z, offset, byteSize, pointCount });
  }
  return entries;
}

export function copcBounds(header: CopcHeader, entry: CopcKey): Bounds {
  const size = 2 * header.halfSize / 2 ** entry.depth;
  const min: Vec3 = [
    header.center[0] - header.halfSize + entry.x * size,
    header.center[1] - header.halfSize + entry.y * size,
    header.center[2] - header.halfSize + entry.z * size,
  ];
  return { min, max: [min[0] + size, min[1] + size, min[2] + size] };
}

export function httpRangeReader(url: string, allowShortHeader = false): RangeReader {
  return async (offset, size, signal) => {
    const end = offset + size - 1;
    if (size <= 0 || !Number.isSafeInteger(end)) throw new SceneAssetError('bad_header', 'Invalid COPC range.');
    const response = await fetchAssetRange(url, offset, end, signal);
    const contentRange = response.headers.get('Content-Range');
    const parsed = contentRange && /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange);
    const shortHeader = allowShortHeader && offset === 0 && parsed && +parsed[1]! === 0 &&
      +parsed[2]! === +parsed[3]! - 1 && +parsed[3]! < size;
    if (contentRange && (!parsed || +parsed[1]! !== offset || (+parsed[2]! !== end && !shortHeader))) {
      void response.body?.cancel().catch(() => {});
      throw new SceneAssetError('network', 'The server returned a different COPC byte range.');
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new SceneAssetError('network', String(error));
    }
    if (bytes.length !== (shortHeader ? +parsed[3]! : size)) throw new SceneAssetError('truncated', 'Incomplete COPC range.');
    return bytes;
  };
}

async function fetchAssetRange(url: string, offset: number, end: number, signal?: AbortSignal): Promise<Response> {
  try {
    const response = await fetch(url, { signal, headers: { Range: 'bytes=' + offset + '-' + end } });
    if (response.status === 206) return response;
    void response.body?.cancel().catch(() => {});
    throw new Error('Expected HTTP 206, received ' + response.status);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new SceneAssetError('network', url + ': ' + (error instanceof Error ? error.message : String(error)));
  }
}

export function blobRangeReader(blob: Blob): RangeReader {
  return async (offset, size, signal) => {
    signal?.throwIfAborted();
    if (offset < 0 || size <= 0 || !Number.isSafeInteger(offset + size)) throw new SceneAssetError('bad_header', 'Invalid COPC range.');
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = new Uint8Array(await blob.slice(offset, offset + size).arrayBuffer());
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'NotReadableError') throw new SceneAssetError('network', error.message);
      throw error;
    }
    signal?.throwIfAborted();
    requireBytes(bytes, size);
    return bytes;
  };
}

function sourceReader(source: CopcSource): RangeReader {
  return source.kind === 'url' ? httpRangeReader(source.url) : blobRangeReader(source.blob);
}

const nodeId = (depth: number, x: number, y: number, z: number) => `${depth}-${x}-${y}-${z}`;

export async function readCopcPage(page: CopcPage, signal?: AbortSignal, read = sourceReader(page.source)): Promise<CopcEntry[]> {
  if (page.offset < page.header.pointOffset || page.size < 32 || page.size % 32 !== 0) {
    throw new SceneAssetError('bad_header', 'Invalid COPC hierarchy page range.');
  }
  const entryLimit = page.depth === 0 ? MAX_ROOT_PAGE_ENTRIES : MAX_COPC_NODES;
  if (page.size > 32 * entryLimit) throw new SceneAssetError('too_large', 'COPC hierarchy page is too large.');
  const bytes = await read(page.offset, page.size, signal);
  signal?.throwIfAborted();
  if (bytes.byteLength !== page.size) throw new SceneAssetError('truncated', 'Incomplete COPC hierarchy page.');
  const entries = parseCopcHierarchy(bytes);
  const keys = new Set<string>(), stubs = new Set<string>();
  for (const { depth, x, y, z, pointCount, offset, byteSize } of entries) {
    const dd = depth - page.depth;
    if (dd < 0 || (x >>> dd) !== page.x || (y >>> dd) !== page.y || (z >>> dd) !== page.z) {
      throw new SceneAssetError('bad_header', 'COPC hierarchy entry is outside its page subtree.');
    }
    const id = nodeId(depth, x, y, z);
    if (keys.has(id)) throw new SceneAssetError('bad_header', 'Duplicate COPC hierarchy node.');
    keys.add(id);
    if (pointCount === -1) {
      if (!dd || offset < page.header.pointOffset || offset === page.offset || byteSize < 32 || byteSize % 32 !== 0) {
        throw new SceneAssetError('bad_header', 'Invalid COPC hierarchy page reference.');
      }
      stubs.add(id);
    }
  }
  if (stubs.size) {
    for (const { depth, x, y, z } of entries) {
      for (let dd = 1; dd <= depth - page.depth; dd++) {
        if (stubs.has(nodeId(depth - dd, x >>> dd, y >>> dd, z >>> dd))) {
          throw new SceneAssetError('bad_header', 'COPC hierarchy entry belongs in a child page.');
        }
      }
    }
  }
  return entries;
}

export function materializeCopcPage(page: CopcPage, entries: readonly CopcEntry[]) {
  const { source, header } = page;
  const isRoot = page.depth === 0;
  const nodeLimit = isRoot ? MAX_ROOT_MATERIALIZED_NODES : MAX_COPC_NODES + 1;
  if (isRoot && entries.reduce((upper, { depth }) => upper + depth + 1, 1) > nodeLimit) {
    // Count a potentially sparse root one depth at a time before constructing the tree.
    const byDepth = Array.from({ length: 32 }, () => [] as CopcKey[]);
    for (const entry of entries) byDepth[entry.depth]!.push(entry);
    let level = new Map<string, CopcKey>();
    let count = 0;
    for (let depth = byDepth.length - 1; depth >= 0; depth--) {
      for (const entry of byDepth[depth]!) level.set(nodeId(depth, entry.x, entry.y, entry.z), entry);
      count += level.size;
      if (count > nodeLimit) throw rootNodeLimit();
      if (depth === 0) break;
      const parents = new Map<string, CopcKey>();
      for (const key of level.values()) {
        const x = key.x >>> 1, y = key.y >>> 1, z = key.z >>> 1;
        parents.set(nodeId(depth - 1, x, y, z), { depth: depth - 1, x, y, z });
      }
      level = parents;
    }
  }
  const nodes = new Map<string, PointNode>();
  function node(depth: number, x: number, y: number, z: number): PointNode {
    const id = nodeId(depth, x, y, z);
    const existing = nodes.get(id);
    if (existing) return existing;
    if (nodes.size >= nodeLimit) {
      if (isRoot) throw rootNodeLimit();
      throw new SceneAssetError('too_large', `COPC hierarchy exceeds ${MAX_COPC_NODES} nodes.`);
    }
    const bounds = boundsFromZUp(copcBounds(header, { depth, x, y, z }));
    const result: PointNode = { id, lodLevel: depth, bounds, sphere: boundingSphere(bounds),
      error: header.spacing / 2 ** depth, content: null, children: [] };
    nodes.set(id, result);
    if (depth > page.depth) node(depth - 1, x >>> 1, y >>> 1, z >>> 1).children.push(result);
    return result;
  }

  const root = node(page.depth, page.x, page.y, page.z);
  for (const entry of entries) {
    const { depth, x, y, z, offset, byteSize: size, pointCount } = entry;
    const current = node(depth, x, y, z);
    if (pointCount === -1) {
      current.externalState = 'unexpanded';
      current.copcPage = Object.freeze({ source, header, offset, size, depth, x, y, z });
    } else if (pointCount > 0) {
      current.content = { kind: 'copc', header, entry, source };
    }
  }
  return { root, nodeCount: nodes.size };
}

export async function loadCopc(input: string | CopcSource, signal?: AbortSignal, reader?: RangeReader,
  { colorWidth = 'auto' }: CopcLoadOptions = {}): Promise<PointOctree> {
  const source: CopcSource = typeof input === 'string' ? { kind: 'url', url: input } : input;
  const read = reader ?? sourceReader(source);
  const readHeader = !reader && source.kind === 'url' ? httpRangeReader(source.url, true) : read;
  const bytes = source.kind === 'blob' && source.blob.size === 0
    ? new Uint8Array() : await readHeader(0, source.kind === 'blob' ? Math.min(source.blob.size, 589) : 589, signal);
  const header = parseCopcHeader(bytes);
  if (header.pointFormat !== 6 && colorWidth !== 'auto') {
    header.colorShift = colorWidth === '16' ? 8 : 0;
    header.colorShiftSettled = true;
  }
  let position = 589;
  for (let i = 1; i < header.vlrCount; i++) {
    if (position + 54 > header.pointOffset) throw new SceneAssetError('bad_header', 'COPC VLR exceeds point data offset.');
    const vlr = await read(position, 54, signal);
    const v = viewOf(vlr);
    const id = v.getUint16(18, true), size = v.getUint16(20, true);
    const user = text(vlr, 2, 16);
    position += 54;
    if (position + size > header.pointOffset) throw new SceneAssetError('bad_header', 'COPC VLR payload exceeds point data offset.');
    if (size && user === 'LASF_Projection' && id === 2112) header.wkt = text(await read(position, size, signal), 0, size);
    if (size && user === 'laszip encoded' && id === 22204) header.lazVlr = await read(position, size, signal);
    position += size;
  }

  const page = { offset: header.rootOffset, size: header.rootSize, source, header, depth: 0, x: 0, y: 0, z: 0 };
  const { root } = materializeCopcPage(page, await readCopcPage(page, signal, read));
  const tree = { root, count: header.count, copcHeader: header };
  rememberCopcRoot(tree);
  return tree;
}

async function decodeRecords(chunk: CopcChunk, laz: LazChunkDecoder, signal?: AbortSignal): Promise<DataView> {
  const { header, entry, source } = chunk;
  const bytes = await sourceReader(source)(entry.offset, entry.byteSize, signal);
  const data = await laz.decode(bytes, header, entry.pointCount, signal);
  requireBytes(data, entry.pointCount * header.recordLength);
  return viewOf(data);
}

function colorShift(records: DataView, count: number, stride: number): 0 | 8 {
  for (let i = 0; i < count; i++) {
    const p = i * stride + 30;
    if (Math.max(records.getUint16(p, true), records.getUint16(p + 2, true), records.getUint16(p + 4, true)) > 255) return 8;
  }
  return 0;
}

export async function resolveCopcColorShift(tree: PointOctree, laz: LazChunkDecoder, signal?: AbortSignal): Promise<void> {
  const header = tree.copcHeader;
  if (!header || header.colorShiftSettled) return;
  rememberCopcRoot(tree);
  if (laz.colorShift !== undefined) {
    if (laz.colorShift === 8) observeCopcColorShift(header, 8);
    header.colorShiftSettled = true;
    return;
  }
  let rootRecords: DataView | undefined;
  for (const node of [tree.root, ...tree.root.children.slice(0, 8)]) {
    if (node.copcPage || node.content?.kind !== 'copc') continue;
    const chunk = node.content;
    const records = await decodeRecords(chunk, laz, signal);
    if (node === tree.root) rootRecords = records;
    if (observeCopcColorShift(header, colorShift(records, chunk.entry.pointCount, header.recordLength))) break;
  }
  const root = tree.root.content;
  if (rootRecords && root?.kind === 'copc') {
    root.sample = packRecords(root, copcBounds(header, root.entry), rootRecords, header.colorShift);
  }
}

export function observeCopcColorShift(header: CopcHeader, observed: 0 | 8): boolean {
  if (header.colorShiftSettled || observed !== 8) return false;
  header.colorShift = 8;
  header.colorShiftSettled = true;
  const root = rootSamples.get(header);
  if (root) root.sample = undefined;
  return true;
}

export async function decodeCopcChunkResult(chunk: CopcChunk, bounds: Bounds, laz: LazChunkDecoder,
  signal?: AbortSignal): Promise<CopcDecodedChunk> {
  signal?.throwIfAborted();
  const { header, entry } = chunk;
  if (chunk.sample) return { points: chunk.sample, packedShift: header.colorShift, observedShift: header.colorShift };
  const v = await decodeRecords(chunk, laz, signal);
  signal?.throwIfAborted();
  const observedShift = header.colorShiftSettled ? header.colorShift :
    laz.colorShift ?? colorShift(v, entry.pointCount, header.recordLength);
  return { points: packRecords(chunk, bounds, v, observedShift), packedShift: observedShift, observedShift };
}

export async function decodeCopcChunk(chunk: CopcChunk, bounds: Bounds, laz: LazChunkDecoder,
  signal?: AbortSignal): Promise<Uint32Array<ArrayBuffer>> {
  const decoded = await decodeCopcChunkResult(chunk, bounds, laz, signal);
  observeCopcColorShift(chunk.header, decoded.observedShift);
  if (chunk.header.colorShift === 8 && decoded.packedShift === 0) clearProvisionalPointColors(decoded.points);
  return decoded.points;
}

function packRecords({ header, entry }: CopcChunk, bounds: Bounds, v: DataView, shift: 0 | 8): Uint32Array<ArrayBuffer> {
  const stride = header.recordLength;
  const colored = header.pointFormat !== 6;
  const packed = new Uint32Array(entry.pointCount * 3);
  for (let i = 0; i < entry.pointCount; i++) {
    const base = i * stride;
    const [x, y, z] = quantizePoint([
      v.getInt32(base, true) * header.scale[0] + header.offset[0],
      v.getInt32(base + 4, true) * header.scale[1] + header.offset[1],
      v.getInt32(base + 8, true) * header.scale[2] + header.offset[2],
    ], bounds);
    const rgb = colored
      ? rgba8(lasChannel8(v.getUint16(base + 30, true), shift), lasChannel8(v.getUint16(base + 32, true), shift),
        lasChannel8(v.getUint16(base + 34, true), shift))
      : rgba8(190, 198, 206);
    packPoint(packed, i, x, y, z, v.getUint8(base + 16), v.getUint8(base + 15), rgb);
  }
  return packed;
}
