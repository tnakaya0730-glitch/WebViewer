import { SceneAssetError } from '../scene/assetError';
import { boundingSphere, boundsFromZUp, type Bounds, type Vec3 } from '../scene/streamingGeometry';
import type { PointNode, PointOctree } from './pointOctree';
import { packPoint, quantizePoint, rgba8 } from './pointPacking';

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
  colorShift?: 0 | 8;
}

export interface CopcEntry {
  depth: number;
  x: number;
  y: number;
  z: number;
  offset: number;
  byteSize: number;
  pointCount: number;
}

export interface CopcChunk {
  kind: 'copc';
  url: string;
  entry: CopcEntry;
  header: CopcHeader;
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
  requireBytes(bytes, 589);
  const v = viewOf(bytes);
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

export function copcBounds(header: CopcHeader, entry: Pick<CopcEntry, 'depth' | 'x' | 'y' | 'z'>): Bounds {
  const size = 2 * header.halfSize / 2 ** entry.depth;
  const min: Vec3 = [
    header.center[0] - header.halfSize + entry.x * size,
    header.center[1] - header.halfSize + entry.y * size,
    header.center[2] - header.halfSize + entry.z * size,
  ];
  return { min, max: [min[0] + size, min[1] + size, min[2] + size] };
}

export function httpRangeReader(url: string): RangeReader {
  return async (offset, size, signal) => {
    const end = offset + size - 1;
    if (size <= 0 || !Number.isSafeInteger(end)) throw new SceneAssetError('bad_header', 'Invalid COPC range.');
    const response = await fetchAssetRange(url, offset, end, signal);
    const contentRange = response.headers.get('Content-Range');
    if (contentRange && !new RegExp('^bytes ' + offset + '-' + end + '/(?:[0-9]+|\\*)$').test(contentRange)) {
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
    if (bytes.length !== size) throw new SceneAssetError('truncated', 'Incomplete COPC range.');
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
    const bytes = new Uint8Array(await blob.slice(offset, offset + size).arrayBuffer());
    requireBytes(bytes, size);
    return bytes;
  };
}

export async function loadCopc(url: string, signal?: AbortSignal, read = httpRangeReader(url)): Promise<PointOctree> {
  const header = parseCopcHeader(await read(0, 589, signal));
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

  const nodes = new Map<string, PointNode>();
  const key = (d: number, x: number, y: number, z: number) => [d, x, y, z].join('-');
  function node(d: number, x: number, y: number, z: number): PointNode {
    const id = key(d, x, y, z);
    const existing = nodes.get(id);
    if (existing) return existing;
    const bounds = boundsFromZUp(copcBounds(header, { depth: d, x, y, z }));
    const result: PointNode = { id, lodLevel: d, bounds, sphere: boundingSphere(bounds),
      error: header.spacing / 2 ** d, content: null, children: [] };
    nodes.set(id, result);
    if (d) node(d - 1, x >>> 1, y >>> 1, z >>> 1).children.push(result);
    return result;
  }

  const seenPages = new Set<number>();
  const seenEntries = new Set<string>();
  const pending: { offset: number; size: number }[] = [];
  function enqueue(offset: number, size: number): void {
    if (seenPages.has(offset) || offset < header.pointOffset || size % 32 !== 0) {
      throw new SceneAssetError('bad_header', 'Invalid or repeated COPC hierarchy page.');
    }
    if (size > 32 * 1_000_000) throw new SceneAssetError('too_large', 'COPC hierarchy page is too large.');
    seenPages.add(offset);
    pending.push({ offset, size });
  }
  enqueue(header.rootOffset, header.rootSize);
  for (let i = 0; i < pending.length;) {
    const batch = pending.slice(i, i + 6);
    i += batch.length;
    const pages = await Promise.all(batch.map(({ offset, size }) => read(offset, size, signal)));
    for (const bytes of pages) {
      for (const entry of parseCopcHierarchy(bytes)) {
        if (entry.pointCount === -1) {
          enqueue(entry.offset, entry.byteSize);
        } else {
          const current = node(entry.depth, entry.x, entry.y, entry.z);
          if (seenEntries.has(current.id)) throw new SceneAssetError('bad_header', 'Duplicate COPC hierarchy node.');
          seenEntries.add(current.id);
          if (entry.pointCount) current.content = { kind: 'copc', header, entry, url };
        }
      }
    }
  }

  return { root: node(0, 0, 0, 0), count: header.count, copcHeader: header };
}

async function decodeRecords(chunk: CopcChunk, laz: LazChunkDecoder, signal?: AbortSignal): Promise<DataView> {
  const { header, entry, url } = chunk;
  const bytes = await httpRangeReader(url)(entry.offset, entry.byteSize, signal);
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
  if (!header) return;
  if (header.pointFormat === 6 || laz.colorShift !== undefined) {
    header.colorShift = laz.colorShift ?? 0;
    return;
  }
  for (const node of [tree.root, ...tree.root.children.slice(0, 8)]) {
    if (node.content?.kind !== 'copc') continue;
    const chunk = node.content;
    const records = await decodeRecords(chunk, laz, signal);
    if (colorShift(records, chunk.entry.pointCount, header.recordLength) === 8) {
      header.colorShift = 8;
      return;
    }
  }
  header.colorShift = 0;
}

export async function decodeCopcChunk(chunk: CopcChunk, bounds: Bounds, laz: LazChunkDecoder, signal?: AbortSignal): Promise<Uint32Array<ArrayBuffer>> {
  const { header, entry } = chunk;
  const stride = header.recordLength;
  const v = await decodeRecords(chunk, laz, signal);
  const colored = header.pointFormat !== 6;
  const shift = header.colorShift ?? laz.colorShift ?? (colored ? colorShift(v, entry.pointCount, stride) : 0);
  const packed = new Uint32Array(entry.pointCount * 3);
  for (let i = 0; i < entry.pointCount; i++) {
    const base = i * stride;
    const [x, y, z] = quantizePoint([
      v.getInt32(base, true) * header.scale[0] + header.offset[0],
      v.getInt32(base + 4, true) * header.scale[1] + header.offset[1],
      v.getInt32(base + 8, true) * header.scale[2] + header.offset[2],
    ], bounds);
    const rgb = colored
      ? rgba8(v.getUint16(base + 30, true) >> shift, v.getUint16(base + 32, true) >> shift, v.getUint16(base + 34, true) >> shift)
      : rgba8(190, 198, 206);
    packPoint(packed, i, x, y, z, v.getUint8(base + 16), v.getUint8(base + 15), rgb);
  }
  return packed;
}
