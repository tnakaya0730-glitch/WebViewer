import { mergeSettings } from '../api/settings';
import type {
  CapabilityReport, FrameTelemetry, SchedulerState, ViewerCommand, ViewerSettings,
} from '../api/types';
import { Camera64 } from '../camera/camera64';
import { emptyCapabilities, errorMessage, requestDevice, type DeviceOptions } from '../gpu/device';
import { actualShDegree } from '../gpu/arenaAllocator';
import { emptyPasses, Renderer, type GpuCanvasSurface, type RenderedFrame } from '../gpu/renderer';
import { normalizeBenchmark, OrbitBenchmark } from '../metrics/benchmark';
import { RollingStats } from '../metrics/rollingStats';
import { resetSyntheticCamera } from '../scene/syntheticScenes';
import { loadSplatFile, SplatLoadError } from '../splat/loaders';
import { isSplatScene, type SplatDataset } from '../splat/syntheticSplats';
import { RenderScheduler } from '../scheduler/renderScheduler';
import type { HostEvents, RenderHost } from './renderHost';
import { SceneAssetError } from '../scene/assetError';
import { boundingSphere } from '../scene/streamingGeometry';
import type { SceneAssets } from '../scene/streamingScene';
import type { MeshNode } from '../mesh/tilesetLoader';
import { FeatureIds } from '../mesh/featureState';
import { resolveCopcColorShift, type LazChunkDecoder } from '../pointcloud/copcLoader';
import { DecodePool } from '../workers/decode';

const rateWindowMs = 250;
const reportIntervalMs = 250;

export class RenderEngine implements RenderHost {
  private capabilityReport: CapabilityReport;
  private canvas: GpuCanvasSurface | null = null;
  private renderer: Renderer | null = null;
  private disposed = false;
  private width = 1;
  private height = 1;
  private dpr = 1;
  private readonly camera = new Camera64();
  private readonly scheduler = new RenderScheduler();
  private readonly stats = new RollingStats();
  private benchmark: OrbitBenchmark | null = null;
  private drainingBenchmark: OrbitBenchmark | null = null;
  private readonly submitTimes: number[] = [];
  private frame: RenderedFrame | null = null;
  private frameNumber = 0;
  private lastTimingFrame = 0;
  private cpuEncodeMs = 0;
  private rafIntervalMs = 0;
  private lastFrameAt: number | null = null;
  private lastFrameState: SchedulerState | null = null;
  private lastReportAt = -Infinity;
  private reportedState: SchedulerState | null = null;
  private passes = emptyPasses();
  private gpuTotalMs: number | null = null;
  private submitLatencyMs: number | null = null;
  private cancelFrame: (() => void) | null = null;
  private wake: ReturnType<typeof setTimeout> | null = null;
  private idleReport: ReturnType<typeof setTimeout> | null = null;
  private busy = false;
  private blockedUntil = 0;
  private rtAllocationCount = 0;
  private arenaReallocationCount = 0;
  private lostCount = 0;
  private recoveredCount = 0;
  private awaitingRecoveryFrame = false;
  private errorCount = 0;
  private lastError: string | null = null;
  private diagnostics: string[] = [];
  private loaded: SplatDataset | null = null;
  private assets: SceneAssets = { point: null, mesh: null };
  private featureHighlight: number | null = null;
  private readonly featureIds = new FeatureIds();
  private readonly decoder: DecodePool;
  private readonly sceneLoads = new Map<keyof SceneAssets, AbortController>();
  private loadRevision = 0;
  private sortRevision = 0;
  private sortedRevision = -1;

  constructor(
    private readonly options: DeviceOptions,
    private settings: ViewerSettings,
    private readonly events: Omit<HostEvents, 'fatal'>,
    private readonly sortPort: MessagePort | null,
    decodePorts: MessagePort[] = [],
    private readonly assetBaseUrl = globalThis.location.href,
    private readonly laz?: LazChunkDecoder,
  ) {
    this.decoder = new DecodePool(decodePorts);
    this.capabilityReport = emptyCapabilities(options);
    resetSyntheticCamera(this.camera, settings);
    this.scheduler.setContinuous(settings.continuous);
  }

  get capabilities(): CapabilityReport {
    return this.capabilityReport;
  }

  async initialize(probe: GpuCanvasSurface | null = null): Promise<void> {
    const result = await this.openRenderer(probe);
    this.capabilityReport = result;
    if (!result.supported) this.publish();
    else this.schedule();
  }

