import { openPlyJobDirectory, plyJobUrl, removePlyJobDirectory, type PlyJobLocation } from './opfsPly';
import { ENCODER_PENDING, ENCODER_STATUS, type OptimizerReply, type OptimizerRequest, type PlyEncoderTask,
  type PlyOptimizerProgress } from './plyOptimizerProtocol';
import { hasWasiSuspension } from './wasiShim';

export type { PlyOptimizerProgress } from './plyOptimizerProtocol';
const wasmUrl = new URL('../../vendor/optimizer-wasm/webviewer-opt.wasm', import.meta.url);
let moduleRequest: Promise<WebAssembly.Module> | undefined;

export interface PlyOptimizerJobOptions extends PlyJobLocation {
  file?: File;
  // For URL sources, Phase 1 has already closed the OPFS mirror.
  inputBytes: number;
  maxShDegree?: number;
  encoderCount?: number;
  signal: AbortSignal;
  progress?(value: PlyOptimizerProgress): void;
}

export function plyOptimizerAvailable(): boolean {
  return typeof Worker === 'function' && typeof navigator.storage?.getDirectory === 'function' && hasWasiSuspension();
}

export async function checkPlyOptimizerQuota(inputBytes: number, url: boolean): Promise<void> {
  const { quota, usage } = await navigator.storage.estimate();
  if (!Number.isSafeInteger(inputBytes) || inputBytes <= 0 || quota === undefined || usage === undefined ||
      quota - usage < (url ? 2.4 : 1.4) * inputBytes) {
    throw new DOMException('Available browser storage is too small for the full PLY build.', 'QuotaExceededError');
  }
}

function optimizerModule(): Promise<WebAssembly.Module> {
  return moduleRequest ??= fetch(wasmUrl).then(async (response) => {
    if (!response.ok) throw new Error('Optimizer WASM could not be downloaded.');
    return WebAssembly.compile(await response.arrayBuffer());
  }).catch((error: unknown) => { moduleRequest = undefined; throw error; });
}

export async function startPlyOptimizerJob(options: PlyOptimizerJobOptions): Promise<string> {
  const { sessionId, jobId, signal, file } = options;
  const workers: Worker[] = [];
  try {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(options.inputBytes) || options.inputBytes <= 0 || (file && file.size !== options.inputBytes)) {
      throw new Error('Invalid PLY optimizer input size.');
    }
    const root = await openPlyJobDirectory(sessionId, jobId, true);
    const maxShDegree = options.maxShDegree ?? 3;
    const encoderCount = globalThis.crossOriginIsolated && typeof SharedArrayBuffer === 'function'
      ? Math.max(0, Math.min(4, Math.floor(options.encoderCount ??
        Math.max(2, Math.floor((navigator.hardwareConcurrency || 4) / 2))))) : 0;
    const actualBytes = file?.size ?? (await (await root.getFileHandle('mirror.ply')).getFile()).size;
    // A URL's mirror already occupies its input bytes. Reserve the remaining
    // builder space using its actual size, which can differ from the HEAD result.
    await checkPlyOptimizerQuota(actualBytes, false);
    const module = await optimizerModule();
    signal.throwIfAborted();
    const control = encoderCount ? new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT)) : undefined;
    const base = { sessionId, jobId, module };
    await new Promise<void>((resolve, reject) => {
      const free: Worker[] = [];
      const queue: PlyEncoderTask[] = [];
      let settled = false;
      const finish = (result: { ok: true } | { ok: false; reason: unknown }) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abort);
        if (!result.ok && control) {
          Atomics.store(control, ENCODER_STATUS, 1);
          Atomics.notify(control, ENCODER_PENDING);
        }
        for (const worker of workers) worker.terminate();
        workers.length = 0;
        if (result.ok) resolve(); else reject(result.reason);
      };
      const fail = (reason: unknown) => finish({ ok: false, reason });
      const abort = () => fail(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      const pump = () => {
        while (free.length && queue.length) {
          free.pop()!.postMessage({ ...base, type: 'encode', task: queue.shift()! } satisfies OptimizerRequest);
        }
      };
      const start = (receive: (data: OptimizerReply, worker: Worker) => void) => {
        const worker = new Worker(new URL('./plyOptimizer.worker.ts', import.meta.url), { type: 'module' });
        workers.push(worker);
        worker.onmessage = ({ data }: MessageEvent<OptimizerReply>) => {
          if (settled) return;
          if (data.type === 'error') {
            fail(data.quota ? new DOMException('Browser storage became full during optimization.', 'QuotaExceededError') :
              new Error(data.message));
          } else {
            try { receive(data, worker); } catch (error) { fail(error); }
          }
        };
        worker.onerror = (event) => fail(new Error(event.message || 'Optimizer worker failed.'));
        worker.onmessageerror = () => fail(new Error('Optimizer worker returned an unreadable message.'));
        return worker;
      };
      try {
        signal.throwIfAborted();
        for (let i = 0; i < encoderCount; i++) {
          free.push(start((data, worker) => {
            if (data.type !== 'done') return;
            free.push(worker);
            Atomics.sub(control!, ENCODER_PENDING, 1);
            Atomics.notify(control!, ENCODER_PENDING);
            pump();
          }));
        }
        start((data) => {
          if (data.type === 'done') finish({ ok: true });
          else if (data.type === 'progress') options.progress?.(data.progress);
          else if (data.type === 'encode') { queue.push(data.task); pump(); }
        }).postMessage({ ...base, type: 'build', file, control, encoderCount, maxShDegree } satisfies OptimizerRequest);
      } catch (error) { fail(error); }
    });
    if (!file) await root.removeEntry('mirror.ply');
    return plyJobUrl(sessionId, jobId);
  } catch (error) {
    await removePlyJobDirectory(sessionId, jobId).catch(() => {});
    throw error;
  } finally {
    for (const worker of workers) worker.terminate();
  }
}
