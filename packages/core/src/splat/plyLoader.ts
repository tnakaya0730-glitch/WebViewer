import { PAGE_ELEMENTS } from '../gpu/arenaAllocator';
import { addPosition, allocate, fail, finish } from './splatFileData';
import { SH_DC, packColorOpacity, packQuaternion, writeStreamB, writeStreamC, type Vec3 } from './splatPacking';
import type { StaticSplatPlan } from './staticSplatPlan';
import type { SplatDataset } from './syntheticSplats';

const MAX_HEADER_BYTES = 1024 ** 2;
const MAX_WINDOW_BYTES = 16 * 1024 ** 2;
const endHeader = new TextEncoder().encode('end_header');
const plyNames = [
  'x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
  'rot_1', 'rot_2', 'rot_3', 'rot_0',
];

const scalarBytes = new Map([
  ['char', 1], ['uchar', 1], ['int8', 1], ['uint8', 1],
  ['short', 2], ['ushort', 2], ['int16', 2], ['uint16', 2],
  ['int', 4], ['uint', 4], ['int32', 4], ['uint32', 4], ['float', 4], ['float32', 4],
  ['double', 8], ['float64', 8],
]);
const unsignedListTypes = new Set(['uchar', 'uint8', 'ushort', 'uint16', 'uint', 'uint32']);

interface PlyList {
  offset: number;
  countBytes: number;
  unsigned: boolean;
  itemBytes: number;
}

interface PlyElement {
  name: string;
  count: number;
  stride: number;
  properties: Map<string, number>;
  lists: PlyList[];
}

export interface PlyHeader {
  headerCount: number;
  hasSh: boolean;
  stride: number;
  headerBytes: number;
  dataOffset?: number;
  minimumBytes: number;
  before: PlyElement[];
  after: PlyElement[];
  fields: number[];
  sh: number[];
}

class PlyHeaderScanner {
  private next = 0;
  private lineStart = 0;

  scan(bytes: Uint8Array): number {
    for (; this.next < bytes.length; this.next++) {
      if (bytes[this.next] !== 10) continue;
      const end = bytes[this.next - 1] === 13 ? this.next - 1 : this.next;
      if (end - this.lineStart === endHeader.length &&
          endHeader.every((value, i) => bytes[this.lineStart + i] === value)) return this.next + 1;
      this.lineStart = this.next + 1;
    }
    return 0;
  }
}

