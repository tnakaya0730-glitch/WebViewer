import type { PickFailureReason, PickResult, ViewerCommand } from '../api/types';
import { MAX_STATIC_SCAN_ELEMENTS } from '../gpu/arenaAllocator';
import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { computePipelines } from '../splat/gpuRadixSort';
import { PROJECTED_SPLAT_WGSL } from '../splat/splatPacking';
import type { SplatPipeline } from '../splat/splatPipeline';
import { chooseDepth, pickMatrix, pickPixel, unprojectPixel, type FrameSnapshot } from './pickingMath';
import { pickBindGroupLayout } from './pickLayout';
import probeShader from './depthProbe.wgsl?raw';
import splatShader from './splatPick.wgsl?raw';

export type PickCommand = Extract<ViewerCommand, { type: 'pick' }>;
type SplatBindings = NonNullable<ReturnType<SplatPipeline['pickBindings']>>;
type FeatureKey = NonNullable<PickResult['featureKey']>;
type Buffers = Record<number, GPUBuffer>;
const entries = ['depthProbe', 'csSplatPickSegment', 'csSplatPickResolve'] as const;
const readbackSize = 32 * 4;
const maxRequests = 4;

interface Slot {
  storage: GPUBuffer;
  readback: GPUBuffer;
  probe: GPUBuffer;
  matrix: GPUBuffer;
  group: GPUBindGroup;
  busy: boolean;
}

interface Request {
  command: PickCommand;
  timer: ReturnType<typeof setTimeout>;
  submitted: boolean;
}

interface Readback {
  slot: Slot;
  request: Request;
  frame: FrameSnapshot;
  x: number;
  y: number;
  layers: ReadonlyMap<number, string>;
}

export class PickQueue {
  private readonly requests = new Map<string, Request>();

  constructor(private readonly emit: (result: PickResult) => void) {}

  get hasPending(): boolean {
    for (const request of this.requests.values()) if (!request.submitted) return true;
    return false;
  }

  get pending(): Request[] { return [...this.requests.values()].filter(({ submitted }) => !submitted); }

  add(command: PickCommand): void {
    if (this.requests.has(command.requestId)) return;
    if (!(command.u >= 0 && command.u < 1 && command.v >= 0 && command.v < 1)) {
      this.emit(this.failure(command, 'out_of_bounds'));
      return;
    }
    if (this.requests.size >= maxRequests) {
      this.emit(this.failure(command, 'busy'));
      return;
    }
    const request: Request = {
      command, submitted: false,
      timer: setTimeout(() => this.resolve(request, this.failure(command, 'timeout')), 5000),
    };
    this.requests.set(command.requestId, request);
  }

  resolve(request: Request, result: PickResult): void {
    if (this.requests.get(request.command.requestId) !== request) return;
    this.requests.delete(request.command.requestId);
    clearTimeout(request.timer);
    this.emit(result);
  }

  failAll(reason: PickFailureReason): void {
    for (const request of this.requests.values()) this.resolve(request, this.failure(request.command, reason));
  }

  failure(command: PickCommand, reason?: PickFailureReason, frameId = 0): PickResult {
    const { requestId, u, v } = command;
    return { requestId, frameId, screen: { u, v }, hit: false, ...(reason ? { reason } : {}) };
  }
}

export class Picker {
  private readonly encoded: Readback[] = [];

  private constructor(
    private readonly device: GPUDevice,
    private readonly pipelines: Record<typeof entries[number], GPUComputePipeline>,
    private readonly slots: Slot[],
    private readonly ids: GPUTextureView,
    private readonly idDepth: GPUTextureView,
    private readonly segments: GPUBuffer,
  ) {}