  attach(canvas: GpuCanvasSurface): void {
    this.canvas = canvas;
    this.width = canvas.width;
    this.height = canvas.height;
    this.renderer?.attach(canvas);
    this.scheduler.invalidate('data', performance.now());
    this.schedule();
  }

  dispatch(command: ViewerCommand): void {
    if (this.disposed) return;
    const now = performance.now();
    switch (command.type) {
      case 'setSettings': {
        const next = mergeSettings(this.settings, command.patch);
        if (next.scene !== this.settings.scene ||
          (next.scene === 'jitter' && next.jitterOffsetMeters !== this.settings.jitterOffsetMeters)) {
          this.resetCamera(next);
        }
        this.settings = next;
        this.sortRevision++;
        this.scheduler.setContinuous(next.continuous || this.benchmark !== null);
        this.scheduler.invalidate('settings', now);
        break;
      }
      case 'resize':
        if (Number.isFinite(command.width) && Number.isFinite(command.height)) {
          this.width = Math.max(1, Math.round(command.width));
          this.height = Math.max(1, Math.round(command.height));
          this.dpr = command.dpr > 0 && Number.isFinite(command.dpr) ? command.dpr : 1;
          this.sortRevision++;
          this.scheduler.invalidate('resize', now);
        }
        break;
      case 'pointerOrbit':
        this.camera.orbit(command.dx, command.dy);
        this.scheduler.invalidate('camera', now);
        break;
      case 'pointerPan':
        this.camera.pan(command.dx, command.dy, this.height / this.dpr);
        this.scheduler.invalidate('camera', now);
        break;
      case 'pointerZoom':
        this.camera.zoom(command.delta);
        this.scheduler.invalidate('camera', now);
        break;
      case 'cameraReset':
        this.resetCamera(this.settings);
        this.scheduler.invalidate('camera', now);
        break;
      case 'cameraFocusAabb':
        this.camera.focusAabb(command.min, command.max, this.width / this.height);
        this.scheduler.invalidate('camera', now);
        break;
      case 'destroyDeviceForTest':
        this.renderer?.device.destroy();
        break;
      case 'startBenchmark':
        if (!this.renderer) break;
        this.drainingBenchmark = null;
        this.benchmark = new OrbitBenchmark(
          normalizeBenchmark(command.config, this.settings), this.settings, this.capabilities, this.benchmarkCounters(),
        );
        if (this.loaded && isSplatScene(this.benchmark.settings.scene)) {
          this.benchmark.camera.focusAabb(this.loaded.bounds.min, this.loaded.bounds.max, this.width / this.height);
        }
        this.sortRevision++;
        this.scheduler.setContinuous(true);
        this.scheduler.invalidate('animation', now);
        break;
      case 'loadSplatFile':
        void this.loadAsset(command.name, command.file);
        break;
      case 'loadGlbFile':
      case 'loadCopcUrl':
      case 'loadTilesetUrl':
        void this.loadSceneAsset(command);
        break;
      case 'clearLoadedSceneAssets':
        for (const controller of this.sceneLoads.values()) controller.abort();
        this.sceneLoads.clear();
        this.assets = { point: null, mesh: null };
        this.featureHighlight = null;
        this.resetCamera(this.settings);
        this.sortRevision++;
        this.scheduler.invalidate('data', now);
        break;
      case 'setFeatureHighlight':
        if (command.featureId === null || (Number.isSafeInteger(command.featureId) &&
            command.featureId >= 0 && command.featureId <= 0xffffffff)) {
          this.featureHighlight = command.featureId;
          this.scheduler.invalidate('settings', now);
        }
        break;
      case 'clearLoadedSplat':
        this.loadRevision++;
        if (this.loaded) {
          this.loaded = null;
          if (isSplatScene(this.settings.scene)) this.resetCamera(this.settings);
          this.sortRevision++;
          this.scheduler.invalidate('data', now);
        }
        break;
      case 'cancelBenchmark':
        this.benchmark = null;
        this.drainingBenchmark = null;
        this.scheduler.setContinuous(this.settings.continuous);
        this.scheduler.invalidate('settings', now);
        break;
    }
    this.schedule();
  }