function readPlyHeader(bytes: Uint8Array, headerBytes: number): PlyHeader {
  const decoded = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, headerBytes));
  if (!/^ply\r?\n/.test(decoded)) fail('bad_header', 'Missing PLY magic.');
  const lines = decoded.split(/\r?\n/);
  if (!/^format binary_little_endian 1\.0\s*$/.test(lines[1] ?? '')) {
    fail('unsupported_format', 'Only PLY binary_little_endian 1.0 is supported.');
  }
  const elements: PlyElement[] = [];
  let element: PlyElement | undefined;
  for (const line of lines.slice(2, -2)) {
    const [kind, first, second, ...rest] = line.trim().split(/\s+/);
    if (!kind || kind === 'comment' || kind === 'obj_info') continue;
    if (kind === 'element' && first && /^[0-9]+$/.test(second ?? '') && !rest.length) {
      const count = Number(second);
      if (!Number.isSafeInteger(count)) fail('bad_header', 'Invalid PLY element count.');
      element = { name: first, count, stride: 0, properties: new Map(), lists: [] };
      elements.push(element);
    } else if (kind === 'property' && element) {
      const isList = first === 'list';
      const type = isList ? second : first;
      const width = scalarBytes.get(type ?? '');
      const name = isList ? rest[1] : second;
      if (!name || element.properties.has(name) || rest.length !== (isList ? 2 : 0)) {
        fail('bad_header', 'Invalid PLY property.');
      }
      if (element.name === 'vertex' && (isList || (first !== 'float' && first !== 'float32'))) {
        fail('unsupported_format', 'Only float PLY vertex properties are supported.');
      }
      if (!width) fail('unsupported_format', 'Unsupported PLY property type.');
      if (isList) {
        const itemBytes = scalarBytes.get(rest[0]!);
        if (!itemBytes || type === 'float' || type === 'float32' || width > 4) {
          fail('unsupported_format', 'Unsupported PLY list type.');
        }
        element.lists.push({ offset: element.stride, countBytes: width, unsigned: unsignedListTypes.has(type!), itemBytes });
      }
      element.properties.set(name, element.stride);
      element.stride += width;
    } else {
      fail('bad_header', 'Malformed PLY header.');
    }
  }
  const vertexIndex = elements.findIndex(({ name }) => name === 'vertex');
  const vertex = elements[vertexIndex];
  if (!vertex || !vertex.count || plyNames.some((name) => !vertex.properties.has(name))) {
    fail('bad_header', 'Missing PLY splat attributes.');
  }
  const before = elements.slice(0, vertexIndex);
  const after = elements.slice(vertexIndex + 1);
  if (after.some(({ name }) => name === 'vertex')) fail('bad_header', 'Multiple PLY vertex elements.');
  const minimumBytes = elements.reduce((sum, e) => sum + e.count * e.stride, headerBytes);
  if (!Number.isSafeInteger(minimumBytes)) fail('too_large', 'PLY element data exceeds the supported size.');
  const dataOffset = before.some((e) => e.count && e.lists.length) ? undefined :
    before.reduce((offset, e) => offset + e.count * e.stride, headerBytes);
  const numSh = [...vertex.properties.keys()].filter((name) => name.startsWith('f_rest_')).length;
  if (![0, 9, 24, 45].includes(numSh)) fail('bad_header', 'Invalid PLY spherical harmonics degree.');
  const sh = Array.from({ length: numSh }, (_, i) => vertex.properties.get('f_rest_' + i));
  if (sh.some((value) => value === undefined)) fail('bad_header', 'Non-contiguous PLY spherical harmonics attributes.');
  return { headerCount: vertex.count, stride: vertex.stride, hasSh: numSh > 0, headerBytes, dataOffset,
    minimumBytes, before, after, sh: sh as number[], fields: plyNames.map((name) => vertex.properties.get(name)!) };
}

export function parsePlyHeader(bytes: Uint8Array): PlyHeader {
  const header = bytes.subarray(0, MAX_HEADER_BYTES);
  const end = new PlyHeaderScanner().scan(header);
  if (!end) fail('bad_header', 'Missing PLY end_header within 1 MiB.');
  return readPlyHeader(header, end);
}

export async function probePlyHeader(file: Blob, signal?: AbortSignal): Promise<PlyHeader> {
  signal?.throwIfAborted();
  const bytes = new Uint8Array(await file.slice(0, MAX_HEADER_BYTES).arrayBuffer());
  signal?.throwIfAborted();
  return parsePlyHeader(bytes);
}

function sourceRow(index: number, headerCount: number, targetCount: number): number {
  const numerator = index * headerCount;
  return Number.isSafeInteger(numerator) ? Math.floor(numerator / targetCount) :
    Number(BigInt(index) * BigInt(headerCount) / BigInt(targetCount));
}

class PlyRowWriter {
  private readonly floats: Float32Array;
  private readonly coeffs = new Float32Array(45);
  private readonly values: Float32Array;
  private readonly channels: number;

  constructor(private readonly data: SplatDataset, private readonly header: PlyHeader) {
    this.floats = new Float32Array(data.a.buffer);
    this.values = new Float32Array(header.fields.length);
    this.channels = data.c ? header.sh.length / 3 : 0;
  }

