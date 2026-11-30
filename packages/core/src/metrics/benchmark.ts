import { mergeSettings, scaleOr, sceneOr } from '../api/settings';
import type { BenchmarkConfig, BenchmarkResult, BudgetTelemetry, CapabilityReport, PassTimingMs, SplatTelemetry, ViewerSettings } from '../api/types';
import { Camera64 } from '../camera/camera64';
import { resetSyntheticCamera } from '../scene/syntheticScenes';
import { passBit, passNames } from '../gpu/frameContext';
import { summarizeSamples } from './rollingStats';

type Pass = PassTimingMs['name'];
const byPass = <T>(value: () => T): Record<Pass, T> =>
  Object.fromEntries(passNames.map((name) => [name, value()])) as Record<Pass, T>;

const percentile = (values: number[], key: 'p50' | 'p95') => summarizeSamples(values)[key];
const timings = (ms: number[]) => ({ p50: ms.length ? percentile(ms, 'p50') : null, p95: ms.length ? percentile(ms, 'p95') : null });

export function normalizeBenchmark(config: BenchmarkConfig, settings: ViewerSettings): BenchmarkConfig {
  const splats = mergeSettings(settings, config);
  return {
    ...config,
    path: config.path === 'legacy' ? 'legacy' : 'layers',
    splatCount: splats.splatCount,
    splatSortBackend: splats.splatSortBackend,
    splatSortKeyBits: splats.splatSortKeyBits,
    splatShDegree: splats.splatShDegree,
    splatSortThrottleHz: splats.splatSortThrottleHz,
    edlEnabled: splats.edlEnabled,
    vramBudgetMb: splats.vramBudgetMb,
    pointBudget: splats.pointBudget,
    pointSsePx: splats.pointSsePx,
    tileSsePx: splats.tileSsePx,
    simulateInteraction: config.simulateInteraction === true,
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
  private readonly gpuMs = byPass<number[]>(() => []);
  private readonly executed = byPass(() => 0);
  private readonly splats: SplatTelemetry[] = [];
  private readonly budgets: BudgetTelemetry[] = [];
  private readonly gpuOrderMs: number[] = [];
  private readonly cpuOrderMs: number[] = [];
  private readonly cpuSortMs: number[] = [];
  private readonly cpuUploadMs: number[] = [];
  private sortCompletions = 0;
  private sortedCount = 0;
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
    this.settings = mergeSettings(settings, {
      ...config,
      scene: config.scene,
      boxCount: config.boxCount,
      pointCount: config.pointCount,
      interactingScale: config.scale,
      continuous: true,
    });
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
    dpr: number, passMask: number, splat: SplatTelemetry | null, sortedCount: number, orderUpdated: boolean, budget: BudgetTelemetry | null,
  ): boolean {
    this.resolution = { canvasWidth, canvasHeight, internalWidth, internalHeight, dpr };
    if (!this.timeline || now < this.timeline.measureAt) return false;
    this.vramPeak = Math.max(this.vramPeak, vramBytes);
    if (this.lastMeasuredAt !== null) this.frameMs.push(now - this.lastMeasuredAt);
    this.lastMeasuredAt = now;
    this.measuredFrames++;
    if (budget) this.budgets.push(budget);
    for (const pass of passNames) if (passMask & passBit(pass)) this.executed[pass]++;
    if (splat) {
      this.splats.push(splat);
      this.sortedCount = sortedCount;
      if (orderUpdated) {
        this.sortCompletions++;
        if ((splat.sortBackend ?? this.settings.splatSortBackend) === 'cpu' && splat.sortMs !== null && splat.uploadMs !== null) {
          this.cpuSortMs.push(splat.sortMs);
          this.cpuUploadMs.push(splat.uploadMs);
          this.cpuOrderMs.push(splat.sortMs + splat.uploadMs);
        }
      }
    }
    return true;
  }

  trackTiming(): (passes: PassTimingMs[]) => void {
    this.pendingTimings++;
    return (passes) => {
      let cullMs: number | null = null;
      let radixMs: number | null = null;
      for (const { name, gpuMs } of passes) {
        if (gpuMs !== null) this.gpuMs[name].push(gpuMs);
        if (name === 'splatOrder') cullMs = gpuMs;
        if (name === 'splatSort') radixMs = gpuMs;
      }
      if (cullMs !== null && radixMs !== null) this.gpuOrderMs.push(cullMs + radixMs);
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
    const passGpuMs = Object.fromEntries(passNames.map((name) => [name, timings(this.gpuMs[name])]));
    const latest = this.splats.at(-1);
    const sortBackend = latest?.sortBackend ?? this.settings.splatSortBackend;
    const cpu = sortBackend === 'cpu';
    const order = timings(cpu ? this.cpuOrderMs : this.gpuOrderMs);
    const sort = timings(cpu ? this.cpuSortMs : this.gpuMs.splatSort);
    const upload = timings(this.cpuUploadMs);
    const lastBudget = this.budgets.at(-1);
    const budgetMax = (key: keyof BudgetTelemetry) => this.budgets.reduce((max, budget) => Math.max(max, budget[key]), 0);
    const budget: BenchmarkResult['budget'] = lastBudget ? {
      pointOccupancyP50: percentile(this.budgets.map((frame) => frame.pointOccupancyRatio), 'p50'),
      pointOccupancyMax: budgetMax('pointOccupancyRatio'),
      meshOccupancyP50: percentile(this.budgets.map((frame) => frame.meshOccupancyRatio), 'p50'),
      meshOccupancyMax: budgetMax('meshOccupancyRatio'),
      renderedPointsMax: budgetMax('renderedPoints'),
      meshDrawCallsMax: budgetMax('meshDrawCalls'),
      lruEvictionsTotal: lastBudget.lruEvictionsTotal,
      bundleRecordCount: lastBudget.bundleRecordCount,
      bundleReuseRatio: lastBudget.bundleReuseRatio,
      arenaReallocationCount: lastBudget.arenaReallocationCount,
      compressedTextureLayersUsed: lastBudget.compressedTextureLayersUsed,
      compressedTextureLayersCapacity: lastBudget.compressedTextureLayersCapacity,
    } : undefined;
    const duration = this.frameMs.reduce((sum, ms) => sum + ms, 0) / 1000;
    const sample = (key: keyof Pick<SplatTelemetry, 'visibleSplats' | 'overdrawRatio' | 'orderStalenessFrames'>, p: 'p50' | 'p95') =>
      percentile(this.splats.map((splat) => splat[key]), p);
    const splat: BenchmarkResult['splat'] = latest ? {
      sortBackend,
      keyBits: this.settings.splatSortKeyBits,
      shDegree: this.settings.splatShDegree,
      actualShDegree: latest.actualShDegree,
      sortDomainCount: this.sortedCount,
      visibleSplatsP50: sample('visibleSplats', 'p50'),
      overdrawRatioP50: sample('overdrawRatio', 'p50'),
      orderMsP50: order.p50,
      orderMsP95: order.p95,
      sortMsP50: sort.p50,
      sortMsP95: sort.p95,
      uploadMsP50: upload.p50,
      uploadMsP95: upload.p95,
      sortsPerSec: duration > 0 ? this.sortCompletions / duration : latest.sortsPerSec,
      sortSkipRatio: 1 - this.sortCompletions / this.splats.length,
      orderStalenessP95: sample('orderStalenessFrames', 'p95'),
      runOrderLabel: this.config.runOrderLabel,
    } : undefined;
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
      passExecutedCounts: this.executed,
      splat,
      budget,
      uncapturedErrorCount: this.counters.errors - this.initialCounters.errors,
      rtAllocationCount: this.counters.allocations,
      rtAllocationDelta: this.counters.allocations - this.initialCounters.allocations,
      deviceLostDuringRun: this.counters.deviceLosses > this.initialCounters.deviceLosses,
      vramPeakBytes: this.vramPeak,
    };
  }
}