  private resetCamera(settings: ViewerSettings): void {
    resetSyntheticCamera(this.camera, settings);
    if (this.loaded && isSplatScene(settings.scene)) {
      this.camera.focusAabb(this.loaded.bounds.min, this.loaded.bounds.max, this.width / this.height);
    }
    const bounds = this.assets.mesh?.bounds ?? this.assets.point?.root.bounds;
    if (bounds) this.camera.focusAabb(bounds.min, bounds.max, this.width / this.height);
  }

  private async loadSceneAsset(command: Extract<ViewerCommand, { type: 'loadGlbFile' | 'loadCopcUrl' | 'loadTilesetUrl' }>): Promise<void> {
    const kind = command.type === 'loadCopcUrl' ? 'point' : 'mesh';
    this.sceneLoads.get(kind)?.abort();
    const controller = new AbortController();
    this.sceneLoads.set(kind, controller);
    const { signal } = controller;
    const name = command.type === 'loadGlbFile' ? command.name : command.url;
    const startedAt = performance.now();
    try {
      let next: Partial<SceneAssets>;
      let warning: string | undefined;
      if (command.type === 'loadGlbFile') {
        if (!/\.glb$/i.test(command.name)) throw new SceneAssetError('unsupported_format', 'Expected a .glb file.');
        const tileUri = 'file:' + command.name;
        const mesh = await this.decoder.decode({ type: 'mesh', chunk: { kind: 'file', tileUri, file: command.file },
          bounds: { min: [0, 0, 0], max: [0, 0, 0] } }, signal);
        const root: MeshNode = { id: tileUri, bounds: mesh.bounds, sphere: boundingSphere(mesh.bounds), lodLevel: 0, error: 0,
          content: { kind: 'decoded', mesh, tileUri }, children: [] };
        next = { mesh: root };
      } else {
        let url: string;
        try { url = new URL(command.url, this.assetBaseUrl).href; } catch {
          throw new SceneAssetError('network', 'Invalid asset URL.');
        }
        if (command.type === 'loadCopcUrl') {
          const point = await this.decoder.decode({ type: 'copc', url }, signal);
          if (this.laz) await resolveCopcColorShift(point, this.laz, signal);
          else warning = 'COPC hierarchy loaded. An LAZ decoder is required to render points.';
          next = { point };
        } else {
          next = { mesh: await this.decoder.decode({ type: 'tileset', url }, signal) };
        }
      }
      if (this.disposed || signal.aborted) return;
      this.assets = { ...this.assets, ...next };
      const bounds = next.mesh?.bounds ?? next.point?.root.bounds;
      if (bounds) this.camera.focusAabb(bounds.min, bounds.max, this.width / this.height);
      this.sortRevision++;
      this.scheduler.invalidate('data', performance.now());
      this.schedule();
      this.events.assetLoad({ ok: true, name, bounds, warning, parseMs: performance.now() - startedAt });
    } catch (error) {
      if (!this.disposed && !signal.aborted) {
        this.events.assetLoad({ ok: false, name, code: error instanceof SceneAssetError ? error.code : 'bad_header', message: errorMessage(error) });
      }
    } finally {
      if (this.sceneLoads.get(kind) === controller) this.sceneLoads.delete(kind);
    }
  }

  private async loadAsset(name: string, file: Blob): Promise<void> {
    const revision = ++this.loadRevision;
    const startedAt = performance.now();
    try {
      const data = await loadSplatFile(name, file);
      if (this.disposed || revision !== this.loadRevision) return;
      this.loaded = data;
      this.sortRevision++;
      if (isSplatScene(this.settings.scene)) this.resetCamera(this.settings);
      this.scheduler.invalidate('data', performance.now());
      this.schedule();
      const shDegree = data.c ? 3 : 0;
      const requested = data.c ? this.settings.splatShDegree : 0;
      const limits = this.renderer?.device.limits;
      const actual = limits ? actualShDegree(requested, data.pageChunks.length, limits) : requested;
      const downgrade = requested > actual ? 'The device arena limit reduced SH3 to SH0.' : undefined;
      this.events.assetLoad({
        ok: true, name, splatCount: data.count, shDegree, actualShDegree: actual,
        parseMs: performance.now() - startedAt, bounds: data.bounds,
        warning: [data.warning, downgrade].filter(Boolean).join(' ') || undefined,
      });
    } catch (error) {
      if (this.disposed || revision !== this.loadRevision) return;
      this.events.assetLoad({
        ok: false, name, code: error instanceof SplatLoadError ? error.code : 'bad_header', message: errorMessage(error),
      });
    }
  }

