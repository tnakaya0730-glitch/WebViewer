import { initialSettings, mergeSettings } from '../api/settings';
import type {
  AssetLoadEvent, BenchmarkResult, CapabilityReport, FrameTelemetry, LimitsMode, PowerPreferenceMode, RenderHostMode,
  SceneMode, SplatShDegree, SplatSortBackend, SplatSortKeyBits, ViewerCommand, ViewerController, ViewerSettings,
} from '../api/types';
import { emptyCapabilities, errorMessage, type DeviceOptions } from '../gpu/device';
import { RenderEngine } from './renderEngine';
import type { HostEvents, RenderHost } from './renderHost';
import type { HostToWorker, WorkerToHost } from './workerProtocol';
import type { LazChunkDecoder } from '../pointcloud/copcLoader';

export interface ViewerInitOptions {
  canvas: HTMLCanvasElement;
  hostMode?: RenderHostMode;
  limitsMode?: LimitsMode;
  powerPreference?: PowerPreferenceMode;
  initialScene?: SceneMode;
  initialSplatCount?: number;
  initialSplatSortBackend?: SplatSortBackend;
  initialSplatSortKeyBits?: SplatSortKeyBits;
  initialSplatShDegree?: SplatShDegree;
  initialSplatSortThrottleHz?: 0 | 30;
  initialPointCount?: number;
  initialBoxCount?: number;
  initialScale?: number;
  initialEdlEnabled?: boolean;
  initialEdlStrength?: number;
  initialEdlRadiusPx?: number;
  initialVramBudgetMb?: number;
  initialPointBudget?: number;
  initialPointSsePx?: number;
  initialTileSsePx?: number;
  lazDecoder?: LazChunkDecoder;
  continuous?: boolean;
}

interface SharedViewer {
  host: Promise<RenderHost>;
  settings: ViewerSettings;
  latest: FrameTelemetry | null;
  references: number;
  telemetry: Set<(telemetry: FrameTelemetry) => void>;
  assetLoads: Set<(event: AssetLoadEvent) => void>;
  benchmarks: Set<(result: BenchmarkResult) => void>;
  capabilities: Set<(capabilities: CapabilityReport) => void>;
  fatalListeners: Set<(reason: string) => void>;
  fatalReason: string | null;
}

// A mount may be restarted before async initialization resolves (for example, React Strict Mode).
// Share the startup so the same canvas is transferred exactly once.
const viewers = new WeakMap<HTMLCanvasElement, SharedViewer>();

