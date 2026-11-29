import type { FrameTelemetry, PassTimingMs, SchedulerState, ViewerSettings } from '../api/types';
import type { Camera64 } from '../camera/camera64';
import { createReversedZPerspective } from '../camera/projection';
import { DepthContractConstants as depth } from '../contracts/coordinates';
import { TimestampRing } from '../metrics/timestampRing';
import { FrameContext, passBit, passNames } from './frameContext';
import { SplatPipeline } from '../splat/splatPipeline';
import { isSplatScene, type SplatDataset } from '../splat/syntheticSplats';
import {
  ChunkCount, InstanceBytes, JitterGridQuadCount, OcclusionBoxes, SceneIds, writeBoxInstances, writePointInstances, writeSceneChunks,
} from '../scene/syntheticScenes';
import { GpuResourceTracker } from './resourceTracker';
import sceneWgsl from './shaders/scene.wgsl?raw';
import upscaleWgsl from './shaders/upscale.wgsl?raw';
import overlayWgsl from './shaders/overlay.wgsl?raw';

export interface GpuCanvasSurface {
  width: number;
  height: number;
  getContext(contextId: 'webgpu'): GPUCanvasContext | null;
}

const colorFormat = 'rgba8unorm';
const uniformSize = 176;
const depthSize = 4;
const colorSize = 4;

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
  color: GPUTexture;
  depth: GPUTexture;
  colorView: GPUTextureView;
  depthView: GPUTextureView;
  upscale: Pipeline;
  overlay: Pipeline;
}

export interface RenderedFrame {
  resolution: Omit<FrameTelemetry['resolution'], 'rtAllocationCount'>;
  counts: FrameTelemetry['counts'];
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
  private upscalePipeline!: GPURenderPipeline;
  private overlayPipeline!: GPURenderPipeline;
  private boxes: InstanceScene | null = null;
  private points: InstanceScene | null = null;
  private timestamps: TimestampRing | null = null;
  private latencyInFlight = false;
  private splats: SplatPipeline | null = null;
  private occluders: Pipeline | null = null;

  constructor(
    readonly device: GPUDevice,
    private readonly format: GPUTextureFormat,
    private readonly sortPort: MessagePort | null,
    private readonly shareSortBuffers: boolean,
    private readonly onCpuSortReady: () => void,
  ) {
    this.tracker = new GpuResourceTracker(device);
  }

