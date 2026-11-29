import { describe, expect, it } from 'vitest';
import { RenderScheduler } from '../src/scheduler/renderScheduler';

describe('RenderScheduler', () => {
  it('renders camera updates on demand then settles once within half a second', () => {
    const scheduler = new RenderScheduler();
    expect(scheduler.state).toBe('idle');
    expect(scheduler.plan()).toEqual({ frame: false, wakeAt: null });

    scheduler.invalidate('camera', 10);
    expect(scheduler.state).toBe('interacting');
    expect(scheduler.beginFrame(16)).toBe('interacting');
    scheduler.endFrame();
    expect(scheduler.plan()).toEqual({ frame: false, wakeAt: 190 });

    scheduler.invalidate('camera', 120);
    expect(scheduler.beginFrame(130)).toBe('interacting');
    scheduler.endFrame();
    expect(scheduler.beginFrame(299)).toBeNull();
    expect(scheduler.plan().wakeAt).toBe(300);

    expect(scheduler.beginFrame(300)).toBe('settling');
    scheduler.endFrame();
    expect(scheduler.state).toBe('idle');
    expect(scheduler.beginFrame(620)).toBeNull();
    expect(scheduler.plan()).toEqual({ frame: false, wakeAt: null });
  });

  it('coalesces dirty causes and draws them at settled resolution while idle', () => {
    const scheduler = new RenderScheduler();
    for (const reason of ['resize', 'settings', 'data', 'animation'] as const) scheduler.invalidate(reason, 1);
    expect(scheduler.plan().frame).toBe(true);
    expect(scheduler.beginFrame(16)).toBe('idle');
    scheduler.endFrame();
    expect(scheduler.beginFrame(32)).toBeNull();
  });

  it('keeps continuous frames active until disabled and then settles to idle', () => {
    const scheduler = new RenderScheduler();
    scheduler.setContinuous(true);
    scheduler.invalidate('camera', 10);
    expect(scheduler.beginFrame(16)).toBe('continuous');
    scheduler.endFrame();
    expect(scheduler.beginFrame(32)).toBe('continuous');
    scheduler.endFrame();
    scheduler.setContinuous(false);
    expect(scheduler.beginFrame(48)).toBe('settling');
    scheduler.endFrame();
    expect(scheduler.state).toBe('idle');
    expect(scheduler.plan().frame).toBe(false);
  });
});