  reportCommandError(error: unknown): void {
    this.lastError = errorMessage(error);
    this.publish();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelScheduledFrame();
    if (this.idleReport !== null) clearTimeout(this.idleReport);
    const current = this.renderer;
    this.renderer = null;
    current?.dispose();
    current?.device.destroy();
    this.sortPort?.close();
    for (const controller of this.sceneLoads.values()) controller.abort();
    this.decoder.dispose();
  }

  private async openRenderer(probe: GpuCanvasSurface | null): Promise<CapabilityReport> {
    const { report, device, format } = await requestDevice(this.options);
    if (!device || !format) {
      this.lastError = report.reason ?? 'No WebGPU device was available.';
      return report;
    }
    if (this.disposed) {
      device.destroy();
      return report;
    }
    const renderer = new Renderer(device, format, this.sortPort,
      report.crossOriginIsolated && report.hostModeActual === 'worker', () => {
        this.scheduler.invalidate('data', performance.now());
        this.schedule();
      }, {
        decoder: this.decoder,
        laz: this.laz,
        ids: this.featureIds,
        ready: () => {
          if (this.disposed) return;
          this.scheduler.invalidate('data', performance.now());
          this.schedule();
        },
        error: (content, error) => {
          if (this.disposed) return;
          const name = content.kind === 'copc' ? content.url : 'tileUri' in content ? content.tileUri : 'Synthetic point octree';
          this.events.assetLoad({ ok: false, name, code: error instanceof SceneAssetError ? error.code : 'bad_header', message: errorMessage(error) });
        },
      }, this.arenaReallocationCount);
    const diagnostics: string[] = [];
    device.addEventListener('uncapturederror', (event) => {
      if (this.disposed) return;
      this.errorCount++;
      this.lastError = event.error.message;
      this.publish();
    });
    try {
      await renderer.initialize(diagnostics);
      if (this.disposed) throw new Error('Render host disposed during initialization.');
      if (this.canvas) {
        renderer.attach(this.canvas);
      } else if (probe) {
        renderer.attach(probe);
        renderer.attach(null);
      }
      this.diagnostics = diagnostics;
      this.renderer = renderer;
      void device.lost.then((info) => this.recover(renderer, info));
    } catch (error) {
      renderer.dispose();
      device.destroy();
      this.diagnostics = diagnostics;
      this.lastError = errorMessage(error);
      report.supported = false;
      report.reason = this.lastError;
    }
    return report;
  }

  private async recover(lost: Renderer, info: GPUDeviceLostInfo): Promise<void> {
    if (this.disposed || this.renderer !== lost) return;
    this.lostCount++;
    this.arenaReallocationCount = lost.arenaReallocationCount;
    this.lastError = `Device lost (${info.reason})${info.message ? ': ' + info.message : ''}`;
    this.renderer = null;
    this.sortRevision++;
    this.cancelScheduledFrame();
    lost.dispose();
    this.frame = null;
    this.passes = emptyPasses();
    this.gpuTotalMs = null;
    this.submitLatencyMs = null;
    this.lastFrameAt = null;
    this.publish();

    let delay = 250;
    while (!this.disposed) {
      const report = await this.openRenderer(null);
      if (this.disposed) return;
      if (report.supported) {
        this.capabilityReport = report;
        this.awaitingRecoveryFrame = true;
        this.blockedUntil = 0;
        this.scheduler.invalidate('data', performance.now());
        this.events.capabilities(report);
        this.publish();
        this.schedule();
        return;
      }
      this.publish();
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      delay = Math.min(4_000, delay * 2);
    }
  }

  private cancelScheduledFrame(): void {
    this.cancelFrame?.();
    this.cancelFrame = null;
    if (this.wake !== null) clearTimeout(this.wake);
    this.wake = null;
  }

  private schedule(): void {
    if (this.disposed || !this.renderer || !this.canvas || this.cancelFrame !== null || this.busy) return;
    if (this.wake !== null) clearTimeout(this.wake);
    this.wake = null;
    const { frame, wakeAt } = this.scheduler.plan();
    const now = performance.now();
    if (this.blockedUntil > now || (!frame && wakeAt !== null)) {
      this.wake = setTimeout(() => {
        this.wake = null;
        this.requestFrame();
      }, Math.max(0, this.blockedUntil - now, (wakeAt ?? now) - now));
    } else if (frame) {
      this.requestFrame();
    }
  }