  async initialize(diagnostics: string[]): Promise<void> {
    const device = this.device;
    const [scene, upscale, overlay] = await Promise.all([
      compile(device, 'scene.wgsl', sceneWgsl, diagnostics),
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
    const [boxes, points, demo, upscalePass, overlayPass] = await Promise.all([
      scenePipeline('vsBoxes', 'back'),
      scenePipeline('vsPoints'),
      scenePipeline('vsDemo'),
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
    ]);
    this.boxPipeline = boxes;
    this.pointPipeline = points;
    this.upscalePipeline = upscalePass;
    this.overlayPipeline = overlayPass;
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

  get allocationBytes(): number {
    return this.tracker.bytes;
  }

  isPrepared(width: number, height: number, settings: ViewerSettings, loaded: SplatDataset | null): boolean {
    return this.targets?.width === width && this.targets.height === height && !this.needsInstances(settings) &&
      (!isSplatScene(settings.scene) || this.splats?.isPrepared(settings, loaded) === true);
  }

  async prepare(
    width: number, height: number, settings: ViewerSettings, canvas: GpuCanvasSurface,
    loaded: SplatDataset | null, diagnostics: string[],
  ): Promise<boolean> {
    if (this.needsInstances(settings)) await this.prepareInstances(settings);
    if (isSplatScene(settings.scene)) {
      if (!this.splats) {
        const splats = await SplatPipeline.create(
          this.device, this.tracker, colorFormat, depth.format, diagnostics,
          this.sortPort, this.shareSortBuffers, this.onCpuSortReady,
        );
        if (this.disposed) {
          splats.dispose();
          throw new Error('Renderer was disposed during splat initialization.');
        }
        this.splats = splats;
      }
      await this.splats.prepare(settings, loaded);
    }
    if (this.targets?.width === width && this.targets.height === height) return false;
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    const color = await this.tracker.createTexture({
      label: 'Internal color', size: [width, height], format: colorFormat, usage: usage | GPUTextureUsage.COPY_SRC, sampleCount: depth.sampleCount,
    }, 'render-target', width * height * colorSize);
    let depthTexture: GPUTexture | null = null;
    try {
      depthTexture = await this.tracker.createTexture({
        label: 'Internal depth', size: [width, height], format: depth.format,
        usage: usage | GPUTextureUsage.COPY_SRC, sampleCount: depth.sampleCount,
      }, 'render-target', width * height * depthSize);
      const colorView = color.createView();
      const depthView = depthTexture.createView();
      const uniform = { binding: 0, resource: { buffer: this.frameUniform } };
      const upscale = this.pipelineWithBindings(this.upscalePipeline, [
        uniform, { binding: 1, resource: colorView }, { binding: 2, resource: this.sampler },
      ]);
      const overlay = this.pipelineWithBindings(this.overlayPipeline, [
        uniform, { binding: 1, resource: depthView }, { binding: 2, resource: { buffer: this.chunkTable } },
      ]);
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      this.releaseTargets();
      this.targets = { width, height, color, depth: depthTexture, colorView, depthView, upscale, overlay };
      return true;
    } catch (error) {
      this.tracker.destroy(color);
      if (depthTexture) this.tracker.destroy(depthTexture);
      throw error;
    }
  }

  render(
    camera: Camera64, settings: ViewerSettings, activeScale: number, now: number, state: SchedulerState,
    simulateInteraction: boolean, forceSort: boolean,
  ): RenderedFrame {
    const targets = this.targets;
    const context = this.context;
    if (!targets || !context) throw new Error('Renderer has no canvas or render targets.');
    const { width, height, colorView, depthView, upscale, overlay } = targets;
    const internalWidth = Math.max(1, Math.round(width * activeScale));
    const internalHeight = Math.max(1, Math.round(height * activeScale));
    this.updateFrameData(camera, settings, width, height, internalWidth, internalHeight);

    const encoder = this.device.createCommandEncoder({ label: 'Viewer frame' });
    const frame = new FrameContext(now, state, simulateInteraction, forceSort, this.timestamps);
    const scene = encoder.beginRenderPass({
      label: 'Scene',
      colorAttachments: [{
        view: colorView, clearValue: { r: 0.022, g: 0.033, b: 0.055, a: 0 }, loadOp: 'clear', storeOp: 'store',
      }],
      depthStencilAttachment: {
        view: depthView, depthClearValue: depth.clearValue, depthLoadOp: 'clear', depthStoreOp: 'store',
      },
      timestampWrites: frame.writes('scene'),
    });
    scene.setViewport(0, 0, internalWidth, internalHeight, depth.ndcMin, depth.ndcMax);
    const { draw, vertices, instances, points } = this.sceneDraw(settings);
    if (draw) {
      scene.setPipeline(draw.pipeline);
      scene.setBindGroup(0, draw.group);
      scene.draw(vertices, instances);
    }
    scene.end();
    const splat = isSplatScene(settings.scene) ? this.splats : null;
    const splatOrderUpdated = splat?.encode(encoder, camera, settings, frame, colorView, depthView, internalWidth, internalHeight) ?? false;
    const swapchain = context.getCurrentTexture().createView();
    const up = encoder.beginRenderPass({
      label: 'Upscale',
      colorAttachments: [{ view: swapchain, clearValue: [0, 0, 0, 1], loadOp: 'clear', storeOp: 'store' }],
      timestampWrites: frame.writes('upscale'),
    });
    up.setPipeline(upscale.pipeline);
    up.setBindGroup(0, upscale.group);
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
    over.end();
    const slot = this.timestamps?.encodeReadback(encoder);
    this.device.queue.submit([encoder.finish()]);
    splat?.afterSubmit();

    const timing = this.timestamps
      ? (slot ? this.timestamps.read(slot, frame).then((passes) => ({ passes, submitLatencyMs: null })) : null)
      : this.measureSubmitLatency();
    return {
      resolution: { canvasWidth: width, canvasHeight: height, internalWidth, internalHeight, activeScale },
      counts: { drawCalls: 2 + Number(draw !== null) + Number((frame.passMask & passBit('splatRaster')) !== 0), vertices: vertices * instances + 13, instances, points },
      passMask: frame.passMask,
      splatScene: splat !== null,
      splatOrderUpdated,
      timing,
    };
  }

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
    this.tracker.dispose();
  }

  private sceneDraw(settings: ViewerSettings): {
    draw: Pipeline | null; vertices: number; instances: number; points: number;
  } {
    switch (settings.scene) {
      case 'boxes': return { draw: this.boxes!, vertices: 36, instances: settings.boxCount, points: 0 };
      case 'points': return { draw: this.points!, vertices: settings.pointCount * 6, instances: 1, points: settings.pointCount };
      case 'jitter': return { draw: this.demo, vertices: 6, instances: JitterGridQuadCount, points: 0 };
      case 'zfight': return { draw: this.demo, vertices: 6, instances: 2, points: 0 };
      case 'splats': return { draw: null, vertices: 0, instances: 0, points: 0 };
      case 'splats_occluded': return { draw: this.occluders!, vertices: 36, instances: OcclusionBoxes.length / 4, points: 0 };
    }
  }

  private needsInstances(settings: ViewerSettings): boolean {
    if (settings.scene === 'splats_occluded') return this.occluders === null;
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
      this.tracker.destroy(this.targets.color);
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