  static async create(device: GPUDevice, tracker: GpuResourceTracker, diagnostics: string[]): Promise<Picker> {
    const pipelines = await computePipelines(device, PROJECTED_SPLAT_WGSL + probeShader + '\n' + splatShader, entries, diagnostics);
    const buffer = (label: string, size: number, usage: GPUBufferUsageFlags) =>
      tracker.createBuffer({ label, size, usage }, 'pick');
    const texture = (label: string, format: GPUTextureFormat, usage: GPUTextureUsageFlags, bytes: number) =>
      tracker.createTexture({ label, size: [3, 3], format, usage }, 'pick', bytes * 9);
    const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    const [ids, idDepth, segments, slots] = await Promise.all([
      texture('Pick IDs', 'rg32uint', GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING, 8),
      texture('Pick depth', 'depth32float', GPUTextureUsage.RENDER_ATTACHMENT, 4),
      buffer('Splat pick segment log-transmission', MAX_STATIC_SCAN_ELEMENTS / 256 * 4, GPUBufferUsage.STORAGE),
      Promise.all(Array.from({ length: maxRequests }, async () => {
        const [storage, readback, probe, matrix] = await Promise.all([
          buffer('Pick result', readbackSize, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC),
          buffer('Pick staging', readbackSize, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
          buffer('Pick probe parameters', 32, uniform),
          buffer('Pick clip rectangle', 16, uniform),
        ]);
        const group = device.createBindGroup({ layout: pickBindGroupLayout(device),
          entries: [{ binding: 0, resource: { buffer: matrix } }] });
        return { storage, readback, probe, matrix, group, busy: false };
      })),
    ]);
    return new Picker(device, pipelines, slots, ids.createView(), idDepth.createView(), segments);
  }

  encode(
    encoder: GPUCommandEncoder, queue: PickQueue, frame: FrameSnapshot, depth: GPUTextureView,
    splat: SplatBindings | null, layers: ReadonlyMap<number, string>,
    drawIds: ((pass: GPURenderPassEncoder, matrix: GPUBindGroup) => void) | null,
  ): void {
    for (const request of queue.pending) {
      const slot = this.slots.find((entry) => !entry.busy);
      if (!slot) {
        queue.resolve(request, queue.failure(request.command, 'busy'));
        continue;
      }
      const { u, v } = request.command;
      const [x, y] = pickPixel(u, v, frame.internalW, frame.internalH);
      if (drawIds) {
        this.device.queue.writeBuffer(slot.matrix, 0, pickMatrix(x, y, frame.internalW, frame.internalH));
        const pass = encoder.beginRenderPass({
          label: '3×3 pick IDs',
          colorAttachments: [{ view: this.ids, clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: this.idDepth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'discard' },
        });
        drawIds(pass, slot.group);
        pass.end();
      }
      this.device.queue.writeBuffer(slot.probe, 0, Uint32Array.of(x, y, frame.internalW, frame.internalH, Number(!!drawIds), 0, 0, 0));
      const pass = encoder.beginComputePass({ label: 'Pick depth and splat transmission' });
      const bind = (entry: typeof entries[number], buffers: Buffers, textures: GPUBindGroupEntry[] = []) => {
        const pipeline = this.pipelines[entry];
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, this.device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [...Object.entries(buffers).map(([index, buffer]) => ({ binding: Number(index), resource: { buffer } })), ...textures],
        }));
      };
      bind('depthProbe', { 0: slot.probe, 3: slot.storage }, [{ binding: 1, resource: depth }, { binding: 2, resource: this.ids }]);
      pass.dispatchWorkgroups(1);
      if (splat) {
        const common = { 0: slot.probe, 3: slot.storage, 4: splat.projected, 5: splat.control, 6: splat.pickSegments ?? this.segments };
        bind('csSplatPickSegment', common);
        pass.dispatchWorkgroupsIndirect(splat.args, 0);
        bind('csSplatPickResolve', { ...common, 7: splat.sortedRefs, 8: splat.pages, 9: splat.layers });
        pass.dispatchWorkgroups(1);
      }
      pass.end();
      encoder.copyBufferToBuffer(slot.storage, 0, slot.readback, 0, readbackSize);
      request.submitted = true;
      slot.busy = true;
      this.encoded.push({ slot, request, frame, x, y, layers });
    }
  }

  afterSubmit(queue: PickQueue, featureKey: (featureId: number) => FeatureKey | undefined): void {
    for (const item of this.encoded.splice(0)) {
      const { slot, request, frame, x, y, layers } = item;
      void slot.readback.mapAsync(GPUMapMode.READ).then(() => {
        try {
          const mapped = slot.readback.getMappedRange();
          const words = new Uint32Array(mapped), depths = new Float32Array(mapped);
          const result = queue.failure(request.command, undefined, frame.frameId);
          if (words[27] === 1 && depths[29]! > 0) {
            Object.assign(result, unprojectPixel(frame, x, y, depths[29]!), {
              hit: true, kind: 'splats', layerId: layers.get(words[30]!) ?? null, approximate: true,
            });
          } else if (words[27] === 0) {
            const pixel = chooseDepth(depths);
            if (pixel >= 0 && words[9 + pixel * 2]) {
              const payload = words[9 + pixel * 2]! - 1;
              const tag = words[10 + pixel * 2]!;
              const mesh = tag >>> 30 === 1;
              const layerId = layers.get((tag >>> 16) & 0x3fff) ?? null;
              Object.assign(result, unprojectPixel(frame, x + pixel % 3 - 1, y + Math.floor(pixel / 3) - 1, depths[pixel]!), {
                hit: true, kind: mesh ? 'mesh' : 'points', layerId,
                featureId: mesh && layerId !== null ? payload : null, featureKey: mesh && layerId !== null ? featureKey(payload) ?? null : null,
                approximate: false,
              });
            }
          }
          queue.resolve(request, result);
        } finally {
          slot.readback.unmap();
        }
      }).catch(() => queue.resolve(request, queue.failure(request.command, 'device_lost', frame.frameId)))
        .finally(() => { slot.busy = false; });
    }
  }

  abortFrame(queue: PickQueue) {
    for (const { slot, request, frame } of this.encoded.splice(0)) {
      slot.busy = false;
      queue.resolve(request, queue.failure(request.command, 'cancelled', frame.frameId));
    }
  }
}

