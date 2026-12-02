import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { closeMeshBitmaps, MESH_TEXTURE_SIZE, type DecodedMesh, type MeshImage } from './meshGeometry';
import { selectCompressedTextureFormat } from '../workers/ktx2Decoder';

const mipLevels = 10;
const tableSlots = 4096;
const entryBytes = 32;
export const MESH_MATERIAL_TABLE_BYTES = tableSlots * entryBytes;
export const textureLayerBytes = Math.round(MESH_TEXTURE_SIZE ** 2 * 4 * (1 - 0.25 ** mipLevels) / 0.75);
export const compressedTextureLayerBytes = 349_552;
const minimumSecondAtlas = { rgba: 16, compressed: 32 };
export const MESH_TEXTURE_OVERAGE_BYTES = Math.max(minimumSecondAtlas.rgba * textureLayerBytes,
  minimumSecondAtlas.compressed * compressedTextureLayerBytes) + textureLayerBytes;
export const meshTextureBudgetBytes = (budgetMb: number) => Math.floor(budgetMb * 1024 * 1024 * 0.125);
export type TextureKind = MeshImage['kind'];
type Kind = TextureKind;
interface Atlas {
  texture: GPUTexture;
  view: GPUTextureView;
  free: number[];
  capacity: number;
  active: boolean;
}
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
  rgba: boolean;
  compressed: boolean;
  upload(budget: number): number;
  activate(): void;
  release(): void;
  warning?: string;
}

export class MeshTextures {
  private readonly freeMaterials = Array.from({ length: tableSlots }, (_, i) => tableSlots - i - 1);
  private readonly atlases: Partial<Record<Kind, Atlas>> = {};
  private readonly holds = { rgba: 0, compressed: 0 };
  private allocating = Promise.resolve();
  private mipPipeline: GPURenderPipeline | undefined;
  private readonly dummyView: GPUTextureView;
  private dummyDisposed = false;
  private disposed = false;
  private warned = false;
  readonly sampler: GPUSampler;

  private constructor(private readonly device: GPUDevice, private readonly tracker: GpuResourceTracker,
    readonly table: GPUBuffer, private readonly dummy: GPUTexture, private readonly budgetBytes: number,
    private readonly changed: () => void) {
    this.sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear' });
    this.dummyView = dummy.createView({ dimension: '2d-array' });
    device.queue.writeTexture({ texture: dummy }, Uint8Array.of(255, 255, 255, 255), {}, [1, 1, 1]);
  }

  static async create(device: GPUDevice, tracker: GpuResourceTracker, budgetMb: number, changed: () => void): Promise<MeshTextures> {
    const table = await tracker.createBuffer({
      label: 'Mesh material table', size: MESH_MATERIAL_TABLE_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    }, 'scene-mesh');
    try {
      const dummy = await tracker.createTexture({
        label: 'Mesh texture placeholder', format: 'rgba8unorm', size: [1, 1, 1],
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      }, 'scene-texture', 4);
      return new MeshTextures(device, tracker, table, dummy, meshTextureBudgetBytes(budgetMb), changed);
    } catch (error) {
      tracker.destroy(table);
      throw error;
    }
  }

  used(kind: Kind): number {
    const atlas = this.atlases[kind];
    return atlas ? atlas.capacity - atlas.free.length : 0;
  }
  capacity(kind: Kind): number { return this.atlases[kind]?.capacity ?? 0; }
  hold(kinds: readonly Kind[]): () => void {
    for (const kind of kinds) this.holds[kind]++;
    return () => { for (const kind of kinds) this.holds[kind]--; };
  }
  releaseUnused(kinds: readonly Kind[] = ['rgba', 'compressed']): void {
    for (const kind of kinds) {
      const atlas = this.atlases[kind];
      if (!atlas || this.used(kind) || this.holds[kind] || (atlas.active && this.dummyDisposed)) continue;
      delete this.atlases[kind];
      this.tracker.destroy(atlas.texture);
      if (atlas.active) this.changed();
    }
  }
  view(kind: Kind): GPUTextureView {
    const atlas = this.atlases[kind];
    return atlas?.active ? atlas.view : this.dummyView;
  }

  afterSubmit(): void {
    if (this.dummyDisposed || !this.atlases.rgba?.active || !this.atlases.compressed?.active) return;
    this.dummyDisposed = true;
    this.tracker.destroy(this.dummy);
  }