  write(view: DataView, offset: number): void {
    const { data, values, floats, channels, coeffs, header: { fields, sh } } = this;
    for (let i = 0; i < fields.length; i++) {
      const value = view.getFloat32(offset + fields[i]!, true);
      if (!Number.isFinite(value)) return;
      values[i] = value;
    }
    for (let k = 0; k < channels; k++) {
      for (let channel = 0; channel < 3; channel++) {
        const value = view.getFloat32(offset + sh[channel * channels + k]!, true);
        if (!Number.isFinite(value)) return;
        coeffs[k * 3 + channel] = value;
      }
    }
    const rgb: Vec3 = [0.5 + SH_DC * values[3]!, 0.5 + SH_DC * values[4]!, 0.5 + SH_DC * values[5]!];
    const index = addPosition(data, floats, [values[0]!, values[1]!, values[2]!],
      packColorOpacity(rgb, 1 / (1 + Math.exp(-values[6]!))));
    writeStreamB(data.b, index, packQuaternion([values[10]!, values[11]!, values[12]!, values[13]!]),
      [values[7]!, values[8]!, values[9]!]);
    if (data.c) writeStreamC(data.c, index, coeffs);
  }
}

export interface PlyPageRequest {
  file: Blob;
  header: PlyHeader;
  dataOffset: number;
  targetCount: number;
  hasSh: boolean;
  start: number;
  end: number;
}

type PlyPage = Pick<SplatDataset, 'count' | 'a' | 'b' | 'c' | 'bounds'>;
type DecodePage = (page: PlyPageRequest, signal: AbortSignal) => Promise<PlyPage>;

export async function decodePlyPage({ file, header, dataOffset, targetCount, hasSh, start, end }: PlyPageRequest,
  signal: AbortSignal): Promise<PlyPage> {
  const { headerCount, stride } = header;
  const data = allocate(end - start, Number(hasSh), '', true);
  const writer = new PlyRowWriter(data, header);
  const maxRows = Math.floor(MAX_WINDOW_BYTES / stride);
  const windowRows = maxRows >= PAGE_ELEMENTS ? Math.floor(maxRows / PAGE_ELEMENTS) * PAGE_ELEMENTS : maxRows;
  const row = (i: number) => sourceRow(i, headerCount, targetCount);
  for (let first = start; first < end;) {
    signal.throwIfAborted();
    const firstRow = row(first);
    let lo = first + 1, hi = end;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (row(mid) - firstRow < windowRows) lo = mid + 1;
      else hi = mid;
    }
    const endRow = row(lo - 1) + 1;
    const view = new DataView(await file.slice(dataOffset + firstRow * stride, dataOffset + endRow * stride).arrayBuffer());
    signal.throwIfAborted();
    if (view.byteLength !== (endRow - firstRow) * stride) fail('truncated', 'PLY vertex data is incomplete.');
    for (let i = first; i < lo; i++) writer.write(view, (row(i) - firstRow) * stride);
    first = lo;
  }
  const { count, a, b, c, bounds } = data;
  return { count, a: a.subarray(0, count * 4), b: b.subarray(0, count * 4), c: c?.subarray(0, count * 48) ?? null, bounds };
}

function finishPly(data: SplatDataset, header: PlyHeader, plan: StaticSplatPlan): SplatDataset {
  data.formatVersion = 'ply-1.0';
  data.sourceSplatCount = header.headerCount;
  data.preview = plan.preview;
  data.shDowngraded = plan.shDowngraded;
  data.sourceShDegree = [0, 9, 24, 45].indexOf(header.sh.length);
  data.plyUpgradeReady = plan.plyUpgradeReady;
  finish(data);
  data.warning = [data.warning, plan.upgradeNotice].filter(Boolean).join(' ') || undefined;
  return data;
}

