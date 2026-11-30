import type { CameraStateSnapshot, CameraAnimationEndEvent } from '../api/types';
import type { Vec3 } from '../scene/layerTransform';
import { Camera64, MinDistance } from './camera64';

export function orbitPosition(camera: CameraStateSnapshot): Vec3 {
  const { target, yawRad, pitchRad, distance } = camera;
  const horizontal = Math.cos(pitchRad);
  return [
    target[0] + distance * (Math.sin(yawRad) * horizontal),
    target[1] + distance * Math.sin(pitchRad),
    target[2] + distance * (Math.cos(yawRad) * horizontal),
  ];
}

export function orbitFromPosition(position: Vec3, target: Vec3): CameraStateSnapshot | null {
  const [x, y, z] = position.map((value, i) => value - target[i]!) as Vec3;
  const distance = Math.hypot(x, y, z);
  if (!Number.isFinite(distance) || distance < MinDistance) return null;
  return { target: [...target], distance, yawRad: Math.atan2(x, z), pitchRad: Math.atan2(y, Math.hypot(x, z)), fovYDeg: 60 };
}

export class CameraAnimator {
  private motion: {
    from: CameraStateSnapshot; to: CameraStateSnapshot; yawDelta: number;
    started: number; duration: number; requestId: string;
  } | null = null;

  constructor(private readonly camera: Camera64, private readonly end: (event: CameraAnimationEndEvent) => void) {}

  get active(): boolean { return this.motion !== null; }

  start(to: CameraStateSnapshot | null, duration: number, now: number, requestId: string, benchmarking = false): boolean {
    if (benchmarking || !to || !Number.isFinite(duration) || duration < 0 || duration > 5000) {
      this.end({ requestId, reason: 'rejected' });
      return false;
    }
    this.cancel();
    const from = this.camera.snapshot();
    const delta = to.yawRad - from.yawRad;
    this.motion = { from, to, yawDelta: Math.atan2(Math.sin(delta), Math.cos(delta)), started: now, duration, requestId };
    if (duration === 0) this.tick(now);
    return true;
  }

  tick(now: number): boolean {
    const motion = this.motion;
    if (!motion) return false;
    const { from, to, yawDelta, started, duration, requestId } = motion;
    const t = duration === 0 ? 1 : Math.max(0, Math.min(1, (now - started) / duration));
    const eased = t * t * (3 - 2 * t);
    this.camera.reset(
      from.target.map((value, i) => value * (1 - eased) + to.target[i]! * eased),
      Math.exp(Math.log(from.distance) * (1 - eased) + Math.log(to.distance) * eased),
      from.yawRad + yawDelta * eased,
      from.pitchRad * (1 - eased) + to.pitchRad * eased,
    );
    if (t === 1) {
      this.motion = null;
      this.end({ requestId, reason: 'completed' });
    }
    return true;
  }

  cancel(): void {
    const motion = this.motion;
    if (!motion) return;
    this.motion = null;
    this.end({ requestId: motion.requestId, reason: 'cancelled' });
  }
}
