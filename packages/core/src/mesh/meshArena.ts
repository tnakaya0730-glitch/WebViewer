import { ArenaPageAllocator, arenaByteLimit } from '../gpu/arenaAllocator';
import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { bufferUpload, type WriteSegment } from '../gpu/bufferUpload';
import type { DecodedMesh } from './meshGeometry';
import { SceneAssetError } from '../scene/assetError';

export const MESH_VERTICES_PER_PAGE = 8_192;
export const MESH_INDICES_PER_PAGE = 24_576;
export const MESH_VERTEX_BYTES = 32;
const VERTEX_WORDS = MESH_VERTEX_BYTES / 4;
export const INDIRECT_BYTES = 20;
const vertexPageBytes = MESH_VERTICES_PER_PAGE * MESH_VERTEX_BYTES;
const indexPageBytes = MESH_INDICES_PER_PAGE * 4;

export function meshArenaCapacity(budgetMb: number, limits: Parameters<typeof arenaByteLimit>[0]) {
  const limit = arenaByteLimit(limits);
  const ratio = budgetMb / 512;
  const vertexPages = Math.max(1, Math.floor(Math.min(64e6 * ratio * (MESH_VERTEX_BYTES / 28), limit) / vertexPageBytes));
  const indexPages = Math.max(1, Math.floor(Math.min(32e6 * ratio, limit) / indexPageBytes));
  return { vertexPages, indexPages, bytes: vertexPages * (vertexPageBytes + INDIRECT_BYTES) + indexPages * indexPageBytes };
}

export interface MeshPage {
  vertices: Uint32Array<ArrayBuffer>;
  indices: Uint32Array<ArrayBuffer>;
}

export interface MeshBatch {
  command: number;
  indexCount: number;
}

function packNormal(x: number, y: number, z: number): number {
  const length = Math.abs(x) + Math.abs(y) + Math.abs(z);
  if (!length) return 0;
  let a = x / length, b = y / length;
  if (z < 0) {
    const before = a;
    a = (1 - Math.abs(b)) * (Math.sign(a) || 1);
    b = (1 - Math.abs(before)) * (Math.sign(b) || 1);
  }
  return (Math.round(a * 32767) & 65535) | ((Math.round(b * 32767) & 65535) << 16);
}

export function splitMesh(mesh: DecodedMesh, slot: number, featureId: (local: number) => number,
  materialSlots?: readonly number[]): MeshPage[] {
  const pages: MeshPage[] = [];
  let vertices = new Uint32Array(MESH_VERTICES_PER_PAGE * VERTEX_WORDS);
  let floats = new Float32Array(vertices.buffer);
  let indices = new Uint32Array(MESH_INDICES_PER_PAGE);
  let vertexCount = 0, indexCount = 0;
  function flush() {
    pages.push({ vertices: vertices.slice(0, vertexCount * VERTEX_WORDS), indices: indices.slice(0, indexCount) });
    vertices = new Uint32Array(MESH_VERTICES_PER_PAGE * VERTEX_WORDS);
    floats = new Float32Array(vertices.buffer);
    indices = new Uint32Array(MESH_INDICES_PER_PAGE);
    vertexCount = indexCount = 0;
  }
  for (const [primitiveIndex, primitive] of mesh.primitives.entries()) {
    const material = primitive.material;
    const matSlot = materialSlots?.[primitiveIndex] ?? 0xffff;
    const references = new Map<number, number>();
    for (let i = 0; i < primitive.indices.length; i += 3) {
      const a = primitive.indices[i]!, b = primitive.indices[i + 1]!, c = primitive.indices[i + 2]!;
      const missing = Number(!references.has(a)) + Number(!references.has(b) && b !== a) +
        Number(!references.has(c) && c !== a && c !== b);
      if (indexCount + 3 > MESH_INDICES_PER_PAGE || vertexCount + missing > MESH_VERTICES_PER_PAGE) {
        flush();
        references.clear();
      }
      for (const vertex of [a, b, c]) {
        let index = references.get(vertex);
        if (index === undefined) {
          index = vertexCount++;
          references.set(vertex, index);
          const src = vertex * 3, dst = index * VERTEX_WORDS;
          floats[dst] = primitive.positions[src]!;
          floats[dst + 1] = primitive.positions[src + 1]!;
          floats[dst + 2] = primitive.positions[src + 2]!;
          vertices[dst + 3] = packNormal(primitive.normals[src]!, primitive.normals[src + 1]!, primitive.normals[src + 2]!);
          vertices[dst + 4] = primitive.colors[vertex]!;
          vertices[dst + 5] = featureId(primitive.features[vertex]!);
          vertices[dst + 6] = (matSlot << 16) | (slot & 0xffff);
          if (material && primitive.uvs) {
            const quantize = (axis: 0 | 1) => {
              const delta = primitive.uvs![vertex * 2 + axis]! - material.uvOffset[axis];
              return Math.round(65535 * Math.min(1, Math.max(0, delta / (material.uvScale[axis] || 1))));
            };
            vertices[dst + 7] = quantize(0) | quantize(1) << 16;
          }
        }
        indices[indexCount++] = index;
      }
    }
  }
  if (indexCount) pages.push({ vertices: vertices.slice(0, vertexCount * VERTEX_WORDS), indices: indices.slice(0, indexCount) });
  return pages;
}

