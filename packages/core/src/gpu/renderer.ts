import type { FrameTelemetry, LayerState, PassTimingMs, SchedulerState, ViewerSettings, ViewerSnapshot } from '../api/types';
import type { Camera64 } from '../camera/camera64';
import { createReversedZPerspective } from '../camera/projection';
import { DepthContractConstants as depth } from '../contracts/coordinates';
import { TimestampRing } from '../metrics/timestampRing';
import { FrameContext, passBit, passNames } from './frameContext';
import { SplatPipeline } from '../splat/splatPipeline';
import { createSortWorker } from '../splat/sortWorkerClient';
import { fixedSplatCount, streamingSplatAllocationBytes, streamingSplatPageCapacity, SUB_PAGE_ELEMENTS } from '../splat/subPageAllocator';
import { plyUpgradeQualityReady, staticShareSplats } from '../splat/plyUpgradePlan';
import { PAGE_ELEMENTS } from './arenaAllocator';
import { isSplatScene, type SplatDataset } from '../splat/syntheticSplats';
import {
  ChunkCount, InstanceBytes, JitterGridQuadCount, OcclusionBoxes, SceneIds, writeBoxInstances, writePointInstances, writeSceneChunks,
} from '../scene/syntheticScenes';
import { OVERLAY_CAPACITY, OVERLAY_STRIDE, OverlayFrame } from '../annotations/overlayMath';
import { Picker, type PickQueue } from '../picking/picker';
import { pickBindGroupLayout } from '../picking/pickLayout';
import { isStreamedSplatLayer, type SplatRenderLayer, type StreamLayer } from '../scene/layerManager';
import { GpuResourceTracker } from './resourceTracker';
import { StreamingScene, usesStreaming, type SceneAssets, type StreamServices } from '../scene/streamingScene';
import { planVramAllocation, UPLOAD_BYTES_PER_FRAME, vramBudgetUsage, type VramPlan } from '../budget/globalBudgetManager';
import { SceneAssetError } from '../scene/assetError';
import sceneWgsl from './shaders/scene.wgsl?raw';
import edlWgsl from './shaders/edl.wgsl?raw';
import upscaleWgsl from './shaders/upscale.wgsl?raw';
import overlayWgsl from './shaders/overlay.wgsl?raw';
import legacyPickShader from '../picking/legacyPick.wgsl?raw';

export interface GpuCanvasSurface {
  width: number;
  height: number;
  getContext(contextId: 'webgpu'): GPUCanvasContext | null;
}

const colorFormat = 'rgba8unorm';
const uniformSize = 192;
const depthSize = 4;
const colorSize = 4;
const targetBytesPerPixel = colorSize * 2 + depthSize;
const noSceneAssets: SceneAssets = { point: null, mesh: null };

function replacementSplatCapacity(layers: readonly SplatRenderLayer[], budget: number | null, streaming: boolean): number | undefined {
  if (budget === null) return;
  let staticCount = 0, streamedPages = 0;
  for (const layer of layers) {
    if (!isStreamedSplatLayer(layer)) { staticCount += layer.dataset.count; continue; }
    const nodes = [...layer.dataset.roots];
    for (const node of nodes) {
      streamedPages += node.pages;
      for (const child of node.children) nodes.push(child);
    }
  }
  const maximum = fixedSplatCount(budget);
  if (!streaming) return Math.min(maximum, staticCount);
  const pages = Math.ceil(staticCount / PAGE_ELEMENTS);
  const count = Math.max(Math.ceil(pages * 4 / 3) * PAGE_ELEMENTS,
    pages * PAGE_ELEMENTS + Math.ceil(streamedPages * 8 / 7 + 1) * SUB_PAGE_ELEMENTS);
  return Math.min(maximum, count);
}

interface Pipeline {
  pipeline: GPURenderPipeline;
  group: GPUBindGroup;
}

interface InstanceScene extends Pipeline {
  buffer: GPUBuffer;
  capacity: number;
}

interface Targets {
  width: number;
  height: number;
  colors: readonly [GPUTexture, GPUTexture];
  depth: GPUTexture;
  colorViews: readonly [GPUTextureView, GPUTextureView];
  depthView: GPUTextureView;
  edl: Pipeline;
  upscale: readonly [Pipeline, Pipeline];
  overlay: Pipeline;
  decorations: Pipeline;
}

export interface RenderedFrame {
  resolution: Omit<FrameTelemetry['resolution'], 'rtAllocationCount'>;
  counts: FrameTelemetry['counts'];
  budget: FrameTelemetry['budget'];
  passMask: number;
  splatScene: boolean;
  splatOrderUpdated: boolean;
  timing: Promise<{ passes: PassTimingMs[]; submitLatencyMs: number | null }> | null;
}

export const emptyPasses = (): PassTimingMs[] => passNames.map((name) => ({ name, gpuMs: null }));

interface StagedSplat {
  pipeline?: SplatPipeline;
  tracker: GpuResourceTracker;
  sort: ReturnType<typeof createSortWorker>;
}

async function compile(device: GPUDevice, label: string, code: string, diagnostics: string[]): Promise<GPUShaderModule> {
  const module = device.createShaderModule({ label, code });
  const { messages } = await module.getCompilationInfo();
  for (const message of messages) {
    diagnostics.push(`${label}:${message.lineNum}:${message.linePos} [${message.type}] ${message.message}`);
  }
  return module;
}

export class Renderer {
  readonly tracker: GpuResourceTracker;
  private context: GPUCanvasContext | null = null;
  private targets: Targets | null = null;
  private disposed = false;
  private overlaysUploaded = false;
  private picker!: Picker;
  private legacyPickPipelines!: Readonly<Record<'boxes' | 'points' | 'demo', GPURenderPipeline>>;
  private drawData = new WeakMap<Pipeline, GPUBuffer>();
  private decorationPipeline!: GPURenderPipeline;
  private decorations!: GPUBuffer;
  private targetsGeneration = 0;
  private readonly frameData = new ArrayBuffer(uniformSize);
  private readonly frameFloats = new Float32Array(this.frameData);
  private readonly frameFlags = new Uint32Array(this.frameData);
  private readonly tableData = new Float32Array(ChunkCount * depth.chunkMatrixBytes / Float32Array.BYTES_PER_ELEMENT);
  private frameUniform!: GPUBuffer;
  private chunkTable!: GPUBuffer;
  private sampler!: GPUSampler;
  private boxPipeline!: GPURenderPipeline;
  private pointPipeline!: GPURenderPipeline;
  private demo!: Pipeline;
  private edlPipeline!: GPURenderPipeline;
  private upscalePipeline!: GPURenderPipeline;
  private overlayPipeline!: GPURenderPipeline;
  private boxes: InstanceScene | null = null;
  private points: InstanceScene | null = null;
  private timestamps: TimestampRing | null = null;
  private latencyInFlight = false;
  private splats: SplatPipeline | null = null;
  private occluders: Pipeline | null = null;
  private streaming: StreamingScene | null = null;
  private stagedSplat: StagedSplat | null = null;
  private combinedSplat: StagedSplat | null = null;
  private ownedSplat: StagedSplat | null = null;
  private stagingOnlyStreaming: StreamingScene | null = null;
  private readonly pendingStreaming = new Map<string, { active: boolean; ready: Promise<StreamingScene> }>();
  private stageStreamingBudget: string | null = null;
  private geometryActive = false;
  private vramPlan: { key: string; value: VramPlan } | null = null;
  private activeVramPlan: { budgetMb: number; value: VramPlan } | null = null;
  private stagingUploadBytes = 0;

