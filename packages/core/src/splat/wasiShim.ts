import { openSyncPlyFile, type PlySyncFile } from './opfsPly';

// File operations use synchronous OPFS handles. JSPI suspends only while opening
// or resolving handles, whose entry points are asynchronous even in a worker.
type Jspi = typeof WebAssembly & {
  Suspending?: new (fn: CallableFunction) => WebAssembly.ImportValue;
  promising?: (fn: CallableFunction) => () => Promise<void>;
};
const wasm: Jspi = WebAssembly;
export const hasWasiSuspension = () => !!(wasm.Suspending && wasm.promising);

const errno = { ok: 0, access: 2, badFd: 8, exists: 20, invalid: 28, io: 29, isDir: 31,
  noEntry: 44, noSpace: 51, notDir: 54, notEmpty: 55, unsupported: 58, seek: 70, forbidden: 76 };
const kind = { character: 2, dir: 3, file: 4 };
const openCreate = 1, openDirectory = 2, openExclusive = 4, openTruncate = 8;
const writeRight = 1n << 6n;
const appendFlag = 1;
const preopenFd = 3;
const readAheadBytes = 8 * 1024 ** 2;
const utf8 = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const encoderControl = '/job/.encoder-control';

class WasiExit {
  constructor(readonly code: number) {}
}
class WasiError extends Error {
  constructor(readonly errno: number, message = 'WASI filesystem error.') { super(message); }
}

function errorNumber(error: unknown): number {
  if (error instanceof WasiError) return error.errno;
  if (error instanceof DOMException) {
    switch (error.name) {
      case 'NotFoundError': return errno.noEntry;
      case 'TypeMismatchError': return errno.notDir;
      case 'QuotaExceededError': return errno.noSpace;
      case 'InvalidModificationError': return errno.notEmpty;
      case 'NoModificationAllowedError':
      case 'NotAllowedError': return errno.access;
    }
  }
  return errno.io;
}

interface DirectoryDescriptor { type: 'dir'; path: string; entries?: [string, FileSystemHandleKind][] }
interface FileDescriptor { type: 'file'; path: string; handle: PlySyncFile; offset: number; flags: number }
interface InputDescriptor { type: 'input'; offset: number }
interface ControlDescriptor { type: 'control' }
type Descriptor = DirectoryDescriptor | FileDescriptor | InputDescriptor | ControlDescriptor;

interface WasiOptions {
  root: FileSystemDirectoryHandle;
  input?: File;
  args: string[];
  stderr?(line: string): void;
  stdout?(line: string): void;
  control?(line: string): void;
}