export class MeshArena {
  private constructor(
    private readonly device: GPUDevice,
    private readonly tracker: GpuResourceTracker,
    readonly vertices: ArenaPageAllocator,
    readonly indices: ArenaPageAllocator,
    readonly commands: GPUBuffer,
  ) {}

  static async create(device: GPUDevice, tracker: GpuResourceTracker, budgetMb: number): Promise<MeshArena> {
    const { vertexPages, indexPages } = meshArenaCapacity(budgetMb, device.limits);
    const vertices = new ArenaPageAllocator(device, tracker, 'Mesh vertex arena', MESH_VERTEX_BYTES, {
      pageElements: MESH_VERTICES_PER_PAGE,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, category: 'scene-mesh', fixed: true,
    });
    const indices = new ArenaPageAllocator(device, tracker, 'Mesh index arena', 4, {
      pageElements: MESH_INDICES_PER_PAGE, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST, category: 'scene-mesh', fixed: true,
    });
    let commands: GPUBuffer | undefined;
    try {
      await vertices.reserve(vertexPages);
      await indices.reserve(indexPages);
      commands = await tracker.createBuffer({
        label: 'Mesh indirect commands', size: vertexPages * INDIRECT_BYTES,
        usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      }, 'scene-mesh');
      return new MeshArena(device, tracker, vertices, indices, commands);
    } catch (error) {
      vertices.dispose();
      indices.dispose();
      if (commands) tracker.destroy(commands);
      throw error;
    }
  }

  get occupancy(): number {
    return Math.max(1 - this.vertices.reusablePages / this.vertices.pageCapacity, 1 - this.indices.reusablePages / this.indices.pageCapacity);
  }

  reserve(pages: readonly MeshPage[], chunkSlot: number) {
    if (pages.length > Math.min(this.vertices.pageCapacity, this.indices.pageCapacity)) {
      throw new SceneAssetError('too_large', 'Mesh exceeds its arena capacity.');
    }
    if (pages.length > Math.min(this.vertices.reusablePages, this.indices.reusablePages)) return null;
    const segments: WriteSegment[] = [];
    const batchPages = pages.map((page) => {
      for (let i = 6; i < page.vertices.length; i += VERTEX_WORDS) {
        page.vertices[i] = (page.vertices[i]! & 0xffff0000) | (chunkSlot & 0xffff);
      }
      const vertex = this.vertices.allocate(), index = this.indices.allocate();
      const batch: MeshBatch = { command: vertex.pageSlot, indexCount: page.indices.length };
      segments.push(
        { buffer: this.vertices.buffer, offset: vertex.baseElementOffset * MESH_VERTEX_BYTES, data: page.vertices },
        { buffer: this.indices.buffer, offset: index.baseElementOffset * 4, data: page.indices },
        { buffer: this.commands, offset: batch.command * INDIRECT_BYTES,
          data: Uint32Array.of(batch.indexCount, 0, index.baseElementOffset, vertex.baseElementOffset, 0) },
      );
      return { vertex, index, batch };
    });
    return {
      ...bufferUpload(this.device.queue, segments),
      batches: batchPages.map(({ batch }) => batch),
      release: () => {
        for (const { vertex, index } of batchPages) {
          this.vertices.releaseImmediately(vertex.pageSlot);
          this.indices.releaseImmediately(index.pageSlot);
        }
      },
    };
  }

  canReserve(pageCount: number): boolean {
    if (pageCount > Math.min(this.vertices.pageCapacity, this.indices.pageCapacity)) {
      throw new SceneAssetError('too_large', 'Mesh exceeds its arena capacity.');
    }
    return pageCount <= Math.min(this.vertices.reusablePages, this.indices.reusablePages);
  }

  dispose(): void {
    this.vertices.dispose();
    this.indices.dispose();
    this.tracker.destroy(this.commands);
  }
}