export async function createViewer(options: ViewerInitOptions): Promise<ViewerController> {
  const { canvas } = options;
  let shared = viewers.get(canvas);
  if (!shared) {
    const state: Omit<SharedViewer, 'host'> = {
      settings: initialSettings({
        scene: options.initialScene,
        splatCount: options.initialSplatCount,
        splatSortBackend: options.initialSplatSortBackend,
        splatSortKeyBits: options.initialSplatSortKeyBits,
        splatShDegree: options.initialSplatShDegree,
        splatSortThrottleHz: options.initialSplatSortThrottleHz,
        pointCount: options.initialPointCount,
        boxCount: options.initialBoxCount,
        interactingScale: options.initialScale,
        edlEnabled: options.initialEdlEnabled,
        edlStrength: options.initialEdlStrength,
        edlRadiusPx: options.initialEdlRadiusPx,
        vramBudgetMb: options.initialVramBudgetMb,
        pointBudget: options.initialPointBudget,
        pointSsePx: options.initialPointSsePx,
        tileSsePx: options.initialTileSsePx,
        continuous: options.continuous,
      }),
      latest: null,
      references: 0,
      telemetry: new Set(),
      assetLoads: new Set(),
      benchmarks: new Set(),
      capabilities: new Set(),
      fatalListeners: new Set(),
      fatalReason: null,
    };
    const host = startHost(options, state.settings, {
      telemetry: (value) => {
        state.latest = value;
        for (const listener of state.telemetry) listener(value);
      },
      assetLoad: (value) => {
        for (const listener of state.assetLoads) listener(value);
      },
      benchmark: (value) => {
        for (const listener of state.benchmarks) listener(value);
      },
      capabilities: (value) => {
        for (const listener of state.capabilities) listener(value);
      },
      fatal: (reason) => {
        state.fatalReason = reason;
        for (const listener of state.fatalListeners) listener(reason);
      },
    });
    shared = Object.assign(state, { host });
    viewers.set(canvas, shared);
  }

  const state = shared;
  state.references++;
  let host: RenderHost;
  try {
    host = await state.host;
  } catch (error) {
    if (--state.references === 0) viewers.delete(canvas);
    throw error;
  }
  let disposed = false;
  const subscriptions = new Set<() => void>();
  function subscribe<T>(listeners: Set<(value: T) => void>, listener: (value: T) => void): () => void {
    if (disposed) return () => {};
    const forward = (value: T) => {
      try {
        listener(value);
      } catch (error) {
        globalThis.reportError(error);
      }
    };
    listeners.add(forward);
    const unsubscribe = () => {
      listeners.delete(forward);
      subscriptions.delete(unsubscribe);
    };
    subscriptions.add(unsubscribe);
    return unsubscribe;
  }
  return {
    get capabilities() { return host.capabilities; },
    dispatch(command) {
      if (disposed) return;
      if (command.type === 'setSettings') state.settings = mergeSettings(state.settings, command.patch);
      host.dispatch(command);
    },
    getSettings: () => ({ ...state.settings }),
    getLatestTelemetry: () => state.latest,
    onTelemetry: (listener) => subscribe(state.telemetry, listener),
    onAssetLoad: (listener) => subscribe(state.assetLoads, listener),
    onBenchmarkComplete: (listener) => subscribe(state.benchmarks, listener),
    onCapabilities: (listener) => subscribe(state.capabilities, listener),
    onFatal(listener) {
      const unsubscribe = subscribe(state.fatalListeners, listener);
      const reason = state.fatalReason;
      if (reason !== null) {
        queueMicrotask(() => {
          if (subscriptions.has(unsubscribe)) listener(reason);
        });
      }
      return unsubscribe;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const unsubscribe of subscriptions) unsubscribe();
      if (--state.references === 0) {
        viewers.delete(canvas);
        host.dispose();
      }
    },
  };
}

async function startHost(options: ViewerInitOptions, settings: ViewerSettings, events: HostEvents): Promise<RenderHost> {
  const requested = options.hostMode ?? 'worker';
  const deviceOptions: DeviceOptions = {
    hostModeRequested: requested,
    hostModeActual: 'main',
    limitsMode: options.limitsMode ?? 'adapter',
    powerPreference: options.powerPreference ?? 'low',
  };
  if (requested === 'worker' && !options.lazDecoder && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined'
    && typeof options.canvas.transferControlToOffscreen === 'function') {
    const host = await startWorker(options.canvas, { ...deviceOptions, hostModeActual: 'worker' }, settings, events);
    if (host) return host;
  }
  const sort = createSortWorker();
  const decode = createDecodeWorkers();
  const host = new RenderEngine(deviceOptions, settings, events, sort?.port ?? null, decode.ports, document.baseURI, options.lazDecoder);
  try {
    host.attach(options.canvas);
    await host.initialize();
  } catch (error) {
    sort?.dispose();
    decode.dispose();
    throw error;
  }
  return {
    get capabilities() { return host.capabilities; },
    dispatch: (command) => host.dispatch(command),
    dispose() {
      host.dispose();
      sort?.dispose();
      decode.dispose();
    },
  };
}

function waitForWorker<T extends 'ready' | 'attached'>(
  worker: Worker, type: T, send: () => void,
): Promise<Extract<WorkerToHost, { type: T }>> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const onMessage = ({ data }: MessageEvent<WorkerToHost>) => {
      if (data.type === 'failed') {
        fail(new Error(data.reason));
      } else if (data.type === type) {
        cleanup();
        resolve(data as Extract<WorkerToHost, { type: T }>);
      }
    };
    const onError = (event: ErrorEvent) => {
      event.preventDefault();
      fail(new Error(event.message || 'Could not load the rendering worker.'));
    };
    const timer = setTimeout(() => fail(new Error(`Rendering worker timed out waiting for ${type}.`)), 15_000);
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    try {
      send();
    } catch (error) {
      fail(error);
    }
  });
}

function createSortWorker() {
  if (typeof Worker === 'undefined' || typeof MessageChannel === 'undefined') return null;
  let worker: Worker | null = null;
  try {
    worker = new Worker(new URL('../splat/splatSort.worker.ts', import.meta.url), { type: 'module' });
    const { port1, port2 } = new MessageChannel();
    worker.postMessage(port2, [port2]);
    return { port: port1, dispose: () => { port1.close(); worker?.terminate(); } };
  } catch {
    worker?.terminate();
    return null;
  }
}

