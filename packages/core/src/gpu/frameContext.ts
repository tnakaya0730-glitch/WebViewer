import type { PassTimingMs, SchedulerState } from '../api/types';
import type { TimestampRing } from '../metrics/timestampRing';

export const passNames = ['scene', 'edl', 'splatOrder', 'splatSort', 'splatProject', 'splatRaster', 'upscale', 'overlay'] as const;
export const passBit = (pass: PassTimingMs['name']) => 1 << passNames.indexOf(pass);

export class FrameContext {
  passMask = 0;
  currentColorIndex: 0 | 1 = 0;

  constructor(
    readonly now: number,
    readonly state: SchedulerState,
    readonly simulateInteraction: boolean,
    readonly forceSort: boolean,
    private readonly timestamps: TimestampRing | null,
    private readonly colorViews: readonly [GPUTextureView, GPUTextureView],
  ) {}

  get currentColorView(): GPUTextureView {
    return this.colorViews[this.currentColorIndex];
  }

  writes(name: PassTimingMs['name']) {
    this.passMask |= passBit(name);
    return this.timestamps?.writes(name);
  }
}
