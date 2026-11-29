export type RenderHostMode = 'worker' | 'main';
export type LimitsMode = 'adapter' | 'default';
export type PowerPreferenceMode = 'low' | 'high';
export type QualityPreset = 'performance' | 'balanced' | 'quality';
export type SchedulerState = 'idle' | 'interacting' | 'settling' | 'continuous';
export type SceneMode = 'boxes' | 'points' | 'jitter' | 'zfight';

export interface ViewerSettings {
  preset: QualityPreset;
  interactingScale: number;
  settledScale: number;
  dynamicScaleEnabled: boolean;
  continuous: boolean;
  scene: SceneMode;
  pointCount: number;
  pointSizePx: number;
  boxCount: number;
  useRtc: boolean;
  jitterOffsetMeters: 100_000 | 10_000_000;
}

export interface CapabilityReport {
  supported: boolean;
  reason?: string;
  hostModeRequested: RenderHostMode;
  hostModeActual: RenderHostMode;
  limitsMode: LimitsMode;
  powerPreference: PowerPreferenceMode;
  isFallbackAdapter: boolean;
  crossOriginIsolated: boolean;
  userAgent: string;
  adapterInfo: Record<string, string | number | boolean | undefined>;
  requestedFeatures: string[];
  enabledFeatures: string[];
  limits: Record<string, number>;
  timestampQuerySupported: boolean;
  preferredCanvasFormat: string;
}

export interface PassTimingMs {
  name: 'scene' | 'upscale' | 'overlay';
  gpuMs: number | null;
}

export interface VramBreakdown {
  totalBytes: number;
  byCategory: Record<string, number>;
}

export interface FrameTelemetry {
  timestamp: number;
  schedulerState: SchedulerState;
  submitsPerSec: number;
  cpuEncodeMs: number;
  rafIntervalMs: number;
  gpuTotalMs: number | null;
  submitLatencyMs: number | null;
  passes: PassTimingMs[];
  frameTimeStats: {
    sampleCount: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    over33msCount: number;
    recentMs: number[];
  };
  counts: {
    drawCalls: number;
    vertices: number;
    instances: number;
    points: number;
  };
  resolution: {
    canvasWidth: number;
    canvasHeight: number;
    internalWidth: number;
    internalHeight: number;
    activeScale: number;
    rtAllocationCount: number;
  };
  vram: VramBreakdown;
  jsHeapBytes: number | null;
  uncapturedErrorCount: number;
  lastError: string | null;
  shaderDiagnostics: string[];
  deviceLostCount: number;
  recoveredCount: number;
}

export interface BenchmarkConfig {
  name: 'orbit';
  scene: SceneMode;
  pointCount: number;
  boxCount: number;
  scale: number;
  warmupSeconds: number;
  durationSeconds: number;
}

export interface BenchmarkResult {
  config: BenchmarkConfig;
  settings: ViewerSettings;
  resolution: {
    canvasWidth: number;
    canvasHeight: number;
    internalWidth: number;
    internalHeight: number;
    dpr: number;
  };
  environment: CapabilityReport;
  startedAt: string;
  finishedAt: string;
  totalFrames: number;
  frameTimeMs: {
    p50: number;
    p95: number;
    p99: number;
    mean: number;
    over33msCount: number;
  };
  passGpuMs: Record<string, { p50: number | null; p95: number | null }>;
  uncapturedErrorCount: number;
  rtAllocationCount: number;
  rtAllocationDelta: number;
  deviceLostDuringRun: boolean;
  vramPeakBytes: number;
  hiddenDuringRun?: boolean;
  longTaskSupported?: boolean;
  longTaskCount?: number | null;
  jsHeapBytes?: number | null;
}

export type ViewerCommand =
  | { type: 'setSettings'; patch: Partial<ViewerSettings> }
  | { type: 'resize'; width: number; height: number; dpr: number }
  | { type: 'pointerOrbit'; dx: number; dy: number }
  | { type: 'pointerPan'; dx: number; dy: number }
  | { type: 'pointerZoom'; delta: number }
  | { type: 'cameraReset' }
  | { type: 'cameraFocusAabb'; min: [number, number, number]; max: [number, number, number] }
  | { type: 'destroyDeviceForTest' }
  | { type: 'startBenchmark'; config: BenchmarkConfig }
  | { type: 'cancelBenchmark' };

export interface ViewerController {
  readonly capabilities: CapabilityReport;
  dispatch(command: ViewerCommand): void;
  getSettings(): ViewerSettings;
  getLatestTelemetry(): FrameTelemetry | null;
  onTelemetry(listener: (telemetry: FrameTelemetry) => void): () => void;
  onBenchmarkComplete(listener: (result: BenchmarkResult) => void): () => void;
  onCapabilities(listener: (capabilities: CapabilityReport) => void): () => void;
  onFatal(listener: (reason: string) => void): () => void;
  dispose(): void;
}
