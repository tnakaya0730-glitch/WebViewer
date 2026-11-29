import { mergeSettings } from '../api/settings';
import type {
  CapabilityReport, FrameTelemetry, SchedulerState, ViewerCommand, ViewerSettings,
} from '../api/types';
import { Camera64 } from '../camera/camera64';
import { emptyCapabilities, errorMessage, requestDevice, type DeviceOptions } from '../gpu/device';
import { emptyPasses, Renderer, type GpuCanvasSurface, type RenderedFrame } from '../gpu/renderer';
import { normalizeBenchmark, OrbitBenchmark } from '../metrics/benchmark';
import { RollingStats } from '../metrics/rollingStats';
import { resetSyntheticCamera } from '../scene/syntheticScenes';
import { RenderScheduler } from '../scheduler/renderScheduler';
import type { HostEvents, RenderHost } from './renderHost';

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
  private lostCount = 0;
  private recoveredCount = 0;
  private awaitingRecoveryFrame = false;
  private errorCount = 0;
  private lastError: string | null = null;
  private diagnostics: string[] = [];

  constructor(
    private readonly options: DeviceOptions,
    private settings: ViewerSettings,
    private readonly events: Omit<HostEvents, 'fatal'>,
  ) {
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
          resetSyntheticCamera(this.camera, next);
        }
        this.settings = next;
        this.scheduler.setContinuous(next.continuous || this.benchmark !== null);
        this.scheduler.invalidate('settings', now);
        break;
      }
      case 'resize':
        if (Number.isFinite(command.width) && Number.isFinite(command.height)) {
          this.width = Math.max(1, Math.round(command.width));
          this.height = Math.max(1, Math.round(command.height));
          this.dpr = command.dpr > 0 && Number.isFinite(command.dpr) ? command.dpr : 1;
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
        resetSyntheticCamera(this.camera, this.settings);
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
        this.scheduler.setContinuous(true);
        this.scheduler.invalidate('animation', now);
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
    const renderer = new Renderer(device, format);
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
    this.lastError = `Device lost (${info.reason})${info.message ? ': ' + info.message : ''}`;
    this.renderer = null;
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
      if (!renderer.isPrepared(width, height, settings)) {
        if (await renderer.prepare(width, height, settings, canvas)) this.rtAllocationCount++;
      }
      if (this.disposed || renderer !== this.renderer || benchmark !== this.benchmark) return;
      if (!benchmark && settings !== this.settings) return;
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
      this.frame = renderer.render(benchmark?.camera ?? this.camera, settings, activeScale);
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
      const measured = benchmark?.recordFrame(frameAt, renderer.allocationBytes, this.frame.resolution, dpr);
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
        this.gpuTotalMs = passes.every((pass) => pass.gpuMs !== null)
          ? passes.reduce((sum, pass) => sum + (pass.gpuMs ?? 0), 0)
          : null;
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
      counts: frame?.counts ?? { drawCalls: 0, vertices: 0, instances: 0, points: 0 },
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
