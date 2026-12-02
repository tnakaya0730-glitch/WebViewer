import { SceneAssetError } from '../scene/assetError';

const LIMIT = 500 * 1024 * 1024;
const MAX_ENTRIES = 256;
const bad = (message: string): never => { throw new SceneAssetError('bad_header', message); };
const unsupported = (message: string): never => { throw new SceneAssetError('unsupported_format', message); };
const limit = (): never => { throw new SceneAssetError('too_large', 'SOG ZIP exceeds the entry or byte limit.'); };
const nameOf = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

interface Entry { name: string; flags: number; size: number; packed: number; method: number; offset: number }

export async function openSogZip(file: Blob, signal?: AbortSignal): Promise<(name: string, maxBytes?: number) => Promise<Blob>> {
  const read = async (offset: number, size: number) => {
    signal?.throwIfAborted();
    if (offset < 0 || offset + size > file.size) throw new SceneAssetError('truncated', 'Incomplete SOG ZIP section.');
    return new DataView(await file.slice(offset, offset + size).arrayBuffer());
  };
  const tailAt = Math.max(0, file.size - 65_557);
  const tail = await read(tailAt, file.size - tailAt);
  let eocd = tail.byteLength - 22;
  for (; eocd >= 0; eocd--) {
    if (tail.getUint32(eocd, true) === 0x06054b50 && eocd + 22 + tail.getUint16(eocd + 20, true) === tail.byteLength) break;
  }
  if (eocd < 0) return bad('Missing SOG ZIP central directory.');
  const count = tail.getUint16(eocd + 10, true), directorySize = tail.getUint32(eocd + 12, true);
  const directoryAt = tail.getUint32(eocd + 16, true);
  if (tail.getUint16(eocd + 4, true) || tail.getUint16(eocd + 6, true) ||
      tail.getUint16(eocd + 8, true) !== count || count === 0xffff || [directoryAt, directorySize].includes(0xffffffff)) {
    return unsupported('Multi-disk and ZIP64 SOG files are unsupported.');
  }
  if (count > MAX_ENTRIES || directorySize > MAX_ENTRIES * (46 + 65535 * 3)) return limit();
  if (directoryAt + directorySize > tailAt + eocd) return bad('Invalid SOG ZIP central directory length.');
  const directory = await read(directoryAt, directorySize);
  const entries = new Map<string, Entry>();
  let total = 0, position = 0;
  for (let i = 0; i < count; i++) {
    const at = position;
    if (at + 46 > directorySize || directory.getUint32(at, true) !== 0x02014b50) return bad('Invalid SOG ZIP entry.');
    const flags = directory.getUint16(at + 8, true), method = directory.getUint16(at + 10, true);
    const packed = directory.getUint32(at + 20, true), size = directory.getUint32(at + 24, true);
    const nameLength = directory.getUint16(at + 28, true);
    const offset = directory.getUint32(at + 42, true);
    position += 46 + nameLength + directory.getUint16(at + 30, true) + directory.getUint16(at + 32, true);
    if (position > directorySize) return bad('Invalid SOG ZIP entry length.');
    if (directory.getUint16(at + 34, true) || [size, packed, offset].includes(0xffffffff)) return unsupported('Multi-disk or ZIP64 entry.');
    if ((flags & 1) || (method !== 0 && method !== 8)) return unsupported('Unsupported SOG ZIP encryption or compression.');
    const name = nameOf(new Uint8Array(directory.buffer, at + 46, nameLength));
    if (!name || /[/\\\0]/.test(name) || name === '.' || name === '..' || entries.has(name)) return bad('Invalid or duplicate SOG ZIP name.');
    if (offset + 30 > directoryAt || (!method && size !== packed)) return bad('Invalid SOG ZIP payload.');
    total += size;
    if (total > LIMIT) return limit();
    entries.set(name, { name, flags, size, packed, method, offset });
  }
  if (position !== directorySize) return bad('Unexpected data in SOG ZIP central directory.');
  // Validate local headers independently from central-directory lengths.
  const ranges = new Map<string, Blob>();
  for (const entry of entries.values()) {
    const local = await read(entry.offset, 30);
    if (local.getUint32(0, true) !== 0x04034b50 || local.getUint16(6, true) !== entry.flags ||
        local.getUint16(8, true) !== entry.method) return bad('Invalid SOG ZIP local header.');
    if ([local.getUint32(18, true), local.getUint32(22, true)].includes(0xffffffff)) return unsupported('ZIP64 local entry.');
    const length = local.getUint16(26, true);
    const start = entry.offset + 30 + length + local.getUint16(28, true);
    if (start + entry.packed > directoryAt || nameOf(new Uint8Array((await read(entry.offset + 30, length)).buffer)) !== entry.name) {
      return bad('Invalid SOG ZIP local payload.');
    }
    ranges.set(entry.name, file.slice(start, start + entry.packed));
  }
  let expanded = 0;
  const loaded = new Map<string, Promise<Blob>>();
  const extract = async (name: string) => {
    const entry = entries.get(name), packed = ranges.get(name);
    if (!entry || !packed) return bad('Missing SOG ZIP file ' + name + '.');
    if (!entry.method) {
      expanded += packed.size;
      if (expanded > LIMIT) return limit();
      return packed;
    }
    const reader = packed.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const parts: BlobPart[] = [];
    let written = 0;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        written += value.byteLength;
        expanded += value.byteLength;
        if (written > entry.size || expanded > LIMIT) return limit();
        parts.push(new Uint8Array(value));
      }
      if (written !== entry.size) throw new SceneAssetError('truncated', 'Incomplete SOG ZIP payload.');
      return new Blob(parts);
    } finally {
      await reader.cancel().catch(() => {});
    }
  };
  return (name, maxBytes = LIMIT) => {
    if ((entries.get(name)?.size ?? 0) > maxBytes) limit();
    let pending = loaded.get(name);
    if (!pending) loaded.set(name, pending = extract(name));
    return pending;
  };
}
