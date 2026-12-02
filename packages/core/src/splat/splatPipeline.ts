import type { LayerState, LayerTransform, SplatShDegree, SplatTelemetry, ViewerSettings } from '../api/types';
import type { Camera64 } from '../camera/camera64';
import { SplatLayoutConstants as layout } from '../contracts/splat';
import { actualShDegree, arenaByteLimit, ArenaPageAllocator, MAX_SCAN_ELEMENTS, MAX_STATIC_SCAN_ELEMENTS, PAGE_ELEMENTS, SCAN_TILE } from '../gpu/arenaAllocator';
import type { FrameContext } from '../gpu/frameContext';
import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { isStreamedSplatLayer, type SplatLayer, type SplatRenderLayer, type StreamedSplatLayer } from '../scene/layerManager';
import { composeLayerTransform, transformBounds } from '../scene/layerTransform';
import { computeCameraRelativeMatrix } from '../scene/chunkTransform';
import { CpuSplatSort, keyRange, type CpuSortData, type CpuSortRequest, type CpuSortResult, type CpuSortView } from './cpuSplatSort';
import {
  bufferGroup, computePipelines, CONTROL_BYTES, DRAW_OFFSET, GpuRadixSort, makeArguments, shaderModule,
  SPLAT_TILE, STATS_OFFSET, workBuffer, type RadixWork,
} from './gpuRadixSort';
import { PROJECTED_SPLAT, PROJECTED_SPLAT_WGSL } from './splatPacking';
import { createSyntheticSplats, type SplatDataset } from './syntheticSplats';
import { SplatStreaming } from './splatStreaming';
import {
  fixedSplatCount, MAX_ACTIVE_PAGES, MAX_LOGICAL_PAGES, STATIC_ACTIVE_PAGE_CAPACITY, streamingSplatPageCapacity,
  SUB_PAGE_ELEMENTS, SUB_PAGES_PER_PAGE, type SubPage,
} from './subPageAllocator';
import type { DecodePool } from '../workers/decode';
import type { SogSlice } from './sogFileCache';
import blockScan from './shaders/blockScan.wgsl?raw';
import common from './shaders/common.wgsl?raw';
import cull from './shaders/cull.wgsl?raw';
import project from './shaders/project.wgsl?raw';
import raster from './shaders/raster.wgsl?raw';
import scan from './shaders/scan.wgsl?raw';

const prepassEntries = ['csCullCount', 'csScanBlocks', 'csScanSuper', 'csAddSuper', 'csCompact'] as const;
const projectEntries = ['csProjectSh0', 'csProjectSh3', 'csProjectSh3Split'] as const;
const readbackCount = 3;
let nextGeneration = 0;

export function splatBlockLayout(pageCounts: readonly number[]) {
  let blocks = 0;
  let maxBlocks = 0;
  for (const count of pageCounts) {
    const groups = Math.ceil(count / SPLAT_TILE);
    blocks += groups;
    maxBlocks = Math.max(maxBlocks, groups);
  }
  return {
    blocks, maxBlocks,
    maskBytes: Math.max(1, blocks) * 32,
    blockBytes: Math.max(1, blocks) * Uint32Array.BYTES_PER_ELEMENT,
    superBytes: Math.max(1, Math.ceil(blocks / SCAN_TILE)) * Uint32Array.BYTES_PER_ELEMENT,
  };
}

interface State {
  data: SplatDataset;
  layers: readonly SplatRenderLayer[] | null;
  chunkLayers: number[];
  transforms: (LayerTransform | undefined)[];
  chunks: SplatDataset['chunks'];
  rows: Float32Array<ArrayBuffer>;
  signature: Float32Array<ArrayBuffer>;
  cameraPosition: Float64Array<ArrayBuffer>;
  cpuPageVisibility: Uint8Array<ArrayBuffer>;
  visibleBounds: SplatDataset['bounds'] | null;
  layerStates: (LayerState | undefined)[];
  pageLayers: number[];
  pageCounts: number[];
  pageBases: number[];
  logicalSlots: number[];
  blocks: number;
  maxBlocks: number;
  splitPage: number;
  projected: GPUBuffer;
  pickSegments: GPUBuffer | undefined;
  degree: SplatShDegree;
  requestedDegree: SplatShDegree;
  order: RadixWork;
  prepass: Record<typeof prepassEntries[number], GPUBindGroup>;
  project: Map<GPUBuffer, GPUBindGroup>;
  projectSh0?: Map<GPUBuffer, GPUBindGroup>;
  raster: readonly [GPUBindGroup, GPUBindGroup];
  chunkTable: GPUBuffer;
  cpuRefs: GPUBuffer;
  staticChunks: number;
  dispose(): void;
}

interface Readback {
  buffer: GPUBuffer;
  busy: boolean;
}
interface StaticShUpload {
  base: number;
  sh: Uint8Array<ArrayBuffer> | null;
  offset: number;
  count: number;
}

