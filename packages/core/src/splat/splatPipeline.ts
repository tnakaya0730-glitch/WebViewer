import type { SplatShDegree, SplatTelemetry, ViewerSettings } from '../api/types';
import type { Camera64 } from '../camera/camera64';
import { SplatLayoutConstants as layout } from '../contracts/splat';
import { actualShDegree, ArenaPageAllocator, MAX_SCAN_ELEMENTS, PAGE_ELEMENTS, SCAN_TILE } from '../gpu/arenaAllocator';
import type { FrameContext } from '../gpu/frameContext';
import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { computeCameraRelativeMatrix } from '../scene/chunkTransform';
import { CpuSplatSort, keyRange, type CpuSortData, type CpuSortRequest, type CpuSortResult, type CpuSortView } from './cpuSplatSort';
import {
  bufferGroup, computePipelines, CONTROL_BYTES, DRAW_OFFSET, GpuRadixSort, makeArguments, shaderModule,
  SPLAT_TILE, STATS_OFFSET, workBuffer, type RadixWork,
} from './gpuRadixSort';
import { PROJECTED_SPLAT } from './splatPacking';
import { createSyntheticSplats, type SplatDataset } from './syntheticSplats';
import blockScan from './shaders/blockScan.wgsl?raw';
import common from './shaders/common.wgsl?raw';
import cull from './shaders/cull.wgsl?raw';
import project from './shaders/project.wgsl?raw';
import raster from './shaders/raster.wgsl?raw';
import scan from './shaders/scan.wgsl?raw';

const prepassEntries = ['csCullCount', 'csScanBlocks', 'csScanSuper', 'csAddSuper', 'csCompact'] as const;
const projectEntries = ['csProjectSh0', 'csProjectSh3'] as const;
const blocksPerPage = PAGE_ELEMENTS / SPLAT_TILE;
const readbackCount = 3;
let nextGeneration = 0;

interface State {
  data: SplatDataset;
  degree: SplatShDegree;
  order: RadixWork;
  prepass: Record<typeof prepassEntries[number], GPUBindGroup>;
  project: Map<GPUBuffer, GPUBindGroup>;
  raster: readonly [GPUBindGroup, GPUBindGroup];
  chunkTable: GPUBuffer;
  cpuRefs: GPUBuffer;
  dispose(): void;
}

interface Readback {
  buffer: GPUBuffer;
  busy: boolean;
}

export class SplatPipeline {
  private readonly a: ArenaPageAllocator;
  private readonly b: ArenaPageAllocator;
  private readonly c: ArenaPageAllocator;
  private readonly fixedCount: number | null;
  private pageSlots: number[] = [];
  private spareSlots: number[] = [];
  private retire: Promise<void> | null = null;
  private readonly stats = new Uint32Array(4);
  private statsFrame = 0;
  private readonly frameData = new Float32Array(24);
  private readonly uniformBytes = new ArrayBuffer(32);
  private readonly uniformWords = new Uint32Array(this.uniformBytes);
  private readonly uniformFloats = new Float32Array(this.uniformBytes);
  private state: State | null = null;
  private sortedRefs: GPUBuffer | null = null;
  private source: SplatDataset | null = null;
  private lastBackend: ViewerSettings['splatSortBackend'] | null = null;
  private lastSortAt = -Infinity;
  private sortTimes: number[] = [];
  private sortMs: number | null = null;
  private uploadMs: number | null = null;
  private frame = 0;
  private lastOrderFrame = 0;
  private sortFrames = 0;
  private skippedFrames = 0;
  private generation = 0;
  private cpuDataReady = false;
  private cpuInFlight = false;
  private cpuResult: CpuSortResult | null = null;
  private cpuShared: Uint32Array<SharedArrayBuffer> | undefined;
  private cpuLocal: CpuSplatSort | null = null;
  private forceCpuSort = false;
  private lastCpuView: Float32Array<ArrayBuffer> | null = null;
  private closing = false;
  private epoch = 0;
  private readback: Readback | undefined;

  private readonly acceptSort = ({ data }: MessageEvent<CpuSortResult>) => {
    if (this.closing || data.generation !== this.generation) return;
    this.cpuInFlight = false;
    this.cpuResult = data;
    this.wake();
  };

