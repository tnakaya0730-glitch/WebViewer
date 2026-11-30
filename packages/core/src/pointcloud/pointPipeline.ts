import { DepthContractConstants as depth } from '../contracts/coordinates';
import { ArenaPageAllocator, arenaByteLimit } from '../gpu/arenaAllocator';
import { bufferUpload } from '../gpu/bufferUpload';
import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { SceneAssetError } from '../scene/assetError';
import { POINT_BYTES, POINT_PAGE_BYTES, POINTS_PER_PAGE } from './pointPacking';
import { pickBindGroupLayout } from '../picking/pickLayout';
import wgsl from './points.wgsl?raw';

interface PointPage { base: number; count: number }
export interface PointBatch { pages: PointPage[]; count: number }

export class PointPipeline {
  private constructor(
    private readonly device: GPUDevice,
    private readonly arena: ArenaPageAllocator,
    private readonly pipeline: GPURenderPipeline,
    private readonly group: GPUBindGroup,
    private readonly pick: GPURenderPipeline,
  ) {}

  static async create(device: GPUDevice, tracker: GpuResourceTracker, frame: GPUBuffer, chunks: GPUBuffer, meta: GPUBuffer, budgetMb: number, color: GPUTextureFormat) {
    const module = device.createShaderModule({ label: 'Packed point quads', code: wgsl });
    const { messages } = await module.getCompilationInfo();
    const errors = messages.filter(({ type }) => type === 'error');
    if (errors.length) throw new Error(errors.map(({ message }) => message).join('\n'));
    const layout = device.createBindGroupLayout({ entries: [0, 1, 2, 3].map((binding) => ({
      binding, visibility: GPUShaderStage.VERTEX,
      buffer: { type: binding === 0 ? 'uniform' : 'read-only-storage' },
    })) });
    const build = (picking: boolean) => device.createRenderPipelineAsync({
      label: picking ? 'Point pick' : 'Packed point quads',
      layout: device.createPipelineLayout({ bindGroupLayouts: picking ? [layout, pickBindGroupLayout(device)] : [layout] }),
      vertex: { module, entryPoint: picking ? 'vsPointsPick' : 'vsPoints' },
      fragment: { module, entryPoint: picking ? 'fsPointsPick' : 'fsPoints', targets: [{ format: picking ? 'rg32uint' : color }] },
      depthStencil: { format: depth.format, depthCompare: depth.compare, depthWriteEnabled: true },
    });
    const [pipeline, pick] = await Promise.all([build(false), build(true)]);
    const arena = new ArenaPageAllocator(device, tracker, 'Packed point arena', POINT_BYTES, {
      pageElements: POINTS_PER_PAGE, category: 'scene-points',
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, fixed: true,
    });
    try {
      const bytes = Math.min(96 * 1024 * 1024 * budgetMb / 512, arenaByteLimit(device.limits));
      await arena.reserve(Math.max(1, Math.floor(bytes / POINT_PAGE_BYTES)));
      const group = device.createBindGroup({
        layout,
        entries: [frame, chunks, arena.buffer, meta].map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      return new PointPipeline(device, arena, pipeline, group, pick);
    } catch (error) {
      arena.dispose();
      throw error;
    }
  }

  get occupancy(): number { return 1 - this.arena.reusablePages / this.arena.pageCapacity; }
  get capacity(): number { return this.arena.pageCapacity * POINTS_PER_PAGE; }

  reserve(data: Uint32Array<ArrayBuffer>) {
    const count = data.length / 3, needed = Math.ceil(count / POINTS_PER_PAGE);
    if (needed > this.arena.pageCapacity) throw new SceneAssetError('too_large', 'Point node exceeds its arena capacity.');
    if (needed > this.arena.reusablePages) return null;
    const slots = Array.from({ length: needed }, () => this.arena.allocate());
    const pages = slots.map((slot, index) => ({
      base: slot.baseElementOffset, count: Math.min(POINTS_PER_PAGE, count - index * POINTS_PER_PAGE),
    }));
    const buffer = this.arena.buffer;
    const segments = pages.map(({ base, count: points }, i) => ({
      buffer, offset: base * POINT_BYTES, data: data.subarray(i * POINTS_PER_PAGE * 3, (i * POINTS_PER_PAGE + points) * 3),
    }));
    return {
      ...bufferUpload(this.device.queue, segments),
      batch: { pages, count } satisfies PointBatch,
      release: () => {
        for (const { pageSlot } of slots) this.arena.releaseImmediately(pageSlot);
      },
    };
  }

  draw(pass: GPURenderPassEncoder, batches: readonly { slot: number; batch: PointBatch }[], matrix?: GPUBindGroup): number {
    if (!batches.length) return 0;
    pass.setPipeline(matrix ? this.pick : this.pipeline);
    pass.setBindGroup(0, this.group);
    if (matrix) pass.setBindGroup(1, matrix);
    let calls = 0;
    for (const { slot, batch } of batches) for (const { base, count } of batch.pages) {
      pass.draw(6 * count, 1, 6 * base, slot);
      calls++;
    }
    return calls;
  }

  dispose(): void { this.arena.dispose(); }
}
