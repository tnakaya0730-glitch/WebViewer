import type { VerticalDatumMeta } from '../contracts/coordinates';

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
export type CompressedTextureFormat = 'bc7-rgba-unorm' | 'astc-4x4-unorm' | 'etc2-rgba8unorm';
export type AssetLoadErrorCode = 'too_large' | 'unsupported_format' | 'bad_header' | 'truncated' | 'network' | 'decoder_unavailable';

export type DecoderStatus = 'available' | 'ready' | 'error';
export interface DecoderCapabilityEntry {
  status: DecoderStatus;
  initMs?: number;
  error?: string;
}
export interface DecoderCapabilities {
  laz: DecoderCapabilityEntry;
  draco: DecoderCapabilityEntry;
  meshopt: DecoderCapabilityEntry;
  sog: DecoderCapabilityEntry;
  ktx2: DecoderCapabilityEntry;
}

export type AssetFormat = 'ply' | 'spz' | 'sog' | 'streamed-sog' | 'copc' | 'glb' | '3dtiles';

export interface AssetLoadEvent {
  layerId?: string;
  legacy?: boolean;
  ok: boolean;
  name: string;
  splatCount?: number;
  sourceSplatCount?: number;
  preview?: boolean;
  shDowngraded?: boolean;
  plyUpgradeReady?: boolean;
  sourceShDegree?: number;
  shDegree?: SplatShDegree;
  actualShDegree?: SplatShDegree;
  bounds?: { min: [number, number, number]; max: [number, number, number] };
  parseMs?: number;
  warning?: string;
  code?: AssetLoadErrorCode;
  message?: string;
  format?: AssetFormat;
  formatVersion?: string;
  compression?: string[];
  textureCount?: number;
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
  decoders?: DecoderCapabilities;
  compressedTextureFormat?: CompressedTextureFormat | null;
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
  datasetTotalSplats?: number;
  residentPages?: number;
  activePages?: number;
  streamingEvictionsTotal?: number;
  splatUploadBytesThisFrame?: number;
  cutoversTotal?: number;
  ancestorDescendantOverlaps?: number;
  pendingRetirePages?: number;
  logicalSlotsInUse?: number;
  refineBlockedByBudget?: number;
  inFlightRequests?: number;
  streamingBudgetSplats?: number;
  streamingState?: 'idle' | 'streaming' | 'budget-capped' | 'max-detail';
  sortBackend?: SplatSortBackend;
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
  textureLayersUsed: number;
  textureLayersCapacity: number;
  compressedTextureLayersUsed: number;
  compressedTextureLayersCapacity: number;
  externalTilesetsExpanded: number;
  externalTilesetMaxDepth: number;
  externalTilesetFailures: number;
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
  path?: 'legacy' | 'layers';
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
    compressedTextureLayersUsed: number;
    compressedTextureLayersCapacity: number;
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

export type CommandErrorCode = 'invalid_argument' | 'not_found' | 'busy' | 'unsupported' | 'budget_exceeded';
export type PickFailureReason = 'cancelled' | 'device_lost' | 'disposed' | 'out_of_bounds' | 'busy' | 'timeout';
export type LayerStatus = 'loading' | 'ready' | 'error' | 'truncated';

export interface LayerTransform {
  pivot: [number, number, number];          // ロード時 bounds 中心で固定
  translation: [number, number, number];
  rotationDeg: [number, number, number];    // intrinsic Y->X->Z (yaw, pitch, roll)
  scale: number;                            // uniform [1e-3, 1e3]
}

export interface LayerState {
  id: string;
  name: string;
  kind: 'points' | 'mesh' | 'splats';
  source: 'synthetic' | 'file' | 'url';
  status: LayerStatus;
  error?: string;
  visible: boolean;
  pickable: boolean;
  opacity: number;
  transform: LayerTransform;
  capabilities: { opacity: boolean; transform: boolean; pick: boolean };
  verticalDatum?: VerticalDatumMeta;
  bounds: { min: [number, number, number]; max: [number, number, number] } | null;
}

export interface PickResult {
  requestId: string;
  frameId: number;
  screen: { u: number; v: number };
  hit: boolean;
  reason?: PickFailureReason;
  kind?: 'points' | 'mesh' | 'splats';
  layerId?: string | null;
  featureId?: number | null;
  featureKey?: { tileUri: string; localFeatureId: number } | null;
  worldPosition?: [number, number, number];
  distanceM?: number;
  approximate?: boolean;
}

export interface AnnotationPin {
  id: string;
  label: string;
  note: string;
  color: string;
  position: [number, number, number];       // ワールド f64（layerId != null 時は変換後を同期）
  localPosition?: [number, number, number]; // layerId != null 時のレイヤーローカル座標
  layerId: string | null;
  visible: boolean;
}

export interface DistanceMeasurement {
  id: string;
  label: string;
  start: [number, number, number];
  end: [number, number, number];
  startLayerId: string | null;
  endLayerId: string | null;
  startLocal?: [number, number, number];
  endLocal?: [number, number, number];
  distanceM: number;
  horizontalM: number;
  deltaYM: number;
  approximate: boolean;
  visible: boolean;
}

export interface CameraStateSnapshot {
  target: [number, number, number];
  yawRad: number;
  pitchRad: number;
  distance: number;
  fovYDeg: number;
}

export interface CameraBookmark {
  id: string;
  name: string;
  position: [number, number, number];
  target: [number, number, number];
  fovYDeg: number;
}

export interface OverlayProjectionPacket {
  frameId: number;
  ids: Uint32Array;                         // snapshot 上のピン/計測への数値インデックスまたはハッシュ ID
  keys: string[];                           // 静的キー参照（id 解決用）
  uvFlags: Float32Array;                    // stride 3: [u, v, flags] (bit0=visible, bit1=behind, bit2=offscreen)
}

export interface CommandResultEvent {
  commandId: string;
  ok: boolean;
  code?: CommandErrorCode;
  message?: string;
}

export interface CameraAnimationEndEvent {
  requestId: string;
  reason: 'completed' | 'cancelled' | 'rejected';
}

export interface ViewerSnapshot {
  schemaVersion: 1;
  revision: number;
  coordinateSystem: 'viewer-y-up-meters';
  camera: CameraStateSnapshot;
  settings: ViewerSettings;
  layers: LayerState[];
  annotations: AnnotationPin[];
  measurements: DistanceMeasurement[];
  bookmarks: CameraBookmark[];
}

export type AddLayerSource =
  | { type: 'url'; url: string; formatHint?: AssetFormat; maxPreviewSplats?: number; plyJobId?: string }
  | { type: 'file'; name: string; file: Blob; formatHint?: AssetFormat; maxPreviewSplats?: number; plyJobId?: string }
  | { type: 'synthetic'; preset: 'point_octree' | 'city_hlod' | 'splats' };

export type ViewerCommand = (
  | { type: 'setSettings'; patch: Partial<ViewerSettings> }
  | { type: 'resize'; width: number; height: number; dpr: number }
  | { type: 'pointerOrbit'; dx: number; dy: number; pivot?: [number, number, number]; rebase?: boolean }
  | { type: 'pointerPan'; dx: number; dy: number }
  | { type: 'pointerZoom'; delta: number; pivot?: [number, number, number]; screen?: { u: number; v: number } }
  | { type: 'cameraLook'; dx: number; dy: number; viewportHeightCss?: number }
  | { type: 'setCameraMoveInput'; forward: number; right: number; up: number; speedMultiplier?: number }
  | { type: 'cameraFocusPoint'; commandId?: string; requestId?: string; point: [number, number, number]; distance?: number; durationMs?: number }
  | { type: 'cameraReset' }
  | { type: 'cameraFocusAabb'; min: [number, number, number]; max: [number, number, number] }
  | { type: 'destroyDeviceForTest' }
  | { type: 'startBenchmark'; config: BenchmarkConfig }
  | { type: 'cancelBenchmark' }
  | { type: 'loadSplatFile'; name: string; file: Blob; maxPreviewSplats?: number; plyJobId?: string }
  | { type: 'clearLoadedSplat' }
  | { type: 'loadGlbFile'; name: string; file: Blob }
  | { type: 'loadCopcUrl'; url: string }
  | { type: 'loadTilesetUrl'; url: string }
  | { type: 'clearLoadedSceneAssets' }
  | { type: 'setFeatureHighlight'; featureId: number | null }
  | { type: 'addLayer'; commandId?: string; id?: string; kind: 'points' | 'mesh' | 'splats'; name?: string; source: AddLayerSource; focus?: boolean }
  | { type: 'replaceLayerSource'; commandId?: string; id: string; source: AddLayerSource; name?: string }
  | { type: 'cancelLayerReplacement'; id: string; replacementCommandId: string }
  | { type: 'updateLayer'; commandId?: string; id: string; patch: { visible?: boolean; pickable?: boolean; opacity?: number; name?: string; transform?: Partial<Pick<LayerTransform, 'translation' | 'rotationDeg' | 'scale'>> } }
  | { type: 'removeLayer'; commandId?: string; id: string }
  | { type: 'focusLayer'; commandId?: string; id: string; durationMs?: number }
  | { type: 'pick'; commandId?: string; requestId: string; u: number; v: number }
  | { type: 'addAnnotation'; commandId?: string; pin: { id?: string; label: string; note?: string; color?: string; position: [number, number, number]; layerId?: string | null; visible?: boolean } }
  | { type: 'updateAnnotation'; commandId?: string; id: string; patch: { label?: string; note?: string; color?: string; position?: [number, number, number]; visible?: boolean } }
  | { type: 'removeAnnotation'; commandId?: string; id: string }
  | { type: 'focusAnnotation'; commandId?: string; id: string; durationMs?: number }
  | { type: 'addMeasurement'; commandId?: string; id?: string; label?: string; start: [number, number, number]; end: [number, number, number]; startLayerId?: string | null; endLayerId?: string | null; approximate?: boolean }
  | { type: 'removeMeasurement'; commandId?: string; id: string }
  | { type: 'clearMeasurements'; commandId?: string }
  | { type: 'saveBookmark'; commandId?: string; id?: string; name: string }
  | { type: 'goToBookmark'; commandId?: string; id: string; durationMs?: number; requestId?: string }
  | { type: 'removeBookmark'; commandId?: string; id: string }
  | { type: 'cameraFlyTo'; commandId?: string; requestId?: string; position: [number, number, number]; target: [number, number, number]; durationMs?: number }
) & { commandId?: string };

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
  getSnapshot(): ViewerSnapshot;
  pick(u: number, v: number): Promise<PickResult>;
  onCameraChange(listener: (camera: CameraStateSnapshot) => void): () => void;
  onSnapshotChange(listener: (snapshot: ViewerSnapshot) => void): () => void;
  onPickResult(listener: (result: PickResult) => void): () => void;
  onOverlayProjections(listener: (packet: OverlayProjectionPacket) => void): () => void;
  onCommandResult(listener: (event: CommandResultEvent) => void): () => void;
  onCameraAnimationEnd(listener: (event: CameraAnimationEndEvent) => void): () => void;
}