export async function runPlyWasi(module: WebAssembly.Module, options: WasiOptions): Promise<void> {
  if (!wasm.Suspending || !wasm.promising) throw new Error('WebAssembly JSPI is unavailable.');
  const { root, input, stderr, stdout, control } = options;
  const args = options.args.map((arg) => utf8.encode(arg + '\0'));
  const files = new Map<number, Descriptor>([[preopenFd, { type: 'dir', path: '/' }]]);
  const directories = new Map<string, FileSystemDirectoryHandle>([['/job', root]]);
  const unlinked = new Set<string>();
  const streams = new Map<number, { decoder: TextDecoder; pending: string }>();
  let currentFd = 4;
  let lastError: unknown;
  let memory: WebAssembly.Memory;
  let cache = new Uint8Array();
  let cacheOffset = 0;
  let mirrorBuffer: Uint8Array<ArrayBuffer> | undefined;
  let mirrorSize: number | undefined;
  type SyncReader = { readAsArrayBuffer(blob: Blob): ArrayBuffer };
  let fileReader: SyncReader | undefined;
  const data = () => new DataView(memory.buffer);
  const bytes = (at: number, length: number) => new Uint8Array(memory.buffer, at >>> 0, length >>> 0);
  const put = (at: number, value: number) => data().setUint32(at, value, true);
  const put64 = (at: number, value: bigint | number) => data().setBigUint64(at, BigInt(value), true);
  const get = (at: number) => data().getUint32(at, true);
  const get64 = (at: number) => data().getBigUint64(at, true);
  const wide = (value: bigint) => {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new WasiError(errno.invalid, 'Invalid file offset.');
    return number;
  };
  const open = (descriptor: Descriptor, ptr: number) => { files.set(currentFd, descriptor); put(ptr, currentFd++); return 0; };
  const descriptor = (fd: number) => {
    const entry = files.get(fd);
    if (!entry) throw new WasiError(errno.badFd);
    return entry;
  };
  const pathAt = (fd: number, at: number, length: number) => {
    const base = descriptor(fd);
    if (base.type !== 'dir') throw new WasiError(errno.notDir);
    const path = decoder.decode(bytes(at, length));
    if (path.startsWith('/')) throw new WasiError(errno.forbidden);
    const names = path.split('/').filter((name) => name !== '' && name !== '.');
    if (names.some((name) => name === '..' || name.includes('\\') || name.includes('\0'))) {
      throw new WasiError(errno.forbidden);
    }
    const result = '/' + [...base.path.split('/').filter(Boolean), ...names].join('/');
    if (result !== '/' && result !== '/in.ply' && result !== '/job' && !result.startsWith('/job/')) {
      throw new WasiError(errno.forbidden);
    }
    return result;
  };
  function parent(path: string): [string, string] {
    const i = path.lastIndexOf('/');
    return [path.slice(0, i) || '/', path.slice(i + 1)];
  }
  async function directory(path: string): Promise<FileSystemDirectoryHandle> {
    const cached = directories.get(path);
    if (cached) return cached;
    if (path === '/') throw new WasiError(errno.notDir);
    const [base, name] = parent(path);
    const opened = await (await directory(base)).getDirectoryHandle(name);
    directories.set(path, opened);
    return opened;
  }
  function fileSize(entry: Descriptor): number {
    return entry.type === 'file' ? entry.handle.getSize() : entry.type === 'input' ? input!.size : 0;
  }
  function filestat(ptr: number, type: number, size: number): number {
    bytes(ptr, 64).fill(0);
    bytes(ptr + 16, 1)[0] = type;
    put64(ptr + 24, 1);
    put64(ptr + 32, size);
    return 0;
  }
  function feed(fd: number, chunk: Uint8Array): void {
    const callback = fd === 2 ? stderr : fd === 1 ? stdout : control;
    if (!callback) return;
    let state = streams.get(fd);
    if (!state) streams.set(fd, state = { decoder: new TextDecoder(), pending: '' });
    const lines = (state.pending + state.decoder.decode(chunk, { stream: true })).split('\n');
    state.pending = lines.pop()!;
    for (const line of lines) callback(line);
  }
  function readInput(target: Uint8Array, at: number, mirror?: PlySyncFile): number {
    const inputSize = input?.size ?? (mirrorSize ??= mirror!.getSize());
    const size = Math.min(target.length, inputSize - at);
    if (size <= 0) return 0;
    let copied = 0;
    while (copied < size) {
      const offset = at + copied;
      if (offset < cacheOffset || offset >= cacheOffset + cache.length) {
        cacheOffset = Math.floor(offset / readAheadBytes) * readAheadBytes;
        if (mirror) {
          mirrorBuffer ??= new Uint8Array(readAheadBytes);
          cache = mirrorBuffer.subarray(0, mirror.read(mirrorBuffer, { at: cacheOffset }));
        } else {
          const worker = globalThis as typeof globalThis & { FileReaderSync: new () => SyncReader };
          fileReader ??= new worker.FileReaderSync();
          cache = new Uint8Array(fileReader.readAsArrayBuffer(input!.slice(cacheOffset, cacheOffset + readAheadBytes)));
        }
      }
      const start = offset - cacheOffset;
      const length = Math.min(size - copied, cache.length - start);
      if (length <= 0) break;
      target.set(cache.subarray(start, start + length), copied);
      copied += length;
    }
    return copied;
  }
  function io(fd: number, vectors: number, count: number, total: number, write: boolean, positioned?: bigint): number {
    const entry = fd > 2 ? descriptor(fd) : undefined;
    if (entry?.type === 'dir') return errno.isDir;
    let offset = positioned === undefined ? (entry?.type === 'file' || entry?.type === 'input' ? entry.offset : 0) : wide(positioned);
    if (offset < 0) return errno.invalid;
    if (write && entry?.type === 'file' && entry.flags & appendFlag) offset = entry.handle.getSize();
    let moved = 0;
    for (let i = 0; i < count; i++) {
      const vector = vectors + i * 8;
      const buffer = bytes(get(vector), get(vector + 4));
      if (!buffer.length) continue;
      let length: number;
      if (write) {
        if (fd === 1 || fd === 2 || entry?.type === 'control') { feed(fd, buffer); length = buffer.length; }
        else if (entry?.type === 'file') length = entry.handle.write(buffer, { at: offset });
        else return errno.badFd;
      } else if (entry?.type === 'file') {
        length = entry.path === '/job/mirror.ply' ? readInput(buffer, offset, entry.handle) :
          entry.handle.read(buffer, { at: offset });
      }
      else if (entry?.type === 'input') length = readInput(buffer, offset);
      else if (fd === 0) break;
      else return errno.badFd;
      moved += length;
      offset += length;
      if (length !== buffer.length) break;
    }
    if (positioned === undefined && (entry?.type === 'file' || entry?.type === 'input')) entry.offset = offset;
    put(total, moved);
    return 0;
  }
  function recordError(error: unknown): number {
    const number = errorNumber(error);
    if (number !== errno.noEntry && number !== errno.exists && number !== errno.notDir) lastError = error;
    return number;
  }
  const sync = <Args extends unknown[]>(fn: (...args: Args) => number) => (...args: Args) => {
    try { return fn(...args); } catch (error) { return recordError(error); }
  };
  const asynchronous = <Args extends unknown[]>(fn: (...args: Args) => Promise<number>) =>
    new wasm.Suspending!(async (...args: Args) => {
      try { return await fn(...args); } catch (error) { return recordError(error); }
    });
  const wasi = {
    args_sizes_get: (count: number, length: number) => { put(count, args.length); put(length, args.reduce((n, arg) => n + arg.length, 0)); return 0; },
    args_get: (ptrs: number, start: number) => {
      let at = start;
      for (const [i, arg] of args.entries()) { put(ptrs + 4 * i, at); bytes(at, arg.length).set(arg); at += arg.length; }
      return 0;
    },
    environ_sizes_get: (count: number, length: number) => { put(count, 0); put(length, 0); return 0; },
    environ_get: () => 0,
    random_get: (ptr: number, length: number) => {
      for (let i = 0; i < length; i += 65_536) crypto.getRandomValues(bytes(ptr + i, Math.min(65_536, length - i)));
      return 0;
    },
    clock_time_get: (clock: number, _precision: bigint, ptr: number) => {
      put64(ptr, Math.floor((clock === 0 ? Date.now() : performance.now()) * 1e6)); return 0;
    },
    proc_exit: (code: number) => { throw new WasiExit(code); },
    fd_prestat_get: (fd: number, ptr: number) => {
      if (fd !== preopenFd) return errno.badFd;
      put(ptr, 0); put(ptr + 4, 1); return 0;
    },
    fd_prestat_dir_name: (fd: number, ptr: number, length: number) => {
      if (fd !== preopenFd || length < 1) return errno.badFd;
      bytes(ptr, 1)[0] = 47; return 0;
    },
    path_open: asynchronous(async (fd: number, _lookup: number, at: number, length: number, flags: number,
      rights: bigint, _inheriting: bigint, fdFlags: number, ptr: number) => {
      const path = pathAt(fd, at, length);
      if (flags & openDirectory || path === '/' || path === '/job') {
        if (path !== '/') await directory(path);
        return open({ type: 'dir', path }, ptr);
      }
      if (path === encoderControl && control) return open({ type: 'control' }, ptr);
      const writable = !!(rights & writeRight);
      if (path === '/in.ply' && input) {
        if (writable) return errno.access;
        return open({ type: 'input', offset: 0 }, ptr);
      }
      const actual = path === '/in.ply' ? '/job/mirror.ply' : path;
      if (unlinked.has(actual)) return errno.noEntry;
      const [base, name] = parent(actual);
      const dir = await directory(base);
      if ((flags & openCreate) && (flags & openExclusive)) {
        const exists = await dir.getFileHandle(name).then(() => true, (error: unknown) => {
          if (errorNumber(error) !== errno.noEntry) throw error;
          return false;
        });
        if (exists) return errno.exists;
      }
      const file = await dir.getFileHandle(name, { create: !!(flags & openCreate) });
      const handle = await openSyncPlyFile(file, writable ? 'readwrite' : 'read-only');
      try {
        if (flags & openTruncate) handle.truncate(0);
        return open({ type: 'file', offset: 0, handle, flags: fdFlags, path: actual }, ptr);
      } catch (error) { handle.close(); throw error; }
    }),
    path_create_directory: asynchronous(async (fd: number, at: number, length: number) => {
      const path = pathAt(fd, at, length);
      if (path === '/' || directories.has(path)) return errno.exists;
      const [base, name] = parent(path);
      const dir = await directory(base);
      try { await dir.getDirectoryHandle(name); return errno.exists; }
      catch (error) { if (errorNumber(error) !== errno.noEntry) throw error; }
      directories.set(path, await dir.getDirectoryHandle(name, { create: true }));
      return 0;
    }),
    path_filestat_get: asynchronous(async (fd: number, _flags: number, at: number, length: number, ptr: number) => {
      const path = pathAt(fd, at, length);
      if (path === '/in.ply' && input) return filestat(ptr, kind.file, input.size);
      if (directories.has(path) || path === '/') return filestat(ptr, kind.dir, 0);
      const actual = path === '/in.ply' ? '/job/mirror.ply' : path;
      if (unlinked.has(actual)) return errno.noEntry;
      const opened = [...files.values()].find((entry) => entry.type === 'file' && entry.path === actual);
      if (opened) return filestat(ptr, kind.file, fileSize(opened));
      const [base, name] = parent(actual);
      const dir = await directory(base);
      try {
        const file = await (await dir.getFileHandle(name)).getFile();
        return filestat(ptr, kind.file, file.size);
      } catch (error) {
        if (errorNumber(error) !== errno.notDir) throw error;
        await directory(path);
        return filestat(ptr, kind.dir, 0);
      }
    }),
    path_unlink_file: asynchronous(async (fd: number, at: number, length: number) => {
      const path = pathAt(fd, at, length);
      if ([...files.values()].some((entry) => entry.type === 'file' && entry.path === path)) { unlinked.add(path); return 0; }
      const [base, name] = parent(path);
      await (await directory(base)).removeEntry(name);
      return 0;
    }),
    path_remove_directory: asynchronous(async (fd: number, at: number, length: number) => {
      const path = pathAt(fd, at, length);
      const [base, name] = parent(path);
      await (await directory(base)).removeEntry(name);
      directories.delete(path);
      return 0;
    }),
    fd_fdstat_get: sync((fd: number, ptr: number) => {
      const entry = fd < 3 ? undefined : descriptor(fd);
      bytes(ptr, 24).fill(0);
      bytes(ptr, 1)[0] = entry?.type === 'dir' ? kind.dir : entry?.type === 'file' || entry?.type === 'input' ? kind.file : kind.character;
      data().setUint16(ptr + 2, entry?.type === 'file' ? entry.flags : 0, true);
      put64(ptr + 8, -1n); put64(ptr + 16, -1n); return 0;
    }),
    fd_filestat_get: sync((fd: number, ptr: number) => {
      if (fd < 3) return filestat(ptr, kind.character, 0);
      const entry = descriptor(fd);
      return filestat(ptr, entry.type === 'dir' ? kind.dir : kind.file, fileSize(entry));
    }),
    fd_filestat_set_size: sync((fd: number, size: bigint) => {
      const entry = descriptor(fd);
      if (entry.type !== 'file') return errno.badFd;
      entry.handle.truncate(wide(size)); return 0;
    }),
    fd_read: sync((fd: number, vectors: number, count: number, total: number) => io(fd, vectors, count, total, false)),
    fd_write: sync((fd: number, vectors: number, count: number, total: number) => io(fd, vectors, count, total, true)),
    fd_pread: sync((fd: number, vectors: number, count: number, offset: bigint, total: number) => io(fd, vectors, count, total, false, offset)),
    fd_pwrite: sync((fd: number, vectors: number, count: number, offset: bigint, total: number) => io(fd, vectors, count, total, true, offset)),
    fd_seek: sync((fd: number, delta: bigint, whence: number, ptr: number) => {
      const entry = descriptor(fd);
      if (entry.type !== 'file' && entry.type !== 'input') return errno.seek;
      if (whence < 0 || whence > 2) return errno.invalid;
      const at = (whence === 0 ? 0 : whence === 1 ? entry.offset : fileSize(entry)) + wide(delta);
      if (!Number.isSafeInteger(at) || at < 0) return errno.invalid;
      entry.offset = at; put64(ptr, at); return 0;
    }),
    fd_tell: sync((fd: number, ptr: number) => {
      const entry = descriptor(fd);
      if (entry.type !== 'file' && entry.type !== 'input') return errno.seek;
      put64(ptr, entry.offset); return 0;
    }),
    fd_close: asynchronous(async (fd: number) => {
      const entry = descriptor(fd);
      files.delete(fd);
      if (entry.type === 'file') {
        entry.handle.close();
        if (unlinked.delete(entry.path)) {
          const [base, name] = parent(entry.path);
          await (await directory(base)).removeEntry(name);
        }
      }
      return 0;
    }),
    fd_sync: sync((fd: number) => {
      const entry = descriptor(fd);
      if (entry.type === 'file') { entry.handle.flush(); return 0; }
      return errno.badFd;
    }),
    fd_datasync: sync((fd: number) => {
      const entry = descriptor(fd);
      if (entry.type === 'file') { entry.handle.flush(); return 0; }
      return errno.badFd;
    }),
    fd_fdstat_set_flags: sync((fd: number, flags: number) => {
      const entry = descriptor(fd);
      if (entry.type !== 'file') return errno.badFd;
      entry.flags = flags; return 0;
    }),
    fd_readdir: asynchronous(async (fd: number, ptr: number, length: number, cookie: bigint, total: number) => {
      const entry = descriptor(fd);
      if (entry.type !== 'dir') return errno.notDir;
      if (!entry.entries || cookie === 0n) {
        const dir = await directory(entry.path) as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
        entry.entries = [];
        for await (const child of dir.values()) {
          if (!unlinked.has(entry.path + '/' + child.name)) entry.entries.push([child.name, child.kind]);
        }
      }
      let used = 0;
      for (let i = wide(cookie); i < entry.entries.length && used < length; i++) {
        const [name, type] = entry.entries[i]!;
        const encoded = utf8.encode(name);
        const item = new Uint8Array(24 + encoded.length);
        const view = new DataView(item.buffer);
        view.setBigUint64(0, BigInt(i + 1), true);
        view.setUint32(16, encoded.length, true);
        item[20] = type === 'directory' ? kind.dir : kind.file;
        item.set(encoded, 24);
        const size = Math.min(item.length, length - used);
        bytes(ptr + used, size).set(item.subarray(0, size));
        used += size;
      }
      put(total, used); return 0;
    }),
    poll_oneoff: asynchronous(async (subscriptions: number, events: number, count: number, written: number) => {
      if (count !== 1 || data().getUint8(subscriptions + 8) !== 0) return errno.unsupported;
      const deadline = Number(get64(subscriptions + 24)) / 1e6;
      const absolute = data().getUint16(subscriptions + 40, true) & 1;
      const now = get(subscriptions + 16) ? performance.now() : Date.now();
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - (absolute ? now : 0))));
      bytes(events, 32).fill(0);
      put64(events, get64(subscriptions)); put(written, 1); return 0;
    }),
  };

  const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi });
  memory = instance.exports.memory as WebAssembly.Memory;
  try {
    await wasm.promising(instance.exports._start as CallableFunction)();
  } catch (error) {
    if (!(error instanceof WasiExit)) throw error;
    if (error.code !== 0) {
      if (lastError instanceof DOMException && lastError.name === 'QuotaExceededError') throw lastError;
      throw new Error(`Optimizer returned exit code ${error.code}.`, { cause: lastError });
    }
  } finally {
    for (const entry of files.values()) if (entry.type === 'file') entry.handle.close();
  }
}
