import type { SchedulerState } from '../api/types';

export type DirtyReason = 'camera' | 'resize' | 'settings' | 'data' | 'animation';

export interface SchedulerPlan {
  frame: boolean;
  wakeAt: number | null;
}

export class RenderScheduler {
  private currentState: SchedulerState = 'idle';
  private readonly dirty = new Set<DirtyReason>();
  private settleAt = 0;

  constructor(private readonly settleDelayMs = 180) {}

  get state(): SchedulerState {
    return this.currentState;
  }

  invalidate(reason: DirtyReason, now: number): void {
    this.dirty.add(reason);
    if (reason === 'camera' && this.currentState !== 'continuous') {
      this.currentState = 'interacting';
      this.settleAt = now + this.settleDelayMs;
    }
  }

  setContinuous(enabled: boolean): void {
    if (enabled) {
      this.currentState = 'continuous';
    } else if (this.currentState === 'continuous') {
      this.currentState = 'settling';
    }
  }

  plan(): SchedulerPlan {
    if (this.currentState === 'continuous' || this.currentState === 'settling' || this.dirty.size > 0) {
      return { frame: true, wakeAt: null };
    }
    return { frame: false, wakeAt: this.currentState === 'interacting' ? this.settleAt : null };
  }

  beginFrame(now: number): SchedulerState | null {
    if (this.currentState === 'interacting' && now >= this.settleAt) this.currentState = 'settling';
    if (!this.plan().frame) return null;
    this.dirty.clear();
    return this.currentState;
  }

  endFrame(): void {
    if (this.currentState === 'settling') this.currentState = 'idle';
  }
}