function createDecodeWorkers() {
  const ports: MessagePort[] = [];
  const workers: Worker[] = [];
  const dispose = () => {
    for (const port of ports) port.close();
    for (const worker of workers) worker.terminate();
  };
  try {
    for (let i = 0; i < 2; i++) {
      const worker = new Worker(new URL('../workers/decode.worker.ts', import.meta.url), { type: 'module' });
      workers.push(worker);
      const { port1, port2 } = new MessageChannel();
      ports.push(port1);
      worker.postMessage(port2, [port2]);
    }
    return { ports, dispose };
  } catch {
    dispose();
    return { ports: [], dispose() {} };
  }
}

async function startWorker(
  canvas: HTMLCanvasElement, options: DeviceOptions, settings: ViewerSettings, events: HostEvents,
): Promise<RenderHost | null> {
  let transferred = false;
  let worker: Worker | null = null;
  let report: CapabilityReport | null = null;
  let sort: ReturnType<typeof createSortWorker> = null;
  let decode: ReturnType<typeof createDecodeWorkers> | undefined;
  try {
    const thread = new Worker(new URL('./render.worker.ts', import.meta.url), { type: 'module' });
    worker = thread;
    sort = createSortWorker();
    decode = createDecodeWorkers();
    const decodePorts = decode.ports;
    const sortPort = sort?.port ?? null;
    const send = (message: HostToWorker, transfer?: Transferable[]) => thread.postMessage(message, transfer ?? []);
    const ready = await waitForWorker(thread, 'ready', () =>
      send({ type: 'boot', options, settings, sortPort, decodePorts, assetBaseUrl: document.baseURI },
        sortPort ? [sortPort, ...decodePorts] : decodePorts));
    let capabilities = ready.capabilities;
    report = capabilities;
    if (!capabilities.supported) {
      thread.terminate();
      sort?.dispose();
      decode.dispose();
      return null;
    }
    let attached = false;
    let disposed = false;
    const fail = (reason: string) => {
      if (disposed || !capabilities.supported) return;
      capabilities = { ...capabilities, supported: false, reason };
      thread.terminate();
      sort?.dispose();
      decode?.dispose();
      events.fatal(reason);
    };
    thread.addEventListener('message', ({ data }: MessageEvent<WorkerToHost>) => {
      if (disposed || !capabilities.supported) return;
      if (data.type === 'capabilities') {
        capabilities = data.capabilities;
        events.capabilities(capabilities);
        return;
      }
      if (!attached) return;
      if (data.type === 'telemetry') events.telemetry(data.telemetry);
      else if (data.type === 'assetLoad') events.assetLoad(data.event);
      else if (data.type === 'benchmark') events.benchmark(data.result);
      else if (data.type === 'failed') fail(data.reason);
    });
    await waitForWorker(thread, 'attached', () => {
      const offscreen = canvas.transferControlToOffscreen();
      transferred = true;
      send({ type: 'attach', canvas: offscreen }, [offscreen]);
    });
    attached = true;
    thread.addEventListener('error', (event) => {
      event.preventDefault();
      fail(event.message || 'The rendering worker stopped unexpectedly.');
    });
    return {
      get capabilities() { return capabilities; },
      dispatch(command: ViewerCommand) {
        if (!disposed && capabilities.supported) send({ type: 'command', command });
      },
      dispose() {
        disposed = true;
        sort?.dispose();
        decode?.dispose();
        if (!capabilities.supported) return;
        const terminate = () => {
          clearTimeout(timeout);
          thread.terminate();
        };
        const timeout = setTimeout(terminate, 1000);
        thread.addEventListener('message', ({ data }: MessageEvent<WorkerToHost>) => {
          if (data.type === 'disposed') terminate();
        });
        send({ type: 'dispose' });
      },
    };
  } catch (error) {
    worker?.terminate();
    sort?.dispose();
    decode?.dispose();
    if (!transferred) return null;
    const capabilities = { ...(report ?? emptyCapabilities(options)), supported: false, reason: errorMessage(error) };
    return { capabilities, dispatch() {}, dispose() {} };
  }
}
