import type { VramBreakdown } from '../api/types';

export type ResourceCategory = 'render-target' | 'scene-mesh' | 'scene-texture' | 'scene-points' | 'chunk-table' | 'metrics' | 'uniform' | 'splat-arena' | 'splat-work' | 'pick' | 'overlay';

type TrackedResource = GPUBuffer | GPUTexture;

interface Allocation {
  label: string;
  category: ResourceCategory;
  bytes: number;
}

const largeAllocationBytes = 1024 * 1024;

export class GpuResourceTracker {
  private readonly allocations = new Map<TrackedResource, Allocation>();
  private totalBytes = 0;
  private disposed = false;

  constructor(private readonly device: GPUDevice) {}

  createBuffer(descriptor: GPUBufferDescriptor, category: ResourceCategory): Promise<GPUBuffer> {
    return this.allocate(descriptor.label ?? 'buffer', category, descriptor.size, () => this.device.createBuffer(descriptor));
  }

  createTexture(descriptor: GPUTextureDescriptor, category: ResourceCategory, estimatedBytes: number): Promise<GPUTexture> {
    return this.allocate(descriptor.label ?? 'texture', category, estimatedBytes, () => this.device.createTexture(descriptor));
  }

  destroy(resource: TrackedResource): void {
    const allocation = this.allocations.get(resource);
    if (!allocation) return;
    this.allocations.delete(resource);
    this.totalBytes -= allocation.bytes;
    resource.destroy();
  }

  get bytes(): number {
    return this.totalBytes;
  }

  snapshot(): VramBreakdown {
    const byCategory: Record<string, number> = {};
    for (const { category, bytes } of this.allocations.values()) {
      byCategory[category] = (byCategory[category] ?? 0) + bytes;
    }
    return { totalBytes: this.totalBytes, byCategory };
  }

  dispose(): void {
    this.disposed = true;
    for (const resource of this.allocations.keys()) this.destroy(resource);
  }

  private async allocate<T extends TrackedResource>(
    label: string, category: ResourceCategory, bytes: number, create: () => T,
  ): Promise<T> {
    if (this.disposed) throw new Error('GPU resource tracker is disposed.');
    const guard = category === 'render-target' || category === 'splat-arena' || category === 'splat-work' || bytes >= largeAllocationBytes;
    if (guard) this.device.pushErrorScope('out-of-memory');
    let resource: T;
    try {
      resource = create();
    } catch (error) {
      if (guard) await this.device.popErrorScope().catch(() => null);
      throw error;
    }
    // Pop before yielding so concurrent allocations cannot interleave scopes.
    const pendingError = guard ? this.device.popErrorScope() : null;
    this.allocations.set(resource, { label, category, bytes });
    this.totalBytes += bytes;
    try {
      const error = await pendingError;
      if (error) throw new Error(`${label} (${bytes} bytes): ${error.message}`);
      if (this.disposed) throw new Error('GPU resource tracker is disposed.');
      return resource;
    } catch (error) {
      this.destroy(resource);
      throw error;
    }
  }
}
