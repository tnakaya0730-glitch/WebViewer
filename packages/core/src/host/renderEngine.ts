import { createViewerState, mergeSnapshotPatch, reduceViewerCommand, type LayerLoadPatch, type ViewerState } from '../api/reducer';
import { CameraAnimator, orbitFromPosition } from '../camera/cameraAnimator';
import { OverlayFrame } from '../annotations/overlayMath';
import { PickQueue } from '../picking/picker';
import { isStreamedSplat, isStreamedSplatLayer, LayerManager, type LayerData } from '../scene/layerManager';
import { createOcclusionBoxes, createSyntheticCityHlod } from '../mesh/syntheticCityHlod';
import { createSyntheticPointOctree } from '../pointcloud/syntheticPointOctree';
import type { Bounds } from '../scene/layerTransform';
import type {
  AssetFormat, AssetLoadEvent, CapabilityReport, FrameTelemetry, SchedulerState, ViewerCommand, ViewerSettings,
} from '../api/types';
import { Camera64 } from '../camera/camera64';
import { cameraMoveSpeed, MoveClock } from '../camera/navigationState';
import { emptyCapabilities, errorMessage, requestDevice, type DeviceOptions } from '../gpu/device';
import { actualShDegree } from '../gpu/arenaAllocator';
import { emptyPasses, Renderer, type GpuCanvasSurface, type RenderedFrame } from '../gpu/renderer';
import { normalizeBenchmark, OrbitBenchmark } from '../metrics/benchmark';
import { RollingStats } from '../metrics/rollingStats';
import { resetSyntheticCamera } from '../scene/syntheticScenes';
import { createSyntheticSplats, isSplatScene, type SplatDataset } from '../splat/syntheticSplats';
import { RenderScheduler } from '../scheduler/renderScheduler';
import type { HostEvents, RenderHost } from './renderHost';
import { boundedResponse, fetchAsset, SceneAssetError } from '../scene/assetError';
import { formatFromName } from '../scene/assetFormat';
import { boundingSphere, sphereInFrustum } from '../scene/streamingGeometry';
import type { SceneAssets } from '../scene/streamingScene';
import type { MeshNode } from '../mesh/tilesetLoader';
import { FeatureIds } from '../mesh/featureState';
import { resolveCopcColorShift, type CopcSource, type LazChunkDecoder } from '../pointcloud/copcLoader';
import { createStreamedSplatSource } from '../splat/streamedSog';
import { planStaticSplatFileLoad, type StaticSplatPlan, type StaticSplatReservation } from '../splat/staticSplatPlan';
import { setOpfsSessionId } from '../splat/opfsPly';
import { PLY_UPGRADE_PREVIEW_SPLATS, preflightPlyUpgrade } from '../splat/plyUpgradePlan';
import { DecodePool } from '../workers/decode';

const rateWindowMs = 250;
const reportIntervalMs = 250;
const replacementTimeoutSeconds = 30;
const glbLimit = 128 * 1024 * 1024;
const splatLimit = 500 * 1024 * 1024;

function datasetWarning(dataset: LayerData): string | undefined {
  if ('pageChunks' in dataset) return dataset.warning;
  if ('content' in dataset && dataset.content?.kind === 'decoded') return dataset.content.mesh.warning;
}

function datasetDatum(dataset: LayerData): LayerLoadPatch['verticalDatum'] {
  if (!('root' in dataset)) return;
  const match = dataset.copcHeader?.wkt?.match(/\b(?:VERT_DATUM|VDATUM|VERTICALDATUM)\s*\[\s*"((?:""|[^"])*)"/i);
  return match?.[1] ? { datum: match[1].replaceAll('""', '"') } : undefined;
}

function assetMetadata(dataset: LayerData | undefined, format?: AssetFormat): Partial<AssetLoadEvent> {
  if (!dataset || !format) return { format };
  if ('root' in dataset) return { format, formatVersion: 'copc-1.0', compression: ['laz'] };
  if (isStreamedSplat(dataset)) return { format, formatVersion: dataset.formatVersion, splatCount: dataset.count, compression: ['webp'] };
  if ('pageChunks' in dataset) return { format, formatVersion: dataset.formatVersion, splatCount: dataset.count,
    preview: dataset.preview, sourceSplatCount: dataset.sourceSplatCount, shDowngraded: dataset.shDowngraded,
    plyUpgradeReady: dataset.plyUpgradeReady, sourceShDegree: dataset.sourceShDegree,
    warning: dataset.warning,
    compression: format === 'spz' ? ['gzip'] : format === 'sog' || format === 'streamed-sog' ? ['webp'] : undefined };
  if (dataset.content?.kind === 'decoded') {
    const { compression, textureCount, warning } = dataset.content.mesh;
    return { format, formatVersion: 'glb-2.0', compression, textureCount, warning };
  }
  return { format, formatVersion: dataset.formatVersion };
}

type ReplaceCommand = Extract<ViewerCommand, { type: 'replaceLayerSource' }>;
type LayerLoadCommand = Extract<ViewerCommand, { type: 'addLayer' | 'replaceLayerSource' }>;
interface Replacement {
  command: ReplaceCommand;
  version: number;
  dataset: LayerData;
  format?: AssetFormat;
  name: string;
  started: number;
}
interface ReplacementStage {
  asset: Replacement;
  renderer: Renderer;
  controller: AbortController;
  settings: ViewerSettings;
  activeSeconds: number;
  lastRenderedAt: number | null;
  preparing: boolean;
  combinedRevision: number | null;
  sourceRevision: number;
  failed: boolean;
  truncated: boolean;
  warnings: Set<string>;
}