  private constructor(
    private readonly device: GPUDevice,
    private readonly tracker: GpuResourceTracker,
    private readonly radix: GpuRadixSort,
    private readonly prepassPipelines: Record<typeof prepassEntries[number], GPUComputePipeline>,
    private readonly projection: Record<typeof projectEntries[number], GPUComputePipeline>,
    private readonly rasterPipeline: GPURenderPipeline,
    private readonly control: GPUBuffer,
    private readonly dispatchArgs: GPUBuffer,
    private readonly frameUniform: GPUBuffer,
    private readonly splatUniform: GPUBuffer,
    private readonly pageUniform: GPUBuffer,
    private readonly activePageUniform: GPUBuffer,
    private readonly readbacks: Readback[],
    private readonly port: MessagePort | null,
    private readonly useShared: boolean,
    private readonly wake: () => void,
    readonly arenaBudgetMb: number | null,
  ) {
    this.fixedCount = arenaBudgetMb === null ? null : Math.floor(1_000_000 + Math.max(0, arenaBudgetMb - 512) / 512 * 1_500_000);
    const options = { fixed: this.fixedCount !== null };
    this.a = new ArenaPageAllocator(device, tracker, 'Splat Stream A', layout.streamABytes, options);
    this.b = new ArenaPageAllocator(device, tracker, 'Splat Stream B', layout.streamBBytes, options);
    this.c = new ArenaPageAllocator(device, tracker, 'Splat Stream C', layout.streamCSh3StrideBytes, options);
    port?.addEventListener('message', this.acceptSort);
    port?.start();
  }

  static async create(
    device: GPUDevice, tracker: GpuResourceTracker, color: GPUTextureFormat, depth: GPUTextureFormat,
    diagnostics: string[], port: MessagePort | null, useShared: boolean, wake: () => void, arenaBudgetMb: number | null,
  ): Promise<SplatPipeline> {
    const [radix, cullPipelines, scans, projection, rasterModule] = await Promise.all([
      GpuRadixSort.create(device, tracker, diagnostics),
      computePipelines(device, common + cull, ['csCullCount', 'csCompact'], diagnostics),
      computePipelines(device, common + scan + blockScan, ['csScanBlocks', 'csScanSuper', 'csAddSuper'], diagnostics),
      computePipelines(device, common + project, projectEntries, diagnostics),
      shaderModule(device, 'splatRaster', common + raster, diagnostics),
    ]);
    const blend = { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } as const;
    const rasterPipeline = await device.createRenderPipelineAsync({
      label: 'splatRaster', layout: 'auto',
      vertex: { module: rasterModule, entryPoint: 'vsSplat' },
      fragment: { module: rasterModule, entryPoint: 'fsSplat', targets: [{ format: color, blend: { color: blend, alpha: blend } }] },
      primitive: { topology: 'triangle-strip' },
      depthStencil: { format: depth, depthWriteEnabled: false, depthCompare: 'greater' },
    });
    const usage = GPUBufferUsage;
    const make = (label: string, bytes: number, flags: GPUBufferUsageFlags) => workBuffer(tracker, label, bytes, flags);
    const uniform = (label: string, bytes: number) => make(label, bytes, usage.UNIFORM | usage.COPY_DST);
    const [control, dispatchArgs, frameUniform, splatUniform, pageUniform, activePageUniform, readbacks] = await Promise.all([
      make('controlAndStats', CONTROL_BYTES, usage.STORAGE | usage.COPY_DST | usage.COPY_SRC | usage.INDIRECT),
      make('Splat dispatch arguments', 32, usage.INDIRECT | usage.COPY_DST),
      uniform('Splat frame uniforms', 96),
      uniform('Splat settings uniforms', 32),
      make('Splat page table', 65536, usage.UNIFORM | usage.COPY_DST | usage.COPY_SRC),
      uniform('Splat active pages', 16384),
      Promise.all(Array.from({ length: readbackCount }, async (_, slot) => ({
        buffer: await make('Splat stats readback ' + slot, CONTROL_BYTES, usage.COPY_DST | usage.MAP_READ),
        busy: false,
      }))),
    ]);
    return new SplatPipeline(device, tracker, radix, { ...cullPipelines, ...scans }, projection, rasterPipeline,
      control, dispatchArgs, frameUniform, splatUniform, pageUniform, activePageUniform, readbacks, port, useShared, wake, arenaBudgetMb);
  }