export async function loadPlyFile(file: Blob, name: string, header: PlyHeader, plan: StaticSplatPlan,
  signal = new AbortController().signal, decode: DecodePage = decodePlyPage, concurrency = 1): Promise<SplatDataset> {
  const dataOffset = await checkFilePayload(file, header, signal);
  signal.throwIfAborted();
  const data = allocate(plan.count, Number(plan.hasSh), name, true);
  const pages = Array<{ count: number; bounds: PlyPage['bounds'] }>(Math.ceil(plan.count / PAGE_ELEMENTS));
  const abort = new AbortController();
  const pageSignal = AbortSignal.any([signal, abort.signal]);
  let next = 0;
  async function run() {
    for (let page = next++; page < pages.length; page = next++) {
      pageSignal.throwIfAborted();
      const start = page * PAGE_ELEMENTS;
      const part = await decode({ file, header, dataOffset, targetCount: plan.count, hasSh: plan.hasSh,
        start, end: Math.min(start + PAGE_ELEMENTS, plan.count) }, pageSignal);
      pageSignal.throwIfAborted();
      data.a.set(part.a, start * 4);
      data.b.set(part.b, start * 4);
      if (part.c) data.c!.set(part.c, start * 48);
      pages[page] = { count: part.count, bounds: part.bounds };
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, pages.length) }, run);
  try {
    await Promise.all(workers);
  } catch (error) {
    abort.abort(error);
    await Promise.allSettled(workers);
    throw error;
  }
  for (const [page, { count, bounds }] of pages.entries()) {
    const start = page * PAGE_ELEMENTS;
    if (start !== data.count) {
      data.a.copyWithin(data.count * 4, start * 4, (start + count) * 4);
      data.b.copyWithin(data.count * 4, start * 4, (start + count) * 4);
      data.c?.copyWithin(data.count * 48, start * 48, (start + count) * 48);
    }
    data.count += count;
    for (let axis = 0; axis < 3; axis++) {
      data.bounds.min[axis] = Math.min(data.bounds.min[axis]!, bounds.min[axis]!);
      data.bounds.max[axis] = Math.max(data.bounds.max[axis]!, bounds.max[axis]!);
    }
  }
  return finishPly(data, header, plan);
}

export interface PlyStreamOptions {
  signal?: AbortSignal;
  onChunk?: (bytes: Uint8Array) => void | Promise<void>;
}

class PlyByteCursor {
  chunk: Uint8Array = new Uint8Array();
  position = 0;
  private readonly onAbort = () => { void this.reader.cancel().catch(() => {}); };
  private readonly scalar = new Uint8Array(4);

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>, private readonly options: PlyStreamOptions) {
    options.signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  async next(): Promise<boolean> {
    while (!this.chunk.length) {
      this.options.signal?.throwIfAborted();
      const { done, value } = await this.reader.read().catch((error: unknown) => {
        this.options.signal?.throwIfAborted();
        return fail('network', 'Could not read PLY data: ' + String(error));
      });
      this.options.signal?.throwIfAborted();
      if (done) return false;
      await this.options.onChunk?.(value);
      this.chunk = value;
    }
    return true;
  }

  advance(bytes: number): void {
    this.chunk = this.chunk.subarray(bytes);
    this.position += bytes;
  }

  async skip(bytes: number): Promise<void> {
    while (bytes > 0) {
      if (!await this.next()) fail('truncated', 'PLY element data is incomplete.');
      const size = Math.min(bytes, this.chunk.length);
      this.advance(size);
      bytes -= size;
    }
  }

  async skipElements(elements: readonly PlyElement[]): Promise<void> {
    for (const { count, stride, lists } of elements) {
      if (!lists.length) {
        await this.skip(count * stride);
        continue;
      }
      for (let row = 0; row < count; row++) {
        let offset = 0;
        for (const list of lists) {
          await this.skip(list.offset - offset);
          const bytes = list.countBytes;
          for (let i = 0; i < bytes; i++) {
            if (!await this.next()) fail('truncated', 'PLY list length is incomplete.');
            this.scalar[i] = this.chunk[0]!;
            this.advance(1);
          }
          const view = new DataView(this.scalar.buffer);
          const n = bytes === 1 ? view.getUint8(0) : bytes === 2 ? view.getUint16(0, true) : view.getUint32(0, true);
          if (!list.unsigned && n >= 2 ** (8 * bytes - 1)) fail('bad_header', 'Negative PLY list length.');
          await this.skip(n * list.itemBytes);
          offset = list.offset + bytes;
        }
        await this.skip(stride - offset);
      }
    }
  }

  async close(): Promise<void> {
    this.options.signal?.removeEventListener('abort', this.onAbort);
    await this.reader.cancel().catch(() => {});
    this.reader.releaseLock();
  }
}

