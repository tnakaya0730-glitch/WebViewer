import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { closeMeshBitmaps, MESH_TEXTURE_SIZE, type DecodedMesh, type MeshImage } from './meshGeometry';

const mipLevels = 10;
const tableSlots = 4096;
const entryBytes = 32;
export const textureLayerBytes = Math.round(MESH_TEXTURE_SIZE ** 2 * 4 * (1 - 0.25 ** mipLevels) / 0.75);
const mipSource = `
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let corners = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  return vec4f(corners[index], 0, 1);
}
@fragment fn fragment(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  return textureSampleLevel(image, linearSampler, pixel.xy * 2.0 / vec2f(textureDimensions(image)), 0.0);
}
`;

interface Reservation {
  materials: number[];
  bytes: number;
  upload(): void;
  activate(): void;
  release(): void;
  warning?: string;
}

export class MeshTextures {
  private readonly freeMaterials = Array.from({ length: tableSlots }, (_, i) => tableSlots - i - 1);
  private readonly freeLayers: number[] = [];
  private atlas: GPUTexture | undefined;
  private loading: Promise<void> | undefined;
  private mipPipeline: GPURenderPipeline | undefined;
  private active = false;
  private disposed = false;
  private warned = false;
  readonly sampler: GPUSampler;

  private constructor(private readonly device: GPUDevice, private readonly tracker: GpuResourceTracker,
    readonly table: GPUBuffer, private readonly dummy: GPUTexture, private readonly capacity: number,
    private readonly changed: () => void) {
    this.sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear' });
    device.queue.writeTexture({ texture: dummy }, Uint8Array.of(255, 255, 255, 255), {}, [1, 1, 1]);
  }

  static async create(device: GPUDevice, tracker: GpuResourceTracker, budgetMb: number, changed: () => void): Promise<MeshTextures> {
    const maxLayers = Math.min(256, device.limits.maxTextureArrayLayers);
    const capacity = Math.min(maxLayers, Math.max(16, Math.floor(budgetMb * 0.125 / 1.333)));
    const table = await tracker.createBuffer({
      label: 'Mesh material table', size: tableSlots * entryBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    }, 'scene-mesh');
    try {
      const dummy = await tracker.createTexture({
        label: 'Mesh texture placeholder', format: 'rgba8unorm', size: [1, 1, 1],
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      }, 'scene-texture', 4);
      return new MeshTextures(device, tracker, table, dummy, capacity, changed);
    } catch (error) {
      tracker.destroy(table);
      throw error;
    }
  }

  get used(): number { return this.atlas ? this.capacity - this.freeLayers.length : 0; }
  get layerCapacity(): number { return this.atlas ? this.capacity : 0; }
  get textureView(): GPUTextureView { return (this.active ? this.atlas! : this.dummy).createView({ dimension: '2d-array' }); }

  async prepare(): Promise<void> {
    if (this.disposed || this.atlas) return;
    this.loading ??= (async () => {
      const module = this.device.createShaderModule({ code: mipSource, label: 'Mesh texture mipmaps' });
      const pipeline = await this.device.createRenderPipelineAsync({
        layout: 'auto', vertex: { module }, fragment: { module, targets: [{ format: 'rgba8unorm' }] },
      });
      if (this.disposed) return;
      const atlas = await this.tracker.createTexture({
        label: 'Mesh base-color array', size: [MESH_TEXTURE_SIZE, MESH_TEXTURE_SIZE, this.capacity], mipLevelCount: mipLevels,
        format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      }, 'scene-texture', this.capacity * textureLayerBytes);
      if (this.disposed) { this.tracker.destroy(atlas); return; }
      this.mipPipeline = pipeline;
      this.atlas = atlas;
      for (let i = this.capacity - 1; i >= 0; i--) this.freeLayers.push(i);
    })().finally(() => { this.loading = undefined; });
    await this.loading;
  }

  reserve(mesh: DecodedMesh): Reservation {
    const layers = new Map<MeshImage, number>();
    const slots: number[] = [];
    let warning: string | undefined;
    const warn = () => {
      if (this.warned) return;
      this.warned = true;
      warning = 'Mesh texture capacity was reached. Affected geometry uses its base color.';
    };
    const materials = mesh.primitives.map(({ material }) => {
      if (!material) return 0xffff;
      const slot = this.freeMaterials.pop();
      if (slot === undefined) { warn(); return 0xffff; }
      slots.push(slot);
      const { image } = material;
      let layer = -1;
      if (image?.bitmap) {
        layer = layers.get(image) ?? this.freeLayers.pop() ?? -1;
        if (layer < 0) warn();
        layers.set(image, layer);
      }
      const bytes = new DataView(new ArrayBuffer(entryBytes));
      material.uvOffset.forEach((value, i) => bytes.setFloat32(i * 4, value, true));
      material.uvScale.forEach((value, i) => bytes.setFloat32(8 + i * 4, value, true));
      bytes.setInt32(16, layer, true);
      bytes.setUint32(20, material.flags, true);
      bytes.setFloat32(24, material.alphaCutoff, true);
      this.device.queue.writeBuffer(this.table, slot * entryBytes, bytes);
      return slot;
    });
    const writes = [...layers].filter(([, layer]) => layer >= 0);
    let uploaded = 0;
    return {
      materials, bytes: writes.length * textureLayerBytes, warning,
      upload: () => {
        const [image, layer] = writes[uploaded++]!;
        const bitmap = image.bitmap!;
        try { this.upload(bitmap, layer); }
        finally { bitmap.close(); image.bitmap = undefined; }
      },
      activate: () => {
        if (writes.length && !this.active && this.atlas) {
          this.active = true;
          this.changed();
          this.tracker.destroy(this.dummy);
        }
        closeMeshBitmaps(mesh);
      },
      release: () => {
        closeMeshBitmaps(mesh);
        for (const [, layer] of writes) this.freeLayers.push(layer);
        for (const slot of slots) this.freeMaterials.push(slot);
      },
    };
  }

  private upload(bitmap: ImageBitmap, layer: number): void {
    const atlas = this.atlas!, pipeline = this.mipPipeline!;
    this.device.queue.copyExternalImageToTexture({ source: bitmap },
      { texture: atlas, origin: [0, 0, layer], premultipliedAlpha: false }, [MESH_TEXTURE_SIZE, MESH_TEXTURE_SIZE]);
    const encoder = this.device.createCommandEncoder({ label: 'Mesh base-color mipmaps' });
    const view = (baseMipLevel: number) => atlas.createView({
      dimension: '2d', baseMipLevel, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1,
    });
    for (let level = 1; level < mipLevels; level++) {
      const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: view(level - 1) }, { binding: 1, resource: this.sampler }] });
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: view(level), loadOp: 'clear', storeOp: 'store' }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    }
    this.device.queue.submit([encoder.finish()]);
  }

  dispose(): void {
    this.disposed = true;
    if (this.atlas) this.tracker.destroy(this.atlas);
    this.tracker.destroy(this.dummy);
    this.tracker.destroy(this.table);
  }
}