  isPrepared(settings: ViewerSettings, loaded: SplatDataset | null): boolean {
    const state = this.state;
    const count = this.count(settings, loaded);
    const degree = this.degree(settings, loaded);
    return state !== null && this.source === loaded && state.data.count === count && state.degree === degree;
  }

  private count(settings: ViewerSettings, loaded: SplatDataset | null): number {
    const requested = loaded?.count ?? settings.splatCount;
    return this.fixedCount === null ? requested : Math.min(requested, settings.splatCount, this.fixedCount);
  }

  private degree(settings: ViewerSettings, loaded: SplatDataset | null): SplatShDegree {
    const requested = loaded && !loaded.c ? 0 : settings.splatShDegree;
    return actualShDegree(requested, Math.ceil((this.fixedCount ?? this.count(settings, loaded)) / PAGE_ELEMENTS), this.device.limits);
  }

  async prepare(settings: ViewerSettings, loaded: SplatDataset | null): Promise<void> {
    if (this.isPrepared(settings, loaded)) return;
    const degree = this.degree(settings, loaded);
    const count = this.count(settings, loaded);
    const data = loaded
      ? count === loaded.count ? loaded : {
        ...loaded, count, a: loaded.a.subarray(0, count * 4), b: loaded.b.subarray(0, count * 4),
        c: loaded.c?.subarray(0, count * layout.streamCSh3StrideBytes) ?? null,
        pageChunks: loaded.pageChunks.slice(0, Math.ceil(count / PAGE_ELEMENTS)),
      }
      : createSyntheticSplats(count, degree);
    const pageCount = data.pageChunks.length;
    const totalSlots = pageCount * PAGE_ELEMENTS;
    if (totalSlots > MAX_SCAN_ELEMENTS) throw new RangeError('Splat dataset exceeds the 4,194,304 element scan limit.');
    const available = [...this.pageSlots, ...this.spareSlots];
    const need = pageCount - available.length;
    if (need > this.a.reusablePages && this.retire) await this.retire;
    if (need > 0) {
      const capacity = this.fixedCount === null
        ? this.a.pageCapacity + Math.max(0, need - this.a.reusablePages)
        : Math.ceil(this.fixedCount / PAGE_ELEMENTS);
      await this.a.reserve(capacity);
      await this.b.reserve(this.a.pageCapacity);
    }
    // Hold spare pages when preparation is superseded before a new order is submitted.
    // The next sort retires them, after which they may return to the free list.
    for (let i = 0; i < need; i++) {
      const slot = this.a.allocate().pageSlot;
      available.push(slot);
      this.spareSlots.push(slot);
    }
    available.sort((a, b) => a - b);
    const slots = available.slice(0, pageCount);
    const highestSlot = slots.at(-1)!;
    let order: RadixWork | undefined;
    const buffers: GPUBuffer[] = [];
    let released = false;
    const dispose = () => {
      released = true;
      order?.dispose();
      for (const buffer of buffers) this.tracker.destroy(buffer);
    };
    try {

      if (degree === 3) await this.c.reserve(this.fixedCount === null ? highestSlot + 1 : this.a.pageCapacity);
      const usage = GPUBufferUsage;
      const s = usage.STORAGE;
      const make = async (label: string, bytes: number, flags = s) => {
        const buffer = await workBuffer(this.tracker, label, bytes, flags);
        if (released) this.tracker.destroy(buffer);
        else buffers.push(buffer);
        return buffer;
      };
      const blocks = pageCount * blocksPerPage;
      // The dataset changes atomically from the renderer's perspective. Submitted GPU work retains its buffers.
      this.state?.dispose();
      this.state = null;
      order = await this.radix.prepare(totalSlots, this.control, this.dispatchArgs);
      const [chunkTable, mask, counts, offsets, supers, projected, cpuRefs] = await Promise.all([
        make('Splat ChunkTable', data.chunks.length * 48, s | usage.COPY_DST),
        make('Splat visibility bitmask', totalSlots / 8),
        make('Splat block counts', blocks * 4),
        make('Splat block offsets', blocks * 4),
        make('Splat block tile sums', Math.ceil(blocks / SCAN_TILE) * 4),
        make('ProjectedSplat output', totalSlots * PROJECTED_SPLAT.stride),
        make('CPU sortedRefs', totalSlots * 4, s | usage.COPY_DST),
      ]);
      if (this.closing) throw new Error('Splat pipeline is disposed.');
      const p = this.prepassPipelines;
      const group = (pipeline: GPUComputePipeline | GPURenderPipeline, records: Record<number, GPUBuffer>) =>
        bufferGroup(this.device, pipeline, records);
      const pages = { 0: this.frameUniform, 1: this.splatUniform, 2: this.pageUniform, 3: this.activePageUniform };
      const prepass = {
        csCullCount: group(p.csCullCount, { ...pages, 4: this.a.buffer, 5: this.b.buffer, 6: chunkTable, 7: mask, 8: counts }),
        csScanBlocks: group(p.csScanBlocks, { 1: this.splatUniform, 4: counts, 5: offsets, 6: supers }),
        csScanSuper: group(p.csScanSuper, { 1: this.splatUniform, 6: supers, 7: this.control }),
        csAddSuper: group(p.csAddSuper, { 1: this.splatUniform, 5: offsets, 6: supers }),
        csCompact: group(p.csCompact, {
          ...pages, 4: this.a.buffer, 6: chunkTable, 9: mask, 10: offsets, 11: this.control,
          12: order.keys[0], 13: order.refs[0],
        }),
      };
      const project = new Map<GPUBuffer, GPUBindGroup>();
      const pipeline = this.projectPipeline(degree);
      for (const refs of [...order.refs, cpuRefs]) {
        const bindings: Record<number, GPUBuffer> = {
          0: this.frameUniform, 1: this.splatUniform, 2: this.pageUniform, 4: this.a.buffer, 5: this.b.buffer, 6: chunkTable,
          7: refs, 8: projected, 9: this.control,
        };
        if (degree === 3) bindings[10] = this.c.buffer;
        project.set(refs, group(pipeline, bindings));
      }
      const rasterBindings = { 0: this.frameUniform, 4: projected };
      const raster = [group(this.rasterPipeline, rasterBindings), group(this.rasterPipeline, rasterBindings)] as const;
      this.uploadData(data, degree, slots);
      if (degree === 0 && this.fixedCount === null) this.c.dispose();
      this.pageSlots = slots;
      this.spareSlots = available.slice(pageCount);
      this.state = { data, degree, order, prepass, project, raster, chunkTable, cpuRefs, dispose };
      this.source = loaded;
      this.stats.set([0, data.count, 0, 0]);
      this.lastBackend = null;
      this.sortTimes = [];
      this.sortFrames = 0;
      this.skippedFrames = 0;
      this.generation = ++nextGeneration;
    } catch (error) {
      dispose();
      throw error;
    }
  }

