import { initialSettings } from '../api/settings';
import { createViewerState, mergeSnapshotPatch, reduceViewerCommand, type ViewerState } from '../api/reducer';
import type {
  AssetLoadEvent, CameraStateSnapshot, CameraAnimationEndEvent, CommandResultEvent, OverlayProjectionPacket, PickResult, ViewerSnapshot, BenchmarkResult, CapabilityReport, FrameTelemetry, LimitsMode, PowerPreferenceMode, RenderHostMode,
  SceneMode, SplatShDegree, SplatSortBackend, SplatSortKeyBits, ViewerCommand, ViewerController, ViewerSettings,
} from '../api/types';
import { emptyCapabilities, errorMessage, type DeviceOptions } from '../gpu/device';
import { RenderEngine } from './renderEngine';
import { createSortWorker } from '../splat/sortWorkerClient';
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
  opfsSessionId?: string;
}

interface SharedViewer {
  host: Promise<RenderHost>;
  viewer: ViewerState;
  snapshotFrame: number | null;
  snapshotCamera: CameraStateSnapshot;
  camera: CameraStateSnapshot;
  cameras: Set<(value: CameraStateSnapshot) => void>;
  snapshots: Set<(value: ViewerSnapshot) => void>;
  picks: Set<(value: PickResult) => void>;
  overlays: Set<(value: OverlayProjectionPacket) => void>;
  results: Set<(value: CommandResultEvent) => void>;
  animations: Set<(value: CameraAnimationEndEvent) => void>;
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
    const viewer = createViewerState(initialSettings({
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
    }));
    const state: Omit<SharedViewer, 'host'> = {
      viewer,
      snapshotFrame: null,
      snapshotCamera: viewer.snapshot.camera,
      camera: viewer.snapshot.camera,
      cameras: new Set(),
      snapshots: new Set(),
      picks: new Set(),
      overlays: new Set(),
      results: new Set(),
      animations: new Set(),
      latest: null,
      references: 0,
      telemetry: new Set(),
      assetLoads: new Set(),
      benchmarks: new Set(),
      capabilities: new Set(),
      fatalListeners: new Set(),
      fatalReason: null,
    };
    const host = startHost(options, state.viewer.snapshot.settings, {
      pickResult: (value) => { for (const listener of state.picks) listener(value); },
      overlayProjections: (value) => { for (const listener of state.overlays) listener(value); },
      commandResult: (value) => { for (const listener of state.results) listener(value); },
      cameraAnimationEnd: (value) => { for (const listener of state.animations) listener(value); },
      cameraChange: (camera) => {
        state.camera = freezeTree(camera);
        for (const listener of state.cameras) listener(camera);
      },
      snapshotPatch: (patch) => updateSnapshot(state, mergeSnapshotPatch(state.viewer, patch), patch.cameraSettled),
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
  const pending = new Map<string, (reason: PickResult['reason']) => void>();
  const emitResult = (event: CommandResultEvent) => { for (const listener of state.results) listener(event); };
  const dispatch = (input: ViewerCommand) => {
    if (disposed) return;
    const command = withIds(input);
    const current = command.type === 'saveBookmark' ? mergeSnapshotPatch(state.viewer, { camera: state.camera }) : state.viewer;
    const { state: next, error } = reduceViewerCommand(current, command);
    if (error || !host.capabilities.supported) {
      // Phase 0 callers without a command ID surface camera focus errors in telemetry.
      if (error && command.type === 'cameraFocusAabb' && command.commandId === undefined && host.capabilities.supported) {
        host.dispatch(command);
        return;
      }
      if (typeof command.commandId === 'string') emitResult({ commandId: command.commandId, ok: false, ...error,
        code: error?.code ?? 'unsupported' });
      if (command.type === 'pick') {
        const result = { requestId: command.requestId, frameId: 0, screen: { u: command.u, v: command.v },
          hit: false, reason: (error ? 'out_of_bounds' : 'device_lost') as PickResult['reason'] };
        for (const listener of state.picks) listener(result);
      }
      if (command.type === 'goToBookmark' || command.type === 'cameraFlyTo' || command.type === 'cameraFocusPoint' ||
          command.type === 'focusLayer' || command.type === 'focusAnnotation') {
        const requestId = ('requestId' in command ? command.requestId : command.commandId) ?? crypto.randomUUID();
        for (const listener of state.animations) listener({ requestId, reason: 'rejected' });
      }
      return;
    }
    updateSnapshot(state, next);
    host.dispatch(command);
  };
  return {
    get capabilities() { return host.capabilities; },
    dispatch,
    getSettings: () => ({ ...state.viewer.snapshot.settings }),
    getSnapshot: () => structuredClone({ ...state.viewer.snapshot, camera: state.camera }),
    pick(u, v) {
      const requestId = crypto.randomUUID();
      const failure = (reason: PickResult['reason']): PickResult => ({ requestId, frameId: 0, screen: { u, v }, hit: false, reason });
      if (disposed) return Promise.resolve(failure('disposed'));
      return new Promise((resolve) => {
        const finish = (result: PickResult) => {
          if (!pending.delete(requestId)) return;
          clearTimeout(timer);
          unsubscribe();
          resolve(result);
        };
        const unsubscribe = subscribe(state.picks, (result) => {
          if (result.requestId === requestId) finish(result);
        });
        const timer = setTimeout(() => finish(failure('timeout')), 5500);
        pending.set(requestId, (reason) => finish(failure(reason)));
        dispatch({ type: 'pick', requestId, u, v });
      });
    },
    onCameraChange: (listener) => subscribe(state.cameras, listener),
    onSnapshotChange: (listener) => subscribe(state.snapshots, listener),
    onPickResult: (listener) => subscribe(state.picks, listener),
    onOverlayProjections: (listener) => subscribe(state.overlays, listener),
    onCommandResult: (listener) => subscribe(state.results, listener),
    onCameraAnimationEnd: (listener) => subscribe(state.animations, listener),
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
      for (const finish of pending.values()) finish('disposed');
      for (const unsubscribe of subscriptions) unsubscribe();
      if (--state.references === 0) {
        viewers.delete(canvas);
        if (state.snapshotFrame !== null) cancelAnimationFrame(state.snapshotFrame);
        host.dispose();
      }
    },
  };
}

function withIds(command: ViewerCommand): ViewerCommand {
  switch (command.type) {
    case 'addLayer':
    case 'addMeasurement':
    case 'saveBookmark': return { ...command, id: command.id === undefined ? crypto.randomUUID() : command.id };
    case 'addAnnotation': return command.pin ? { ...command, pin: { ...command.pin, id: command.pin.id === undefined ? crypto.randomUUID() : command.pin.id } } : command;
    case 'goToBookmark':
    case 'cameraFocusPoint':
    case 'cameraFlyTo': return { ...command, requestId: command.requestId === undefined ? crypto.randomUUID() : command.requestId };
    default: return command;
  }
}

function freezeTree<T extends object>(value: T): T {
  if (Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === 'object') freezeTree(child);
  }
  return Object.freeze(value);
}

