import { DepthContractConstants as depth } from '../contracts/coordinates';
import type { FeatureState } from './featureState';
import { INDIRECT_BYTES, MESH_VERTEX_BYTES, type MeshArena, type MeshBatch } from './meshArena';
import { pickBindGroupLayout } from '../picking/pickLayout';
import type { MeshTextures } from './meshTextures';
import wgsl from './mesh.wgsl?raw';

type MaterialPipelines = readonly [GPURenderPipeline, GPURenderPipeline];

export class MeshPipeline {
  private readonly residents = new Set<MeshBatch>();
  private readonly instanceCounts: Uint8Array;
  private readonly instanceCount = new Uint32Array(1);
  private bundle: GPURenderBundle | null = null;
  private recordCount = 0;
  private atlasRecordCount = 0;
  private atlasBindingDirty = false;
  private readonly dither = new Set<MeshBatch>();
  private bindGroup: GPUBindGroup | null = null;
  private reuseCount = 0;
  private textured: MaterialPipelines | undefined;
  private loadingTextures: Promise<void> | undefined;
  private hasTextures = false;

  private constructor(
    private readonly device: GPUDevice,
    private readonly pipelines: MaterialPipelines,
    private readonly buildTextured: () => Promise<MaterialPipelines>,
    private readonly pick: GPURenderPipeline,
    private readonly layout: GPUBindGroupLayout,
    private readonly color: GPUTextureFormat,
    private readonly frame: GPUBuffer,
    private readonly chunks: GPUBuffer,
    private readonly meta: GPUBuffer,
    private readonly features: FeatureState,
    private readonly arena: MeshArena,
    private readonly textures: Pick<MeshTextures, 'table' | 'view' | 'sampler'>,
  ) {
    this.instanceCounts = new Uint8Array(arena.commands.size / INDIRECT_BYTES);
  }

  static async create(device: GPUDevice, color: GPUTextureFormat, frame: GPUBuffer, chunks: GPUBuffer, meta: GPUBuffer,
    features: FeatureState, arena: MeshArena, textures: Pick<MeshTextures, 'table' | 'view' | 'sampler'>): Promise<MeshPipeline> {
    const module = device.createShaderModule({ label: 'Batched mesh', code: wgsl });
    const { messages } = await module.getCompilationInfo();
    const errors = messages.filter(({ type }) => type === 'error');
    if (errors.length) throw new Error(errors.map(({ message }) => message).join('\n'));
    const layout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
    ] });
    const drawLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const pickLayout = device.createPipelineLayout({ bindGroupLayouts: [layout, pickBindGroupLayout(device)] });
    const build = (picking: boolean, dither: boolean, textured = false) => device.createRenderPipelineAsync({
      label: picking ? 'Mesh pick' : dither ? 'Dithered mesh' : 'Opaque mesh', layout: picking ? pickLayout : drawLayout,
      vertex: { module, entryPoint: picking ? 'vsMeshPick' : 'vsMesh', buffers: [{ arrayStride: MESH_VERTEX_BYTES, attributes: [
        { format: 'float32x3', offset: 0, shaderLocation: 0 },
        { format: 'uint32', offset: 12, shaderLocation: 1 },
        { format: 'unorm8x4', offset: 16, shaderLocation: 2 },
        { format: 'uint32x2', offset: 20, shaderLocation: 3 },
        { format: 'unorm16x2', offset: 28, shaderLocation: 4 },
      ] }] },
      fragment: picking ? { module, entryPoint: 'fsMeshPick', targets: [{ format: 'rg32uint' }] }
        : { module, entryPoint: 'fsMesh', constants: { DITHER: +dither, TEXTURED: +textured }, targets: [{ format: color }] },
      depthStencil: { format: depth.format, depthWriteEnabled: true, depthCompare: depth.compare },
    });
    const [opaque, dither, pick] = await Promise.all([build(false, false), build(false, true), build(true, true)]);
    const buildTextured = () => Promise.all([build(false, false, true), build(false, true, true)] as const);
    return new MeshPipeline(device, [opaque, dither], buildTextured, pick, layout, color, frame, chunks, meta, features, arena, textures);
  }

  get bundleRecordCount(): number { return this.recordCount; }
  get atlasBundleRecordCount(): number { return this.atlasRecordCount; }
  get bundleReuseRatio(): number { return this.reuseCount / Math.max(1, this.reuseCount + this.recordCount); }

  invalidate(): void { this.bundle = null; this.bindGroup = null; }

  textureBindingChanged(): void {
    this.hasTextures = true;
    this.atlasBindingDirty = true;
    this.invalidate();
  }

  async prepareTextures(): Promise<void> {
    if (this.textured) return;
    await (this.loadingTextures ??= this.buildTextured().then((pipelines) => {
      this.textured = pipelines;
    }).finally(() => { this.loadingTextures = undefined; }));
  }

  add(batches: readonly MeshBatch[]): void {
    for (const batch of batches) this.residents.add(batch);
    if (batches.length) this.invalidate();
  }

  remove(batches: readonly MeshBatch[]): void {
    for (const batch of batches) {
      this.dither.delete(batch);
      if (this.residents.delete(batch)) this.writeInstanceCount(batch.command, 0);
    }
    if (batches.length) this.invalidate();
  }

  setDither(batch: MeshBatch, enabled: boolean): void {
    if (this.dither.has(batch) === enabled) return;
    if (enabled) this.dither.add(batch);
    else this.dither.delete(batch);
    this.bundle = null;
  }

  private bindGeometry(encoder: GPURenderPassEncoder | GPURenderBundleEncoder) {
    encoder.setVertexBuffer(0, this.arena.vertices.buffer);
    encoder.setIndexBuffer(this.arena.indices.buffer, 'uint32');
    this.bindGroup ??= this.device.createBindGroup({
      layout: this.layout,
      entries: [
        ...[this.frame, this.chunks, this.features.buffer, this.meta, this.textures.table].map((buffer, binding) => ({ binding, resource: { buffer } })),
        { binding: 5, resource: this.textures.view('rgba') },
        { binding: 6, resource: this.textures.sampler },
        { binding: 7, resource: this.textures.view('compressed') },
      ],
    });
    encoder.setBindGroup(0, this.bindGroup);
  }

  drawPick(pass: GPURenderPassEncoder, matrix: GPUBindGroup, visible: ReadonlySet<MeshBatch>) {
    if (!visible.size) return;
    pass.setPipeline(this.pick);
    this.bindGeometry(pass);
    pass.setBindGroup(1, matrix);
    for (const dither of [false, true]) {
      for (const batch of this.residents) if (visible.has(batch) && this.dither.has(batch) === dither) {
        pass.drawIndexedIndirect(this.arena.commands, batch.command * INDIRECT_BYTES);
      }
    }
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
      this.bindGeometry(encoder);
      const pipelines = this.hasTextures ? this.textured! : this.pipelines;
      for (const [index, pipeline] of pipelines.entries()) {
        encoder.setPipeline(pipeline);
        for (const batch of this.residents) if (this.dither.has(batch) === (index === 1)) {
          encoder.drawIndexedIndirect(this.arena.commands, batch.command * INDIRECT_BYTES);
        }
      }
      this.bundle = encoder.finish();
      this.recordCount++;
      if (this.atlasBindingDirty) {
        this.atlasRecordCount++;
        this.atlasBindingDirty = false;
      }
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