  private uploadData(data: SplatDataset, degree: SplatShDegree, slots: number[]): void {
    const queue = this.device.queue;
    const table = new Uint32Array((Math.max(...slots) + 1) * 4);
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i]!;
      const offset = i * PAGE_ELEMENTS;
      const count = Math.min(PAGE_ELEMENTS, data.count - offset);
      queue.writeBuffer(this.a.buffer, slot * PAGE_ELEMENTS * 16, data.a, offset * 4, count * 4);
      queue.writeBuffer(this.b.buffer, slot * PAGE_ELEMENTS * 16, data.b, offset * 4, count * 4);
      if (degree === 3 && data.c) queue.writeBuffer(this.c.buffer, slot * PAGE_ELEMENTS * 48, data.c, offset * 48, count * 48);
      table.set([0, slot * PAGE_ELEMENTS, count, data.pageChunks[i]!], slot * 4);
    }
    queue.writeBuffer(this.pageUniform, 0, table);
    queue.writeBuffer(this.activePageUniform, 0, Uint32Array.from(slots));
    queue.writeBuffer(this.control, 0, makeArguments(0));
    queue.writeBuffer(this.dispatchArgs, 0, makeArguments(0).subarray(0, 8));
  }

  private projectPipeline(degree: SplatShDegree) {
    return degree === 3 ? this.projection.csProjectSh3 : this.projection.csProjectSh0;
  }

  private startCpuData(state: State): void {
    this.cpuDataReady = true;
    const shared = this.useShared && this.port !== null && typeof SharedArrayBuffer !== 'undefined';
    const make = (source: ArrayLike<number>): Uint32Array => {
      if (!shared) return new Uint32Array(source);
      const array = new Uint32Array(new SharedArrayBuffer(source.length * 4));
      array.set(source);
      return array;
    };
    const payload: CpuSortData = {
      streamA: make(state.data.a), streamB: make(state.data.b),
      pageSlots: make(this.pageSlots), pageChunks: make(state.data.pageChunks),
      sharedOutput: shared ? new Uint32Array(new SharedArrayBuffer(state.data.count * 4)) : undefined,
    };
    this.cpuShared = payload.sharedOutput;
    if (this.port) {
      const request: CpuSortRequest = { type: 'dataset', generation: this.generation, data: payload };
      const transfer = shared ? [] : [payload.streamA.buffer, payload.streamB.buffer, payload.pageSlots.buffer, payload.pageChunks.buffer] as ArrayBuffer[];
      this.port.postMessage(request, transfer);
    } else {
      this.cpuLocal = new CpuSplatSort(payload);
    }
  }

  private startCpuSort(view: CpuSortView) {
    const request: CpuSortRequest = { type: 'sort', generation: this.generation, frame: this.frame, view };
    this.cpuInFlight = true;
    if (this.port) {
      this.port.postMessage(request);
    } else {
      const sorter = this.cpuLocal!;
      setTimeout(() => {
        if (this.closing || request.generation !== this.generation) return;
        const start = performance.now();
        const refs = new Uint32Array(sorter.sort(view));
        this.acceptSort({ data: {
          generation: request.generation, frame: request.frame, refs, count: refs.length, sortMs: performance.now() - start,
        } } as MessageEvent<CpuSortResult>);
      }, 0);
    }
  }

  private applyCpuSort(state: State): boolean {
    const result = this.cpuResult;
    if (!result) return false;
    this.cpuResult = null;
    const start = performance.now();
    const refs = result.refs ?? this.cpuShared;
    if (refs && result.count) {
      // writeBuffer snapshots the bytes before the sort worker can receive another request.
      this.device.queue.writeBuffer(state.cpuRefs, 0, refs.subarray(0, result.count) as Uint32Array<ArrayBuffer>);
    }
    const argumentsData = makeArguments(result.count);
    this.device.queue.writeBuffer(this.control, 0, argumentsData);
    this.device.queue.writeBuffer(this.dispatchArgs, 0, argumentsData.subarray(0, 8));
    this.sortedRefs = state.cpuRefs;
    this.sortMs = result.sortMs;
    this.uploadMs = performance.now() - start;
    this.lastOrderFrame = result.frame;
    return true;
  }

  private writeView(
    state: State, camera: Camera64, settings: ViewerSettings, width: number, height: number,
  ): CpuSortView {
    const view = camera.getViewRotationMatrix();
    const tanY = Math.fround(Math.tan(camera.fovYRad / 2));
    const tanX = Math.fround(tanY * width / height);
    const near = Math.fround(camera.near);
    const guardband = Math.fround(settings.splatSortThrottleHz ? 1.2 : 1);
    const { min, max } = state.data.bounds;
    const farBoundSq = min.reduce((sum, v, i) => sum + Math.max(
      Math.abs(v - camera.position[i]!), Math.abs(max[i]! - camera.position[i]!),
    ) ** 2, 0);
    const [l0, l1] = keyRange(near, farBoundSq);
    this.frameData.set(view);
    this.frameData.set([width, height, width / (2 * tanX), height / (2 * tanY), tanX, tanY, near, 0], 16);
    this.uniformWords.set([this.pageSlots.length, this.pageSlots.length * PAGE_ELEMENTS, settings.splatSortKeyBits, 0]);
    this.uniformFloats.set([l0, l1, guardband, Math.max(width, height) * 0.5], 4);
    const rows = new Float32Array(state.data.chunks.length * 12);
    for (const [i, chunk] of state.data.chunks.entries()) computeCameraRelativeMatrix(chunk, camera.position, rows, i * 12);
    const queue = this.device.queue;
    queue.writeBuffer(this.splatUniform, 0, this.uniformBytes);
    queue.writeBuffer(this.frameUniform, 0, this.frameData);
    queue.writeBuffer(state.chunkTable, 0, rows);
    return { rows, view, near, tanX, tanY, guardband, l0, l1, keyBits: settings.splatSortKeyBits };
  }

  private recordGpuSort(encoder: GPUCommandEncoder, state: State, frame: FrameContext, settings: ViewerSettings) {
    const blocks = this.pageSlots.length * blocksPerPage;
    const pre = encoder.beginComputePass({ label: 'Splat cull/scan/compact', timestampWrites: frame.writes('splatOrder') });
    for (const entry of prepassEntries) {
      pre.setPipeline(this.prepassPipelines[entry]);
      pre.setBindGroup(0, state.prepass[entry]);
      if (entry === 'csCullCount' || entry === 'csCompact') pre.dispatchWorkgroups(blocksPerPage, this.pageSlots.length);
      else if (entry === 'csScanBlocks') pre.dispatchWorkgroups(Math.ceil(blocks / SCAN_TILE));
      else if (entry === 'csAddSuper') pre.dispatchWorkgroups(Math.ceil(blocks / SPLAT_TILE));
      else pre.dispatchWorkgroups(1);
    }
    pre.end();
    // Preserve usage-scope separation when projection writes statistics and consumes indirect arguments.
    encoder.copyBufferToBuffer(this.control, 0, this.dispatchArgs, 0, 32);
    const sort = encoder.beginComputePass({ label: 'Splat radix sort', timestampWrites: frame.writes('splatSort') });
    this.sortedRefs = state.order.record(sort, settings.splatSortKeyBits);
    sort.end();
    this.lastOrderFrame = this.frame;
  }

  encode(
    encoder: GPUCommandEncoder, camera: Camera64, settings: ViewerSettings, context: FrameContext,
    depth: GPUTextureView, width: number, height: number,
  ): boolean {
    const state = this.state!;
    this.frame++;
    const cpu = settings.splatSortBackend === 'cpu';
    if (this.lastBackend !== settings.splatSortBackend) {
      this.lastBackend = settings.splatSortBackend;
      this.lastSortAt = -Infinity;
      this.sortedRefs = null;
      this.lastCpuView = null;
      this.cpuDataReady = false;
      this.cpuResult = null;
      this.cpuInFlight = false;
      this.generation = ++nextGeneration;
      this.sortMs = null;
      this.uploadMs = null;
    }
    const view = this.writeView(state, camera, settings, width, height);
    const interacting = context.state === 'interacting' || context.simulateInteraction ||
      (settings.scene === 'integrated' && context.state === 'continuous');
    const interval = interacting && settings.splatSortThrottleHz ? 1000 / settings.splatSortThrottleHz : 0;
    const force = context.forceSort || context.state === 'settling';
    const due = force || context.now - this.lastSortAt >= interval;
    let sorted = false;
    if (cpu) {
      this.forceCpuSort ||= force;
      sorted = this.applyCpuSort(state);
      if (!this.cpuDataReady) this.startCpuData(state);
      const signature = new Float32Array(view.rows.length + view.view.length + 5);
      signature.set(view.rows);
      signature.set(view.view, view.rows.length);
      signature.set([view.near, view.tanX, view.tanY, view.guardband, view.keyBits], view.rows.length + view.view.length);
      const changed = !this.lastCpuView || signature.some((value, i) => value !== this.lastCpuView![i]);
      if (!this.cpuInFlight && (this.forceCpuSort || (due && changed))) {
        this.forceCpuSort = false;
        this.lastCpuView = signature;
        this.lastSortAt = context.now;
        this.startCpuSort(view);
      }
    } else if (due || !this.sortedRefs) {
      this.recordGpuSort(encoder, state, context, settings);
      this.lastSortAt = context.now;
      sorted = true;
    }
    const queue = this.device.queue;
    queue.writeBuffer(this.control, STATS_OFFSET, Uint32Array.of(0, state.data.count, 0));
    if (sorted) {
      const retiring = this.spareSlots.length > 0;
      for (const slot of this.spareSlots) this.a.release(slot);
      this.spareSlots = [];
      const epoch = this.a.beginSort();
      if (retiring) this.epoch = epoch;
      this.sortTimes.push(context.now);
      this.sortFrames++;
    } else {
      this.skippedFrames++;
    }
    this.pruneSorts(context.now);
    if (this.sortedRefs) {
      const projection = encoder.beginComputePass({
        label: 'Splat projection', timestampWrites: context.writes('splatProject'),
      });
      projection.setPipeline(this.projectPipeline(state.degree));
      projection.setBindGroup(0, state.project.get(this.sortedRefs)!);
      projection.dispatchWorkgroupsIndirect(this.dispatchArgs, 0);
      projection.end();
      const draw = encoder.beginRenderPass({
        label: 'Splat raster',
        colorAttachments: [{ view: context.currentColorView, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: depth, depthReadOnly: true },
        timestampWrites: context.writes('splatRaster'),
      });
      draw.setViewport(0, 0, width, height, 0, 1);
      draw.setPipeline(this.rasterPipeline);
      draw.setBindGroup(0, state.raster[context.currentColorIndex]);
      draw.drawIndirect(this.control, DRAW_OFFSET);
      draw.end();
    }
    this.readback = this.readbacks.find((slot) => !slot.busy);
    if (this.readback) {
      this.readback.busy = true;
      encoder.copyBufferToBuffer(this.control, 0, this.readback.buffer, 0, CONTROL_BYTES);
    }
    return sorted;
  }

  afterSubmit() {
    const epoch = this.epoch;
    const slot = this.readback;
    const state = this.state;
    const frame = this.frame;
    this.epoch = 0;
    this.readback = undefined;
    if (epoch) {
      const pending = this.device.queue.onSubmittedWorkDone().then(() => this.a.completeSort(epoch), () => {});
      this.retire = pending;
      void pending.then(() => { if (this.retire === pending) this.retire = null; });
    }
    if (slot) {
      void slot.buffer.mapAsync(GPUMapMode.READ).then(() => {
        try {
          // Readback trails submission by several frames and never blocks a new frame.
          if (state === this.state && frame > this.statsFrame) {
            this.statsFrame = frame;
            this.stats.set(new Uint32Array(slot.buffer.getMappedRange(), STATS_OFFSET, 4));
          }
        } finally { slot.buffer.unmap(); }
      }).catch(() => {}).finally(() => { slot.busy = false; });
    }
  }

  get sortedCount(): number { return this.stats[3]!; }

  recordGpuTiming(sortMs: number): void {
    if (this.lastBackend === 'gpu') this.sortMs = sortMs;
  }

  telemetry(width: number, height: number): SplatTelemetry | null {
    const state = this.state;
    if (!state) return null;
    this.pruneSorts(performance.now());
    const area = this.stats[2]! * 16;
    return {
      totalSplats: state.data.count, visibleSplats: this.stats[0]!, culledSplats: this.stats[1]!,
      quadAreaPx: area, overdrawRatio: area / (width * height),
      actualShDegree: state.degree, sortsPerSec: this.sortTimes.length,
      sortSkipRatio: this.skippedFrames / Math.max(1, this.skippedFrames + this.sortFrames),
      sortMs: this.sortMs, uploadMs: this.uploadMs, orderStalenessFrames: this.frame - this.lastOrderFrame,
      loadedAssetName: state.data.name,
    };
  }

  private pruneSorts(now: number): void {
    while (this.sortTimes[0] !== undefined && this.sortTimes[0]! <= now - 1000) this.sortTimes.shift();
  }

  dispose(): void {
    this.closing = true;
    this.port?.removeEventListener('message', this.acceptSort);
    this.state?.dispose();
    this.state = null;
    this.a.dispose();
    this.b.dispose();
    this.c.dispose();
    for (const buffer of [this.control, this.dispatchArgs, this.frameUniform, this.splatUniform, this.pageUniform, this.activePageUniform,
      ...this.readbacks.map(({ buffer }) => buffer)]) this.tracker.destroy(buffer);
  }
}