async function checkFilePayload(file: Blob, header: PlyHeader, signal: AbortSignal): Promise<number> {
  if (header.minimumBytes > file.size) fail('truncated', 'PLY element data is incomplete.');
  const skip = async (start: number, elements: PlyElement[]) => {
    if (!elements.some((e) => e.count && e.lists.length)) {
      const end = elements.reduce((offset, e) => offset + e.count * e.stride, start);
      if (end > file.size) fail('truncated', 'PLY element data is incomplete.');
      return end;
    }
    const cursor = new PlyByteCursor(file.slice(start).stream().getReader(), { signal });
    try {
      await cursor.skipElements(elements);
      return start + cursor.position;
    } finally {
      await cursor.close();
    }
  };
  const dataOffset = header.dataOffset ?? await skip(header.headerBytes, header.before);
  const vertexEnd = dataOffset + header.headerCount * header.stride;
  await skip(vertexEnd, header.after);
  return dataOffset;
}

async function probeStreamHeader(cursor: PlyByteCursor): Promise<PlyHeader> {
  const scanner = new PlyHeaderScanner();
  const header = new Uint8Array(MAX_HEADER_BYTES);
  let used = 0;
  while (used < header.length && await cursor.next()) {
    const size = Math.min(cursor.chunk.length, header.length - used);
    header.set(cursor.chunk.subarray(0, size), used);
    const end = scanner.scan(header.subarray(0, used + size));
    cursor.advance(end ? end - used : size);
    if (end) return readPlyHeader(header, end);
    used += size;
  }
  return fail('bad_header', 'Missing PLY end_header within 1 MiB.');
}

// The planner runs after probing and before reading rows. The optional sink receives
// the original response chunks, including the header and any trailing bytes, in order.
export async function loadPlyResponse(response: Response, name: string,
  planLoad: (header: PlyHeader) => StaticSplatPlan | Promise<StaticSplatPlan>,
  options: PlyStreamOptions = {}): Promise<SplatDataset> {
  if (!response.body) fail('network', 'PLY response has no readable body.');
  const cursor = new PlyByteCursor(response.body.getReader(), options);
  try {
    const header = await probeStreamHeader(cursor);
    const plan = await planLoad(header);
    options.signal?.throwIfAborted();
    const data = allocate(plan.count, Number(plan.hasSh), name, true);
    const writer = new PlyRowWriter(data, header);
    await cursor.skipElements(header.before);
    const { stride, headerCount } = header;
    const carry = new Uint8Array(stride);
    const partial = new DataView(carry.buffer);
    let row = 0, output = 0, selected = 0, carried = 0;
    const writeRows = (view: DataView, rows: number) => {
      const end = row + rows;
      while (selected < end && output < plan.count) {
        writer.write(view, (selected - row) * stride);
        selected = sourceRow(++output, headerCount, plan.count);
      }
      row = end;
    };
    while (row < headerCount && await cursor.next()) {
      if (carried || cursor.chunk.length < stride) {
        const bytes = Math.min(stride - carried, cursor.chunk.length);
        carry.set(cursor.chunk.subarray(0, bytes), carried);
        cursor.advance(bytes);
        carried += bytes;
        if (carried === stride) {
          writeRows(partial, 1);
          carried = 0;
        }
      }
      const chunk = cursor.chunk;
      const rows = Math.min(headerCount - row, Math.floor(chunk.length / stride));
      if (rows) {
        writeRows(new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength), rows);
        cursor.advance(rows * stride);
      }
    }
    if (row !== headerCount) fail('truncated', 'PLY vertex data is incomplete.');
    await cursor.skipElements(header.after);
    while (await cursor.next()) cursor.advance(cursor.chunk.length);
    options.signal?.throwIfAborted();
    return finishPly(data, header, plan);
  } finally {
    await cursor.close();
  }
}
