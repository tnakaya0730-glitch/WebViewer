import type { GpuResourceTracker } from '../gpu/resourceTracker';

const INITIAL_CAPACITY = 65_536;
export const FEATURE_BYTES = 8;
const HIGHLIGHT = 2;
const TINT = 0xff32cdff;

export class FeatureIds {
  private readonly tiles = new Map<number, Map<string, Map<number, number>>>();
  private readonly keys: { tileUri: string; localFeatureId: number }[] = [];
  private next = 0;

  get count(): number { return this.next; }

  key(id: number) { return this.keys[id]; }

  forTile(uri: string): (localId: number) => number {
    let hash = 2166136261;
    for (let i = 0; i < uri.length; i++) hash = Math.imul(hash ^ uri.charCodeAt(i), 16777619) >>> 0;
    let bucket = this.tiles.get(hash);
    if (!bucket) this.tiles.set(hash, bucket = new Map());
    let ids = bucket.get(uri);
    if (!ids) bucket.set(uri, ids = new Map());
    return (localId) => {
      const known = ids.get(localId);
      if (known !== undefined) return known;
      const id = this.next++;
      ids.set(localId, id);
      this.keys[id] = { tileUri: uri, localFeatureId: localId };
      return id;
    };
  }
}

export class FeatureState {
  private capacity = INITIAL_CAPACITY;
  private highlighted: number | null = null;
  private pending = Promise.resolve();

  private constructor(
    private readonly device: GPUDevice,
    private readonly tracker: GpuResourceTracker,
    public buffer: GPUBuffer,
    private readonly invalidate: () => void,
  ) {}

  static async create(device: GPUDevice, tracker: GpuResourceTracker, invalidate: () => void): Promise<FeatureState> {
    return new FeatureState(device, tracker, await FeatureState.allocate(tracker, INITIAL_CAPACITY), invalidate);
  }

  private static allocate(tracker: GpuResourceTracker, capacity: number): Promise<GPUBuffer> {
    return tracker.createBuffer({ label: 'FeatureState', size: capacity * FEATURE_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }, 'scene-mesh');
  }

  ensure(count: number): Promise<void> {
    const request = this.pending.then(async () => {
      if (count <= this.capacity) return;
      const max = Math.floor(Math.min(this.device.limits.maxStorageBufferBindingSize, this.device.limits.maxBufferSize) / FEATURE_BYTES);
      if (count > max) throw new RangeError('FeatureState exceeds the storage buffer limit.');
      const capacity = Math.min(max, Math.max(count, this.capacity * 2));
      const next = await FeatureState.allocate(this.tracker, capacity);
      this.invalidate();
      this.tracker.destroy(this.buffer);
      this.capacity = capacity;
      this.buffer = next;
      if (this.highlighted !== null) this.writeHighlight(this.highlighted, true);
    });
    this.pending = request.catch(() => {});
    return request;
  }

  setFeatureHighlight(featureId: number | null): void {
    if (featureId === this.highlighted) return;
    if (this.highlighted !== null) this.writeHighlight(this.highlighted, false);
    this.highlighted = featureId;
    if (featureId !== null) this.writeHighlight(featureId, true);
  }

  private writeHighlight(id: number, enabled: boolean): void {
    if (id >= this.capacity) return;
    this.device.queue.writeBuffer(this.buffer, id * FEATURE_BYTES, enabled ? Uint32Array.of(TINT, HIGHLIGHT) : Uint32Array.of(0, 0));
  }

  dispose(): void { this.tracker.destroy(this.buffer); }
}