function updateSnapshot(state: Omit<SharedViewer, 'host'>, next: ViewerState, cameraSettled = false) {
  if (state.viewer === next && (!cameraSettled || state.snapshotCamera === state.camera)) return;
  state.snapshotCamera = state.camera;
  state.viewer = { ...next, snapshot: { ...next.snapshot, camera: state.camera, revision: state.viewer.snapshot.revision + 1 } };
  if (state.snapshotFrame !== null || state.snapshots.size === 0) return;
  state.snapshotFrame = requestAnimationFrame(() => {
    state.snapshotFrame = null;
    const previous = state.viewer.snapshot;
    const snapshot = freezeTree(previous.camera === state.camera ? previous : { ...previous, camera: state.camera });
    state.snapshotCamera = snapshot.camera;
    for (const listener of state.snapshots) listener(snapshot);
  });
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
    const host = await startWorker(options.canvas, { ...deviceOptions, hostModeActual: 'worker' }, settings, events, options.opfsSessionId);
    if (host) return host;
  }
  const sort = createSortWorker();
  const decode = createDecodeWorkers();
  const host = new RenderEngine(deviceOptions, settings, events, sort?.port ?? null, decode.ports, document.baseURI,
    options.lazDecoder, options.opfsSessionId);
  const stopVisibility = observeRenderVisibility(options.canvas, (visible) => host.setRenderVisible(visible));
  try {
    host.attach(options.canvas);
    await host.initialize();
  } catch (error) {
    stopVisibility();
    sort?.dispose();
    decode.dispose();
    throw error;
  }
  return {
    get capabilities() { return host.capabilities; },
    dispatch: (command) => host.dispatch(command),
    dispose() {
      stopVisibility();
      host.dispose();
      sort?.dispose();
      decode.dispose();
    },
  };
}

function observeRenderVisibility(canvas: HTMLCanvasElement, update: (visible: boolean) => void): () => void {
  const document = canvas.ownerDocument;
  let intersects = true;
  const notify = () => update(intersects && document.visibilityState !== 'hidden');
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(([entry]) => {
    intersects = entry?.isIntersecting === true;
    notify();
  });
  observer?.observe(canvas);
  document.addEventListener('visibilitychange', notify);
  notify();
  return () => {
    observer?.disconnect();
    document.removeEventListener('visibilitychange', notify);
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

function createDecodeWorkers() {
  const ports: MessagePort[] = [];
  const workers: Worker[] = [];
  const dispose = () => {
    for (const port of ports) port.close();
    for (const worker of workers) worker.terminate();
  };
  try {
    for (let i = 0; i < 4; i++) {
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
  opfsSessionId?: string,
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
      send({ type: 'boot', options, settings, sortPort, decodePorts, assetBaseUrl: document.baseURI, opfsSessionId },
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
    let stopVisibility: (() => void) | undefined;
    const fail = (reason: string) => {
      if (disposed || !capabilities.supported) return;
      stopVisibility?.();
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
      else if (data.type === 'pickResult') events.pickResult(data.result);
      else if (data.type === 'cameraChange') events.cameraChange(data.camera);
      else if (data.type === 'snapshotPatch') events.snapshotPatch(data.patch);
      else if (data.type === 'overlayProjections') events.overlayProjections(data.packet);
      else if (data.type === 'commandResult') events.commandResult(data.event);
      else if (data.type === 'cameraAnimationEnd') events.cameraAnimationEnd(data.event);
      else if (data.type === 'failed') fail(data.reason);
    });
    await waitForWorker(thread, 'attached', () => {
      const offscreen = canvas.transferControlToOffscreen();
      transferred = true;
      send({ type: 'attach', canvas: offscreen }, [offscreen]);
    });
    attached = true;
    stopVisibility = observeRenderVisibility(canvas, (visible) => send({ type: 'visibility', visible }));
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
        stopVisibility?.();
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
