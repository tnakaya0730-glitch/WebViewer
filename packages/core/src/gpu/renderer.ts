import type { FrameTelemetry, LayerState, PassTimingMs, SchedulerState, ViewerSettings, ViewerSnapshot } from '../api/types';
import type { Camera64 } from '../camera/camera64';
import { createReversedZPerspective } from '../camera/projection';
import { DepthContractConstants as depth } from '../contracts/coordinates';
import { TimestampRing } from '../metrics/timestampRing';
import { FrameContext, passBit, passNames } from './frameContext';
import { SplatPipeline } from '../splat/splatPipeline';
import { createSortWorker } from '../splat/sortWorkerClient';
import { isSplatScene, type SplatDataset } from '../splat/syntheticSplats';
import {
  ChunkCount, InstanceBytes, JitterGridQuadCount, OcclusionBoxes, SceneIds, writeBoxInstances, writePointInstances, writeSceneChunks,
} from '../scene/syntheticScenes';
import { OVERLAY_CAPACITY, OVERLAY_STRIDE, OverlayFrame } from '../annotations/overlayMath';
import { Picker, type PickQueue } from '../picking/picker';
import { pickBindGroupLayout } from '../picking/pickLayout';
import { isStreamedSplatLayer, type SplatRenderLayer } from '../scene/layerManager';
import { GpuResourceTracker } from './resourceTracker';
import { StreamingScene, usesStreaming, type SceneAssets, type StreamServices } from '../scene/streamingScene';
import { UPLOAD_BYTES_PER_FRAME } from '../budget/globalBudgetManager';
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
const noSceneAssets: SceneAssets = { point: null, mesh: null };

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
  private inheritedStreamServices: StreamServices | undefined;
  private disposeOwnedSort: (() => void) | undefined;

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

  createStagingRenderer(intercept: (...args: Parameters<StreamServices['error']>) => boolean): Renderer {
    const normal = this.inheritedStreamServices ?? this.streamServices;
    const services = normal && { ...normal, error: (...args: Parameters<StreamServices['error']>) => {
      if (!intercept(...args)) normal.error(...args);
    } };
    // The sorter stores one dataset per port. The preview and the staged scene
    // can both need CPU sorting before the visible scene is switched.
    const sort = this.sortPort ? createSortWorker() : null;
    const next = new Renderer(this.device, this.format, sort?.port ?? null, this.shareSortBuffers,
      this.onCpuSortReady, services, this.arenaReallocationCount, this.overlays);
    next.inheritedStreamServices = normal;
    next.disposeOwnedSort = sort?.dispose;
    return next;
  }

  transferCanvasTo(next: Renderer): void {
    next.context?.unconfigure();
    next.context = this.context;
    this.context = null;
  }

  hasLayerContent(layer: LayerState, slot: number, view?: { camera: Camera64; aspect: number }): boolean {
    return layer.kind === 'splats' ? this.splats?.hasLayerContent(layer.id, slot, view) === true
      : this.streaming?.hasLayerContent(layer.id, view) === true;
  }

  get allocationBytes(): number {
    return this.tracker.bytes;
  }

  isPrepared(width: number, height: number, settings: ViewerSettings, loaded: SplatDataset | readonly SplatRenderLayer[] | null, assets = noSceneAssets): boolean {
    return this.targets?.width === width && this.targets.height === height && !this.needsInstances(settings, assets) &&
      (!usesStreaming(settings, assets) || this.streaming?.budgetMb === settings.vramBudgetMb) &&
      (!this.usesSplats(settings, loaded) ? !this.splats?.streamingMode : (this.splats?.arenaBudgetMb === this.splatArenaBudget(settings, loaded) &&
        this.splats.streamingMode === this.usesStreamedSplats(loaded) &&
        this.splats.isPrepared(settings, loaded)));
  }

  private usesSplats(settings: ViewerSettings, loaded: SplatDataset | readonly SplatRenderLayer[] | null): boolean {
    return Array.isArray(loaded) ? loaded.length > 0 : isSplatScene(settings.scene);
  }

  private splatArenaBudget(settings: ViewerSettings, loaded: SplatDataset | readonly SplatRenderLayer[] | null): number | null {
    if (this.usesStreamedSplats(loaded)) return settings.vramBudgetMb;
    return settings.scene === 'integrated' && (!Array.isArray(loaded) || (loaded.length === 1 &&
      (loaded[0]!.preset || loaded[0]!.legacy))) ? settings.vramBudgetMb : null;
  }

  private usesStreamedSplats(loaded: SplatDataset | readonly SplatRenderLayer[] | null): boolean {
    return Array.isArray(loaded) && loaded.some(isStreamedSplatLayer);
  }

  async prepare(
    width: number, height: number, settings: ViewerSettings, canvas: GpuCanvasSurface,
    loaded: SplatDataset | readonly SplatRenderLayer[] | null, diagnostics: string[], assets = noSceneAssets,
    truncated?: (id: string, truncated: boolean) => void,
  ): Promise<boolean> {
    if (this.needsInstances(settings, assets)) await this.prepareInstances(settings);
    if (usesStreaming(settings, assets) && this.streaming?.budgetMb !== settings.vramBudgetMb) {
      if (!this.streamServices) throw new Error('Streaming services were not configured.');
      const prior = this.streaming;
      if (prior) {
        prior.dispose();
        this.streaming = null;
        this.arenaReallocationCount++;
      }
      const streaming = await StreamingScene.create(this.device, this.tracker, this.frameUniform, colorFormat,
        settings.vramBudgetMb, this.streamServices);
      if (this.disposed) {
        streaming.dispose();
        throw new Error('Renderer was disposed during streaming initialization.');
      }
      this.streaming = streaming;
    }
    if (this.usesSplats(settings, loaded)) {
      const arenaBudget = this.splatArenaBudget(settings, loaded);
      const streaming = this.usesStreamedSplats(loaded);
      if (this.splats && (this.splats.arenaBudgetMb !== arenaBudget || this.splats.streamingMode !== streaming)) {
        this.splats.dispose();
        this.splats = null;
        this.arenaReallocationCount++;
      }
      if (!this.splats) {
        const splats = await SplatPipeline.create(
          this.device, this.tracker, colorFormat, depth.format, diagnostics,
          this.sortPort, this.shareSortBuffers, this.onCpuSortReady, arenaBudget,
          streaming, this.streamServices?.decoder,
          (layer, error) => this.streamServices?.error(layer.dataset.name, error, layer),
          () => { this.arenaReallocationCount++; },
        );
        if (this.disposed) {
          splats.dispose();
          throw new Error('Renderer was disposed during splat initialization.');
        }
        this.splats = splats;
      }
      await this.splats.prepareStatic(settings, loaded, truncated);
    } else if (this.splats?.streamingMode) {
      this.splats.dispose();
      this.splats = null;
    }
    return this.ensureTargets(width, height, canvas);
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
    const splatBudget = splat?.streamingMode && geometry?.hasPendingUploads
      ? UPLOAD_BYTES_PER_FRAME - 2 * 1024 * 1024 : UPLOAD_BYTES_PER_FRAME;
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
      UPLOAD_BYTES_PER_FRAME - splatBytes);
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
    if (picks) this.picker.afterSubmit(picks, (id) => this.streamServices?.ids.key(id));
    if (items?.packet) projections?.(items.packet);

    const timing = this.timestamps
      ? (slot ? this.timestamps.read(slot, frame).then((passes) => ({ passes, submitLatencyMs: null })) : null)
      : this.measureSubmitLatency();
    const budget = streams?.budget ?? (splat?.streamingMode ? {
      physicalBytes: this.tracker.bytes + width * height * 12,
      vramBudgetBytes: Math.round(settings.vramBudgetMb * 1024 * 1024),
      arenaReallocationCount: this.arenaReallocationCount,
      pointOccupancyRatio: 0, meshOccupancyRatio: 0, residentPointNodes: 0, renderedPoints: 0, pointDatasetTotal: 0,
      residentMeshTiles: 0, renderedMeshParts: 0, meshDrawCalls: 0, loadQueueLength: 0, lruEvictionsTotal: 0,
      lruEvictionsPerSec: 0, uploadBytesThisFrame: 0, bundleRecordCount: 0, bundleReuseRatio: 0, chunkTableUsed: 0,
      chunkTableCapacity: 0, textureLayersUsed: 0, textureLayersCapacity: 0, compressedTextureLayersUsed: 0,
      compressedTextureLayersCapacity: 0, externalTilesetsExpanded: 0, externalTilesetMaxDepth: 0, externalTilesetFailures: 0,
    } : null);
    if (budget) budget.uploadBytesThisFrame += splatBytes;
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
    this.splats?.dispose();
    this.disposeOwnedSort?.();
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
    const points = settings.scene === 'points';
    const old = points ? this.points : this.boxes;
    const count = points ? settings.pointCount : settings.boxCount;
    const maximum = points ? 5_000_000 : 50_000;
    const capacity = Math.min(maximum, Math.max(count, (old?.capacity ?? 0) * 2));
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