export class RenderEngine implements RenderHost {
  private capabilityReport: CapabilityReport;
  private canvas: GpuCanvasSurface | null = null;
  private renderer: Renderer | null = null;
  private disposed = false;
  private width = 1;
  private height = 1;
  private dpr = 1;
  private readonly camera = new Camera64();
  private layers = new LayerManager();
  private readonly overlays = new OverlayFrame();
  private viewer: ViewerState;
  private readonly animator: CameraAnimator;
  private readonly move = { active: false, forward: 0, right: 0, up: 0, speedMultiplier: 1 };
  private readonly moveClock = new MoveClock();
  private readonly picks: PickQueue;
  private readonly additionalLoads = new Map<string, AbortController>();
  private readonly staticSplatReservations = new Map<AbortSignal, { id?: string; plan: StaticSplatPlan }>();
  private readonly replacementLoads = new Map<string, { command: ReplaceCommand; controller: AbortController; version: number }>();
  private readonly replacements = new Map<string, Replacement>();
  private replacementStage: ReplacementStage | null = null;
  private renderVisible = true;
  private splatLoad: AbortController | undefined;
  private readonly syntheticSplats = new Map<string, { count: number; degree: number }>();
  private readonly scheduler = new RenderScheduler();
  private readonly stats = new RollingStats();
  private benchmark: OrbitBenchmark | null = null;
  private benchmarkLayers: LayerManager | null = null;
  private cameraCommitAt: number | null = null;
  private lastCameraPose: ReturnType<Camera64['snapshot']>;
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
  private featureHighlight: number | null = null;
  private readonly featureIds = new FeatureIds();
  private readonly decoder: DecodePool;
  private readonly sceneLoads = new Map<'point' | 'mesh', AbortController>();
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
    private readonly opfsSessionId?: string,
  ) {
    this.decoder = new DecodePool(decodePorts, () => {
      if (this.disposed) return;
      this.capabilityReport = { ...this.capabilityReport, decoders: { ...this.decoder.capabilities } };
      this.events.capabilities(this.capabilityReport);
    }, laz);
    if (opfsSessionId) {
      setOpfsSessionId(opfsSessionId);
      this.decoder.setOpfsSession(opfsSessionId);
    }
    this.capabilityReport = { ...emptyCapabilities(options), decoders: { ...this.decoder.capabilities } };
    resetSyntheticCamera(this.camera, settings);
    this.lastCameraPose = this.camera.snapshot();
    this.viewer = createViewerState(settings, this.lastCameraPose);
    this.animator = new CameraAnimator(this.camera, (event) => {
      if (event.reason === 'completed') this.publishCamera();
      this.events.cameraAnimationEnd(event);
    });
    this.picks = new PickQueue((result) => this.events.pickResult(result));
    this.layers.sync(this.viewer);
    this.syncPresets();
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

  publishInitialLayers(): void {
    for (const layer of this.viewer.snapshot.layers) {
      const bounds = this.viewer.baseBounds[layer.id];
      if (bounds) this.events.snapshotPatch({ layer: { id: layer.id, status: layer.status, bounds, version: this.viewer.layerVersions[layer.id] } });
    }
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
    const previous = command.type === 'saveBookmark' ? mergeSnapshotPatch(this.viewer, { camera: this.lastCameraPose }) : this.viewer;
    const priorSort = this.layers.sortRevision;
    const reduced = reduceViewerCommand(previous, command);
    const animates = command.type === 'focusLayer' || command.type === 'focusAnnotation' ||
      command.type === 'cameraFlyTo' || command.type === 'cameraFocusPoint' || command.type === 'goToBookmark';
    const animationId = animates
      ? ('requestId' in command && command.requestId) || command.commandId || crypto.randomUUID()
      : null;
    const problem = reduced.error ?? (animates && this.benchmark
      ? { code: 'busy' as const, message: 'Camera animation is unavailable during a benchmark.' } : undefined);
    if (problem) {
      if (command.type === 'cameraFocusAabb' && command.commandId === undefined) this.reportCommandError(problem.message);
      if (command.commandId !== undefined) this.events.commandResult({ commandId: command.commandId, ok: false, ...problem });
      if (animationId) this.events.cameraAnimationEnd({ requestId: animationId, reason: 'rejected' });
      if (command.type === 'pick') this.events.pickResult(this.picks.failure(command, 'out_of_bounds'));
      return;
    }
    this.viewer = reduced.state;
    if (previous !== this.viewer) this.layers.sync(this.viewer);
    for (const [id, controller] of this.additionalLoads) {
      if (!this.viewer.snapshot.layers.some((entry) => entry.id === id)) {
        controller.abort();
        this.additionalLoads.delete(id);
        this.syntheticSplats.delete(id);
      }
    }
    for (const [id, load] of this.replacementLoads) {
      if (this.viewer.layerVersions[id] !== load.version) this.cancelReplacement(id, 'not_found');
    }
    for (const [id, asset] of this.replacements) {
      if (this.viewer.layerVersions[id] !== asset.version) this.cancelReplacement(id, 'not_found');
    }
    if (priorSort !== this.layers.sortRevision) this.sortRevision++;
    switch (command.type) {
      case 'setSettings': {
        const next = this.viewer.snapshot.settings;
        if (next.scene !== this.settings.scene ||
          (next.scene === 'jitter' && next.jitterOffsetMeters !== this.settings.jitterOffsetMeters)) {
          this.resetCamera(next);
        }
        this.settings = next;
        this.syncPresets();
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
        this.animator.cancel();
        if (command.pivot && this.camera.isValidPivot(command.pivot)) {
          if (command.rebase) this.camera.rebaseDistance(this.camera.forwardDepth(command.pivot));
          this.camera.orbitAround(command.pivot, command.dx, command.dy);
        } else this.camera.orbit(command.dx, command.dy);
        this.scheduler.invalidate('camera', now);
        break;
      case 'pointerPan':
        this.animator.cancel();
        this.camera.pan(command.dx, command.dy, this.height / this.dpr);
        this.scheduler.invalidate('camera', now);
        break;
      case 'pointerZoom':
        this.animator.cancel();
        this.camera.zoomWithOptions(command.delta, { pivot: command.pivot, screen: command.screen, aspect: this.width / this.height });
        this.scheduler.invalidate('camera', now);
        break;
      case 'cameraLook':
        this.animator.cancel();
        this.camera.look(command.dx, command.dy, command.viewportHeightCss ?? this.height / this.dpr);
        this.scheduler.invalidate('camera', now);
        break;
      case 'setCameraMoveInput':
        if (!this.benchmark) this.setMoveInput(command, now);
        break;
      case 'cameraReset':
        this.resetCamera(this.settings);
        this.scheduler.invalidate('camera', now);
        break;
      case 'cameraFocusAabb':
        this.animator.cancel();
        this.camera.focusAabb(command.min, command.max, this.width / this.height);
        this.scheduler.invalidate('camera', now);
        break;
      case 'destroyDeviceForTest':
        this.picks.failAll('device_lost');
        this.renderer?.device.destroy();
        break;
      case 'startBenchmark':
        this.animator.cancel();
        this.clearMove();
        if (!this.renderer) break;
        if (this.replacementStage) this.replacementStage.lastRenderedAt = null;
        this.drainingBenchmark = null;
        this.benchmark = new OrbitBenchmark(
          normalizeBenchmark(command.config, this.settings), this.settings, this.capabilities, this.benchmarkCounters(),
        );
        this.benchmarkLayers = this.benchmark.config.path === 'layers' ? this.createBenchmarkLayers(this.benchmark.settings) : null;
        if (this.loaded && isSplatScene(this.benchmark.settings.scene)) {
          this.benchmark.camera.focusAabb(this.loaded.bounds.min, this.loaded.bounds.max, this.width / this.height);
        }
        this.sortRevision++;
        this.scheduler.setContinuous(true);
        this.scheduler.invalidate('animation', now);
        break;
      case 'loadSplatFile':
        void this.loadAsset(command.name, command.file, command.maxPreviewSplats, command.plyJobId);
        this.scheduler.invalidate('data', now);
        break;
      case 'loadGlbFile':
      case 'loadCopcUrl':
      case 'loadTilesetUrl':
        void this.loadSceneAsset(command);
        this.scheduler.invalidate('data', now);
        break;
      case 'clearLoadedSceneAssets':
        for (const controller of this.sceneLoads.values()) controller.abort();
        this.sceneLoads.clear();
        this.featureHighlight = null;
        this.syncPresets();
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
        this.splatLoad?.abort();
        this.syncPresets();
        if (previous.legacy.splats) {
          if (isSplatScene(this.settings.scene)) this.resetCamera(this.settings);
          this.sortRevision++;
          this.scheduler.invalidate('data', now);
        }
        break;
      case 'addLayer':
        void this.loadLayer(command);
        this.scheduler.invalidate('data', now);
        break;
      case 'replaceLayerSource':
        this.cancelReplacement(command.id, 'busy');
        void this.loadLayer(command);
        break;
      case 'cancelLayerReplacement': {
        const replacement = this.replacements.get(command.id)?.command ?? this.replacementLoads.get(command.id)?.command;
        if (replacement?.commandId === command.replacementCommandId) this.cancelReplacement(command.id, 'busy');
        break;
      }
      case 'removeLayer':
        if (previous.legacy.splats === command.id) this.loadRevision++;
        if (previous.legacy.points === command.id) this.sceneLoads.get('point')?.abort();
        if (previous.legacy.mesh === command.id) this.sceneLoads.get('mesh')?.abort();
        this.syntheticSplats.delete(command.id);
        this.scheduler.invalidate('data', now);
        break;
      case 'updateLayer':
      case 'addAnnotation':
      case 'updateAnnotation':
      case 'removeAnnotation':
      case 'addMeasurement':
      case 'removeMeasurement':
      case 'clearMeasurements':
        this.scheduler.invalidate('data', now);
        break;
      case 'pick':
        if (!this.renderer) this.events.pickResult(this.picks.failure(command, 'device_lost'));
        else {
          this.picks.add(command);
          if (this.picks.hasPending) this.scheduler.invalidate('data', now);
        }
        break;
      case 'focusLayer': {
        const entry = this.viewer.snapshot.layers.find(({ id }) => id === command.id)!;
        this.focusBounds(entry.bounds!, command.durationMs, animationId!, now);
        break;
      }
      case 'focusAnnotation': {
        const pin = this.viewer.snapshot.annotations.find(({ id }) => id === command.id)!;
        this.animate({ ...this.camera.snapshot(), target: pin.position }, command.durationMs, animationId!, now);
        break;
      }
      case 'goToBookmark': {
        const bookmark = this.viewer.snapshot.bookmarks.find(({ id }) => id === command.id)!;
        this.animate(orbitFromPosition(bookmark.position, bookmark.target), command.durationMs, animationId!, now);
        break;
      }
      case 'cameraFlyTo':
        this.animate(orbitFromPosition(command.position, command.target), command.durationMs, animationId!, now);
        break;
      case 'cameraFocusPoint':
        this.animate(this.camera.focusPointSnapshot(command.point, command.distance), command.durationMs, animationId!, now);
        break;
      case 'saveBookmark':
        this.events.snapshotPatch({ bookmark: this.viewer.snapshot.bookmarks.at(-1)! });
        break;
      case 'removeBookmark':
        break;
      case 'cancelBenchmark':
        this.benchmark = null;
        this.benchmarkLayers = null;
        this.drainingBenchmark = null;
        this.scheduler.setContinuous(this.settings.continuous);
        this.scheduler.invalidate('settings', now);
        break;
    }
    this.publishCamera();
    if (command.type !== 'replaceLayerSource' && command.commandId !== undefined) this.events.commandResult({ commandId: command.commandId, ok: true });
    this.schedule();
  }

  private animate(target: ReturnType<Camera64['snapshot']> | null, duration: number | undefined, id: string, now: number) {
    if (target && !this.benchmark) this.clearMove();
    if (this.animator.start(target, duration ?? 350, now, id, this.benchmark !== null)) this.scheduler.invalidate('camera', now);
  }

  private setMoveInput(command: Extract<ViewerCommand, { type: 'setCameraMoveInput' }>, now: number): void {
    const { move } = this;
    if (command.forward === 0 && command.right === 0 && command.up === 0) {
      this.clearMove();
      return;
    }
    this.animator.cancel();
    if (!move.active) this.moveClock.start(now);
    move.active = true;
    move.forward = command.forward;
    move.right = command.right;
    move.up = command.up;
    move.speedMultiplier = command.speedMultiplier ?? 1;
  }

  private clearMove(): void {
    this.move.active = false;
    this.move.forward = this.move.right = this.move.up = 0;
    this.move.speedMultiplier = 1;
  }

  private tickMove(now: number): void {
    const { move } = this;
    if (!move.active || this.animator.active) return;
    const dt = this.moveClock.advance(now);
    if (dt === 0) return;
    const step = cameraMoveSpeed(this.camera.orbitDistance) * dt * move.speedMultiplier;
    this.camera.moveLocal(move.forward * step, move.right * step, move.up * step);
    this.publishCamera();
    this.scheduler.invalidate('camera', now);
  }

  private focusBounds(bounds: Bounds, duration: number | undefined, id: string, now: number) {
    const camera = new Camera64();
    const { yawRad, pitchRad } = this.camera.snapshot();
    camera.setOrbit(yawRad, pitchRad);
    camera.focusAabb(bounds.min, bounds.max, this.width / this.height);
    this.animate(camera.snapshot(), duration, id, now);
  }

  private publishCamera() {
    const next = this.camera.snapshot();
    const old = this.lastCameraPose;
    if (next.distance === old.distance && next.yawRad === old.yawRad && next.pitchRad === old.pitchRad &&
        next.target.every((value, i) => value === old.target[i])) return;
    this.lastCameraPose = next;
    this.cameraCommitAt = performance.now() + 180;
    this.events.cameraChange(next);
  }

  private settleCamera(state: SchedulerState, now: number): void {
    if (this.cameraCommitAt === null || this.animator.active) return;
    if (state === 'interacting' || (state === 'continuous' && now < this.cameraCommitAt)) return;
    this.cameraCommitAt = null;
    this.events.snapshotPatch({ cameraSettled: true });
  }

  private applyPatch(patch: Parameters<typeof mergeSnapshotPatch>[1]) {
    if (patch.layer) patch = { ...patch, layer: { ...patch.layer, version: this.viewer.layerVersions[patch.layer.id] } };
    this.viewer = mergeSnapshotPatch(this.viewer, patch);
    this.layers.sync(this.viewer);
    this.events.snapshotPatch(patch);
  }

  private setLayerData(id: string, dataset: LayerData) {
    this.layers.setDataset(id, dataset);
    const bounds = 'root' in dataset ? dataset.root.bounds : dataset.bounds;
    const kind = 'root' in dataset ? 'points' : 'pageChunks' in dataset || isStreamedSplat(dataset) ? 'splats' : 'mesh';
    const warning = datasetWarning(dataset);
    this.applyPatch({ layer: { id, status: 'ready', bounds, kind, verticalDatum: datasetDatum(dataset),
      ...(warning ? { error: warning } : {}) } });
  }

  private presetMesh(settings: ViewerSettings): MeshNode {
    return settings.scene === 'splats_occluded' ? createOcclusionBoxes() : createSyntheticCityHlod();
  }

  private createBenchmarkLayers(settings: ViewerSettings): LayerManager {
    let state = createViewerState(settings);
    const manager = new LayerManager();
    const streamed = new Map(this.layers.splatLayers.filter(isStreamedSplatLayer).map((layer) => [layer.id, layer.dataset]));
    if (streamed.size && settings.scene === this.settings.scene) {
      const layers = this.viewer.snapshot.layers.filter(({ id }) => streamed.has(id));
      const layerVersions = { ...state.layerVersions };
      for (const { id } of layers) layerVersions[id] = ++state.nextLayerVersion;
      state = { ...state, layerVersions, snapshot: { ...state.snapshot, layers: [...state.snapshot.layers, ...layers] } };
    }
    manager.sync(state);
    for (const layer of state.snapshot.layers) {
      const streamedSplat = streamed.get(layer.id);
      if (streamedSplat) {
        manager.setDataset(layer.id, streamedSplat);
        continue;
      }
      const currentPreset = this.viewer.presets[layer.kind];
      const current = currentPreset && settings.scene === this.settings.scene ? this.layers.getDataset(currentPreset) : undefined;
      const legacy = this.layers.getDataset(this.viewer.legacy[layer.kind] ?? '');
      let dataset: LayerData;
      if (layer.kind === 'splats') {
        const compatible = current && 'pageChunks' in current && current.count === settings.splatCount &&
          !!current.c === (settings.splatShDegree === 3);
        dataset = legacy ?? (compatible ? current : createSyntheticSplats(settings.splatCount, settings.splatShDegree));
      } else {
        dataset = legacy ?? current ?? (layer.kind === 'points' ? createSyntheticPointOctree() : this.presetMesh(settings));
      }
      manager.setDataset(layer.id, dataset);
      state = mergeSnapshotPatch(state, { layer: { id: layer.id, status: 'ready',
        bounds: 'root' in dataset ? dataset.root.bounds : dataset.bounds } });
    }
    manager.sync(state);
    return manager;
  }

  private syncPresets() {
    const streaming = this.layers.splatLayers.some(isStreamedSplatLayer);
    for (const layer of this.viewer.snapshot.layers) {
      if (layer.source !== 'synthetic' || (layer.id !== this.viewer.presets[layer.kind] && !this.syntheticSplats.has(layer.id))) continue;
      if (layer.kind === 'splats') {
        const count = this.settings.splatCount, degree = this.settings.splatShDegree;
        const existing = this.syntheticSplats.get(layer.id);
        const dataset = this.layers.getDataset(layer.id);
        if (streaming && dataset && 'pageChunks' in dataset && existing?.count === count) {
          // The deterministic preset has the same A/B data at both degrees.
          // Keep its handle and upload only C when the streaming pipeline upgrades.
          if (degree === 3 && !dataset.c) {
            dataset.c = createSyntheticSplats(count, degree).c;
            this.syntheticSplats.set(layer.id, { count, degree });
          }
        } else if (!dataset || existing?.count !== count || existing?.degree !== degree) {
          this.syntheticSplats.set(layer.id, { count, degree });
          this.setLayerData(layer.id, createSyntheticSplats(count, degree));
        }
      } else if (!this.layers.getDataset(layer.id)) {
        this.setLayerData(layer.id, layer.kind === 'points' ? createSyntheticPointOctree()
          : this.presetMesh(this.settings));
      }
    }
  }

  private decodeStaticPly(name: string, source: { blob: Blob } | { url: string }, signal: AbortSignal,
    id?: string, maxPreviewSplats?: number, plyJobId?: string): Promise<SplatDataset> {
    const job = plyJobId && this.opfsSessionId ? { sessionId: this.opfsSessionId, jobId: plyJobId } : undefined;
    return this.decoder.decodePly(name, source, (header, mirrorAvailable) => {
      signal.throwIfAborted();
      const existing = new Map<string, StaticSplatReservation>();
      const pending = new Map<string | undefined, StaticSplatReservation>();
      let streaming = false;
      for (const layer of this.layers.splatLayers) {
        if (layer.id === id) continue;
        if (isStreamedSplatLayer(layer)) streaming = true;
        else existing.set(layer.id, { count: layer.dataset.count, hasSh: !!layer.dataset.c, chunks: layer.dataset.chunks.length });
      }
      const reserve = (layerId: string | undefined, next: StaticSplatReservation) => {
        // A replacement can commit before this load finishes. Reserve for the larger
        // of the original and replacement datasets for that layer.
        const prior = pending.get(layerId) ?? (layerId === undefined ? undefined : existing.get(layerId));
        if (layerId !== undefined) existing.delete(layerId);
        pending.set(layerId, prior ? { count: Math.max(prior.count, next.count),
          chunks: Math.max(prior.chunks, next.chunks), hasSh: prior.hasSh || next.hasSh } : next);
      };
      for (const [layerId, { dataset }] of this.replacements) {
        if (layerId === id) continue;
        if (isStreamedSplat(dataset)) streaming = true;
        else if ('pageChunks' in dataset) reserve(layerId, { count: dataset.count, hasSh: !!dataset.c, chunks: dataset.chunks.length });
      }
      for (const [pendingSignal, reservation] of this.staticSplatReservations) {
        if (!pendingSignal.aborted && reservation.id !== id) reserve(reservation.id, reservation.plan);
      }
      const planningState = this.renderer?.staticSplatPlanningState;
      const options = {
        vramBudgetMb: this.settings.vramBudgetMb,
        ...planningState,
        allowSplitSh: this.options.limitsMode === 'adapter',
        existing: [...existing.values()], pending: [...pending.values()], streaming, maxPreviewSplats,
      };
      let plan = planStaticSplatFileLoad(header, options);
      if (job && mirrorAvailable !== false && plan.preview && planningState) {
        const others = [...options.existing, ...options.pending];
        const preflight = preflightPlyUpgrade(options.vramBudgetMb, planningState.limits,
          others.reduce((n, layer) => n + layer.count, 0), others.reduce((n, layer) => n + layer.chunks, 0),
          planningState.activeStreamingPages);
        if ('reason' in preflight) {
          plan.upgradeNotice = preflight.reason;
        } else {
          try {
            if (streaming && planningState.trackerBytes + preflight.bytes > options.vramBudgetMb * 1024 ** 2) {
              throw new SceneAssetError('too_large', 'The preview and optimized arena would exceed the VRAM budget.');
            }
            plan = planStaticSplatFileLoad(header, { ...options,
              trackerBytes: planningState.trackerBytes + (streaming ? 0 : preflight.bytes),
              maxPreviewSplats: Math.min(maxPreviewSplats ?? Infinity, PLY_UPGRADE_PREVIEW_SPLATS),
            });
            plan.plyUpgradeReady = true;
          } catch (error) {
            if (!(error instanceof SceneAssetError) || error.code !== 'too_large') throw error;
            plan.upgradeNotice = 'There is not enough VRAM to stage the full PLY upgrade alongside the preview.';
          }
        }
      }
      this.staticSplatReservations.set(signal, { id, plan });
      return plan;
    }, signal, undefined, 'url' in source ? job : undefined);
  }

  private async loadLayer(command: LayerLoadCommand) {
    const id = command.id!;
    const { source } = command;
    const replacement = command.type === 'replaceLayerSource';
    const version = this.viewer.layerVersions[id]!;
    const oldLayer = this.viewer.snapshot.layers.find((layer) => layer.id === id)!;
    const kind = source.type === 'synthetic'
      ? ({ point_octree: 'points', city_hlod: 'mesh', splats: 'splats' } as const)[source.preset]
      : oldLayer.kind;
    const controller = new AbortController();
    const { signal } = controller;
    if (replacement) this.replacementLoads.set(id, { command, controller, version });
    else this.additionalLoads.set(id, controller);
    const started = performance.now();
    const sourceName = source.type === 'file' ? source.name : source.type === 'url' ? source.url : source.preset;
    const name = replacement ? command.name ?? oldLayer.name : sourceName;
    let format: AssetFormat | undefined;
    try {
      let dataset: LayerData;
      if (source.type === 'synthetic') {
        if (!replacement && kind === 'splats') this.syntheticSplats.set(id, { count: this.settings.splatCount, degree: this.settings.splatShDegree });
        dataset = kind === 'points' ? createSyntheticPointOctree() : kind === 'mesh' ? createSyntheticCityHlod()
          : createSyntheticSplats(this.settings.splatCount, this.settings.splatShDegree);
      } else {
        const url = source.type === 'url' ? new URL(source.url, this.assetBaseUrl) : undefined;
        const path = url?.pathname ?? sourceName;
        const href = url?.protocol === 'opfs:' && source.type === 'url' ? source.url : url?.href;
        const file = source.type === 'file' ? source.file : undefined;
        format = source.formatHint ?? formatFromName(path);
        if (/\.json$/i.test(path) || format === 'streamed-sog' || format === '3dtiles' || (!format && url && kind === 'mesh')) {
          const manifest = await this.decoder.decode({
            type: 'manifest', source: file ? { blob: file } : { url: href! }, name,
          }, signal);
          format = manifest.format;
          dataset = manifest.format === 'streamed-sog'
            ? await createStreamedSplatSource(manifest.raw, manifest.base, name, signal) : manifest.dataset;
        } else if (format === 'copc') {
          dataset = await this.readCopc(file ? { kind: 'blob', blob: file } : { kind: 'url', url: url!.href }, signal);
        } else if (format === 'glb') {
          const response = url ? await fetchAsset(url.href, signal) : undefined;
          const base = response?.url || url?.href;
          dataset = await this.decodeGlb(name, file ?? await boundedResponse(response!, glbLimit, signal), signal, base);
        } else if (format === 'ply') {
          dataset = await this.decodeStaticPly(name, file ? { blob: file } : { url: url!.href }, signal, id, source.maxPreviewSplats, source.plyJobId);
        } else if (format === 'spz' || format === 'sog') {
          const payload = file ?? (format === 'sog' ? await boundedResponse(await fetchAsset(url!.href, signal), splatLimit, signal) : undefined);
          dataset = await this.decoder.decode({ type: 'splat', name, format, source: payload ? { blob: payload } : { url: url!.href } }, signal);
        } else {
          throw new SceneAssetError('unsupported_format', 'Unrecognized asset format.');
        }
      }
      if (this.disposed || signal.aborted) return;
      if (replacement) {
        this.replacements.set(id, { command, version, dataset, format, name, started });
        this.wakeReplacement();
        return;
      }
      this.setLayerData(id, dataset);
      const bounds = this.viewer.snapshot.layers.find((entry) => entry.id === id)?.bounds;
      if (command.focus && bounds) {
        this.animator.cancel();
        this.focusBounds(bounds, 350, id, performance.now());
      }
      this.events.assetLoad({ ok: true, name, layerId: id, legacy: false, bounds: bounds ?? undefined,
        parseMs: performance.now() - started, ...assetMetadata(dataset, format) });
      this.scheduler.invalidate('data', performance.now());
      this.schedule();
    } catch (error) {
      if (this.disposed || signal.aborted) return;
      if (replacement) {
        this.failReplacement(command, name, error, format);
        return;
      }
      const message = errorMessage(error);
      this.applyPatch({ layer: { id, status: 'error', error: message } });
      this.events.assetLoad({ ok: false, name, layerId: id, legacy: false, format,
        code: error instanceof SceneAssetError ? error.code : 'bad_header', message });
    } finally {
      this.staticSplatReservations.delete(signal);
      if (this.replacementLoads.get(id)?.controller === controller) this.replacementLoads.delete(id);
      if (this.additionalLoads.get(id) === controller) this.additionalLoads.delete(id);
    }
  }

  private failReplacement(command: ReplaceCommand, name: string, error: unknown, format?: AssetFormat): void {
    const message = errorMessage(error);
    this.events.assetLoad({ ok: false, name, layerId: command.id, legacy: false, format,
      code: error instanceof SceneAssetError ? error.code : 'bad_header', message });
    if (command.commandId !== undefined) {
      this.events.commandResult({ commandId: command.commandId, ok: false, code: 'unsupported', message });
    }
  }

  private discardReplacementStage(stage: ReplacementStage, error: unknown): void {
    if (this.replacementStage !== stage) return;
    const { command, name, format } = stage.asset;
    this.clearReplacementStage();
    this.replacements.delete(command.id);
    this.failReplacement(command, name, error, format);
    this.wakeReplacement();
  }

  private cancelReplacement(id: string, code: 'not_found' | 'busy'): void {
    const load = this.replacementLoads.get(id);
    load?.controller.abort();
    this.replacementLoads.delete(id);
    const command = this.replacements.get(id)?.command ?? load?.command;
    this.replacements.delete(id);
    if (this.replacementStage?.asset.command.id === id) this.clearReplacementStage();
    if (command?.commandId !== undefined) {
      this.events.commandResult({ commandId: command.commandId, ok: false, code,
        message: code === 'busy' ? 'The replacement was superseded.' : 'The layer was removed.' });
    }
  }

  private clearReplacementStage(): void {
    const stage = this.replacementStage;
    if (!stage) return;
    this.replacementStage = null;
    stage.controller.abort();
    stage.renderer.discardReplacement();
  }

  private replacementPatch(asset: Replacement): LayerLoadPatch {
    const { dataset, command, version } = asset;
    const previousDatum = this.viewer.snapshot.layers.find(({ id }) => id === command.id)?.verticalDatum;
    let verticalDatum = datasetDatum(dataset);
    if ('root' in dataset && dataset.copcHeader && (!verticalDatum || verticalDatum.datum === previousDatum?.datum)) {
      verticalDatum = previousDatum ?? verticalDatum;
    }
    return { id: command.id, version, status: 'ready', replacement: true,
      source: command.source.type, ...(command.name !== undefined && { name: command.name }),
      bounds: 'root' in dataset ? dataset.root.bounds : dataset.bounds,
      kind: 'root' in dataset ? 'points' : 'pageChunks' in dataset || isStreamedSplat(dataset) ? 'splats' : 'mesh',
      error: datasetWarning(dataset), verticalDatum };
  }

  private wakeReplacement(): void {
    this.scheduler.invalidate('data', performance.now());
    this.schedule();
  }

  setRenderVisible(visible: boolean): void {
    if (visible === this.renderVisible) return;
    this.renderVisible = visible;
    if (this.replacementStage) this.replacementStage.lastRenderedAt = null;
    if (visible && this.replacements.size) this.wakeReplacement();
  }

  private advanceReplacement(renderer: Renderer, width: number, height: number, now: number):
    { stage: ReplacementStage; patch: LayerLoadPatch } | undefined {
    const asset = this.replacements.values().next().value;
    if (!this.renderVisible || !asset) return;
    const { command, dataset } = asset;
    const patch = this.replacementPatch(asset);
    const viewer = mergeSnapshotPatch(this.viewer, { layer: patch });
    const state = viewer.snapshot.layers.find(({ id }) => id === command.id)!;
    const layer = this.layers.replacementLayer(viewer, command.id, dataset);
    const prior = this.layers.getDataset(command.id);
    const preview = prior && 'pageChunks' in prior && prior.preview && isStreamedSplat(dataset) ? prior : undefined;
    const previewLayers = preview && this.layers.withReplacement(viewer, command.id, dataset);
    const settings = this.settings;
    const stage = this.replacementStage;
    if (!stage || (preview && stage.sourceRevision !== this.layers.structureRevision) ||
        stage.settings.vramBudgetMb !== settings.vramBudgetMb ||
        stage.settings.splatShDegree !== settings.splatShDegree || stage.settings.scene !== settings.scene ||
        stage.settings.splatCount !== settings.splatCount) {
      const pending: ReplacementStage = { asset, renderer, controller: new AbortController(), settings,
        activeSeconds: stage?.activeSeconds ?? 0, lastRenderedAt: stage?.lastRenderedAt ?? null,
        preparing: true, combinedRevision: null, sourceRevision: this.layers.structureRevision,
        failed: false, truncated: false, warnings: new Set() };
      this.clearReplacementStage();
      this.replacementStage = pending;
      void renderer.prepareReplacement(layer, state, settings, pending.controller.signal, (error) => {
        pending.failed = true;
        queueMicrotask(() => this.discardReplacementStage(pending, error));
      }, (warning) => pending.warnings.add(warning), (value) => { pending.truncated = value; }, previewLayers?.splatLayers).then(() => {
        if (this.replacementStage !== pending) return;
        pending.preparing = false;
        this.wakeReplacement();
      }).catch((error: unknown) => this.discardReplacementStage(pending, error));
      return;
    }
    if (stage.preparing || stage.failed) return;
    const inView = state.visible && state.bounds && sphereInFrustum(boundingSphere(state.bounds), this.camera, width / height);
    if (stage.combinedRevision === null && inView) {
      const active = stage;
      try {
        if (!renderer.advanceReplacement(layer, state, this.camera, settings, width, height, now, (error) => {
          active.failed = true;
          queueMicrotask(() => this.discardReplacementStage(active, error));
        }, (warning) => active.warnings.add(warning), preview && previewLayers && {
          count: preview.count, states: previewLayers.states, deadlineReached: stage.activeSeconds >= replacementTimeoutSeconds,
        }) ||
            stage.failed) return;
      } catch (error) {
        this.discardReplacementStage(stage, error);
        return;
      }
    }
    if (state.kind === 'splats' || this.viewer.snapshot.layers.find(({ id }) => id === command.id)?.kind === 'splats') {
      const next = this.layers.withReplacement(viewer, command.id, dataset);
      if (renderer.needsCombinedReplacement(settings, next.splatLayers)) {
        const active = stage;
        if (stage.combinedRevision !== this.layers.structureRevision) {
          stage.combinedRevision = this.layers.structureRevision;
          stage.preparing = true;
          void renderer.prepareCombinedReplacement(settings, next.splatLayers, command.id, stage.controller.signal,
            (truncated) => { active.truncated = truncated; }).then(() => {
            if (this.replacementStage !== active) return;
            active.preparing = false;
            this.wakeReplacement();
          }).catch((error: unknown) => this.discardReplacementStage(active, error));
          return;
        }
        try {
          if (!renderer.combinedReplacementReady(this.camera, settings, width, height, now, next.states, inView ? layer : undefined)) return;
        } catch (error) {
          this.discardReplacementStage(stage, error);
          return;
        }
      }
    }
    if (stage.truncated) {
      patch.status = 'truncated';
      stage.warnings.add('The splat arena reached its capacity. This layer was truncated.');
    }
    patch.error = [patch.error, ...stage.warnings].filter(Boolean).join(' ') || undefined;
    return { stage, patch };
  }

  private tickReplacement(renderer: Renderer, width: number, height: number, frameAt: number, renderedAt: number) {
    if (!this.renderVisible) return;
    const previous = this.replacementStage;
    if (previous && previous.lastRenderedAt !== null) {
      previous.activeSeconds += Math.min(0.25, Math.max(0, (renderedAt - previous.lastRenderedAt) / 1000));
    }
    // Give the stage a chance to draw at the deadline before timing it out.
    const cutover = this.advanceReplacement(renderer, width, height, frameAt);
    if (cutover) return cutover;
    const stage = this.replacementStage;
    if (!stage) return;
    stage.lastRenderedAt = renderedAt;
    if (stage.activeSeconds >= replacementTimeoutSeconds) {
      this.discardReplacementStage(stage, new Error('The replacement did not become drawable in time.'));
    } else {
      this.wakeReplacement();
    }
  }

  private commitReplacement(stage: ReplacementStage, patch: LayerLoadPatch, layers: LayerManager): void {
    const { command, dataset, name, format, started } = stage.asset;
    this.additionalLoads.get(command.id)?.abort();
    this.additionalLoads.delete(command.id);
    this.syntheticSplats.delete(command.id);
    if (command.source.type === 'synthetic' && 'pageChunks' in dataset) {
      this.syntheticSplats.set(command.id, { count: dataset.count, degree: this.settings.splatShDegree });
    }
    this.layers = layers;
    this.replacements.delete(command.id);
    this.clearReplacementStage();
    this.applyPatch({ layer: patch });
    const bounds = this.viewer.snapshot.layers.find((layer) => layer.id === command.id)?.bounds;
    this.events.assetLoad({ ok: true, name, layerId: command.id, legacy: false, bounds: bounds ?? undefined,
      parseMs: performance.now() - started, ...assetMetadata(dataset, format), warning: patch.error });
    if (command.commandId !== undefined) this.events.commandResult({ commandId: command.commandId, ok: true });
    this.wakeReplacement();
  }

  private async readCopc(source: CopcSource, signal: AbortSignal) {
    const point = await this.decoder.decode({ type: 'copc', source, custom: !!this.laz }, signal);
    if (this.laz) await resolveCopcColorShift(point, this.laz, signal);
    return point;
  }

  private async decodeGlb(name: string, file: Blob, signal: AbortSignal, url?: string): Promise<MeshNode> {
    const tileUri = url ?? 'file:' + name;
    const mesh = await this.decoder.decode({ type: 'mesh', chunk: { kind: 'file', tileUri, file, url },
      bounds: { min: [0, 0, 0], max: [0, 0, 0] } }, signal);
    return { id: tileUri, bounds: mesh.bounds, sphere: boundingSphere(mesh.bounds), lodLevel: 0, error: 0,
      content: { kind: 'decoded', mesh, tileUri }, children: [] };
  }

  private get loaded(): SplatDataset | null {
    const source = this.layers.getDataset(this.viewer.legacy.splats ?? '');
    return source && 'pageChunks' in source ? source : null;
  }

  private legacyAssets(): SceneAssets {
    const point = this.layers.getDataset(this.viewer.legacy.points ?? '');
    const mesh = this.layers.getDataset(this.viewer.legacy.mesh ?? '');
    return { point: point && 'root' in point ? point : null, mesh: mesh && 'children' in mesh ? mesh : null };
  }

  private resetCamera(settings: ViewerSettings): void {
    this.animator.cancel();
    this.clearMove();
    resetSyntheticCamera(this.camera, settings);
    if (this.loaded && isSplatScene(settings.scene)) {
      this.camera.focusAabb(this.loaded.bounds.min, this.loaded.bounds.max, this.width / this.height);
    }
    const { mesh, point } = this.legacyAssets();
    const bounds = mesh?.bounds ?? point?.root.bounds;
    if (bounds) this.camera.focusAabb(bounds.min, bounds.max, this.width / this.height);
  }

  private async loadSceneAsset(command: Extract<ViewerCommand, { type: 'loadGlbFile' | 'loadCopcUrl' | 'loadTilesetUrl' }>): Promise<void> {
    const kind = command.type === 'loadCopcUrl' ? 'point' : 'mesh';
    this.sceneLoads.get(kind)?.abort();
    const controller = new AbortController();
    this.sceneLoads.set(kind, controller);
    const { signal } = controller;
    const name = command.type === 'loadGlbFile' ? command.name : command.url;
    const format = command.type === 'loadCopcUrl' ? 'copc' : command.type === 'loadGlbFile' ? 'glb' : '3dtiles';
    const startedAt = performance.now();
    try {
      let next: Partial<SceneAssets>;
      if (command.type === 'loadGlbFile') {
        next = { mesh: await this.decodeGlb(command.name, command.file, signal) };
      } else {
        let url: string;
        try { url = new URL(command.url, this.assetBaseUrl).href; } catch {
          throw new SceneAssetError('network', 'Invalid asset URL.');
        }
        if (command.type === 'loadCopcUrl') {
          next = { point: await this.readCopc({ kind: 'url', url }, signal) };
        } else {
          next = { mesh: await this.decoder.decode({ type: 'tileset', url }, signal) };
        }
      }
      if (this.disposed || signal.aborted) return;
      const dataset = next.mesh ?? next.point;
      const id = this.viewer.legacy[kind === 'mesh' ? 'mesh' : 'points'];
      if (id && dataset) this.setLayerData(id, dataset);
      const bounds = next.mesh?.bounds ?? next.point?.root.bounds;
      if (bounds) {
        this.animator.cancel();
        this.camera.focusAabb(bounds.min, bounds.max, this.width / this.height);
      }
      this.publishCamera();
      this.sortRevision++;
      this.scheduler.invalidate('data', performance.now());
      this.schedule();
      this.events.assetLoad({ ok: true, name, layerId: id, legacy: true, bounds, parseMs: performance.now() - startedAt,
        ...assetMetadata(dataset ?? undefined, format) });
    } catch (error) {
      if (!this.disposed && !signal.aborted) {
        const id = this.viewer.legacy[kind === 'mesh' ? 'mesh' : 'points'];
        if (id) this.applyPatch({ layer: { id, status: 'error', error: errorMessage(error) } });
        this.events.assetLoad({ ok: false, name, layerId: id, legacy: true, format,
          code: error instanceof SceneAssetError ? error.code : 'bad_header', message: errorMessage(error) });
      }
    } finally {
      if (this.sceneLoads.get(kind) === controller) this.sceneLoads.delete(kind);
    }
  }

  private async loadAsset(name: string, file: Blob, maxPreviewSplats?: number, plyJobId?: string): Promise<void> {
    const revision = ++this.loadRevision;
    this.splatLoad?.abort();
    const controller = new AbortController();
    this.splatLoad = controller;
    const startedAt = performance.now();
    const format = formatFromName(name);
    try {
      if (format !== 'ply' && format !== 'spz' && format !== 'sog') {
        throw new SceneAssetError('unsupported_format', 'Only .ply, .spz and .sog splat files are supported.');
      }
      const data = format === 'ply'
        ? await this.decodeStaticPly(name, { blob: file }, controller.signal, this.viewer.legacy.splats, maxPreviewSplats, plyJobId)
        : await this.decoder.decode({ type: 'splat', name, format, source: { blob: file } }, controller.signal);
      if (this.disposed || revision !== this.loadRevision) return;
      const id = this.viewer.legacy.splats;
      if (id) this.setLayerData(id, data);
      this.sortRevision++;
      if (isSplatScene(this.settings.scene)) this.resetCamera(this.settings);
      this.publishCamera();
      this.scheduler.invalidate('data', performance.now());
      this.schedule();
      const shDegree = data.c ? 3 : 0;
      const requested = data.c ? this.settings.splatShDegree : 0;
      const limits = this.renderer?.device.limits;
      const actual = limits && format !== 'ply' ? actualShDegree(requested, data.pageChunks.length, limits) : requested;
      const downgrade = requested > actual ? 'The device arena limit reduced SH3 to SH0.' : undefined;
      this.events.assetLoad({
        ...assetMetadata(data, format),
        ok: true, name, layerId: id, legacy: true, splatCount: data.count, shDegree, actualShDegree: actual,
        parseMs: performance.now() - startedAt, bounds: data.bounds,
        warning: [data.warning, downgrade].filter(Boolean).join(' ') || undefined,
      });
    } catch (error) {
      if (this.disposed || revision !== this.loadRevision) return;
      const id = this.viewer.legacy.splats;
      if (id) this.applyPatch({ layer: { id, status: 'error', error: errorMessage(error) } });
      this.events.assetLoad({
        ok: false, name, layerId: id, legacy: true, format,
        code: error instanceof SceneAssetError ? error.code : 'bad_header', message: errorMessage(error),
      });
    } finally {
      this.staticSplatReservations.delete(controller.signal);
      if (this.splatLoad === controller) this.splatLoad = undefined;
    }
  }

  reportCommandError(error: unknown): void {
    this.lastError = errorMessage(error);
    this.publish();
  }

  dispose(): void {
    this.disposed = true;
    this.clearMove();
    this.picks.failAll('disposed');
    this.animator.cancel();
    for (const controller of this.additionalLoads.values()) controller.abort();
    this.additionalLoads.clear();
    for (const { controller } of this.replacementLoads.values()) controller.abort();
    this.replacementLoads.clear();
    this.replacements.clear();
    this.clearReplacementStage();
    this.splatLoad?.abort();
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
    this.decoder.ktx2Target = report.compressedTextureFormat ?? null;
    report.decoders = { ...this.decoder.capabilities };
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
        error: (content, error, owner) => {
          if (this.disposed) return;
          const name = typeof content === 'string' ? content : content.kind === 'copc' ? (content.source.kind === 'url' ? content.source.url : 'Local COPC') :
            'tileUri' in content ? content.tileUri : 'Synthetic point octree';
          this.events.assetLoad({ ok: false, name, layerId: owner?.id, legacy: owner?.legacy, code: error instanceof SceneAssetError ? error.code : 'bad_header', message: errorMessage(error) });
        },
        warning: (content, warning, owner) => {
          if (this.disposed) return;
          this.events.assetLoad({ ok: true, name: content.tileUri, layerId: owner?.id, legacy: owner?.legacy, warning });
        },
      }, this.arenaReallocationCount, this.overlays);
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
      void device.lost.then((info) => {
        if (this.renderer?.device === device) return this.recover(this.renderer, info);
      });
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
    this.clearReplacementStage();
    this.picks.failAll('device_lost');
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
    if ((this.animator.active || this.move.active) && now >= this.blockedUntil) {
      this.requestFrame();
      return;
    }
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
    this.tickMove(now);
    if (this.animator.tick(now)) {
      this.publishCamera();
      this.scheduler.invalidate('camera', now);
    }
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
      const manager = benchmark ? this.benchmarkLayers : this.layers;
      const structure = (manager ?? this.layers).structureRevision;
      const loaded = manager ? manager.splatLayers : this.loaded;
      const assets = manager ? { point: null, mesh: null, layers: manager.streamLayers, states: manager.states } : this.legacyAssets();
      if (!renderer.isPrepared(width, height, settings, loaded, assets)) {
        if (await renderer.prepare(width, height, settings, canvas, loaded, this.diagnostics, assets, benchmark ? undefined : (id, truncated) => this.setTruncated(id, truncated))) this.rtAllocationCount++;
      }
      if (this.disposed || renderer !== this.renderer || benchmark !== this.benchmark) return;
      if ((!benchmark && settings !== this.settings) || structure !== (manager ?? this.layers).structureRevision) return;
      const frameAt = performance.now();
      if (benchmark && !benchmark.beforeFrame(frameAt)) {
        this.benchmark = null;
        this.benchmarkLayers = null;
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
      const revision = this.sortRevision;
      const cutover = benchmark ? undefined : this.tickReplacement(renderer, width, height, frameAt, now);
      const emitProjections = (packet: Parameters<HostEvents['overlayProjections']>[0]) => this.events.overlayProjections(packet);
      if (cutover) {
        const { stage, patch } = cutover;
        const next = mergeSnapshotPatch(this.viewer, { layer: patch });
        const layers = this.layers.withReplacement(next, stage.asset.command.id, stage.asset.dataset);
        const nextAssets = { point: null, mesh: null, layers: layers.streamLayers, states: layers.states };
        try {
          this.frame = renderer.renderReplacement(settings, layers.splatLayers, nextAssets, () =>
            renderer.render(this.camera, settings, activeScale, frameAt, state, false, true,
              nextAssets, this.featureHighlight, layers.splatLayers, layers.states, next.snapshot, this.picks,
              this.frameNumber + 1, dpr, emitProjections));
        } catch (error) {
          this.discardReplacementStage(stage, error);
          throw error;
        }
        this.commitReplacement(stage, patch, layers);
      } else {
        this.frame = renderer.render(
          benchmark?.camera ?? this.camera, settings, activeScale, frameAt, state,
          benchmark?.config.simulateInteraction === true, revision !== this.sortedRevision, assets, this.featureHighlight,
          loaded, manager?.states, this.viewer.snapshot, this.picks, this.frameNumber + 1, dpr, emitProjections,
        );
      }
      this.sortedRevision = revision;
      const submittedAt = performance.now();
      this.settleCamera(state, submittedAt);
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
        renderer.abortPicks(this.picks);
        this.lastError = errorMessage(error);
        this.blockedUntil = performance.now() + 500;
        this.publish();
      }
    } finally {
      if (state === 'settling') {
        this.scheduler.endFrame();
        if (this.reportedState === 'settling' && this.scheduler.state === 'idle') this.publish();
      }
      this.busy = false;
      this.schedule();
    }
  }

  private setTruncated(id: string, truncated: boolean) {
    const layer = this.viewer.snapshot.layers.find((entry) => entry.id === id);
    if (!layer || (layer.status === 'truncated') === truncated) return;
    if (!truncated) {
      this.applyPatch({ layer: { id, status: 'ready', error: undefined } });
      return;
    }
    const warning = 'The splat arena reached its capacity. This layer was truncated.';
    this.applyPatch({ layer: { id, status: 'truncated', error: warning } });
    this.events.assetLoad({ ok: true, name: layer.name, layerId: id, legacy: this.viewer.legacy[layer.kind] === id, warning });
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
    const vram = this.renderer?.tracker.snapshot() ?? { totalBytes: 0, byCategory: {} };
    const perf = performance as Performance & { memory?: { usedJSHeapSize?: number } };
    this.events.telemetry({
      timestamp: now,
      budget: frame?.budget ? { ...frame.budget, physicalBytes: vram.totalBytes } : null,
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
      vram,
      jsHeapBytes: perf.memory?.usedJSHeapSize ?? null,
      uncapturedErrorCount: this.errorCount,
      lastError: this.lastError,
      shaderDiagnostics: this.diagnostics,
      deviceLostCount: this.lostCount,
      recoveredCount: this.recoveredCount,
    });
  }
}
