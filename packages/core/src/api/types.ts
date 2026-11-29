export type RenderHostMode = 'worker' | 'main';
export type LimitsMode = 'adapter' | 'default';
export type PowerPreferenceMode = 'low' | 'high';
export type QualityPreset = 'performance' | 'balanced' | 'quality';
export type SchedulerState = 'idle' | 'interacting' | 'settling' | 'continuous';
export type SceneMode = 'boxes' | 'points' | 'jitter' | 'zfight' | 'splats' | 'splats_occluded'
  | 'point_octree' | 'city_hlod' | 'integrated';

export type SplatSortBackend = 'gpu' | 'cpu';
export type SplatSortKeyBits = 16 | 24 | 32;
export type SplatShDegree = 0 | 3;
export type AssetLoadErrorCode = 'too_large' | 'unsupported_format' | 'bad_header' | 'truncated' | 'network';

export interface AssetLoadEvent {
  ok: boolean;
  name: string;
  splatCount?: number;
  shDegree?: SplatShDegree;
  actualShDegree?: SplatShDegree;
  bounds?: { min: [number, number, number]; max: [number, number, number] };
  parseMs?: number;
  warning?: string;
  code?: AssetLoadErrorCode;
  message?: string;
}

export interface ViewerSettings {
  splatCount: number;
  splatSortBackend: SplatSortBackend;
  splatSortKeyBits: SplatSortKeyBits;
  splatShDegree: SplatShDegree;
  splatSortThrottleHz: 0 | 30;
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
  edlEnabled: boolean;
  edlStrength: number;
  edlRadiusPx: number;
  vramBudgetMb: number;
  pointBudget: number;
  pointSsePx: number;
  tileSsePx: number;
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
  name: 'scene' | 'edl' | 'splatOrder' | 'splatSort' | 'splatProject' | 'splatRaster' | 'upscale' | 'overlay';
  gpuMs: number | null;
}

export interface VramBreakdown {
  totalBytes: number;
  byCategory: Record<string, number>;
}

export interface SplatTelemetry {
  totalSplats: number;
  visibleSplats: number;
  culledSplats: number;
  quadAreaPx: number;
  overdrawRatio: number;
  actualShDegree: SplatShDegree;
  sortsPerSec: number;
  sortSkipRatio: number;
  sortMs: number | null;
  uploadMs: number | null;
  orderStalenessFrames: number;
  loadedAssetName: string | null;
}

export interface BudgetTelemetry {
  physicalBytes: number;
  vramBudgetBytes: number;
  pointOccupancyRatio: number;
  meshOccupancyRatio: number;
  residentPointNodes: number;
  renderedPoints: number;
  pointDatasetTotal: number;
  residentMeshTiles: number;
  renderedMeshParts: number;
  meshDrawCalls: number;
  loadQueueLength: number;
  lruEvictionsTotal: number;
  lruEvictionsPerSec: number;
  uploadBytesThisFrame: number;
  bundleRecordCount: number;
  bundleReuseRatio: number;
  chunkTableUsed: number;
  chunkTableCapacity: number;
  arenaReallocationCount: number;
}

export interface FrameTelemetry {
  budget: BudgetTelemetry | null;
  splat: SplatTelemetry | null;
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
  splatCount?: number;
  splatSortBackend?: SplatSortBackend;
  splatSortKeyBits?: SplatSortKeyBits;
  splatShDegree?: SplatShDegree;
  splatSortThrottleHz?: 0 | 30;
  simulateInteraction?: boolean;
  runOrderLabel?: string;
  edlEnabled?: boolean;
  vramBudgetMb?: number;
  pointBudget?: number;
  pointSsePx?: number;
  tileSsePx?: number;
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
  passExecutedCounts?: Record<string, number>;
  budget?: {
    pointOccupancyP50: number;
    pointOccupancyMax: number;
    meshOccupancyP50: number;
    meshOccupancyMax: number;
    renderedPointsMax: number;
    meshDrawCallsMax: number;
    lruEvictionsTotal: number;
    bundleRecordCount: number;
    bundleReuseRatio: number;
    arenaReallocationCount: number;
  };
  splat?: {
    sortBackend: SplatSortBackend;
    keyBits: SplatSortKeyBits;
    shDegree: SplatShDegree;
    actualShDegree: SplatShDegree;
    sortDomainCount: number;
    visibleSplatsP50: number;
    overdrawRatioP50: number;
    orderMsP50: number | null;
    orderMsP95: number | null;
    sortMsP50: number | null;
    sortMsP95: number | null;
    uploadMsP50: number | null;
    uploadMsP95: number | null;
    sortsPerSec: number;
    sortSkipRatio: number;
    orderStalenessP95: number;
    runOrderLabel?: string;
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
  | { type: 'cancelBenchmark' }
  | { type: 'loadSplatFile'; name: string; file: Blob }
  | { type: 'clearLoadedSplat' }
  | { type: 'loadGlbFile'; name: string; file: Blob }
  | { type: 'loadCopcUrl'; url: string }
  | { type: 'loadTilesetUrl'; url: string }
  | { type: 'clearLoadedSceneAssets' }
  | { type: 'setFeatureHighlight'; featureId: number | null };

export interface ViewerController {
  readonly capabilities: CapabilityReport;
  dispatch(command: ViewerCommand): void;
  getSettings(): ViewerSettings;
  getLatestTelemetry(): FrameTelemetry | null;
  onTelemetry(listener: (telemetry: FrameTelemetry) => void): () => void;
  onBenchmarkComplete(listener: (result: BenchmarkResult) => void): () => void;
  onCapabilities(listener: (capabilities: CapabilityReport) => void): () => void;
  onAssetLoad(listener: (event: AssetLoadEvent) => void): () => void;
  onFatal(listener: (reason: string) => void): () => void;
  dispose(): void;
}