  prepare(kind: Kind): Promise<void> {
    if (this.disposed || this.atlases[kind]) return Promise.resolve();
    const allocate = this.allocating.then(async () => {
      if (this.disposed || this.atlases[kind]) return;
      const rgba = kind === 'rgba';
      const format = rgba ? 'rgba8unorm' : selectCompressedTextureFormat(this.device.features);
      if (!format) throw new Error('Compressed textures are unavailable on this device.');
      const layerBytes = rgba ? textureLayerBytes : compressedTextureLayerBytes;
      const other = this.atlases[rgba ? 'compressed' : 'rgba'];
      const remaining = this.budgetBytes - (other?.capacity ?? 0) * (rgba ? compressedTextureLayerBytes : textureLayerBytes);
      const capacity = Math.min(this.device.limits.maxTextureArrayLayers, Math.max(other ? minimumSecondAtlas[kind] : 1,
        Math.floor(remaining / layerBytes)));
      if (rgba) {
        const module = this.device.createShaderModule({ code: mipSource, label: 'Mesh texture mipmaps' });
        this.mipPipeline = await this.device.createRenderPipelineAsync({
          layout: 'auto', vertex: { module }, fragment: { module, targets: [{ format }] },
        });
      }
      if (this.disposed) return;
      const texture = await this.tracker.createTexture({
        label: rgba ? 'Mesh base-color array' : 'Mesh compressed base-color array',
        size: [MESH_TEXTURE_SIZE, MESH_TEXTURE_SIZE, capacity], mipLevelCount: mipLevels,
        format, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | (rgba ? GPUTextureUsage.RENDER_ATTACHMENT : 0),
      }, 'scene-texture', capacity * layerBytes);
      if (this.disposed) { this.tracker.destroy(texture); return; }
      this.atlases[kind] = { texture, capacity, active: false, view: texture.createView({ dimension: '2d-array' }),
        free: Array.from({ length: capacity }, (_, i) => capacity - i - 1) };
    });
    this.allocating = allocate.catch(() => {});
    return allocate;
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
      if (image && (image.kind === 'compressed' || image.bitmap)) {
        layer = layers.get(image) ?? this.atlases[image.kind]?.free.pop() ?? -1;
        if (layer < 0) warn();
        layers.set(image, layer);
      }
      const bytes = new DataView(new ArrayBuffer(entryBytes));
      material.uvOffset.forEach((value, i) => bytes.setFloat32(i * 4, value, true));
      material.uvScale.forEach((value, i) => bytes.setFloat32(8 + i * 4, value, true));
      bytes.setInt32(16, layer, true);
      bytes.setUint32(20, material.flags | (layer >= 0 && image?.kind === 'compressed' ? 128 : 0), true);
      bytes.setFloat32(24, material.alphaCutoff, true);
      this.device.queue.writeBuffer(this.table, slot * entryBytes, bytes);
      return slot;
    });
    const writes = [...layers].filter(([, layer]) => layer >= 0).map(([image, layer]) => ({
      image, layer, bytes: image.kind === 'compressed' ? compressedTextureLayerBytes : textureLayerBytes,
    }));
    let uploaded = 0;
    return {
      materials, bytes: writes.reduce((sum, write) => sum + write.bytes, 0), warning,
      rgba: writes.some(({ image }) => image.kind === 'rgba'),
      compressed: writes.some(({ image }) => image.kind === 'compressed'),
      upload: (budget) => {
        let bytes = 0;
        while (uploaded < writes.length) {
          const write = writes[uploaded]!;
          if (write.bytes > budget - bytes) break;
          const { image, layer } = write;
          if (image.kind === 'compressed') this.uploadCompressed(image, layer);
          else {
            const bitmap = image.bitmap!;
            try { this.uploadRgba(bitmap, layer); }
            finally { bitmap.close(); image.bitmap = undefined; }
          }
          uploaded++;
          bytes += write.bytes;
        }
        return bytes;
      },
      activate: () => {
        for (const { image } of writes) {
          const atlas = this.atlases[image.kind]!;
          if (atlas.active) continue;
          atlas.active = true;
          this.changed();
        }
        closeMeshBitmaps(mesh);
      },
      release: () => {
        closeMeshBitmaps(mesh);
        for (const { image, layer } of writes) this.atlases[image.kind]!.free.push(layer);
        for (const slot of slots) this.freeMaterials.push(slot);
      },
    };
  }

  private uploadCompressed(image: Extract<MeshImage, { kind: 'compressed' }>, layer: number): void {
    const { texture } = this.atlases.compressed!;
    if (image.format !== texture.format || image.width !== MESH_TEXTURE_SIZE || image.height !== MESH_TEXTURE_SIZE ||
        image.mipLevels.length !== mipLevels) throw new Error('Compressed image does not match the mesh atlas.');
    for (const [mipLevel, bytes] of image.mipLevels.entries()) {
      const blocks = Math.ceil((MESH_TEXTURE_SIZE >> mipLevel) / 4);
      if (bytes.byteLength !== blocks ** 2 * 16) throw new Error('Invalid compressed mesh mip size.');
      this.device.queue.writeTexture({ texture, mipLevel, origin: [0, 0, layer] }, bytes,
        { bytesPerRow: blocks * 16 }, [blocks * 4, blocks * 4, 1]);
    }
  }

  private uploadRgba(bitmap: ImageBitmap, layer: number): void {
    const atlas = this.atlases.rgba!.texture, pipeline = this.mipPipeline!;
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
    for (const atlas of Object.values(this.atlases)) this.tracker.destroy(atlas.texture);
    this.tracker.destroy(this.dummy);
    this.tracker.destroy(this.table);
  }
}