export class SplatPipeline {
  private readonly a: ArenaPageAllocator;
  private readonly b: ArenaPageAllocator;
  private readonly c: ArenaPageAllocator;
  private readonly cAlt: ArenaPageAllocator;
  private readonly fixedCount: number | null;
  private streaming: SplatStreaming | null = null;
  private streamingEpoch = 0;
  private readonly staticShUploads: StaticShUpload[] = [];
  private nextStaticSh = 0;
  private streamingUploadBytes = 0;
  private readonly shNeutral: Uint8Array<ArrayBuffer> | null;
  private readonly streamingActive: Uint8Array | null;
  private readonly streamingTable: Uint32Array<ArrayBuffer> | null;
  private readonly streamingActiveTable: Uint32Array<ArrayBuffer> | null;
  private readonly statsWrite = new Uint32Array(3);
  private rowsDirty = false;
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
  private source: SplatDataset | readonly SplatRenderLayer[] | null = null;
  private readonly layerWords = new Uint32Array(256 * 4);
  private readonly layerFloats = new Float32Array(this.layerWords.buffer);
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
  private sortedView: Float32Array<ArrayBuffer> | null = null;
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
    private readonly layerUniform: GPUBuffer,
    private readonly readbacks: Readback[],
    private readonly port: MessagePort | null,
    private readonly useShared: boolean,
    private readonly wake: () => void,
    readonly arenaBudgetMb: number | null,
    readonly streamingMode: boolean,
    private readonly decode?: DecodePool,
    private readonly streamingError?: (layer: StreamedSplatLayer, error: unknown) => void,
    reallocated?: () => void,
    readonly residentCountLimit?: number,
    readonly plannedStreamingPages?: number,
  ) {
    const requestedCount = residentCountLimit ?? (arenaBudgetMb === null ? null : fixedSplatCount(arenaBudgetMb));
    this.fixedCount = requestedCount === null ? null : Math.min(requestedCount, streamingMode
      ? Math.min(plannedStreamingPages ?? Infinity, streamingSplatPageCapacity(requestedCount, device.limits)) * PAGE_ELEMENTS
      : 2_500_000);
    this.shNeutral = streamingMode ? new Uint8Array(SUB_PAGE_ELEMENTS * 48).fill(0x80) : null;
    this.streamingActive = streamingMode ? new Uint8Array(MAX_LOGICAL_PAGES) : null;
    this.streamingTable = streamingMode ? new Uint32Array(MAX_LOGICAL_PAGES * 4) : null;
    this.streamingActiveTable = streamingMode ? new Uint32Array(MAX_ACTIVE_PAGES * 4) : null;
    const options = { fixed: this.fixedCount !== null, reallocated };
    this.a = new ArenaPageAllocator(device, tracker, 'Splat Stream A', layout.streamABytes, options);
    this.b = new ArenaPageAllocator(device, tracker, 'Splat Stream B', layout.streamBBytes, options);
    this.c = new ArenaPageAllocator(device, tracker, 'Splat Stream C', layout.streamCSh3StrideBytes, options);
    this.cAlt = new ArenaPageAllocator(device, tracker, 'Splat Stream C continuation', layout.streamCSh3StrideBytes, options);
    port?.addEventListener('message', this.acceptSort);
    port?.start();
  }

  static async create(
    device: GPUDevice, tracker: GpuResourceTracker, color: GPUTextureFormat, depth: GPUTextureFormat,
    diagnostics: string[], port: MessagePort | null, useShared: boolean, wake: () => void, arenaBudgetMb: number | null,
    streamingMode = false, decode?: DecodePool, streamingError?: (layer: StreamedSplatLayer, error: unknown) => void,
    reallocated?: () => void, streamingCount?: number, plannedStreamingPages?: number,
  ): Promise<SplatPipeline> {
    const activePageCapacity = streamingMode ? MAX_ACTIVE_PAGES : STATIC_ACTIVE_PAGE_CAPACITY;
    const cullShader = PROJECTED_SPLAT_WGSL + `const ACTIVE_PAGE_CAPACITY = ${activePageCapacity}u;\n` + common + cull;
    const [radix, cullPipelines, scans, projection, rasterModule] = await Promise.all([
      GpuRadixSort.create(device, tracker, diagnostics),
      computePipelines(device, cullShader, ['csCullCount', 'csCompact'], diagnostics),
      computePipelines(device, common + scan + blockScan, ['csScanBlocks', 'csScanSuper', 'csAddSuper'], diagnostics),
      computePipelines(device, PROJECTED_SPLAT_WGSL + common + project, projectEntries, diagnostics),
      shaderModule(device, 'splatRaster', PROJECTED_SPLAT_WGSL + common + raster, diagnostics),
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
    const [control, dispatchArgs, frameUniform, splatUniform, pageUniform, activePageUniform, layerUniform, readbacks] = await Promise.all([
      make('controlAndStats', CONTROL_BYTES, usage.STORAGE | usage.COPY_DST | usage.COPY_SRC | usage.INDIRECT),
      make('Splat dispatch arguments', 32, usage.INDIRECT | usage.COPY_DST),
      uniform('Splat frame uniforms', 96),
      uniform('Splat settings uniforms', 32),
      make('Splat page table', MAX_LOGICAL_PAGES * 16, usage.UNIFORM | usage.COPY_DST | usage.COPY_SRC),
      uniform('Splat active pages', activePageCapacity * 16),
      uniform('Splat layers', 256 * 16),
      Promise.all(Array.from({ length: readbackCount }, async (_, slot) => ({
        buffer: await make('Splat stats readback ' + slot, CONTROL_BYTES, usage.COPY_DST | usage.MAP_READ),
        busy: false,
      }))),
    ]);
    return new SplatPipeline(device, tracker, radix, { ...cullPipelines, ...scans }, projection, rasterPipeline,
      control, dispatchArgs, frameUniform, splatUniform, pageUniform, activePageUniform, layerUniform, readbacks, port,
      useShared, wake, arenaBudgetMb, streamingMode, decode, streamingError, reallocated, streamingCount, plannedStreamingPages);
  }

  isPrepared(settings: ViewerSettings, source: SplatDataset | readonly SplatRenderLayer[] | null): boolean {
    const state = this.state;
    if (!state || !this.usesSource(source)) return false;
    if (this.streamingMode) return state.requestedDegree === settings.splatShDegree;
    const legacy = this.isLayers(source) ? source.length === 1 && source[0]?.legacy && !isStreamedSplatLayer(source[0])
      ? source[0].dataset : undefined : source;
    if (legacy === undefined) return state.requestedDegree === settings.splatShDegree;
    const count = this.count(settings, legacy);
    return state.data.count === count && state.degree === this.degree(settings, legacy, Math.ceil(count / PAGE_ELEMENTS));
  }

  get filePlanningCapacity(): { activeStreamingPages?: number; arenaPages?: number; shPages?: number } {
    if (this.streamingMode) return { activeStreamingPages: Math.ceil(this.fixedCount! / PAGE_ELEMENTS) };
    if (this.fixedCount === null) return { arenaPages: this.a.pageCapacity, shPages: this.c.pageCapacity + this.cAlt.pageCapacity };
    return {};
  }

  usesSource(source: SplatDataset | readonly SplatRenderLayer[] | null): boolean {
    if (this.source === source) return true;
    const layers = this.state?.layers;
    return this.isLayers(source) && layers?.length === source.length && layers.every((layer, index) => {
      const next = source[index]!;
      return layer.id === next.id && layer.layerSlot === next.layerSlot && layer.dataset === next.dataset &&
        layer.legacy === next.legacy && layer.preset === next.preset;
    });
  }

  private isLayers(source: SplatDataset | readonly SplatRenderLayer[] | null): source is readonly SplatRenderLayer[] {
    return Array.isArray(source);
  }

  private count(settings: ViewerSettings, loaded: SplatDataset | null): number {
    const requested = loaded?.count ?? settings.splatCount;
    return this.fixedCount === null ? requested : Math.min(requested, settings.splatCount, this.fixedCount);
  }

  private degree(settings: ViewerSettings, loaded: SplatDataset | null, pages: number): SplatShDegree {
    const requested = loaded && !loaded.c ? 0 : settings.splatShDegree;
    return actualShDegree(requested, this.fixedCount === null ? pages : Math.ceil(this.fixedCount / PAGE_ELEMENTS), this.device.limits);
  }

  async prepareStatic(settings: ViewerSettings, source: SplatDataset | readonly SplatRenderLayer[] | null,
    setTruncated?: (id: string, truncated: boolean) => void, donors: readonly SplatPipeline[] = [], replacementId?: string): Promise<void> {
    if (this.isPrepared(settings, source)) return;
    if (this.streaming && this.state && this.usesSource(source)) {
      if (settings.splatShDegree === 0) {
        this.streaming.cancelSh3Restream();
        this.staticShUploads.length = 0;
        this.state.requestedDegree = this.state.degree = 0;
      } else {
        await this.prepareStreamingSh3(this.state);
      }
      return;
    }
    let data: SplatDataset;
    let degree: SplatShDegree;
    let layers: readonly SplatRenderLayer[] | null = null;
    const streamed: StreamedSplatLayer[] = [];
    const chunkLayers: number[] = [];
    const pageLayers: number[] = [];
    const pageCounts: number[] = [];
    const pageBases: number[] = [];
    if (this.isLayers(source)) {
      layers = source;
      const scanLimit = this.streamingMode ? MAX_SCAN_ELEMENTS : MAX_STATIC_SCAN_ELEMENTS;
      const plannedFile = source.some(({ dataset }) => 'pageChunks' in dataset && dataset.sourceSplatCount !== undefined);
      let limit = this.fixedCount === null ? scanLimit : Math.min(
        source[0]?.legacy && !plannedFile ? settings.splatCount : scanLimit, this.fixedCount,
      );
      if (this.streamingMode) {
        const physical = Math.ceil(this.fixedCount! / PAGE_ELEMENTS);
        // Keep space for incremental loads when a static preset could consume the entire arena.
        limit = Math.min(limit, (physical - Math.ceil(physical / 4)) * PAGE_ELEMENTS);
      }
      const parts: { layer: SplatLayer; count: number; pages: number }[] = [];
      for (const layer of source) {
        if (isStreamedSplatLayer(layer)) { streamed.push(layer); continue; }
        const count = Math.min(limit, layer.dataset.count);
        if (count < layer.dataset.count && replacementId !== undefined && layer.id !== replacementId) {
          const donor = donors.find((source) => source.state?.layers?.some(({ id, dataset }) => id === layer.id && dataset === layer.dataset));
          const resident = donor?.staticRanges(layer.layerSlot).reduce((sum, range) => sum + range.count, 0) ?? 0;
          if (count < resident) throw new Error('The replacement would truncate another splat layer.');
        }
        const pages = Math.ceil(count / PAGE_ELEMENTS);
        if (count) parts.push({ layer, count, pages });
        setTruncated?.(layer.id, count < layer.dataset.count);
        limit -= count;
      }
      const total = parts.reduce((sum, part) => sum + part.count, 0);
      degree = settings.splatShDegree === 3 && parts.some(({ layer }) => layer.dataset.c) ? 3 : 0;
      if (this.streamingMode) degree = settings.splatShDegree;
      else if (!plannedFile && source.length === 1 && source[0]?.legacy && !isStreamedSplatLayer(source[0])) {
        degree = this.degree(settings, source[0].dataset, Math.ceil(total / PAGE_ELEMENTS));
      }
      const single = parts.length === 1 ? parts[0] : undefined;
      const a = single ? single.layer.dataset.a.subarray(0, total * 4) : new Uint32Array(total * 4);
      const b = single ? single.layer.dataset.b.subarray(0, total * 4) : new Uint32Array(total * 4);
      const c = degree === 0 ? null : single && single.layer.dataset.c ? single.layer.dataset.c.subarray(0, total * 48)
        : new Uint8Array(total * 48).fill(0x80);
      const chunks: SplatDataset['chunks'] = [];
      const pageChunks: number[] = [];
      let offset = 0;
      for (const { layer, count, pages } of parts) {
        const dataset = layer.dataset;
        if (!single) {
          a.set(dataset.a.subarray(0, count * 4), offset * 4);
          b.set(dataset.b.subarray(0, count * 4), offset * 4);
          if (c && dataset.c) c.set(dataset.c.subarray(0, count * 48), offset * 48);
        }
        const chunkOffset = chunks.length;
        chunks.push(...dataset.chunks);
        for (const _ of dataset.chunks) chunkLayers.push(layer.layerSlot);
        for (let page = 0; page < pages; page++) {
          const base = offset + page * PAGE_ELEMENTS;
          const countInChunk = Math.min(PAGE_ELEMENTS, count - page * PAGE_ELEMENTS);
          // Multiple small layers share a physical arena page. Each logical page
          // still owns one chunk transform and one layer slot.
          const unit = this.streamingMode ? SUB_PAGE_ELEMENTS : PAGE_ELEMENTS;
          for (let local = 0; local < countInChunk;) {
            const start = base + local;
            const countInEntry = Math.min(countInChunk - local, unit - start % unit);
            pageChunks.push(chunkOffset + dataset.pageChunks[page]!);
            pageLayers.push(layer.layerSlot);
            pageCounts.push(countInEntry);
            pageBases.push(start);
            local += countInEntry;
          }
        }
        offset += count;
      }
      data = { count: total, a, b, c, chunks, pageChunks, bounds: (parts[0]?.layer ?? streamed[0])!.dataset.bounds,
        name: single?.layer.dataset.name ?? streamed[0]?.dataset.name ?? null };
    } else {
      const count = this.count(settings, source);
      degree = this.degree(settings, source, Math.ceil(count / PAGE_ELEMENTS));
      data = source
        ? count === source.count ? source : {
          ...source, count, a: source.a.subarray(0, count * 4), b: source.b.subarray(0, count * 4),
          c: source.c?.subarray(0, count * 48) ?? null, pageChunks: source.pageChunks.slice(0, Math.ceil(count / PAGE_ELEMENTS)),
        }
        : createSyntheticSplats(count, degree);
      for (let i = 0; i < data.pageChunks.length; i++) {
        pageLayers.push(0);
        pageBases.push(i * PAGE_ELEMENTS);
        pageCounts.push(Math.min(PAGE_ELEMENTS, count - i * PAGE_ELEMENTS));
      }
    }
    const pageCount = Math.ceil(data.count / PAGE_ELEMENTS);
    const capacity = this.streamingMode ? Math.ceil(this.fixedCount! / PAGE_ELEMENTS) : pageCount;
    const totalSlots = capacity * PAGE_ELEMENTS;
    const { blocks, maxBlocks, maskBytes, blockBytes, superBytes } = this.streamingMode
      ? splatBlockLayout(Array<number>(MAX_ACTIVE_PAGES).fill(SUB_PAGE_ELEMENTS)) : splatBlockLayout(pageCounts);
    // The radix domain is physical capacity. Culling rounds each logical page independently.
    const activePageCapacity = this.streamingMode ? MAX_ACTIVE_PAGES : STATIC_ACTIVE_PAGE_CAPACITY;
    if (pageCounts.length > activePageCapacity || pageCounts.some((count) => !Number.isInteger(count) || count <= 0 ||
        count > (this.streamingMode ? SUB_PAGE_ELEMENTS : PAGE_ELEMENTS)) ||
        pageCounts.reduce((sum, count) => sum + count, 0) !== data.count || blocks === 0 || Math.ceil(blocks / SCAN_TILE) > SCAN_TILE) {
      throw new RangeError('Splat culling layout exceeds its page or scan capacity.');
    }
    const scanLimit = this.streamingMode ? MAX_SCAN_ELEMENTS : MAX_STATIC_SCAN_ELEMENTS;
    if (totalSlots > scanLimit) throw new RangeError(`Splat dataset exceeds the ${scanLimit} element scan limit.`);
    const available = [...this.pageSlots, ...this.spareSlots];
    const need = this.streamingMode ? 0 : pageCount - available.length;
    if (need > this.a.reusablePages && this.retire) await this.retire;
    if (need > 0 || (this.streamingMode && this.a.pageCapacity === 0)) {
      const capacity = this.fixedCount === null
        ? this.a.pageCapacity + Math.max(0, need - this.a.reusablePages)
        : this.streamingMode ? totalSlots / PAGE_ELEMENTS : Math.ceil(this.fixedCount / PAGE_ELEMENTS);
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
    const slots = this.streamingMode ? Array.from({ length: pageCount }, (_, i) => i) : available.slice(0, pageCount);
    const highestSlot = slots.at(-1) ?? 0;
    let order: RadixWork | undefined;
    const buffers: GPUBuffer[] = [];
    let released = false;
    const dispose = () => {
      released = true;
      order?.dispose();
      for (const buffer of buffers) this.tracker.destroy(buffer);
    };
    try {
      const cPages = Math.floor(arenaByteLimit(this.device.limits) / (PAGE_ELEMENTS * layout.streamCSh3StrideBytes));
      const cRequired = this.fixedCount === null ? highestSlot + 1 : this.a.pageCapacity;
      const splitPage = degree === 3 && cRequired > cPages ? cPages : 0;
      if (degree === 3) {
        await this.c.reserve(splitPage || cRequired);
        if (splitPage) await this.cAlt.reserve(cRequired - splitPage);
      }
      const usage = GPUBufferUsage;
      const s = usage.STORAGE;
      const make = async (label: string, bytes: number, flags = s) => {
        const buffer = await workBuffer(this.tracker, label, bytes, flags);
        if (released) this.tracker.destroy(buffer);
        else buffers.push(buffer);
        return buffer;
      };
      const logicalSlots = layers ? pageBases.map((_, index) => index) : slots;
      this.streaming?.dispose();
      this.streaming = null;
      this.staticShUploads.length = 0;
      if (this.streamingMode) await this.device.queue.onSubmittedWorkDone();
      // The dataset changes atomically from the renderer's perspective. Submitted GPU work retains its buffers.
      this.state?.dispose();
      this.state = null;
      order = await this.radix.prepare(totalSlots, this.control, this.dispatchArgs);
      const staticChunks = data.chunks.length;
      const chunkCapacity = this.streamingMode ? Math.max(MAX_ACTIVE_PAGES, staticChunks + capacity * SUB_PAGES_PER_PAGE) : staticChunks;
      const [chunkTable, mask, counts, offsets, supers, projected, cpuRefs, pickSegments] = await Promise.all([
        make('Splat ChunkTable', chunkCapacity * 48, s | usage.COPY_DST),
        make('Splat visibility bitmask', maskBytes),
        make('Splat block counts', blockBytes),
        make('Splat block offsets', blockBytes),
        make('Splat block tile sums', superBytes),
        make('ProjectedSplat output', totalSlots * PROJECTED_SPLAT.stride),
        make('CPU sortedRefs', this.streamingMode ? 4 : totalSlots * 4, s | usage.COPY_DST),
        totalSlots > MAX_STATIC_SCAN_ELEMENTS ? make('Splat pick segment log-transmission', totalSlots / SPLAT_TILE * 4) : undefined,
      ]);
      if (this.closing) throw new Error('Splat pipeline is disposed.');
      if (mask.size < blocks * 32 || Math.min(counts.size, offsets.size) < blocks * 4 ||
          supers.size < Math.ceil(blocks / SCAN_TILE) * 4) {
        throw new RangeError('Splat culling buffers cannot address every logical block.');
      }
      const p = this.prepassPipelines;
      const group = (pipeline: GPUComputePipeline | GPURenderPipeline, records: Record<number, GPUBuffer>) =>
        bufferGroup(this.device, pipeline, records);
      const pages = { 0: this.frameUniform, 1: this.splatUniform, 2: this.pageUniform, 3: this.activePageUniform };
      const prepass = {
        csCullCount: group(p.csCullCount, { ...pages, 4: this.a.buffer, 5: this.b.buffer, 6: chunkTable, 7: mask, 8: counts, 14: this.layerUniform }),
        csScanBlocks: group(p.csScanBlocks, { 1: this.splatUniform, 4: counts, 5: offsets, 6: supers }),
        csScanSuper: group(p.csScanSuper, { 1: this.splatUniform, 6: supers, 7: this.control }),
        csAddSuper: group(p.csAddSuper, { 1: this.splatUniform, 5: offsets, 6: supers }),
        csCompact: group(p.csCompact, {
          ...pages, 4: this.a.buffer, 6: chunkTable, 9: mask, 10: offsets, 11: this.control,
          12: order.keys[0], 13: order.refs[0],
        }),
      };
      const project = new Map<GPUBuffer, GPUBindGroup>();
      const projectSh0 = this.streamingMode && degree === 3 ? new Map<GPUBuffer, GPUBindGroup>() : undefined;
      const pipeline = this.projectPipeline(degree, splitPage);
      for (const refs of this.streamingMode ? order.refs : [...order.refs, cpuRefs]) {
        const bindings: Record<number, GPUBuffer> = {
          0: this.frameUniform, 1: this.splatUniform, 2: this.pageUniform, 4: this.a.buffer, 5: this.b.buffer, 6: chunkTable,
          7: refs, 8: projected, 9: this.control, 14: this.layerUniform,
        };
        projectSh0?.set(refs, group(this.projection.csProjectSh0, bindings));
        if (degree === 3) bindings[10] = this.c.buffer;
        if (splitPage) bindings[11] = this.cAlt.buffer;
        project.set(refs, group(pipeline, bindings));
      }
      const rasterBindings = { 0: this.frameUniform, 4: projected };
      const raster = [group(this.rasterPipeline, rasterBindings), group(this.rasterPipeline, rasterBindings)] as const;
      const transfer = donors.length ? this.device.createCommandEncoder({ label: 'Transfer resident replacement splats' }) : null;
      this.uploadData(data, degree, slots, logicalSlots, pageLayers, pageCounts, pageBases, splitPage, layers, transfer, donors);
      if (this.streamingMode) {
        this.streamingActive!.fill(0);
        this.streamingTable!.fill(0);
        this.streamingActiveTable!.fill(0);
        this.streaming = new SplatStreaming(streamed, capacity * SUB_PAGES_PER_PAGE, pageCount * SUB_PAGES_PER_PAGE,
          logicalSlots.length, data.count, this.decode!, this.wake, this.streamingError ?? (() => {}));
      }
      if (degree === 0 && this.fixedCount === null) this.c.dispose();
      if (!splitPage && this.fixedCount === null) this.cAlt.dispose();
      this.pageSlots = slots;
      this.spareSlots = this.streamingMode ? [] : available.slice(pageCount);
      const rows = new Float32Array(chunkCapacity * 12);
      this.state = { data, layers, pageLayers, pageCounts, pageBases, logicalSlots,
        blocks: this.streamingMode ? splatBlockLayout(pageCounts).blocks : blocks, maxBlocks, splitPage,
        chunkLayers, projected, pickSegments, degree, requestedDegree: settings.splatShDegree, order, prepass, project, raster, chunkTable,
        staticChunks, cpuRefs, dispose, rows, transforms: [], chunks: data.chunks.slice(), projectSh0,
        signature: new Float32Array(rows.length + 16 + 7), cameraPosition: new Float64Array(3).fill(NaN),
        cpuPageVisibility: new Uint8Array(pageLayers.length), layerStates: [], visibleBounds: layers ? null : data.bounds };
      if (transfer) {
        this.copyStreamedPages(transfer, donors);
        this.device.queue.submit([transfer.finish()]);
      }
      this.source = source;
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

  private uploadData(data: SplatDataset, degree: SplatShDegree, slots: number[], logicalSlots: number[],
    pageLayers: number[], pageCounts: number[], pageBases: number[], splitPage: number,
    layers: readonly SplatRenderLayer[] | null, transfer: GPUCommandEncoder | null, donors: readonly SplatPipeline[]): void {
    const queue = this.device.queue;
    const write = (base: number, offset: number, count: number, streams = true) => {
      if (streams) {
        queue.writeBuffer(this.a.buffer, base * 16, data.a, offset * 4, count * 4);
        queue.writeBuffer(this.b.buffer, base * 16, data.b, offset * 4, count * 4);
      }
      if (degree === 3 && data.c) {
        const [buffer, byteOffset] = this.shAddress(base, splitPage);
        queue.writeBuffer(buffer, byteOffset, data.c, offset * 48, count * 48);
      }
    };
    const physical = (base: number) => slots[Math.floor(base / PAGE_ELEMENTS)]! * PAGE_ELEMENTS + base % PAGE_ELEMENTS;
    if (!transfer || !layers) {
      for (let offset = 0; offset < data.count; offset += PAGE_ELEMENTS) {
        write(physical(offset), offset, Math.min(PAGE_ELEMENTS, data.count - offset));
      }
    } else {
      const bySlot = new Map(layers.map((entry) => [entry.layerSlot, entry]));
      let previous = -1, index = 0, consumed = 0;
      let donor: SplatPipeline | undefined;
      let ranges: { base: number; count: number }[] = [];
      for (const [i, offset] of pageBases.entries()) {
        const slot = pageLayers[i]!;
        if (slot !== previous) {
          const layer = bySlot.get(slot)!;
          donor = donors.find((source) => source.state?.layers?.some((entry) =>
            entry.id === layer.id && entry.dataset === layer.dataset && entry.layerSlot === slot));
          ranges = donor?.staticRanges(slot) ?? [];
          previous = slot;
          index = consumed = 0;
        }
        let moved = 0, range = ranges[index];
        while (donor && range && moved < pageCounts[i]!) {
          const count = Math.min(range.count - consumed, pageCounts[i]! - moved);
          const base = physical(offset) + moved, from = range.base + consumed;
          const copySh = degree === 3 && donor.state!.degree === 3;
          this.copyPacked(transfer, donor, from, base, count, copySh ? splitPage : undefined);
          if (!copySh) write(base, offset + moved, count, false);
          moved += count;
          consumed += count;
          if (consumed === range.count) { range = ranges[++index]; consumed = 0; }
        }
        if (moved < pageCounts[i]!) write(physical(offset) + moved, offset + moved, pageCounts[i]! - moved);
      }
    }
    const table = new Uint32Array((Math.max(-1, ...logicalSlots) + 1) * 4);
    const active = new Uint32Array(logicalSlots.length * 4);
    let block = 0;
    for (const [i, slot] of logicalSlots.entries()) {
      const base = pageBases[i]!;
      const arenaBase = slots[Math.floor(base / PAGE_ELEMENTS)]! * PAGE_ELEMENTS + base % PAGE_ELEMENTS;
      table.set([pageLayers[i]!, arenaBase, pageCounts[i]!, data.pageChunks[i]!], slot * 4);
      active.set([slot, block], i * 4);
      block += Math.ceil(pageCounts[i]! / SPLAT_TILE);
    }
    if (table.length) queue.writeBuffer(this.pageUniform, 0, table);
    if (active.length) queue.writeBuffer(this.activePageUniform, 0, active);
    queue.writeBuffer(this.control, 0, makeArguments(0));
    queue.writeBuffer(this.dispatchArgs, 0, makeArguments(0).subarray(0, 8));
  }

  private staticRanges(slot: number): { base: number; count: number }[] {
    const ranges: { base: number; count: number }[] = [];
    const state = this.state!;
    for (const [i, base] of state.pageBases.entries()) {
      if (state.pageLayers[i] !== slot) continue;
      ranges.push({ base: this.pageSlots[Math.floor(base / PAGE_ELEMENTS)]! * PAGE_ELEMENTS + base % PAGE_ELEMENTS,
        count: state.pageCounts[i]! });
    }
    return ranges;
  }

  private shAddress(base: number, splitPage: number): [GPUBuffer, number] {
    const split = splitPage * PAGE_ELEMENTS;
    return split && base >= split ? [this.cAlt.buffer, (base - split) * 48] : [this.c.buffer, base * 48];
  }

  private copyPacked(encoder: GPUCommandEncoder, donor: SplatPipeline, from: number, to: number,
    count: number, splitPage?: number): void {
    encoder.copyBufferToBuffer(donor.a.buffer, from * 16, this.a.buffer, to * 16, count * 16);
    encoder.copyBufferToBuffer(donor.b.buffer, from * 16, this.b.buffer, to * 16, count * 16);
    if (splitPage !== undefined) {
      const [source, offset] = donor.shAddress(from, donor.state!.splitPage);
      const [target, targetOffset] = this.shAddress(to, splitPage);
      encoder.copyBufferToBuffer(source, offset, target, targetOffset, count * 48);
    }
  }

  private copyStreamedPages(encoder: GPUCommandEncoder, donors: readonly SplatPipeline[]): void {
    if (!this.streaming) return;
    const state = this.state!;
    let changed = false;
    for (const active of [true, false]) {
      for (const donor of donors) {
        if (!donor.streaming || !donor.state) continue;
        changed = this.streaming.copyResidentsFrom(donor.streaming, active,
          (from, to) => this.copyStreamedPage(encoder, donor, from, to), this.selectStreamingPage) || changed;
      }
    }
    if (changed) this.writeActivePages();
  }

  private copyStreamedPage(encoder: GPUCommandEncoder, donor: SplatPipeline, from: SubPage, to: SubPage): void {
    const state = this.state!, prior = donor.state!, table = donor.streamingTable!, at = from.logical * 4;
    const count = table[at + 2]!;
    const copySh = state.degree === 3 && prior.degree === 3;
    this.copyPacked(encoder, donor, from.base, to.base, count, copySh ? state.splitPage : undefined);
    if (state.degree === 3 && !copySh) this.writeStreamingSh3(to.base, null, 0, count);
    this.writeStreamingMetadata(to, prior.chunks[table[at + 3]!]!, count, table[at]!);
  }

  streamedReplacement(loaded: readonly SplatRenderLayer[], donor: SplatPipeline): StreamedSplatLayer | undefined {
    const current = this.state?.layers;
    if (!this.streaming || !donor.streaming || !current || current.length !== loaded.length ||
        this.state?.degree !== donor.state?.degree) return;
    let replacement: StreamedSplatLayer | undefined;
    for (const [i, layer] of loaded.entries()) {
      const prior = current[i]!;
      if (layer.id !== prior.id || layer.layerSlot !== prior.layerSlot) return;
      if (layer.dataset === prior.dataset) continue;
      if (replacement || !isStreamedSplatLayer(layer) || !isStreamedSplatLayer(prior) ||
          layer.dataset !== donor.state?.layers?.[0]?.dataset) return;
      replacement = layer;
    }
    return replacement && this.streaming.canReplaceLayer(replacement, donor.streaming) ? replacement : undefined;
  }

  beginStreamedReplacement(loaded: readonly SplatRenderLayer[], donor: SplatPipeline,
    replacement: StreamedSplatLayer): (committed: boolean) => void {
    const state = this.state!, previous = state.layers, source = this.source;
    const encoder = this.device.createCommandEncoder({ label: 'Transfer replacement into the splat arena' });
    const finish = this.streaming!.beginLayerReplacement(replacement, donor.streaming!,
      (from, to) => this.copyStreamedPage(encoder, donor, from, to), this.selectStreamingPage);
    try {
      this.writeActivePages();
      this.device.queue.submit([encoder.finish()]);
    } catch (error) {
      finish(false);
      this.writeActivePages();
      throw error;
    }
    state.layers = this.source = loaded;
    return (committed) => {
      finish(committed);
      if (committed) return;
      state.layers = previous;
      this.source = source;
      this.sortedRefs = null;
      this.writeActivePages();
    };
  }

  private projectPipeline(degree: SplatShDegree, splitPage: number) {
    return degree === 0 ? this.projection.csProjectSh0 : splitPage ? this.projection.csProjectSh3Split : this.projection.csProjectSh3;
  }

  private async prepareStreamingSh3(state: State): Promise<void> {
    const cPages = Math.floor(arenaByteLimit(this.device.limits) / (PAGE_ELEMENTS * layout.streamCSh3StrideBytes));
    const pages = this.a.pageCapacity;
    const splitPage = pages > cPages ? cPages : 0;
    await this.c.reserve(splitPage || pages);
    if (splitPage) await this.cAlt.reserve(pages - splitPage);
    if (this.closing) throw new Error('Splat pipeline is disposed.');
    state.splitPage = splitPage;
    if (!state.projectSh0) {
      state.projectSh0 = state.project;
      state.project = new Map();
      const pipeline = this.projectPipeline(3, splitPage);
      for (const refs of state.order.refs) {
        const bindings: Record<number, GPUBuffer> = {
          0: this.frameUniform, 1: this.splatUniform, 2: this.pageUniform, 4: this.a.buffer, 5: this.b.buffer, 6: state.chunkTable,
          7: refs, 8: state.projected, 9: this.control, 10: this.c.buffer, 14: this.layerUniform,
        };
        if (splitPage) bindings[11] = this.cAlt.buffer;
        state.project.set(refs, bufferGroup(this.device, pipeline, bindings));
      }
    }
    const staticLayers = new Map<number, SplatDataset>();
    for (const layer of state.layers ?? []) if (!isStreamedSplatLayer(layer)) staticLayers.set(layer.layerSlot, layer.dataset);
    this.nextStaticSh = 0;
    this.staticShUploads.length = 0;
    let previousLayer = -1, layerBase = 0;
    for (const [i, base] of state.pageBases.entries()) {
      const layer = state.pageLayers[i]!;
      if (layer !== previousLayer) { previousLayer = layer; layerBase = base; }
      this.staticShUploads.push({ base, sh: staticLayers.get(layer)?.c ?? null, offset: base - layerBase, count: state.pageCounts[i]! });
    }
    state.requestedDegree = 3;
    this.streaming!.beginSh3Restream();
  }

  uploadStreamingPages(camera: Camera64, width: number, height: number, budgetBytes: number,
    layers?: ReadonlyMap<number, LayerState>): number {
    if (!this.streaming) return 0;
    if (this.streaming.restreaming) {
      let uploaded = 0;
      for (; this.nextStaticSh < this.staticShUploads.length; this.nextStaticSh++) {
        const { base, sh, offset, count } = this.staticShUploads[this.nextStaticSh]!;
        if (uploaded + count * 48 > budgetBytes) {
          this.wake();
          this.streamingUploadBytes = uploaded;
          return uploaded;
        }
        this.writeStreamingSh3(base, sh, offset, count);
        uploaded += count * 48;
      }
      this.staticShUploads.length = 0;
      uploaded += this.streaming.restreamSh3(budgetBytes - uploaded, this.writeRestreamedPage);
      if (!this.streaming.restreaming) this.state!.degree = 3;
      this.streamingUploadBytes = uploaded;
      return uploaded;
    }
    this.streaming.plan(camera, height, width / height, layers);
    this.streamingUploadBytes = this.streaming.uploadStreamingPages(
      budgetBytes, this.state!.degree === 3 ? 80 : 32, this.writeStreamingPage);
    return this.streamingUploadBytes;
  }

  private readonly writeStreamingPage = (page: SubPage, data: SogSlice, offset: number, count: number, layer: number): void => {
    const queue = this.device.queue, state = this.state!;
    queue.writeBuffer(this.a.buffer, page.base * 16, data.a, offset * 4, count * 4);
    queue.writeBuffer(this.b.buffer, page.base * 16, data.b, offset * 4, count * 4);
    if (state.degree === 3) this.writeStreamingSh3(page.base, data.c, offset, count);
    this.writeStreamingMetadata(page, data.chunk, count, layer);
  };

  private writeStreamingMetadata(page: SubPage, transform: SogSlice['chunk'], count: number, layer: number): void {
    const state = this.state!;
    const chunk = state.staticChunks + page.physical;
    state.data.chunks[chunk] = state.chunks[chunk] = transform;
    state.chunkLayers[chunk] = layer;
    state.transforms[chunk] = undefined;
    this.rowsDirty = true;
    const table = this.streamingTable!, at = page.logical * 4;
    table[at] = layer;
    table[at + 1] = page.base;
    table[at + 2] = count;
    table[at + 3] = chunk;
    this.device.queue.writeBuffer(this.pageUniform, at * 4, table, at, 4);
  }

  private readonly writeRestreamedPage = (page: SubPage, data: SogSlice | null, offset: number, count: number) =>
    this.writeStreamingSh3(page.base, data?.c ?? null, offset, count);

  private writeStreamingSh3(base: number, sh: Uint8Array<ArrayBuffer> | null, offset: number, count: number): void {
    const split = this.state!.splitPage * PAGE_ELEMENTS;
    const second = split !== 0 && base >= split;
    this.device.queue.writeBuffer(second ? this.cAlt.buffer : this.c.buffer, (base - (second ? split : 0)) * 48,
      sh ?? this.shNeutral!, sh ? offset * 48 : 0, count * 48);
  }

  private readonly selectStreamingPage = (page: SubPage, active: boolean): void => {
    this.streamingActive![page.logical] = Number(active);
  };

  applyStreamingPlan(): boolean {
    const streaming = this.streaming;
    if (!streaming?.applyStreamingPlan(this.selectStreamingPage)) return false;
    this.writeActivePages();
    return true;
  }

  private writeActivePages(): void {
    const state = this.state!, records = this.streamingActiveTable!, table = this.streamingTable!, active = this.streamingActive!;
    let block = 0, index = 0;
    for (; index < state.pageCounts.length; index++) {
      records[index * 4] = index;
      records[index * 4 + 1] = block;
      block += Math.ceil(state.pageCounts[index]! / SPLAT_TILE);
    }
    for (let slot = state.pageCounts.length; slot < active.length; slot++) {
      if (!active[slot]) continue;
      records[index * 4] = slot;
      records[index++ * 4 + 1] = block;
      block += Math.ceil(table[slot * 4 + 2]! / SPLAT_TILE);
    }
    state.logicalSlots.length = index;
    state.blocks = block;
    if (index) this.device.queue.writeBuffer(this.activePageUniform, 0, records, 0, index * 4);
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
      pageSlots: make(state.logicalSlots), pageChunks: make(state.data.pageChunks), pageBases: make(state.pageBases),
      sharedOutput: shared ? new Uint32Array(new SharedArrayBuffer(state.data.count * 4)) : undefined,
    };
    this.cpuShared = payload.sharedOutput;
    if (this.port) {
      const request: CpuSortRequest = { type: 'dataset', generation: this.generation, data: payload };
      const transfer = shared ? [] : [payload.streamA.buffer, payload.streamB.buffer, payload.pageSlots.buffer, payload.pageChunks.buffer, payload.pageBases!.buffer] as ArrayBuffer[];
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
      // The GPU frame reuses its camera-relative rows while the local sort is pending.
      const localView = structuredClone(view);
      setTimeout(() => {
        if (this.closing || request.generation !== this.generation) return;
        const start = performance.now();
        const refs = new Uint32Array(sorter.sort(localView));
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
    layers: ReadonlyMap<number, LayerState> | undefined, aspect: number,
  ): CpuSortView {
    const view = camera.getViewRotationMatrix();
    const tanY = Math.fround(Math.tan(camera.fovYRad / 2));
    const tanX = Math.fround(tanY * aspect);
    const focalX = Math.fround(width / (2 * tanX));
    const focalY = Math.fround(height / (2 * tanY));
    const near = Math.fround(camera.near);
    const guardband = Math.fround(settings.splatSortThrottleHz ? 1.2 : 1);
    if (state.layers?.some(({ layerSlot }, i) => state.layerStates[i] !== layers?.get(layerSlot)) ||
        (state.layers && state.layerStates.length !== state.layers.length)) {
      const min: SplatDataset['bounds']['min'] = [Infinity, Infinity, Infinity];
      const max: SplatDataset['bounds']['max'] = [-Infinity, -Infinity, -Infinity];
      let anyVisible = false;
      this.layerWords.fill(0);
      for (const [i, { layerSlot, dataset }] of state.layers.entries()) {
        const layer = layers?.get(layerSlot);
        state.layerStates[i] = layer;
        this.layerFloats[layerSlot * 4] = layer?.opacity ?? 1;
        this.layerWords[layerSlot * 4 + 1] = Number(layer?.visible ?? true);
        this.layerWords[layerSlot * 4 + 2] = Number(layer?.pickable ?? true);
        if (layer?.visible === false) continue;
        const bounds = layer ? layer.bounds ?? transformBounds(layer.transform, dataset.bounds) : dataset.bounds;
        for (let axis = 0; axis < 3; axis++) {
          min[axis] = Math.min(min[axis]!, bounds.min[axis]!);
          max[axis] = Math.max(max[axis]!, bounds.max[axis]!);
        }
        anyVisible = true;
      }
      state.visibleBounds = anyVisible ? { min, max } : null;
    } else if (!state.layers) {
      this.layerFloats[0] = 1;
      this.layerWords[1] = 1;
      this.layerWords[2] = 1;
    }
    for (let i = 0; i < state.pageLayers.length; i++) state.cpuPageVisibility[i] = this.layerWords[state.pageLayers[i]! * 4 + 1]!;
    const bounds = state.visibleBounds;
    const farBoundSq = bounds ? bounds.min.reduce((sum, v, i) => sum + Math.max(
      Math.abs(v - camera.position[i]!), Math.abs(bounds.max[i]! - camera.position[i]!),
    ) ** 2, 0) : near * near * 4;
    const [l0, l1] = keyRange(near, farBoundSq);
    this.frameData.set(view);
    this.frameData.set([width, height, focalX, focalY, tanX, tanY, near, 0], 16);
    this.uniformWords.set([state.logicalSlots.length, state.blocks * SPLAT_TILE, settings.splatSortKeyBits, state.splitPage * PAGE_ELEMENTS]);
    // Even at twice the viewport size, an offscreen center near this cap can clip a splat with sigma much larger than the cap.
    this.uniformFloats.set([l0, l1, guardband, Math.min(Math.max(width, height) * 2, 32768)], 4);
    const { rows } = state;
    const cameraMoved = state.cameraPosition.some((value, i) => value !== camera.position[i]);
    if (cameraMoved) state.cameraPosition.set(camera.position);
    let rowsChanged = cameraMoved || this.rowsDirty;
    for (const [i, base] of state.data.chunks.entries()) {
      if (!base) continue;
      const transform = layers?.get(state.chunkLayers[i]!)?.transform;
      const transformChanged = state.transforms[i] !== transform;
      if (transformChanged) {
        state.transforms[i] = transform;
        state.chunks[i] = transform ? composeLayerTransform(transform, base) : base;
      }
      if (cameraMoved || transformChanged || this.rowsDirty) computeCameraRelativeMatrix(state.chunks[i]!, camera.position, rows, i * 12);
      rowsChanged ||= transformChanged;
    }
    const queue = this.device.queue;
    queue.writeBuffer(this.layerUniform, 0, this.layerWords);
    queue.writeBuffer(this.splatUniform, 0, this.uniformBytes);
    queue.writeBuffer(this.frameUniform, 0, this.frameData);
    if (rowsChanged) queue.writeBuffer(state.chunkTable, 0, rows);
    this.rowsDirty = false;
    return { rows, view, near, tanX, tanY, focalX, focalY, guardband, l0, l1, keyBits: settings.splatSortKeyBits,
      pageVisibility: state.cpuPageVisibility, pageCounts: state.pageCounts };
  }

  private recordGpuSort(encoder: GPUCommandEncoder, state: State, frame: FrameContext, settings: ViewerSettings) {
    const { blocks, maxBlocks, logicalSlots } = state;
    const pre = encoder.beginComputePass({ label: 'Splat cull/scan/compact', timestampWrites: frame.writes('splatOrder') });
    for (const entry of prepassEntries) {
      pre.setPipeline(this.prepassPipelines[entry]);
      pre.setBindGroup(0, state.prepass[entry]);
      if (entry === 'csCullCount' || entry === 'csCompact') pre.dispatchWorkgroups(maxBlocks, logicalSlots.length);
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
    depth: GPUTextureView, width: number, height: number, layers?: ReadonlyMap<number, LayerState>, aspect = width / height, staging = false,
  ): boolean {
    const state = this.state!;
    this.frame++;
    const backend = this.streaming ? 'gpu' : settings.splatSortBackend;
    const cpu = backend === 'cpu';
    if (this.lastBackend !== backend) {
      if (this.lastBackend === 'cpu') this.clearSortWorker();
      this.lastBackend = backend;
      this.lastSortAt = -Infinity;
      this.sortedRefs = null;
      this.lastCpuView = null;
      this.sortedView = null;
      this.cpuDataReady = false;
      this.cpuResult = null;
      this.cpuInFlight = false;
      this.generation = ++nextGeneration;
      this.sortMs = null;
      this.uploadMs = null;
    }
    const streamingCutover = this.applyStreamingPlan();
    const view = this.writeView(state, camera, settings, width, height, layers, aspect);
    const interacting = context.state === 'interacting' || context.simulateInteraction ||
      (settings.scene === 'integrated' && context.state === 'continuous');
    const interval = interacting && settings.splatSortThrottleHz ? 1000 / settings.splatSortThrottleHz : 0;
    const force = context.forceSort || context.state === 'settling';
    const due = force || context.now - this.lastSortAt >= interval;
    const { signature } = state;
    signature.set(view.rows);
    signature.set(view.view, view.rows.length);
    signature.set([view.near, view.tanX, view.tanY, view.focalX, view.focalY, view.guardband, view.keyBits],
      view.rows.length + view.view.length);
    let sorted = false;
    if (cpu) {
      this.forceCpuSort ||= force;
      sorted = this.applyCpuSort(state);
      if (!this.cpuDataReady) this.startCpuData(state);
      const changed = !this.lastCpuView || signature.some((value, i) => value !== this.lastCpuView![i]);
      if (!this.cpuInFlight && (this.forceCpuSort || (due && changed))) {
        this.forceCpuSort = false;
        this.lastCpuView ??= new Float32Array(signature.length);
        this.lastCpuView.set(signature);
        this.lastSortAt = context.now;
        this.startCpuSort(view);
      }
    } else if (streamingCutover || !this.sortedRefs || force || (due && (!this.sortedView ||
      signature.some((value, i) => value !== this.sortedView![i])))) {
      this.sortedView ??= new Float32Array(signature.length);
      this.sortedView.set(signature);
      this.recordGpuSort(encoder, state, context, settings);
      this.lastSortAt = context.now;
      sorted = true;
    }
    const queue = this.device.queue;
    this.statsWrite[1] = this.streaming?.elements ?? state.data.count;
    queue.writeBuffer(this.control, STATS_OFFSET, this.statsWrite);
    if (sorted) {
      const retiring = this.spareSlots.length > 0;
      for (const slot of this.spareSlots) this.a.release(slot);
      this.spareSlots = [];
      const epoch = this.a.beginSort();
      if (retiring) this.epoch = epoch;
      this.streamingEpoch = this.streaming?.takeSortEpoch() ?? 0;
      this.sortTimes.push(context.now);
      this.sortFrames++;
    } else {
      this.skippedFrames++;
    }
    this.pruneSorts(context.now);
    if (this.sortedRefs && !staging) {
      const projection = encoder.beginComputePass({
        label: 'Splat projection', timestampWrites: context.writes('splatProject'),
      });
      projection.setPipeline(this.projectPipeline(state.degree, state.splitPage));
      projection.setBindGroup(0, (state.degree === 0 ? state.projectSh0 ?? state.project : state.project).get(this.sortedRefs)!);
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
    const streamingEpoch = this.streamingEpoch;
    const streaming = this.streaming;
    const slot = this.readback;
    const state = this.state;
    const frame = this.frame;
    this.epoch = 0;
    this.streamingEpoch = 0;
    this.readback = undefined;
    if (epoch) {
      const pending = this.device.queue.onSubmittedWorkDone().then(() => this.a.completeSort(epoch), () => {});
      this.retire = pending;
      void pending.then(() => { if (this.retire === pending) this.retire = null; });
    }
    if (streamingEpoch) {
      void this.device.queue.onSubmittedWorkDone().then(() => streaming?.completeSort(streamingEpoch), () => {});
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

  pickBindings() {
    if (!this.state || !this.sortedRefs) return null;
    return { generation: this.generation, sortedRefs: this.sortedRefs, projected: this.state.projected,
      control: this.control, args: this.dispatchArgs, pages: this.pageUniform, layers: this.layerUniform,
      pickSegments: this.state.pickSegments };
  }

  hasLayerContent(id: string, slot: number, view?: { camera: Camera64; aspect: number }): boolean {
    return !!this.sortedRefs && (this.streaming?.hasLayerContent(id, view) === true ||
      this.state?.pageLayers.includes(slot) === true);
  }

  stageReplacementQuality(id: string): void {
    this.streaming?.stageQuality(id);
  }

  replacementQuality(id: string) {
    return this.streaming?.replacementQuality(id);
  }

  retainReplacementQuality(camera: Camera64): void {
    this.streaming?.retainQualityForView(camera);
  }

  get hasSortOrder(): boolean { return this.sortedRefs !== null; }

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
      totalSplats: this.streaming?.elements ?? state.data.count, visibleSplats: this.stats[0]!, culledSplats: this.stats[1]!,
      quadAreaPx: area, overdrawRatio: area / (width * height),
      actualShDegree: state.degree, sortsPerSec: this.sortTimes.length,
      sortSkipRatio: this.skippedFrames / Math.max(1, this.skippedFrames + this.sortFrames),
      sortMs: this.sortMs, uploadMs: this.uploadMs, orderStalenessFrames: this.frame - this.lastOrderFrame,
      loadedAssetName: state.data.name,
      ...(this.streaming ? { ...this.streaming.telemetry(), splatUploadBytesThisFrame: this.streamingUploadBytes }
        : { streamingState: 'idle' }),
    };
  }

  private pruneSorts(now: number): void {
    while (this.sortTimes[0] !== undefined && this.sortTimes[0]! <= now - 1000) this.sortTimes.shift();
  }

  dispose(): void {
    this.closing = true;
    this.streaming?.dispose();
    this.port?.removeEventListener('message', this.acceptSort);
    this.clearSortWorker();
    this.state?.dispose();
    this.state = null;
    this.a.dispose();
    this.b.dispose();
    this.c.dispose();
    this.cAlt.dispose();
    for (const buffer of [this.control, this.dispatchArgs, this.frameUniform, this.splatUniform, this.pageUniform, this.activePageUniform, this.layerUniform,
      ...this.readbacks.map(({ buffer }) => buffer)]) this.tracker.destroy(buffer);
  }

  private clearSortWorker(): void {
    const request: CpuSortRequest = { type: 'clear', generation: this.generation };
    this.port?.postMessage(request);
  }
}