  constructor(
    readonly device: GPUDevice,
    private readonly format: GPUTextureFormat,
    private readonly sortPort: MessagePort | null,
    private readonly shareSortBuffers: boolean,
    private readonly onCpuSortReady: () => void,
    private readonly streamServices?: StreamServices,
    public arenaReallocationCount = 0,
    private readonly overlays = new OverlayFrame(),
  ) {
    this.tracker = new GpuResourceTracker(device);
  }

  private async initializePicking(diagnostics: string[]) {
    const device = this.device;
    // Reuse the Phase 0 vertex calculations without changing the ordinary shader.
    const functions = sceneWgsl.replace(/@vertex\s+fn (vsBoxes|vsPoints|vsDemo)/g, 'fn $1')
      .replace(/@builtin\((?:vertex_index|instance_index)\) /g, '');
    const module = await compile(device, 'Legacy pick IDs', functions + legacyPickShader, diagnostics);
    const baseEntries: GPUBindGroupLayoutEntry[] = [0, 1, 2].map((binding) => ({
      binding, visibility: GPUShaderStage.VERTEX,
      buffer: { type: binding === 0 ? 'uniform' : 'read-only-storage' },
    }));
    const build = (entryPoint: string, instanced: boolean, cullMode: GPUCullMode = 'none') => {
      const base = device.createBindGroupLayout({ entries: instanced ? baseEntries : baseEntries.slice(0, 2) });
      return device.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [base, pickBindGroupLayout(device)] }),
        vertex: { module, entryPoint }, fragment: { module, entryPoint: 'fsPick', targets: [{ format: 'rg32uint' }] },
        primitive: { cullMode },
        depthStencil: { format: depth.format, depthWriteEnabled: true, depthCompare: depth.compare },
      });
    };
    const [picker, boxes, points, demo] = await Promise.all([
      Picker.create(device, this.tracker, diagnostics), build('pickBoxes', true, 'back'),
      build('pickPoints', true), build('pickDemo', false),
    ]);
    this.legacyPickPipelines = { boxes, points, demo };
    this.picker = picker;
  }

  async initialize(diagnostics: string[]): Promise<void> {
    const device = this.device;
    const [scene, edl, upscale, overlay] = await Promise.all([
      compile(device, 'scene.wgsl', sceneWgsl, diagnostics),
      compile(device, 'edl.wgsl', edlWgsl, diagnostics),
      compile(device, 'upscale.wgsl', upscaleWgsl, diagnostics),
      compile(device, 'overlay.wgsl', overlayWgsl, diagnostics),
    ]);
    const errors = diagnostics.filter((message) => message.includes('[error]'));
    if (errors.length > 0) throw new Error(errors.join('\n'));
    const scenePipeline = (entryPoint: string, cullMode: GPUCullMode = 'none') => device.createRenderPipelineAsync({
      label: entryPoint,
      layout: 'auto',
      vertex: { module: scene, entryPoint },
      fragment: { module: scene, entryPoint: 'fsScene', targets: [{ format: colorFormat }] },
      primitive: { topology: 'triangle-list', cullMode },
      depthStencil: { format: depth.format, depthWriteEnabled: true, depthCompare: depth.compare },
      multisample: { count: depth.sampleCount },
    });
    const [boxes, points, demo, edlPass, upscalePass, overlayPass, decorations] = await Promise.all([
      scenePipeline('vsBoxes', 'back'),
      scenePipeline('vsPoints'),
      scenePipeline('vsDemo'),
      device.createRenderPipelineAsync({
        label: 'Eye-dome lighting', layout: 'auto',
        vertex: { module: edl, entryPoint: 'vsFullscreen' },
        fragment: { module: edl, entryPoint: 'fsEdl', targets: [{ format: colorFormat }] },
      }),
      device.createRenderPipelineAsync({
        label: 'Upscale', layout: 'auto',
        vertex: { module: upscale, entryPoint: 'vsFullscreen' },
        fragment: { module: upscale, entryPoint: 'fsUpscale', targets: [{ format: this.format }] },
      }),
      device.createRenderPipelineAsync({
        label: 'Overlay', layout: 'auto',
        vertex: { module: overlay, entryPoint: 'vsOverlay' },
        fragment: { module: overlay, entryPoint: 'fsOverlay', targets: [{ format: this.format }] },
        primitive: { topology: 'line-list' },
      }),
      device.createRenderPipelineAsync({
        label: 'Annotation pins and measurements', layout: 'auto',
        vertex: { module: overlay, entryPoint: 'vsDecoration' },
        fragment: { module: overlay, entryPoint: 'fsDecoration', targets: [{ format: this.format, blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        } }] },
        primitive: { topology: 'triangle-strip' },
      }),
      this.initializePicking(diagnostics),
    ]);
    this.boxPipeline = boxes;
    this.pointPipeline = points;
    this.edlPipeline = edlPass;
    this.upscalePipeline = upscalePass;
    this.overlayPipeline = overlayPass;
    this.decorationPipeline = decorations;
    this.decorations = await this.tracker.createBuffer({ label: 'Overlay instances', size: OVERLAY_CAPACITY * OVERLAY_STRIDE * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }, 'overlay');
    this.frameUniform = await this.tracker.createBuffer({
      label: 'Frame uniform', size: uniformSize, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    }, 'uniform');
    this.chunkTable = await this.tracker.createBuffer({
      label: 'ChunkTable', size: this.tableData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    }, 'chunk-table');
    this.demo = { pipeline: demo, group: this.sceneGroup(demo) };
    this.sampler = device.createSampler({ label: 'Upscale bilinear', minFilter: 'linear', magFilter: 'linear' });
    if (device.features.has('timestamp-query')) this.timestamps = await TimestampRing.create(device, this.tracker);
  }

  attach(canvas: GpuCanvasSurface | null): void {
    const context = canvas ? canvas.getContext('webgpu') : null;
    if (canvas && !context) throw new Error('The canvas does not provide a WebGPU context.');
    if (this.context !== context) this.context?.unconfigure();
    context?.configure({ device: this.device, format: this.format, alphaMode: 'opaque' });
    this.context = context;
  }

  async prepareReplacement(layer: SplatRenderLayer | StreamLayer, state: LayerState, settings: ViewerSettings, signal: AbortSignal,
    error: (error: unknown) => void, warning: (message: string) => void, truncated: (value: boolean) => void,
    previewLayers?: readonly SplatRenderLayer[]): Promise<void> {
    if ('root' in layer.dataset || 'children' in layer.dataset) {
      const featureBytes = this.geometryActive && this.splats?.streamingMode ? this.streaming?.featureBudgetBytes : undefined;
      const budget = featureBytes === undefined ? settings.vramBudgetMb : this.streaming!.budgetMb;
      const key = this.streamingKey(budget, featureBytes);
      this.stageStreamingBudget = key;
      const streaming = await this.prepareStreaming(budget, false, featureBytes);
      if (signal.aborted) {
        if (this.stageStreamingBudget !== key && this.streaming !== streaming) streaming.dispose();
        return;
      }
      if (this.streaming !== streaming) this.stagingOnlyStreaming = streaming;
      streaming.prepareStage(layer as StreamLayer, state, error, warning);
      return;
    }
    const source = previewLayers ?? [layer as SplatRenderLayer];
    const budget = this.splatPipelineBudget(settings, source);
    const streaming = this.usesStreamedSplats(source);
    const plannedPages = this.replacementPlan(settings, source)?.splatPages;
    let residentLimit = replacementSplatCapacity(source, budget, streaming);
    if (previewLayers) {
      const liveBytes = this.tracker.bytes;
      const available = vramBudgetUsage(liveBytes, settings.vramBudgetMb).vramBudgetBytes - liveBytes;
      let chunks = 0, staticCount = 0;
      for (const entry of source) if (!isStreamedSplatLayer(entry)) {
        chunks += entry.dataset.chunks.length;
        staticCount += entry.dataset.count;
      }
      let pages = Math.min(plannedPages ?? Infinity, streamingSplatPageCapacity(residentLimit!, this.device.limits));
      while (pages > 0 && streamingSplatAllocationBytes(pages, chunks) > available) pages--;
      if (pages < 1 || staticCount > staticShareSplats(pages)) {
        throw new SceneAssetError('too_large', 'The full PLY upgrade cannot coexist with the current preview and other layers within the VRAM budget.');
      }
      residentLimit = Math.min(residentLimit!, pages * PAGE_ELEMENTS);
    }
    const tracker = this.tracker.fork();
    const sort = this.sortPort && !streaming ? createSortWorker() : null;
    const staged: StagedSplat = { tracker, sort };
    this.stagedSplat = staged;
    const pipeline = await SplatPipeline.create(this.device, tracker, colorFormat, depth.format, [],
      sort?.port ?? null, this.shareSortBuffers, this.onCpuSortReady, budget, streaming, this.streamServices?.decoder,
      (owner, cause) => {
        if (this.stagedSplat === staged) error(cause);
        else this.streamServices?.error(owner.dataset.name, cause, owner);
      }, undefined, residentLimit, plannedPages);
    if (signal.aborted) {
      pipeline.dispose();
      return;
    }
    staged.pipeline = pipeline;
    const donors = previewLayers && this.splats ? [this.splats] : undefined;
    await pipeline.prepareStatic(settings, source, (id, value) => { if (id === layer.id) truncated(value); },
      donors, previewLayers ? layer.id : undefined);
    if (previewLayers) pipeline.stageReplacementQuality(layer.id);
  }

  advanceReplacement(layer: SplatRenderLayer | StreamLayer, state: LayerState, camera: Camera64,
    settings: ViewerSettings, width: number, height: number, now: number,
    error: (error: unknown) => void, warning: (message: string) => void,
    preview?: { count: number; states: ReadonlyMap<number, LayerState>; deadlineReached: boolean }): boolean {
    if (state.kind !== 'splats') {
      const streaming = this.stagingOnlyStreaming ?? this.streaming!;
      streaming.prepareStage(layer as StreamLayer, state, error, warning);
      this.stagingUploadBytes = streaming.advanceStage(camera, settings, width, height, now, UPLOAD_BYTES_PER_FRAME / 4);
      return streaming.stageDrawable;
    }
    const pipeline = this.stagedSplat?.pipeline;
    if (!pipeline) return false;
    const states = preview?.states ?? new Map([[layer.layerSlot, state]]);
    this.stagingUploadBytes = pipeline.uploadStreamingPages(camera, width, height, UPLOAD_BYTES_PER_FRAME / 4, states);
    this.warmSplats(pipeline, camera, settings, width, height, now, states);
    if (!pipeline.hasLayerContent(layer.id, layer.layerSlot, { camera, aspect: width / height })) return false;
    const quality = preview && pipeline.replacementQuality(layer.id);
    if (quality && !preview.deadlineReached && !plyUpgradeQualityReady(preview.count, quality)) return false;
    if (quality) pipeline.retainReplacementQuality(camera);
    return true;
  }

  private warmSplats(pipeline: SplatPipeline, camera: Camera64, settings: ViewerSettings,
    width: number, height: number, now: number, states: ReadonlyMap<number, LayerState>): void {
    const targets = this.targets!;
    const encoder = this.device.createCommandEncoder({ label: 'Stage replacement splats' });
    const frame = new FrameContext(now, 'idle', false, false, null, targets.colorViews);
    pipeline.encode(encoder, camera, settings, frame, targets.depthView, width, height, states, width / height, true);
    this.device.queue.submit([encoder.finish()]);
    pipeline.afterSubmit();
  }

  needsCombinedReplacement(settings: ViewerSettings, loaded: readonly SplatRenderLayer[]): boolean {
    const staged = this.stagedSplat?.pipeline;
    return loaded.length > 0 && !this.splats?.isPrepared(settings, loaded) &&
      !staged?.isPrepared(settings, loaded) && !(staged && this.splats?.streamedReplacement(loaded, staged));
  }

  async prepareCombinedReplacement(settings: ViewerSettings, loaded: readonly SplatRenderLayer[], replacementId: string,
    signal: AbortSignal, setTruncated: (value: boolean) => void): Promise<void> {
    // A format or layout change can require a different shared sort arena. Copy the
    // current resident pages and the staged target directly on the GPU at cutover.
    this.disposeStagedSplat(this.combinedSplat);
    const streaming = this.usesStreamedSplats(loaded);
    const tracker = this.tracker.fork();
    const sort = this.sortPort && !streaming ? createSortWorker() : null;
    const combined: StagedSplat = { tracker, sort };
    this.combinedSplat = combined;
    const donors = [this.stagedSplat?.pipeline, this.splats].filter((pipeline): pipeline is SplatPipeline => !!pipeline);
    const budget = this.splatPipelineBudget(settings, loaded);
    const plannedPages = this.replacementPlan(settings, loaded)?.splatPages;
    const pipeline = await SplatPipeline.create(this.device, tracker, colorFormat, depth.format, [],
      sort?.port ?? null, this.shareSortBuffers, this.onCpuSortReady, budget, streaming,
      this.streamServices?.decoder, (owner, error) => this.streamServices?.error(owner.dataset.name, error, owner),
      undefined, replacementSplatCapacity(loaded, budget, streaming), plannedPages);
    if (signal.aborted) {
      pipeline.dispose();
      return;
    }
    combined.pipeline = pipeline;
    await pipeline.prepareStatic(settings, loaded, (id, truncated) => {
      if (id === replacementId) setTruncated(truncated);
    }, donors, replacementId);
  }

  combinedReplacementReady(camera: Camera64, settings: ViewerSettings, width: number, height: number,
    now: number, states: ReadonlyMap<number, LayerState>, target?: SplatRenderLayer | StreamLayer): boolean {
    const pipeline = this.combinedSplat?.pipeline;
    if (!pipeline) return false;
    this.warmSplats(pipeline, camera, settings, width, height, now, states);
    if (pipeline.hasSortOrder && target && 'pageChunks' in target.dataset && !pipeline.hasLayerContent(target.id, target.layerSlot)) {
      throw new Error('The replacement has no drawable splats in the shared arena.');
    }
    return pipeline.hasSortOrder;
  }

  renderReplacement(settings: ViewerSettings, loaded: readonly SplatRenderLayer[], assets: SceneAssets,
    draw: () => RenderedFrame): RenderedFrame {
    const nextSplats = this.combinedSplat?.pipeline?.isPrepared(settings, loaded) ? this.combinedSplat :
      this.stagedSplat?.pipeline?.isPrepared(settings, loaded) ? this.stagedSplat : null;
    const priorSplats = this.splats;
    const priorStreaming = this.streaming;
    const geometryActive = usesStreaming(settings, assets);
    const nextStreaming = this.stagingOnlyStreaming ?? priorStreaming;
    const plan = this.aggregatePlan(this.targets!.width, this.targets!.height, settings, loaded, geometryActive);
    if (plan?.aggregate && nextStreaming) {
      const candidateSplatBytes = (nextSplats?.tracker ?? this.ownedSplat?.tracker)?.bytes ?? 0;
      const bytes = this.tracker.localBytes + nextStreaming.allocationBytes + candidateSplatBytes;
      if (nextStreaming.budgetMb > plan.geometryBudgetMb || nextStreaming.allocationBytes > plan.aggregate.geometryBytes ||
          bytes > vramBudgetUsage(bytes, settings.vramBudgetMb).vramBudgetBytes) {
        throw new SceneAssetError('too_large', 'The replacement cannot fit alongside the active geometry arena.');
      }
    }
    if (nextSplats || !loaded.length) this.splats = nextSplats?.pipeline ?? null;
    this.streaming = this.stagingOnlyStreaming ?? this.streaming;
    const finishStreaming = this.streaming?.beginCutover(assets);
    const donor = this.stagedSplat?.pipeline;
    let finishSplats: ((committed: boolean) => void) | undefined;
    let rendered: RenderedFrame;
    try {
      const replacement = !nextSplats && donor && priorSplats?.streamedReplacement(loaded, donor);
      if (replacement) finishSplats = priorSplats!.beginStreamedReplacement(loaded, donor, replacement);
      rendered = draw();
    } catch (error) {
      this.splats = priorSplats;
      this.streaming = priorStreaming;
      finishSplats?.(false);
      finishStreaming?.(false);
      throw error;
    }
    finishSplats?.(true);
    finishStreaming?.(true);
    if (this.splats !== priorSplats) {
      priorSplats?.dispose();
      this.disposeStagedSplat(this.ownedSplat, false);
      this.ownedSplat = nextSplats;
      if (this.stagedSplat === nextSplats) this.stagedSplat = null;
      if (this.combinedSplat === nextSplats) this.combinedSplat = null;
    }
    if (this.streaming !== priorStreaming) priorStreaming?.dispose();
    if (this.streaming === this.stagingOnlyStreaming) this.stagingOnlyStreaming = null;
    this.geometryActive = geometryActive;
    this.activeVramPlan = plan ? { budgetMb: settings.vramBudgetMb, value: plan } : null;
    this.discardReplacement();
    if (rendered.budget) Object.assign(rendered.budget, vramBudgetUsage(this.tracker.bytes, settings.vramBudgetMb));
    return rendered;
  }

  discardReplacement(): void {
    this.stageStreamingBudget = null;
    this.disposeStagedSplat(this.stagedSplat);
    this.disposeStagedSplat(this.combinedSplat);
    this.stagedSplat = null;
    this.combinedSplat = null;
    this.streaming?.discardStage();
    this.stagingOnlyStreaming?.dispose();
    this.stagingOnlyStreaming = null;
  }

  private disposeStagedSplat(staged: StagedSplat | null, disposePipeline = true): void {
    if (disposePipeline) staged?.pipeline?.dispose();
    staged?.sort?.dispose();
    staged?.tracker.dispose();
  }

  private disposeSplats(): void {
    this.splats?.dispose();
    this.splats = null;
    this.ownedSplat?.sort?.dispose();
    this.ownedSplat?.tracker.dispose();
    this.ownedSplat = null;
  }

  get allocationBytes(): number {
    return this.tracker.bytes;
  }

  get staticSplatPlanningState(): { trackerBytes: number; splatPipelineBytes: number; limits: GPUSupportedLimits;
    activeStreamingPages?: number; arenaPages?: number; shPages?: number } {
    return { trackerBytes: this.tracker.bytes, splatPipelineBytes: this.ownedSplat?.tracker.bytes ?? 0,
      limits: this.device.limits, ...this.splats?.filePlanningCapacity };
  }

  isPrepared(width: number, height: number, settings: ViewerSettings, loaded: SplatDataset | readonly SplatRenderLayer[] | null, assets = noSceneAssets): boolean {
    if (this.targets?.width !== width || this.targets.height !== height || this.needsInstances(settings, assets)) return false;
    const geometry = usesStreaming(settings, assets);
    const plan = this.aggregatePlan(width, height, settings, loaded, geometry);
    return this.geometryActive === geometry &&
      (!geometry || this.geometryMatches(this.streaming, plan?.geometryBudgetMb ?? settings.vramBudgetMb, plan?.aggregate?.featureBytes)) &&
      (!this.usesSplats(settings, loaded) ? (Array.isArray(loaded) ? this.splats === null : !this.splats?.streamingMode) :
        (this.splats?.arenaBudgetMb === this.splatPipelineBudget(settings, loaded) &&
        this.splats.streamingMode === this.usesStreamedSplats(loaded) &&
        this.splats.plannedStreamingPages === plan?.splatPages &&
        this.splats.isPrepared(settings, loaded)));
  }

  private usesSplats(settings: ViewerSettings, loaded: SplatDataset | readonly SplatRenderLayer[] | null): boolean {
    return Array.isArray(loaded) ? loaded.length > 0 : isSplatScene(settings.scene);
  }

  private splatPipelineBudget(settings: ViewerSettings, loaded: SplatDataset | readonly SplatRenderLayer[] | null): number | null {
    // A planned PLY already has its resident count, including when loaded through the legacy file picker.
    if (Array.isArray(loaded) && !this.usesStreamedSplats(loaded) && (loaded as readonly SplatRenderLayer[]).some(
      ({ dataset }) => 'pageChunks' in dataset && dataset.sourceSplatCount !== undefined)) return null;
    return this.splatArenaBudget(settings, loaded);
  }

  private splatArenaBudget(settings: ViewerSettings, loaded: SplatDataset | readonly SplatRenderLayer[] | null): number | null {
    if (this.usesStreamedSplats(loaded)) return settings.vramBudgetMb;
    return settings.scene === 'integrated' && (!Array.isArray(loaded) || (loaded.length === 1 &&
      (loaded[0]!.preset || loaded[0]!.legacy))) ? settings.vramBudgetMb : null;
  }

  private usesStreamedSplats(loaded: SplatDataset | readonly SplatRenderLayer[] | null): boolean {
    return Array.isArray(loaded) && loaded.some(isStreamedSplatLayer);
  }

  private aggregatePlan(width: number, height: number, settings: ViewerSettings,
    loaded: SplatDataset | readonly SplatRenderLayer[] | null, geometry: boolean, instanceGrowth = 0): VramPlan | undefined {
    if (!geometry || !this.usesStreamedSplats(loaded) || !Array.isArray(loaded)) return;
    const budgetMb = settings.vramBudgetMb;
    const currentTargets = this.targets ? this.targets.width * this.targets.height * targetBytesPerPixel : 0;
    const fixedBytes = this.tracker.localBytes - currentTargets + instanceGrowth;
    const active = this.activeVramPlan;
    if (active?.budgetMb === budgetMb && this.geometryActive && this.streaming && this.ownedSplat &&
        this.geometryMatches(this.streaming, active.value.geometryBudgetMb, active.value.aggregate?.featureBytes) &&
        this.splats?.streamingMode && this.splats.arenaBudgetMb === budgetMb &&
        this.splats.plannedStreamingPages === active.value.splatPages) {
      // The replacement targets are the only resize-dependent allocation. Ignore staged replacement arenas.
      const resizedBytes = fixedBytes + this.streaming.allocationBytes + this.ownedSplat.tracker.bytes +
        width * height * targetBytesPerPixel;
      if (resizedBytes <= vramBudgetUsage(resizedBytes, budgetMb).vramBudgetBytes) return active.value;
    }
    const staticSplatChunks = (loaded as readonly SplatRenderLayer[]).reduce((count, layer) =>
      count + (isStreamedSplatLayer(layer) ? 0 : layer.dataset.chunks.length), 0);
    const key = `${budgetMb}:${width}:${height}:${fixedBytes}:${staticSplatChunks}`;
    if (this.vramPlan?.key === key) return this.vramPlan.value;
    const value = planVramAllocation({ budgetMb, width, height, fixedBytes, targetBytesPerPixel, geometry,
      streamingSplats: true, staticSplatChunks, limits: this.device.limits });
    this.vramPlan = { key, value };
    return value;
  }

  private replacementPlan(settings: ViewerSettings, loaded: readonly SplatRenderLayer[]): VramPlan | undefined {
    const targets = this.targets;
    return targets ? this.aggregatePlan(targets.width, targets.height, settings, loaded, this.geometryActive) : undefined;
  }

  private geometryMatches(streaming: StreamingScene | null, budget: number, featureBytes?: number): boolean {
    return streaming?.budgetMb === budget && streaming.featureBudgetBytes === featureBytes;
  }

  private streamingKey(budget: number, featureBytes?: number): string {
    return `${budget}:${featureBytes ?? ''}`;
  }

  private async prepareStreaming(budget: number, active = false, featureBytes?: number): Promise<StreamingScene> {
    if (this.streaming && this.geometryMatches(this.streaming, budget, featureBytes)) return this.streaming;
    if (this.stagingOnlyStreaming && this.geometryMatches(this.stagingOnlyStreaming, budget, featureBytes)) {
      const streaming = this.stagingOnlyStreaming;
      if (active) {
        this.streaming = streaming;
        this.stagingOnlyStreaming = null;
      }
      return streaming;
    }
    const key = this.streamingKey(budget, featureBytes);
    const existing = this.pendingStreaming.get(key);
    if (existing) {
      existing.active ||= active;
      return existing.ready;
    }
    if (!this.streamServices) throw new Error('Streaming services were not configured.');
    const ready = StreamingScene.create(this.device, this.tracker, this.frameUniform, colorFormat, budget, this.streamServices,
      featureBytes).then((streaming) => {
      if (this.disposed) {
        streaming.dispose();
        throw new Error('Renderer was disposed during streaming initialization.');
      }
      if (pending.active) this.streaming = streaming;
      return streaming;
    }).finally(() => this.pendingStreaming.delete(key));
    const pending = { active, ready };
    this.pendingStreaming.set(key, pending);
    return ready;
  }

  async prepare(
    width: number, height: number, settings: ViewerSettings, canvas: GpuCanvasSurface,
    loaded: SplatDataset | readonly SplatRenderLayer[] | null, diagnostics: string[], assets = noSceneAssets,
    truncated?: (id: string, truncated: boolean) => void,
  ): Promise<boolean> {
    const needsInstances = this.needsInstances(settings, assets);
    const instances = needsInstances && settings.scene !== 'splats_occluded' ? this.instanceAllocation(settings) : null;
    const instanceGrowth = needsInstances ? instances ? instances.capacity * InstanceBytes - (instances.old?.buffer.size ?? 0) :
      OcclusionBoxes.byteLength : 0;
    const geometry = usesStreaming(settings, assets);
    // Check the complete configuration before releasing either current arena.
    const plan = this.aggregatePlan(width, height, settings, loaded, geometry, instanceGrowth);
    const geometryBudget = plan?.geometryBudgetMb ?? settings.vramBudgetMb;
    const featureBytes = plan?.aggregate?.featureBytes;
    const splats = this.usesSplats(settings, loaded);
    const arenaBudget = this.splatPipelineBudget(settings, loaded);
    const streaming = this.usesStreamedSplats(loaded);
    if (geometry && this.streaming && !this.geometryMatches(this.streaming, geometryBudget, featureBytes)) {
      const prior = this.streaming;
      this.streaming = null;
      prior.dispose();
      this.arenaReallocationCount++;
    }
    if (splats && this.splats && (this.splats.arenaBudgetMb !== arenaBudget || this.splats.streamingMode !== streaming ||
        this.splats.plannedStreamingPages !== plan?.splatPages ||
        (this.splats.residentCountLimit !== undefined && !this.splats.usesSource(loaded)))) {
      this.disposeSplats();
      this.arenaReallocationCount++;
    }
    if (needsInstances) await this.prepareInstances(settings);
    if (geometry && !this.streaming) await this.prepareStreaming(geometryBudget, true, featureBytes);
    if (splats) {
      if (!this.splats) {
        const tracker = this.tracker.fork();
        const pipeline = await SplatPipeline.create(
          this.device, tracker, colorFormat, depth.format, diagnostics,
          this.sortPort, this.shareSortBuffers, this.onCpuSortReady, arenaBudget,
          streaming, this.streamServices?.decoder,
          (layer, error) => this.streamServices?.error(layer.dataset.name, error, layer),
          () => { this.arenaReallocationCount++; }, undefined, plan?.splatPages,
        ).catch((error: unknown) => { tracker.dispose(); throw error; });
        if (this.disposed) {
          pipeline.dispose();
          tracker.dispose();
          throw new Error('Renderer was disposed during splat initialization.');
        }
        this.splats = pipeline;
        this.ownedSplat = { tracker, sort: null };
      }
      await this.splats.prepareStatic(settings, loaded, truncated);
    } else if (Array.isArray(loaded) || this.splats?.streamingMode) {
      this.disposeSplats();
    }
    const resized = await this.ensureTargets(width, height, canvas);
    this.geometryActive = geometry;
    this.activeVramPlan = plan ? { budgetMb: settings.vramBudgetMb, value: plan } : null;
    return resized;
  }

  private async ensureTargets(width: number, height: number, canvas: GpuCanvasSurface): Promise<boolean> {
    if (this.targets?.width === width && this.targets.height === height) return false;
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    const color = await this.tracker.createTexture({
      label: 'Internal color A', size: [width, height], format: colorFormat, usage: usage | GPUTextureUsage.COPY_SRC, sampleCount: depth.sampleCount,
    }, 'render-target', width * height * colorSize);
    let depthTexture: GPUTexture | null = null;
    let colorB: GPUTexture | null = null;
    try {
      colorB = await this.tracker.createTexture({
        label: 'Internal color B', size: [width, height], format: colorFormat,
        usage: usage | GPUTextureUsage.COPY_SRC, sampleCount: depth.sampleCount,
      }, 'render-target', width * height * colorSize);
      depthTexture = await this.tracker.createTexture({
        label: 'Internal depth', size: [width, height], format: depth.format,
        usage: usage | GPUTextureUsage.COPY_SRC, sampleCount: depth.sampleCount,
      }, 'render-target', width * height * depthSize);
      const colorViews = [color.createView(), colorB.createView()] as const;
      const depthView = depthTexture.createView();
      const uniform = { binding: 0, resource: { buffer: this.frameUniform } };
      const upscaleFor = (colorView: GPUTextureView) => this.pipelineWithBindings(this.upscalePipeline, [
        uniform, { binding: 1, resource: colorView }, { binding: 2, resource: this.sampler },
      ]);
      const upscale = [upscaleFor(colorViews[0]), upscaleFor(colorViews[1])] as const;
      const edl = this.pipelineWithBindings(this.edlPipeline, [
        uniform, { binding: 1, resource: colorViews[0] }, { binding: 2, resource: depthView },
      ]);
      const overlay = this.pipelineWithBindings(this.overlayPipeline, [
        uniform, { binding: 1, resource: depthView }, { binding: 2, resource: { buffer: this.chunkTable } },
      ]);
      const decorations = this.pipelineWithBindings(this.decorationPipeline, [
        uniform, { binding: 1, resource: depthView }, { binding: 3, resource: { buffer: this.decorations } },
      ]);
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      this.releaseTargets();
      this.targets = { width, height, colors: [color, colorB], depth: depthTexture, colorViews, depthView, edl, upscale, overlay, decorations };
      this.targetsGeneration++;
      return true;
    } catch (error) {
      this.tracker.destroy(color);
      if (colorB) this.tracker.destroy(colorB);
      if (depthTexture) this.tracker.destroy(depthTexture);
      throw error;
    }
  }

  render(
    camera: Camera64, settings: ViewerSettings, activeScale: number, now: number, state: SchedulerState,
    simulateInteraction: boolean, forceSort: boolean, assets = noSceneAssets, highlight: number | null = null,
    loaded: SplatDataset | readonly SplatRenderLayer[] | null = null, layerStates?: ReadonlyMap<number, LayerState>,
    snapshot?: ViewerSnapshot, picks?: PickQueue, frameId = 0, dpr = 1,
    projections?: (packet: import('../api/types').OverlayProjectionPacket) => void,
  ): RenderedFrame {
    const targets = this.targets;
    const context = this.context;
    if (!targets || !context) throw new Error('Renderer has no canvas or render targets.');
    const { width, height, colorViews, depthView, edl, upscale, overlay } = targets;
    const internalWidth = Math.max(1, Math.round(width * activeScale));
    const internalHeight = Math.max(1, Math.round(height * activeScale));
    const splat = this.usesSplats(settings, loaded) ? this.splats : null;
    const geometry = usesStreaming(settings, assets) ? this.streaming : null;
    const stagingBytes = this.stagingUploadBytes;
    const uploadBudget = UPLOAD_BYTES_PER_FRAME - stagingBytes;
    this.stagingUploadBytes = 0;
    const splatBudget = splat?.streamingMode && geometry?.hasPendingUploads
      ? uploadBudget - 2 * 1024 * 1024 : uploadBudget;
    const splatBytes = splat?.uploadStreamingPages(camera, width, height, splatBudget, layerStates) ?? 0;
    this.updateFrameData(camera, settings, width, height, internalWidth, internalHeight, activeScale);

    const encoder = this.device.createCommandEncoder({ label: 'Viewer frame' });
    const frame = new FrameContext(now, state, simulateInteraction, forceSort, this.timestamps, colorViews);
    const scene = encoder.beginRenderPass({
      label: 'Scene',
      colorAttachments: [{
        view: frame.currentColorView, clearValue: { r: 0.022, g: 0.033, b: 0.055, a: 0 }, loadOp: 'clear', storeOp: 'store',
      }],
      depthStencilAttachment: {
        view: depthView, depthClearValue: depth.clearValue, depthLoadOp: 'clear', depthStoreOp: 'store',
      },
      timestampWrites: frame.writes('scene'),
    });
    scene.setViewport(0, 0, internalWidth, internalHeight, depth.ndcMin, depth.ndcMax);
    const { draw, vertices, instances, points } = this.sceneDraw(settings, assets);
    if (draw) {
      scene.setPipeline(draw.pipeline);
      scene.setBindGroup(0, draw.group);
      scene.draw(vertices, instances);
    }
    const streams = geometry?.draw(scene, camera, settings, assets, highlight, width, height, now, this.arenaReallocationCount,
      uploadBudget - splatBytes);
    if (!streams) this.streaming?.clear();
    scene.end();
    const runEdl = settings.edlEnabled && points + (streams?.points ?? 0) > 0;
    if (runEdl) {
      frame.currentColorIndex = 1;
      const pass = encoder.beginRenderPass({
        label: 'Eye-dome lighting',
        colorAttachments: [{ view: frame.currentColorView, clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }],
        timestampWrites: frame.writes('edl'),
      });
      pass.setViewport(0, 0, internalWidth, internalHeight, 0, 1);
      pass.setPipeline(edl.pipeline);
      pass.setBindGroup(0, edl.group);
      pass.draw(3);
      pass.end();
    }
    const splatOrderUpdated = splat?.encode(encoder, camera, settings, frame, depthView, internalWidth, internalHeight, layerStates, width / height) ?? false;
    if (picks?.hasPending) {
      const splatPick = (frame.passMask & passBit('splatRaster')) !== 0 ? splat?.pickBindings() ?? null : null;
      const stream = streams ? this.streaming : null;
      const layerIds = new Map<number, string>();
      for (const [slot, entry] of layerStates ?? []) layerIds.set(slot, entry.id);
      this.picker.encode(encoder, picks, {
        frameId, cameraPos64: camera.position.slice(), cameraRot64: camera.rotation.slice(), fovYRad: camera.fovYRad,
        near: camera.near, canvasW: width, canvasH: height, internalW: internalWidth, internalH: internalHeight, activeScale,
        splatGeneration: splatPick?.generation ?? 0, targetsGeneration: this.targetsGeneration,
      }, depthView, splatPick, layerIds, draw || stream?.hasPickGeometry ? (pass, matrix) => {
        if (draw) {
          const pipeline = this.legacyPickPipelines[settings.scene === 'points' ? 'points' :
            settings.scene === 'boxes' || settings.scene === 'splats_occluded' ? 'boxes' : 'demo'];
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, this.sceneGroup(pipeline, this.drawData.get(draw)));
          pass.setBindGroup(1, matrix);
          pass.draw(vertices, instances);
        }
        stream?.drawPick(pass, matrix);
      } : null);
    }
    const swapchain = context.getCurrentTexture().createView();
    const up = encoder.beginRenderPass({
      label: 'Upscale',
      colorAttachments: [{ view: swapchain, clearValue: [0, 0, 0, 1], loadOp: 'clear', storeOp: 'store' }],
      timestampWrites: frame.writes('upscale'),
    });
    up.setPipeline(upscale[frame.currentColorIndex].pipeline);
    up.setBindGroup(0, upscale[frame.currentColorIndex].group);
    up.draw(3);
    up.end();

    const over = encoder.beginRenderPass({
      label: 'Overlay',
      colorAttachments: [{ view: swapchain, loadOp: 'load', storeOp: 'store' }],
      timestampWrites: frame.writes('overlay'),
    });
    over.setPipeline(overlay.pipeline);
    over.setBindGroup(0, overlay.group);
    over.draw(10);
    const items = snapshot && this.overlays.prepare(snapshot, { position: camera.position, rotation: camera.rotation,
      near: camera.near, fov: camera.fovYRad, width, height, dpr }, frameId);
    if (items && items.count > 0) {
      if (items.packet || !this.overlaysUploaded) {
        this.device.queue.writeBuffer(this.decorations, 0, this.overlays.instances, 0, items.count * OVERLAY_STRIDE);
        this.overlaysUploaded = true;
      }
      over.setPipeline(targets.decorations.pipeline);
      over.setBindGroup(0, targets.decorations.group);
      over.draw(4, items.count);
    }
    over.end();
    const slot = this.timestamps?.encodeReadback(encoder);
    this.device.queue.submit([encoder.finish()]);
    splat?.afterSubmit();
    geometry?.afterSubmit();
    if (picks) this.picker.afterSubmit(picks, (id) => this.streamServices?.ids.key(id));
    if (items?.packet) projections?.(items.packet);

    const timing = this.timestamps
      ? (slot ? this.timestamps.read(slot, frame).then((passes) => ({ passes, submitLatencyMs: null })) : null)
      : this.measureSubmitLatency();
    const budget = streams?.budget ?? (splat?.streamingMode ? {
      ...vramBudgetUsage(this.tracker.bytes, settings.vramBudgetMb),
      arenaReallocationCount: this.arenaReallocationCount,
      pointOccupancyRatio: 0, meshOccupancyRatio: 0, residentPointNodes: 0, renderedPoints: 0, pointDatasetTotal: 0,
      residentMeshTiles: 0, renderedMeshParts: 0, meshDrawCalls: 0, loadQueueLength: 0, lruEvictionsTotal: 0,
      lruEvictionsPerSec: 0, uploadBytesThisFrame: 0, bundleRecordCount: 0, bundleReuseRatio: 0, chunkTableUsed: 0,
      chunkTableCapacity: 0, textureLayersUsed: 0, textureLayersCapacity: 0, compressedTextureLayersUsed: 0,
      compressedTextureLayersCapacity: 0, externalTilesetsExpanded: 0, externalTilesetMaxDepth: 0, externalTilesetFailures: 0,
    } : null);
    if (budget) {
      Object.assign(budget, vramBudgetUsage(this.tracker.bytes, settings.vramBudgetMb));
      budget.uploadBytesThisFrame += splatBytes + stagingBytes;
    }
    return {
      resolution: { canvasWidth: width, canvasHeight: height, internalWidth, internalHeight, activeScale },
      counts: {
        drawCalls: 2 + Number(runEdl) + Number(draw !== null) + (streams?.drawCalls ?? 0) + Number((frame.passMask & passBit('splatRaster')) !== 0),
        vertices: vertices * instances + (streams?.vertices ?? 0) + 13 + Number(runEdl) * 3,
        instances: instances + (streams?.occlusionBoxes ?? 0), points: points + (streams?.points ?? 0),
      },
      budget,
      passMask: frame.passMask,
      splatScene: splat !== null,
      splatOrderUpdated,
      timing,
    };
  }

  abortPicks(queue: PickQueue): void { this.picker.abortFrame(queue); }

  splatTelemetry(frame: RenderedFrame) {
    return frame.splatScene ? this.splats?.telemetry(frame.resolution.internalWidth, frame.resolution.internalHeight) ?? null : null;
  }

  splatSortedCount(frame: RenderedFrame): number {
    return frame.splatScene ? this.splats?.sortedCount ?? 0 : 0;
  }

  frameCounts(frame: RenderedFrame): FrameTelemetry['counts'] {
    return { ...frame.counts, vertices: frame.counts.vertices + 4 * this.splatSortedCount(frame) };
  }

  recordSplatTiming(ms: number): void {
    this.splats?.recordGpuTiming(ms);
  }

  dispose(): void {
    this.disposed = true;
    this.context?.unconfigure();
    this.context = null;
    this.targets = null;
    this.timestamps?.dispose();
    this.disposeSplats();
    this.discardReplacement();
    this.streaming?.dispose();
    this.tracker.dispose();
  }

  private sceneDraw(settings: ViewerSettings, assets: SceneAssets): {
    draw: Pipeline | null; vertices: number; instances: number; points: number;
  } {
    switch (settings.scene) {
      case 'boxes': return { draw: this.boxes!, vertices: 36, instances: settings.boxCount, points: 0 };
      case 'points': return { draw: this.points!, vertices: settings.pointCount * 6, instances: 1, points: settings.pointCount };
      case 'jitter': return { draw: this.demo, vertices: 6, instances: JitterGridQuadCount, points: 0 };
      case 'zfight': return { draw: this.demo, vertices: 6, instances: 2, points: 0 };
      case 'splats':
      case 'point_octree':
      case 'city_hlod':
      case 'integrated': return { draw: null, vertices: 0, instances: 0, points: 0 };
      case 'splats_occluded': return assets.layers ? { draw: null, vertices: 0, instances: 0, points: 0 }
        : { draw: this.occluders!, vertices: 36, instances: OcclusionBoxes.length / 4, points: 0 };
    }
  }

  private needsInstances(settings: ViewerSettings, assets: SceneAssets): boolean {
    if (settings.scene === 'splats_occluded') return !assets.layers && this.occluders === null;
    if (settings.scene === 'boxes') return (this.boxes?.capacity ?? 0) < settings.boxCount;
    if (settings.scene === 'points') return (this.points?.capacity ?? 0) < settings.pointCount;
    return false;
  }

  private instanceAllocation(settings: ViewerSettings) {
    const points = settings.scene === 'points';
    const old = points ? this.points : this.boxes;
    const count = points ? settings.pointCount : settings.boxCount;
    const maximum = points ? 5_000_000 : 50_000;
    return { points, old, capacity: Math.min(maximum, Math.max(count, (old?.capacity ?? 0) * 2)) };
  }

  private async prepareInstances(settings: ViewerSettings): Promise<void> {
    if (settings.scene === 'splats_occluded') {
      const buffer = await this.tracker.createBuffer({
        label: 'Splat occlusion boxes', size: OcclusionBoxes.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      }, 'scene-mesh');
      this.device.queue.writeBuffer(buffer, 0, OcclusionBoxes);
      this.occluders = { pipeline: this.boxPipeline, group: this.sceneGroup(this.boxPipeline, buffer) };
      this.drawData.set(this.occluders, buffer);
      return;
    }
    const { points, old, capacity } = this.instanceAllocation(settings);
    const buffer = await this.tracker.createBuffer({
      label: points ? 'Synthetic point positions' : 'Synthetic box instances',
      size: capacity * InstanceBytes, usage: GPUBufferUsage.STORAGE, mappedAtCreation: true,
    }, points ? 'scene-points' : 'scene-mesh');
    try {
      const data = new Float32Array(buffer.getMappedRange());
      if (points) writePointInstances(data);
      else writeBoxInstances(data);
      buffer.unmap();
      const pipeline = points ? this.pointPipeline : this.boxPipeline;
      const next = { buffer, capacity, pipeline, group: this.sceneGroup(pipeline, buffer) };
      this.drawData.set(next, buffer);
      if (points) this.points = next;
      else this.boxes = next;
      if (old) this.tracker.destroy(old.buffer);
    } catch (error) {
      this.tracker.destroy(buffer);
      throw error;
    }
  }

  private releaseTargets(): void {
    if (this.targets) {
      for (const color of this.targets.colors) this.tracker.destroy(color);
      this.tracker.destroy(this.targets.depth);
    }
  }

  private pipelineWithBindings(pipeline: GPURenderPipeline, entries: GPUBindGroupEntry[]): Pipeline {
    return { pipeline, group: this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }) };
  }

  private sceneGroup(pipeline: GPURenderPipeline, data?: GPUBuffer): GPUBindGroup {
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: this.frameUniform } },
      { binding: 1, resource: { buffer: this.chunkTable } },
    ];
    if (data) entries.push({ binding: 2, resource: { buffer: data } });
    return this.pipelineWithBindings(pipeline, entries).group;
  }

  private updateFrameData(
    camera: Camera64, settings: ViewerSettings, width: number, height: number, internalWidth: number, internalHeight: number,
    activeScale: number,
  ): void {
    const floats = this.frameFloats;
    floats.set(createReversedZPerspective(camera.fovYRad, width / height, camera.near));
    floats.set(camera.getViewRotationMatrix(), 16);
    floats.set(camera.position, 32);
    floats[35] = settings.pointSizePx;
    floats[36] = width;
    floats[37] = height;
    floats[38] = internalWidth;
    floats[39] = internalHeight;
    this.frameFlags[40] = SceneIds[settings.scene];
    this.frameFlags[41] = settings.useRtc ? 1 : 0;
    floats[44] = settings.edlStrength;
    floats[45] = settings.edlRadiusPx;
    floats[46] = activeScale;
    writeSceneChunks(settings, camera, this.tableData);
    this.device.queue.writeBuffer(this.frameUniform, 0, this.frameData);
    this.device.queue.writeBuffer(this.chunkTable, 0, this.tableData);
  }

  private measureSubmitLatency(): RenderedFrame['timing'] {
    if (this.latencyInFlight) return null;
    this.latencyInFlight = true;
    const start = performance.now();
    return this.device.queue.onSubmittedWorkDone()
      .then(() => ({ passes: emptyPasses(), submitLatencyMs: performance.now() - start }))
      .finally(() => { this.latencyInFlight = false; });
  }
}
