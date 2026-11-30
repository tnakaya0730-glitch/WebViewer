import type { OverlayProjectionPacket, ViewerSnapshot } from '../api/types';
import { rotateQuaternion } from '../picking/pickingMath';
import type { Vec3 } from '../scene/layerTransform';

export function toView(position: Vec3, cameraPosition: ArrayLike<number>, rotation: ArrayLike<number>): Vec3 {
  return rotateQuaternion([-rotation[0]!, -rotation[1]!, -rotation[2]!, rotation[3]!],
    position.map((value, i) => value - cameraPosition[i]!));
}

export function clipNear(a: Vec3, b: Vec3, near: number): [Vec3, Vec3] | null {
  const plane = -near;
  if (a[2] > plane && b[2] > plane) return null;
  if (a[2] <= plane && b[2] <= plane) return [a, b];
  const t = (plane - a[2]) / (b[2] - a[2]);
  const onPlane: Vec3 = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, plane];
  return a[2] > plane ? [onPlane, b] : [a, onPlane];
}

export function projectOverlay(point: Vec3, near: number, fov: number, aspect: number): Vec3 {
  if (-point[2] < near) return [0, 0, 2];
  const scale = 0.5 / (-point[2] * Math.tan(fov / 2));
  const u = 0.5 + point[0] * scale / aspect;
  const v = 0.5 - point[1] * scale;
  return [u, v, u >= 0 && u < 1 && v >= 0 && v < 1 ? 1 : 4];
}

interface OverlayView {
  position: ArrayLike<number>;
  rotation: ArrayLike<number>;
  near: number;
  fov: number;
  width: number;
  height: number;
  dpr: number;
}

export const OVERLAY_CAPACITY = 4096 + 1024;
const LABEL_CAPACITY = 200;
export const OVERLAY_STRIDE = 12;

export class OverlayFrame {
  readonly instances = new Float32Array(OVERLAY_CAPACITY * OVERLAY_STRIDE);
  private count = 0;
  private signature: number[] = [];
  private marks: ViewerSnapshot['annotations'] | null = null;
  private lines: ViewerSnapshot['measurements'] | null = null;

  prepare(snapshot: ViewerSnapshot, view: OverlayView, frameId: number) {
    const { annotations, measurements } = snapshot;
    if (!annotations.length && !measurements.length && !this.marks?.length && !this.lines?.length) {
      this.marks = annotations;
      this.lines = measurements;
      return { count: 0, packet: null };
    }
    const signature = [...Array.from(view.position), ...Array.from(view.rotation), view.width, view.height, view.dpr, view.near, view.fov];
    if (this.marks === annotations && this.lines === measurements &&
        (annotations.length + measurements.length === 0 || signature.every((value, i) => value === this.signature[i]))) {
      return { count: this.count, packet: null };
    }
    this.marks = annotations;
    this.lines = measurements;
    this.signature = signature;
    this.count = 0;
    const visible: { id: string; projection: Vec3 }[] = [];
    const hidden: typeof visible = [];
    const label = (id: string, point: Vec3) => {
      if (visible.length >= LABEL_CAPACITY) return;
      const projection = projectOverlay(point, view.near, view.fov, view.width / view.height);
      const group = projection[2] & 1 ? visible : hidden;
      if (group.length < LABEL_CAPACITY) group.push({ id, projection });
    };
    const convert = (p: Vec3) => toView(p, view.position, view.rotation);
    for (const pin of annotations) {
      if (!pin.visible) continue;
      const point = convert(pin.position);
      label('pin:' + pin.id, point);
      if (-point[2] < view.near || this.count >= OVERLAY_CAPACITY) continue;
      const color = Number.parseInt(pin.color.slice(1), 16);
      this.instances.set([...point, 0, 0, 0, 0, 7 * view.dpr,
        (color >> 16) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255, 1], this.count++ * OVERLAY_STRIDE);
    }
    for (const measure of measurements) {
      if (!measure.visible) continue;
      const a = convert(measure.start), b = convert(measure.end);
      const clipped = clipNear(a, b, view.near);
      label('measurement:' + measure.id, clipped
        ? clipped[0].map((value, i) => value / 2 + clipped[1][i]! / 2) as Vec3 : a);
      if (this.count >= OVERLAY_CAPACITY) continue;
      if (clipped) this.instances.set([...clipped[0], 1, ...clipped[1], 1.5 * view.dpr, 0.99, 0.81, 0.29, 1],
        this.count++ * OVERLAY_STRIDE);
    }
    const labels = visible.concat(hidden.slice(0, LABEL_CAPACITY - visible.length));
    const keys = labels.map(({ id }) => id);
    const packet: OverlayProjectionPacket = { frameId, keys, ids: Uint32Array.from(keys, (_, i) => i),
      uvFlags: Float32Array.from(labels.flatMap(({ projection }) => projection)) };
    return { count: this.count, packet };
  }
}