  private requestFrame(): void {
    const onFrame = (now: number) => {
      this.cancelFrame = null;
      void this.render(now);
    };
    try {
      const id = globalThis.requestAnimationFrame(onFrame);
      this.cancelFrame = () => globalThis.cancelAnimationFrame(id);
    } catch {
      const timer = setTimeout(() => onFrame(performance.now()), 16);
      this.cancelFrame = () => clearTimeout(timer);
    }
  }

  private async render(now: number): Promise<void> {
    const canvas = this.canvas;
    const renderer = this.renderer;
    if (this.disposed || !canvas || !renderer) return;
    const state = this.scheduler.beginFrame(now);
    if (!state) {
      this.schedule();
      return;
    }
    this.busy = true;
    try {
      const benchmark = this.benchmark;
      const settings = benchmark?.settings ?? this.settings;
      const limit = renderer.device.limits.maxTextureDimension2D;
      const width = Math.min(limit, this.width);
      const height = Math.min(limit, this.height);
      const dpr = this.dpr;
      const loaded = this.loaded;
      const assets = this.assets;
      const revision = this.sortRevision;
      if (!renderer.isPrepared(width, height, settings, loaded, assets)) {
        if (await renderer.prepare(width, height, settings, canvas, loaded, this.diagnostics, assets)) this.rtAllocationCount++;
      }
      if (this.disposed || renderer !== this.renderer || benchmark !== this.benchmark) return;
      if ((!benchmark && settings !== this.settings) || loaded !== this.loaded || assets !== this.assets) return;
      const frameAt = performance.now();
      if (benchmark && !benchmark.beforeFrame(frameAt)) {
        this.benchmark = null;
        this.drainingBenchmark = benchmark;
        benchmark.finish(this.benchmarkCounters());
        this.scheduler.setContinuous(this.settings.continuous);
        this.scheduler.invalidate('settings', frameAt);
        this.finishBenchmark();
        return;
      }
      const encodeStart = performance.now();
      const activeScale = benchmark?.config.scale ?? (
        settings.dynamicScaleEnabled && (state === 'interacting' || state === 'continuous')
          ? settings.interactingScale
          : settings.settledScale
      );
      this.frame = renderer.render(
        benchmark?.camera ?? this.camera, settings, activeScale, frameAt, state,
        benchmark?.config.simulateInteraction === true, revision !== this.sortedRevision, assets, this.featureHighlight,
      );
      this.sortedRevision = revision;
      const submittedAt = performance.now();
      const justRecovered = this.awaitingRecoveryFrame;
      if (justRecovered) {
        this.awaitingRecoveryFrame = false;
        this.recoveredCount++;
      }
      this.cpuEncodeMs = submittedAt - encodeStart;
      const previous = this.lastFrameAt;
      const interval = previous === null ? 0 : now - previous;
      const continuous = state === 'continuous' && this.lastFrameState === state;
      const interaction = state === 'interacting' && this.lastFrameState === state && interval <= 180;
      this.rafIntervalMs = continuous || interaction ? interval : 0;
      if (this.rafIntervalMs > 0) this.stats.add(this.rafIntervalMs);
      this.lastFrameAt = now;
      this.lastFrameState = state;
      this.recordSubmit(submittedAt);
      const measured = benchmark?.recordFrame(frameAt, renderer.allocationBytes, this.frame.resolution, dpr,
        this.frame.passMask, renderer.splatTelemetry(this.frame), renderer.splatSortedCount(this.frame), this.frame.splatOrderUpdated, this.frame.budget);
      const finishTiming = measured && this.frame.timing && this.capabilities.timestampQuerySupported
        ? benchmark?.trackTiming()
        : undefined;
      this.captureTiming(renderer, this.frame, ++this.frameNumber, finishTiming);
      if (justRecovered || submittedAt - this.lastReportAt >= reportIntervalMs || this.reportedState !== state) {
        this.publish();
      }
    } catch (error) {
      if (!this.disposed && renderer === this.renderer) {
        this.lastError = errorMessage(error);
        this.blockedUntil = performance.now() + 500;
        this.publish();
      }
    } finally {
      if (state === 'settling') this.scheduler.endFrame();
      this.busy = false;
      this.schedule();
    }
  }

