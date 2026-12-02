import type { CameraStateSnapshot } from '../api/types';
import type { Vec3 } from '../scene/layerTransform';

const MaxPitch = Math.PI / 2 - 0.001;
export const MinDistance = 0.001;
const MaxDistance = 1e9;
const DefaultTarget = [0, 0, 0];
const clampPitch = (pitch: number) => Math.max(-MaxPitch, Math.min(MaxPitch, pitch));
const clampDistance = (distance: number) => Math.max(MinDistance, Math.min(MaxDistance, distance));

interface ZoomOptions {
  pivot?: ArrayLike<number>;
  screen?: { u: number; v: number };
  aspect?: number;
}

function writeBasis(yaw: number, pitch: number, out: Float64Array): void {
  const sy = Math.sin(yaw), cy = Math.cos(yaw), sp = Math.sin(pitch), cp = Math.cos(pitch);
  out[0] = cy; out[1] = 0; out[2] = -sy;
  out[3] = -sy * sp; out[4] = cp; out[5] = -cy * sp;
  out[6] = sy * cp; out[7] = sp; out[8] = cy * cp;
}

const finitePoint = (point: ArrayLike<number> | null | undefined): point is ArrayLike<number> => point?.length === 3 &&
  Number.isFinite(point[0]) && Number.isFinite(point[1]) && Number.isFinite(point[2]);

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
  private readonly basis = new Float64Array(9);
  private readonly nextBasis = new Float64Array(9);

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

  get orbitDistance(): number { return this.distance; }

  reset(target: ArrayLike<number> = DefaultTarget, distance = 8, yaw = 0, pitch = 0): void {
    this.target[0] = target[0]!;
    this.target[1] = target[1]!;
    this.target[2] = target[2]!;
    this.setOrbit(yaw, pitch, distance);
  }

  setOrbit(yaw: number, pitch: number, distance = this.distance): void {
    this.yaw = yaw;
    this.pitch = clampPitch(pitch);
    this.distance = clampDistance(distance);
    const basis = this.basis;
    writeBasis(yaw, this.pitch, basis);
    for (let i = 0; i < 3; i++) this.position[i] = this.target[i]! + this.distance * basis[6 + i]!;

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
    for (let col = 0; col < 3; col++) {
      for (let row = 0; row < 3; row++) this.view[col * 4 + row] = basis[row * 3 + col]!;
    }
    this.view[15] = 1;
  }

  orbit(dx: number, dy: number): void {
    if (Number.isFinite(dx) && Number.isFinite(dy)) {
      this.setOrbit(this.yaw - dx * 0.005, this.pitch + dy * 0.005);
    }
  }

  forwardDepth(point: ArrayLike<number>): number {
    const back = this.basis, position = this.position;
    return -((point[0]! - position[0]!) * back[6]! +
      (point[1]! - position[1]!) * back[7]! + (point[2]! - position[2]!) * back[8]!);
  }

  isValidPivot(pivot: ArrayLike<number> | null | undefined): pivot is ArrayLike<number> {
    if (!finitePoint(pivot)) return false;
    const depth = this.forwardDepth(pivot);
    return Number.isFinite(depth) && depth > 2 * this.near;
  }

  rebaseDistance(depth: number): void {
    if (!Number.isFinite(depth)) return;
    this.distance = clampDistance(depth);
    for (let i = 0; i < 3; i++) this.target[i] = this.position[i]! - this.distance * this.basis[6 + i]!;
  }

  orbitAround(pivot: ArrayLike<number> | null | undefined, dx: number, dy: number): void {
    if (!this.isValidPivot(pivot)) {
      this.orbit(dx, dy);
      return;
    }
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (!dx && !dy)) return;
    const yaw = this.yaw - dx * 0.005, pitch = clampPitch(this.pitch + dy * 0.005);
    const basis = this.basis, next = this.nextBasis;
    writeBasis(yaw, pitch, next);
    const x = this.target[0]! - pivot[0]!, y = this.target[1]! - pivot[1]!, z = this.target[2]! - pivot[2]!;
    const right = x * basis[0]! + y * basis[1]! + z * basis[2]!;
    const up = x * basis[3]! + y * basis[4]! + z * basis[5]!;
    const back = x * basis[6]! + y * basis[7]! + z * basis[8]!;
    if (this.setTarget(
      pivot[0]! + (right * next[0]! + up * next[3]! + back * next[6]!),
      pivot[1]! + (right * next[1]! + up * next[4]! + back * next[7]!),
      pivot[2]! + (right * next[2]! + up * next[5]! + back * next[8]!),
    )) this.setOrbit(yaw, pitch);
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

  zoomToward(point: ArrayLike<number> | null | undefined, delta: number): void {
    if (!Number.isFinite(delta) || delta === 0) return;
    if (!this.isValidPivot(point)) {
      this.zoom(delta);
      return;
    }
    this.zoomAlongRay(point, delta);
  }

  private zoomAlongRay(point: ArrayLike<number>, delta: number): void {
    const distance = clampDistance(this.distance * Math.exp(delta * 0.001));
    const scale = distance / this.distance;
    if (scale === 1) return;
    if (this.setTarget(
      point[0]! + scale * (this.target[0]! - point[0]!),
      point[1]! + scale * (this.target[1]! - point[1]!),
      point[2]! + scale * (this.target[2]! - point[2]!),
    )) this.setOrbit(this.yaw, this.pitch, distance);
  }

  cursorRayPoint(u: number, v: number, aspect = 1): Vec3 {
    const height = this.distance * Math.tan(this.fovYRad / 2);
    const x = (2 * u - 1) * height * aspect;
    const y = (1 - 2 * v) * height;
    const basis = this.basis, d = this.distance, p = this.position;
    return [
      p[0]! + (x * basis[0]! + y * basis[3]! - d * basis[6]!),
      p[1]! + (x * basis[1]! + y * basis[4]! - d * basis[7]!),
      p[2]! + (x * basis[2]! + y * basis[5]! - d * basis[8]!),
    ];
  }

  zoomWithOptions(delta: number, { pivot, screen, aspect }: ZoomOptions = {}): void {
    if (!Number.isFinite(delta) || delta === 0) return;
    if (pivot && this.isValidPivot(pivot)) this.zoomAlongRay(pivot, delta);
    else if (screen && Number.isFinite(screen.u) && Number.isFinite(screen.v)) {
      // This camera-owned depth plane remains useful at the minimum orbit distance.
      this.zoomAlongRay(this.cursorRayPoint(screen.u, screen.v, aspect), delta);
    } else this.zoom(delta);
  }

  moveLocal(forwardM: number, rightM: number, upM: number): void {
    const b = this.basis, t = this.target;
    if (this.setTarget(
      t[0]! + (rightM * b[0]! - forwardM * b[6]!),
      t[1]! + (upM - forwardM * b[7]!),
      t[2]! + (rightM * b[2]! - forwardM * b[8]!),
    )) this.setOrbit(this.yaw, this.pitch);
  }

  look(dx: number, dy: number, viewportHeightCss = 600): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(viewportHeightCss) || (!dx && !dy)) return;
    const sensitivity = this.fovYRad / Math.max(1, viewportHeightCss);
    const yaw = this.yaw + dx * sensitivity, pitch = clampPitch(this.pitch - dy * sensitivity);
    if (!Number.isFinite(yaw)) return;
    const back = this.nextBasis;
    writeBasis(yaw, pitch, back);
    const x = this.position[0]!, y = this.position[1]!, z = this.position[2]!;
    if (this.setTarget(x - this.distance * back[6]!, y - this.distance * back[7]!, z - this.distance * back[8]!)) {
      this.setOrbit(yaw, pitch);
      this.position[0] = x;
      this.position[1] = y;
      this.position[2] = z;
    }
  }

  focusPointSnapshot(point: ArrayLike<number>, distanceOverride?: number): CameraStateSnapshot | null {
    if (!finitePoint(point) || (distanceOverride !== undefined && (!Number.isFinite(distanceOverride) || distanceOverride <= 0))) return null;
    const [x, y, z] = [point[0]!, point[1]!, point[2]!];
    const length = Math.hypot(x - this.position[0]!, y - this.position[1]!, z - this.position[2]!);
    const distance = clampDistance(distanceOverride ?? Math.min(length, Math.max(0.5, 0.35 * length)));
    return { ...this.snapshot(), target: [x, y, z], distance };
  }

  private setTarget(x: number, y: number, z: number): boolean {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
    this.target[0] = x;
    this.target[1] = y;
    this.target[2] = z;
    return true;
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

  getViewRotationBasis(): Readonly<Float64Array> {
    return this.basis;
  }
}
