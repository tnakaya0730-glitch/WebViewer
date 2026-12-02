import type { GpuResourceTracker } from '../gpu/resourceTracker';
import { SceneAssetError } from '../scene/assetError';

const INITIAL_CAPACITY = 65_536;
export const FEATURE_BYTES = 8;
export const INITIAL_FEATURE_BUFFER_BYTES = INITIAL_CAPACITY * FEATURE_BYTES;
const HIGHLIGHT = 2;
const TINT = 0xff32cdff;

export interface FeatureReservation { buffer: GPUBuffer; capacity: number }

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
  private disposed = false;

  private constructor(
    private readonly device: GPUDevice,
    private readonly tracker: GpuResourceTracker,
    public buffer: GPUBuffer,
    private readonly invalidate: () => void,
    private readonly maxBytes: number,
  ) {}

  static async create(device: GPUDevice, tracker: GpuResourceTracker, invalidate: () => void, maxBytes = Infinity): Promise<FeatureState> {
    return new FeatureState(device, tracker, await FeatureState.allocate(tracker, INITIAL_CAPACITY), invalidate, maxBytes);
  }

  private static allocate(tracker: GpuResourceTracker, capacity: number): Promise<GPUBuffer> {
    return tracker.createBuffer({ label: 'FeatureState', size: capacity * FEATURE_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }, 'scene-mesh');
  }

  covers(count: number): boolean { return count <= this.capacity; }

  async reserve(count: number): Promise<FeatureReservation | null> {
    if (this.disposed || this.covers(count)) return null;
    const hardwareBytes = Math.min(this.device.limits.maxStorageBufferBindingSize, this.device.limits.maxBufferSize);
    const bytes = count * FEATURE_BYTES;
    if (this.maxBytes < hardwareBytes && bytes > this.maxBytes) {
      throw new SceneAssetError('too_large', 'FeatureState exceeds its allocation in the mixed-streaming VRAM budget.');
    }
    if (bytes > hardwareBytes) throw new RangeError('FeatureState exceeds the storage buffer limit.');
    const max = Math.floor(Math.min(this.maxBytes, hardwareBytes) / FEATURE_BYTES);
    const capacity = Math.min(max, Math.max(count, this.capacity * 2));
    const reservation = { buffer: await FeatureState.allocate(this.tracker, capacity), capacity };
    if (!this.disposed) return reservation;
    this.discard(reservation);
    return null;
  }

  discard(reservation: FeatureReservation | null): void {
    if (reservation) this.tracker.destroy(reservation.buffer);
  }

  activate(reservation: FeatureReservation | null): ((committed: boolean) => void) | undefined {
    if (!reservation) return;
    if (this.disposed || this.covers(reservation.capacity)) {
      this.discard(reservation);
      return;
    }
    const previous = { buffer: this.buffer, capacity: this.capacity };
    const previousHighlight = this.highlighted;
    this.buffer = reservation.buffer;
    this.capacity = reservation.capacity;
    this.invalidate();
    if (this.highlighted !== null) this.writeHighlight(this.highlighted, true);
    return (committed) => {
      if (committed) {
        this.discard(previous);
      } else {
        this.buffer = previous.buffer;
        this.capacity = previous.capacity;
        this.discard(reservation);
        this.invalidate();
        if (previousHighlight !== this.highlighted) {
          if (previousHighlight !== null) this.writeHighlight(previousHighlight, false);
          if (this.highlighted !== null) this.writeHighlight(this.highlighted, true);
        }
      }
    };
  }

  ensure(count: number): Promise<void> {
    const request = this.pending.then(async () => {
      this.activate(await this.reserve(count))?.(true);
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

  dispose(): void {
    this.disposed = true;
    this.tracker.destroy(this.buffer);
  }
}
