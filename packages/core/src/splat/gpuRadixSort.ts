import type { SplatSortKeyBits } from '../api/types';
import { MAX_SCAN_ELEMENTS, SCAN_TILE } from '../gpu/arenaAllocator';
import type { GpuResourceTracker } from '../gpu/resourceTracker';
import common from './shaders/common.wgsl?raw';
import tileScan from './shaders/scan.wgsl?raw';
import radix from './shaders/radix.wgsl?raw';

export const SPLAT_TILE = 256;
export const CONTROL_BYTES = 16 * Uint32Array.BYTES_PER_ELEMENT;
export const SORT_DISPATCH_OFFSET = 0;
export const SCAN_DISPATCH_OFFSET = 16;
export const DRAW_OFFSET = 32;
export const STATS_OFFSET = 48;

export async function computePipelines<T extends string>(
  device: GPUDevice, code: string, entries: readonly T[], diagnostics: string[],
): Promise<Record<T, GPUComputePipeline>> {
  const module = await shaderModule(device, entries[0]!, code, diagnostics);
  return Object.fromEntries(await Promise.all(entries.map(async (entryPoint) => [
    entryPoint, await device.createComputePipelineAsync({ label: entryPoint, layout: 'auto', compute: { module, entryPoint } }),
  ]))) as Record<T, GPUComputePipeline>;
}

export async function shaderModule(device: GPUDevice, label: string, code: string, diagnostics: string[]) {
  const module = device.createShaderModule({ label, code });
  const { messages } = await module.getCompilationInfo();
  const output = messages.map((m) => `${label}:${m.lineNum}:${m.linePos} [${m.type}] ${m.message}`);
  diagnostics.push(...output);
  if (messages.some((m) => m.type === 'error')) throw new Error(output.join('\n'));
  return module;
}

export function bufferGroup(
  device: GPUDevice, pipeline: GPUComputePipeline | GPURenderPipeline, buffers: Record<number, GPUBuffer>,
): GPUBindGroup {
  return device.createBindGroup({
    label: pipeline.label, layout: pipeline.getBindGroupLayout(0),
    entries: Object.entries(buffers).map(([name, buffer]) => ({ binding: Number(name), resource: { buffer } })),
  });
}

export function workBuffer(tracker: GpuResourceTracker, label: string, size: number, usage: GPUBufferUsageFlags) {
  return tracker.createBuffer({ label, size, usage }, 'splat-work');
}

export function makeArguments(count: number): Uint32Array<ArrayBuffer> {
  const blocks = Math.ceil(count / SPLAT_TILE);
  const tiles = Math.ceil(blocks * SPLAT_TILE / SCAN_TILE);
  return Uint32Array.of(Math.min(65535, blocks), Math.ceil(blocks / 65535), 1, 0,
    Math.min(65535, tiles), Math.ceil(tiles / 65535), 1, 0, 4, count, 0, 0, 0, 0, 0, count);
}

const entries = ['csHistogram', 'csScanHist', 'csScanHistSuper', 'csAddHistSuper', 'csScatter'] as const;
type Entry = typeof entries[number];

type BufferPair = [GPUBuffer, GPUBuffer];

export interface RadixWork {
  keys: BufferPair;
  refs: BufferPair;
  record(pass: GPUComputePassEncoder, keyBits: SplatSortKeyBits): GPUBuffer;
  dispose(): void;
}

export class GpuRadixSort {
  private constructor(
    private readonly device: GPUDevice,
    private readonly tracker: GpuResourceTracker,
    private readonly pipelines: Record<Entry, GPUComputePipeline>,
  ) {}

  static async create(device: GPUDevice, tracker: GpuResourceTracker, diagnostics: string[]) {
    const pipelines = await computePipelines(device, common + tileScan + radix, entries, diagnostics);
    return new GpuRadixSort(device, tracker, pipelines);
  }

  async prepare(capacity: number, control: GPUBuffer, dispatchArgs: GPUBuffer): Promise<RadixWork> {
    if (!Number.isSafeInteger(capacity) || capacity <= 0 || capacity > MAX_SCAN_ELEMENTS) {
      throw new RangeError(`Radix sort exceeds the ${MAX_SCAN_ELEMENTS} element scan limit.`);
    }
    const { device, tracker, pipelines } = this;
    const buffers: GPUBuffer[] = [];
    const allocate = async (label: string, size: number, usage: GPUBufferUsageFlags) => {
      const buffer = await workBuffer(tracker, label, size, usage);
      buffers.push(buffer);
      return buffer;
    };
    const release = () => { for (const buffer of buffers) tracker.destroy(buffer); };
    const storage = GPUBufferUsage.STORAGE;
    const s = storage | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const histElements = Math.ceil(capacity / SPLAT_TILE) * SPLAT_TILE;
    try {
      const keys: BufferPair = [await allocate('keysA', capacity * 4, s), await allocate('keysB', capacity * 4, s)];
      const refs: BufferPair = [await allocate('refsA', capacity * 4, s), await allocate('refsB', capacity * 4, s)];
      const hist = await allocate('Radix digit-major histogram', histElements * 4, storage);
      const supers = await allocate('Radix histogram tile sums', Math.ceil(histElements / SCAN_TILE) * 4, storage);
      const groups: Pick<Record<Entry, GPUBindGroup>, 'csHistogram' | 'csScatter'>[] = [];
      let firstUniform!: GPUBuffer;
      for (let digit = 0; digit < 4; digit++) {
        const uniform = await allocate('Radix digit settings', 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(uniform, 0, Uint32Array.of(0, capacity, 0, digit * 8, 0, 0, 0, 0));
        if (digit === 0) firstUniform = uniform;
        const side = (digit % 2) as 0 | 1;
        const other = (1 - side) as 0 | 1;
        groups.push({
          csHistogram: bufferGroup(device, pipelines.csHistogram, { 1: uniform, 4: keys[side], 6: hist, 8: control }),
          csScatter: bufferGroup(device, pipelines.csScatter, {
            1: uniform, 4: keys[side], 5: refs[side], 8: control, 9: hist, 10: keys[other], 11: refs[other],
          }),
        });
      }
      const scans = {
        csScanHist: bufferGroup(device, pipelines.csScanHist, { 1: firstUniform, 6: hist, 7: supers, 8: control }),
        csScanHistSuper: bufferGroup(device, pipelines.csScanHistSuper, { 1: firstUniform, 7: supers, 8: control }),
        csAddHistSuper: bufferGroup(device, pipelines.csAddHistSuper, { 1: firstUniform, 6: hist, 7: supers, 8: control }),
      };
      return {
        keys, refs, dispose: release,
        record(pass, keyBits) {
          const count = keyBits / 8;
          for (let digit = 0; digit < count; digit++) {
            const bindings = { ...scans, ...groups[digit]! };
            for (const entry of entries) {
              pass.setPipeline(pipelines[entry]);
              pass.setBindGroup(0, bindings[entry]);
              if (entry === 'csScanHistSuper') pass.dispatchWorkgroups(1);
              else pass.dispatchWorkgroupsIndirect(dispatchArgs,
                entry === 'csHistogram' || entry === 'csScatter' ? SORT_DISPATCH_OFFSET : SCAN_DISPATCH_OFFSET);
            }
          }
          return refs[(count % 2) as 0 | 1];
        },
      };
    } catch (error) {
      release();
      throw error;
    }
  }
}
