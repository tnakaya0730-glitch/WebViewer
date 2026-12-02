import { DepthContractConstants as depth } from '../contracts/coordinates';
import { ArenaPageAllocator } from '../gpu/arenaAllocator';
import { bufferUpload } from '../gpu/bufferUpload';
import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { SceneAssetError } from '../scene/assetError';
import { POINT_BYTES, POINTS_PER_PAGE, pointArenaPages } from './pointPacking';
import { pickBindGroupLayout } from '../picking/pickLayout';
import wgsl from './points.wgsl?raw';

const clearColorsShader = `
@group(0) @binding(0) var<storage, read_write> points: array<u32>;
@compute @workgroup_size(256)
fn clearProvisionalColors(@builtin(global_invocation_id) id: vec3u) {
  let color = id.x * 3u + 2u;
  if (color < arrayLength(&points)) { points[color] &= 0xff000000u; }
}
`;

interface PointPage { base: number; count: number }
export interface PointBatch { pages: PointPage[]; count: number }

export class PointPipeline {
  private constructor(
    private readonly device: GPUDevice,
    private readonly arena: ArenaPageAllocator,
    private readonly pipeline: GPURenderPipeline,
    private readonly group: GPUBindGroup,
    private readonly pick: GPURenderPipeline,
    private readonly clearColorsPipeline: GPUComputePipeline,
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
    const [pipeline, pick, clearColors] = await Promise.all([build(false), build(true), device.createComputePipelineAsync({
      label: 'Normalize provisional COPC colors', layout: 'auto',
      compute: { module: device.createShaderModule({ code: clearColorsShader }), entryPoint: 'clearProvisionalColors' },
    })]);
    const arena = new ArenaPageAllocator(device, tracker, 'Packed point arena', POINT_BYTES, {
      pageElements: POINTS_PER_PAGE, category: 'scene-points',
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, fixed: true,
    });
    try {
      await arena.reserve(pointArenaPages(budgetMb, device.limits));
      const group = device.createBindGroup({
        layout,
        entries: [frame, chunks, arena.buffer, meta].map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      return new PointPipeline(device, arena, pipeline, group, pick, clearColors);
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

  clearProvisionalColors(batches: readonly PointBatch[]): void {
    if (!batches.length) return;
    const encoder = this.device.createCommandEncoder({ label: 'Normalize resident COPC colors' });
    const pass = encoder.beginComputePass();
    const pipeline = this.clearColorsPipeline;
    const layout = pipeline.getBindGroupLayout(0);
    pass.setPipeline(pipeline);
    for (const { pages } of batches) for (const { base, count } of pages) {
      pass.setBindGroup(0, this.device.createBindGroup({
        layout,
        entries: [{ binding: 0, resource: { buffer: this.arena.buffer, offset: base * POINT_BYTES, size: count * POINT_BYTES } }],
      }));
      pass.dispatchWorkgroups(Math.ceil(count / 256));
    }
    pass.end();
    this.device.queue.submit([encoder.finish()]);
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
