import { scaleOr, sceneOr } from '../api/settings';
import type { BenchmarkConfig, BenchmarkResult, CapabilityReport, PassTimingMs, ViewerSettings } from '../api/types';
import { Camera64 } from '../camera/camera64';
import { resetSyntheticCamera } from '../scene/syntheticScenes';
import { summarizeSamples } from './rollingStats';

const passNames = ['scene', 'upscale', 'overlay'] as const;

export function normalizeBenchmark(config: BenchmarkConfig, settings: ViewerSettings): BenchmarkConfig {
  return {
    ...config,
    scene: sceneOr(config.scene, settings.scene),
    pointCount: Math.min(5_000_000, Math.max(100_000, Math.round(
      Number.isFinite(config.pointCount) ? config.pointCount : settings.pointCount,
    ))),
    boxCount: Math.min(50_000, Math.max(10_000, Math.round(
      Number.isFinite(config.boxCount) ? config.boxCount : settings.boxCount,
    ))),
    scale: scaleOr(config.scale, settings.interactingScale),
    warmupSeconds: Number.isFinite(config.warmupSeconds) && config.warmupSeconds >= 0 ? config.warmupSeconds : 3,
    durationSeconds: Number.isFinite(config.durationSeconds) && config.durationSeconds > 0 ? config.durationSeconds : 20,
  };
}

interface BenchmarkCounters {
  errors: number;
  allocations: number;
  deviceLosses: number;
}

export class OrbitBenchmark {
  readonly camera = new Camera64();
  readonly settings: ViewerSettings;
  private readonly frameMs: number[] = [];
  private readonly gpuMs: Record<PassTimingMs['name'], number[]> = { scene: [], upscale: [], overlay: [] };
  private timeline: { measureAt: number; finishAt: number; startedAt: string } | null = null;
  private lastMeasuredAt: number | null = null;
  private measuredFrames = 0;
  private finishedAt: string | null = null;
  private counters: BenchmarkCounters | null = null;
  private resolution: BenchmarkResult['resolution'] = {
    canvasWidth: 0, canvasHeight: 0, internalWidth: 0, internalHeight: 0, dpr: 1,
  };
  private vramPeak = 0;
  private pendingTimings = 0;

  constructor(
    readonly config: BenchmarkConfig,
    settings: ViewerSettings,
    private readonly environment: CapabilityReport,
    private readonly initialCounters: BenchmarkCounters,
  ) {
    this.settings = {
      ...settings,
      scene: config.scene,
      boxCount: config.boxCount,
      pointCount: config.pointCount,
      interactingScale: config.scale,
      continuous: true,
    };
    resetSyntheticCamera(this.camera, this.settings);
  }

  beforeFrame(now: number): boolean {
    if (!this.timeline) {
      const measureAt = now + this.config.warmupSeconds * 1000;
      this.timeline = { measureAt, finishAt: measureAt + this.config.durationSeconds * 1000, startedAt: new Date().toISOString() };
    }
    const { measureAt, finishAt } = this.timeline;
    if (now >= finishAt) return false;
    const phase = ((now - measureAt) / 1000) * (Math.PI * 2 / 12);
    const planar = this.config.scene === 'jitter' || this.config.scene === 'zfight';
    this.camera.setOrbit(
      planar ? 0.28 * Math.sin(phase) : phase + 0.35,
      planar ? 0.12 * Math.sin(phase * 2) : 0.22 + 0.1 * Math.sin(phase),
    );
    return true;
  }

  recordFrame(
    now: number, vramBytes: number,
    { canvasWidth, canvasHeight, internalWidth, internalHeight }: Omit<BenchmarkResult['resolution'], 'dpr'>,
    dpr: number,
  ): boolean {
    this.resolution = { canvasWidth, canvasHeight, internalWidth, internalHeight, dpr };
    if (!this.timeline || now < this.timeline.measureAt) return false;
    this.vramPeak = Math.max(this.vramPeak, vramBytes);
    if (this.lastMeasuredAt !== null) this.frameMs.push(now - this.lastMeasuredAt);
    this.lastMeasuredAt = now;
    this.measuredFrames++;
    return true;
  }

  trackTiming(): (passes: PassTimingMs[]) => void {
    this.pendingTimings++;
    return (passes) => {
      for (const { name, gpuMs } of passes) {
        if (gpuMs !== null) this.gpuMs[name].push(gpuMs);
      }
      this.pendingTimings--;
    };
  }

  finish(counters: BenchmarkCounters): void {
    this.counters = counters;
    this.finishedAt = new Date().toISOString();
  }

  result(): BenchmarkResult | null {
    if (!this.timeline || this.finishedAt === null || !this.counters || this.pendingTimings > 0) return null;
    const { p50, p95, p99, mean, over33msCount } = summarizeSamples(this.frameMs);
    const passGpuMs = Object.fromEntries(passNames.map((name) => {
      const { count, p50, p95 } = summarizeSamples(this.gpuMs[name]);
      return [name, count ? { p50, p95 } : { p50: null, p95: null }];
    }));
    return {
      config: this.config,
      settings: this.settings,
      resolution: this.resolution,
      environment: this.environment,
      startedAt: this.timeline.startedAt,
      finishedAt: this.finishedAt,
      totalFrames: this.measuredFrames,
      frameTimeMs: { p50, p95, p99, mean, over33msCount },
      passGpuMs,
      uncapturedErrorCount: this.counters.errors - this.initialCounters.errors,
      rtAllocationCount: this.counters.allocations,
      rtAllocationDelta: this.counters.allocations - this.initialCounters.allocations,
      deviceLostDuringRun: this.counters.deviceLosses > this.initialCounters.deviceLosses,
      vramPeakBytes: this.vramPeak,
    };
  }
}