  private captureTiming(
    renderer: Renderer, frame: RenderedFrame, id: number,
    finishTiming?: (passes: FrameTelemetry['passes']) => void,
  ): void {
    if (!frame.timing) return;
    const apply = (passes: FrameTelemetry['passes'], submitLatencyMs: number | null) => {
      if (this.disposed) return;
      finishTiming?.(passes);
      if (renderer === this.renderer && id > this.lastTimingFrame) {
        this.lastTimingFrame = id;
        this.passes = passes;
        this.submitLatencyMs = submitLatencyMs;
        this.gpuTotalMs = this.capabilities.timestampQuerySupported
          ? passes.reduce((sum, pass) => sum + (pass.gpuMs ?? 0), 0)
          : null;
        const sortMs = passes.find((pass) => pass.name === 'splatSort')?.gpuMs;
        if (sortMs != null) renderer.recordSplatTiming(sortMs);
        if (performance.now() - this.lastReportAt >= reportIntervalMs) this.publish();
      }
      this.finishBenchmark();
    };
    void frame.timing.then(
      ({ passes, submitLatencyMs }) => apply(passes, submitLatencyMs),
      () => apply(emptyPasses(), null),
    );
  }

  private finishBenchmark(): void {
    const result = this.drainingBenchmark?.result();
    if (!result) return;
    this.drainingBenchmark = null;
    this.events.benchmark(result);
  }

  private benchmarkCounters() {
    return { errors: this.errorCount, allocations: this.rtAllocationCount, deviceLosses: this.lostCount };
  }

  private recordSubmit(now: number): void {
    this.pruneSubmits(now);
    this.submitTimes.push(now);
    if (this.idleReport !== null) return;
    const reportIdle = () => {
      this.idleReport = null;
      const last = this.submitTimes.at(-1);
      const remaining = last === undefined ? 0 : last + rateWindowMs - performance.now();
      if (remaining > 0) this.idleReport = setTimeout(reportIdle, remaining + 1);
      else this.publish();
    };
    this.idleReport = setTimeout(reportIdle, rateWindowMs + 1);
  }

  private pruneSubmits(now: number): void {
    const cutoff = now - rateWindowMs;
    while (this.submitTimes[0] !== undefined && this.submitTimes[0] <= cutoff) this.submitTimes.shift();
  }

  private publish(): void {
    if (this.disposed) return;
    const now = performance.now();
    this.lastReportAt = now;
    this.reportedState = this.scheduler.state;
    this.pruneSubmits(now);
    const stats = this.stats.snapshot();
    const frame = this.frame;
    const perf = performance as Performance & { memory?: { usedJSHeapSize?: number } };
    this.events.telemetry({
      timestamp: now,
      budget: frame?.budget ?? null,
      splat: frame ? this.renderer?.splatTelemetry(frame) ?? null : null,
      schedulerState: this.scheduler.state,
      submitsPerSec: this.submitTimes.length * (1000 / rateWindowMs),
      cpuEncodeMs: this.cpuEncodeMs,
      rafIntervalMs: this.rafIntervalMs,
      gpuTotalMs: this.gpuTotalMs,
      submitLatencyMs: this.submitLatencyMs,
      passes: this.passes,
      frameTimeStats: {
        sampleCount: stats.count, p50Ms: stats.p50, p95Ms: stats.p95, p99Ms: stats.p99,
        over33msCount: stats.over33msCount, recentMs: stats.recentMs,
      },
      counts: (frame && this.renderer?.frameCounts(frame)) ?? { drawCalls: 0, vertices: 0, instances: 0, points: 0 },
      resolution: {
        ...(frame?.resolution ?? {
          canvasWidth: this.canvas?.width ?? 0, canvasHeight: this.canvas?.height ?? 0,
          internalWidth: 0, internalHeight: 0, activeScale: 1,
        }),
        rtAllocationCount: this.rtAllocationCount,
      },
      vram: this.renderer?.tracker.snapshot() ?? { totalBytes: 0, byCategory: {} },
      jsHeapBytes: perf.memory?.usedJSHeapSize ?? null,
      uncapturedErrorCount: this.errorCount,
      lastError: this.lastError,
      shaderDiagnostics: this.diagnostics,
      deviceLostCount: this.lostCount,
      recoveredCount: this.recoveredCount,
    });
  }
}
