import { DepthContractConstants as depth } from '../contracts/coordinates';
import type { FeatureState } from './featureState';
import { INDIRECT_BYTES, MESH_VERTEX_BYTES, type MeshArena, type MeshBatch } from './meshArena';
import wgsl from './mesh.wgsl?raw';

export class MeshPipeline {
  private readonly residents = new Set<MeshBatch>();
  private readonly instanceCounts: Uint8Array;
  private readonly instanceCount = new Uint32Array(1);
  private bundle: GPURenderBundle | null = null;
  private recordCount = 0;
  private reuseCount = 0;

  private constructor(
    private readonly device: GPUDevice,
    private readonly pipeline: GPURenderPipeline,
    private readonly color: GPUTextureFormat,
    private readonly frame: GPUBuffer,
    private readonly chunks: GPUBuffer,
    private readonly features: FeatureState,
    private readonly arena: MeshArena,
  ) {
    this.instanceCounts = new Uint8Array(arena.commands.size / INDIRECT_BYTES);
  }

  static async create(device: GPUDevice, color: GPUTextureFormat, frame: GPUBuffer, chunks: GPUBuffer,
    features: FeatureState, arena: MeshArena): Promise<MeshPipeline> {
    const module = device.createShaderModule({ label: 'Batched mesh', code: wgsl });
    const pipeline = await device.createRenderPipelineAsync({
      label: 'Batched mesh', layout: 'auto',
      vertex: { module, entryPoint: 'vsMesh', buffers: [{ arrayStride: MESH_VERTEX_BYTES, attributes: [
        { format: 'float32x3', offset: 0, shaderLocation: 0 },
        { format: 'uint32', offset: 12, shaderLocation: 1 },
        { format: 'unorm8x4', offset: 16, shaderLocation: 2 },
        { format: 'uint32x2', offset: 20, shaderLocation: 3 },
      ] }] },
      fragment: { module, entryPoint: 'fsMesh', targets: [{ format: color }] },
      depthStencil: { format: depth.format, depthWriteEnabled: true, depthCompare: depth.compare },
    });
    return new MeshPipeline(device, pipeline, color, frame, chunks, features, arena);
  }

  get bundleRecordCount(): number { return this.recordCount; }
  get bundleReuseRatio(): number { return this.reuseCount / Math.max(1, this.reuseCount + this.recordCount); }

  invalidate(): void { this.bundle = null; }

  add(batches: readonly MeshBatch[]): void {
    for (const batch of batches) this.residents.add(batch);
    if (batches.length) this.invalidate();
  }

  remove(batches: readonly MeshBatch[]): void {
    for (const batch of batches) {
      if (this.residents.delete(batch)) this.writeInstanceCount(batch.command, 0);
    }
    if (batches.length) this.invalidate();
  }

  draw(pass: GPURenderPassEncoder, visible: ReadonlySet<MeshBatch>): number {
    if (!this.residents.size) return 0;
    for (const batch of this.residents) {
      this.writeInstanceCount(batch.command, Number(visible.has(batch)));
    }
    if (this.bundle) {
      this.reuseCount++;
    } else {
      const encoder = this.device.createRenderBundleEncoder({
        colorFormats: [this.color], depthStencilFormat: depth.format, sampleCount: depth.sampleCount,
      });
      encoder.setPipeline(this.pipeline);
      encoder.setVertexBuffer(0, this.arena.vertices.buffer);
      encoder.setIndexBuffer(this.arena.indices.buffer, 'uint32');
      encoder.setBindGroup(0, this.device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [this.frame, this.chunks, this.features.buffer].map((buffer, binding) => ({ binding, resource: { buffer } })),
      }));
      for (const batch of this.residents) encoder.drawIndexedIndirect(this.arena.commands, batch.command * INDIRECT_BYTES);
      this.bundle = encoder.finish();
      this.recordCount++;
    }
    pass.executeBundles([this.bundle]);
    return this.residents.size;
  }

  private writeInstanceCount(command: number, count: number): void {
    if (this.instanceCounts[command] === count) return;
    this.instanceCounts[command] = count;
    this.instanceCount[0] = count;
    this.device.queue.writeBuffer(this.arena.commands, command * INDIRECT_BYTES + 4, this.instanceCount);
  }
}
