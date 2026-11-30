import type { CameraStateSnapshot } from '../api/types';

const MaxPitch = Math.PI / 2 - 0.001;
export const MinDistance = 0.001;
const MaxDistance = 1e9;
const DefaultTarget = [0, 0, 0];

export class Camera64 {
  readonly position = new Float64Array(3);
  readonly target = new Float64Array(3);
  /** Camera-to-world orientation, XYZW. */
  readonly rotation = new Float64Array(4);
  readonly fovYRad = Math.PI / 3;
  private distance = 8;
  private yaw = 0;
  private pitch = 0;
  private readonly view = new Float32Array(16);

  constructor() {
    this.reset();
  }

  snapshot(): CameraStateSnapshot {
    return { target: [this.target[0]!, this.target[1]!, this.target[2]!],
      yawRad: this.yaw, pitchRad: this.pitch, distance: this.distance, fovYDeg: 60 };
  }

  get near(): number {
    return Math.max(1e-3, Math.min(0.1, this.distance * 1e-3));
  }

  reset(target: ArrayLike<number> = DefaultTarget, distance = 8, yaw = 0, pitch = 0): void {
    this.target[0] = target[0]!;
    this.target[1] = target[1]!;
    this.target[2] = target[2]!;
    this.setOrbit(yaw, pitch, distance);
  }

  setOrbit(yaw: number, pitch: number, distance = this.distance): void {
    this.yaw = yaw;
    this.pitch = Math.max(-MaxPitch, Math.min(MaxPitch, pitch));
    this.distance = Math.max(MinDistance, Math.min(MaxDistance, distance));

    const sy = Math.sin(yaw);
    const cy = Math.cos(yaw);
    const sp = Math.sin(this.pitch);
    const cp = Math.cos(this.pitch);
    this.position[0] = this.target[0]! + this.distance * sy * cp;
    this.position[1] = this.target[1]! + this.distance * sp;
    this.position[2] = this.target[2]! + this.distance * cy * cp;

    const halfYaw = yaw / 2;
    const halfPitch = -this.pitch / 2;
    const sinY = Math.sin(halfYaw);
    const cosY = Math.cos(halfYaw);
    const sinP = Math.sin(halfPitch);
    const cosP = Math.cos(halfPitch);
    this.rotation[0] = cosY * sinP;
    this.rotation[1] = sinY * cosP;
    this.rotation[2] = -sinY * sinP;
    this.rotation[3] = cosY * cosP;

    // Rows of the inverse rotation are the camera's world-space right, up and back.
    this.view[0] = cy;
    this.view[1] = -sy * sp;
    this.view[2] = sy * cp;
    this.view[4] = 0;
    this.view[5] = cp;
    this.view[6] = sp;
    this.view[8] = -sy;
    this.view[9] = -cy * sp;
    this.view[10] = cy * cp;
    this.view[15] = 1;
  }

  orbit(dx: number, dy: number): void {
    if (Number.isFinite(dx) && Number.isFinite(dy)) {
      this.setOrbit(this.yaw - dx * 0.005, this.pitch + dy * 0.005);
    }
  }

  pan(dx: number, dy: number, viewportHeight = 600): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const metersPerPixel = 2 * this.distance * Math.tan(this.fovYRad / 2) / Math.max(1, viewportHeight);
    const sy = Math.sin(this.yaw);
    const cy = Math.cos(this.yaw);
    const sp = Math.sin(this.pitch);
    const x = this.target[0]! + (-dx * cy - dy * sy * sp) * metersPerPixel;
    const y = this.target[1]! + dy * Math.cos(this.pitch) * metersPerPixel;
    const z = this.target[2]! + (dx * sy - dy * cy * sp) * metersPerPixel;
    if (![x, y, z].every(Number.isFinite)) return;
    this.target.set([x, y, z]);
    this.setOrbit(this.yaw, this.pitch);
  }

  zoom(delta: number): void {
    if (Number.isFinite(delta)) this.setOrbit(this.yaw, this.pitch, this.distance * Math.exp(delta * 0.001));
  }

  focusAabb(min: ArrayLike<number>, max: ArrayLike<number>, aspect = 1): void {
    const bounds = Array.from({ length: 3 }, (_, i) => [min[i]!, max[i]!] as const);
    if (bounds.some(([lower, upper]) => !Number.isFinite(lower) || !Number.isFinite(upper) || lower > upper)) return;
    const center = bounds.map(([lower, upper]) => lower / 2 + upper / 2);
    const radius = Math.hypot(...bounds.map(([lower, upper]) => upper / 2 - lower / 2));
    const halfVertical = this.fovYRad / 2;
    const halfHorizontal = Math.atan(Math.tan(halfVertical) * aspect);
    this.reset(center, 1.1 * radius / Math.sin(Math.min(halfVertical, halfHorizontal)), this.yaw, this.pitch);
  }

  getViewRotationMatrix(): Float32Array<ArrayBuffer> {
    return this.view;
  }
}
