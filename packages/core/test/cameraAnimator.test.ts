import { expect, it, vi } from 'vitest';
import { Camera64 } from '../src/camera/camera64';
import { CameraAnimator, orbitFromPosition, orbitPosition } from '../src/camera/cameraAnimator';
import { RenderScheduler } from '../src/scheduler/renderScheduler';

it('round-trips bookmarks, clamps pitch and crosses the yaw seam by its short arc', () => {
  const camera = new Camera64();
  camera.reset([1e7, 2, 3], 4, Math.PI - 0.1, 0.12);
  const from = camera.snapshot();
  expect(orbitPosition(from)).toEqual(Array.from(camera.position));
  const restored = orbitFromPosition(orbitPosition(from), from.target)!;
  expect(restored.distance).toBeCloseTo(4, 8);
  expect(restored.yawRad).toBeCloseTo(from.yawRad, 8);
  const end = vi.fn(), animator = new CameraAnimator(camera, end);
  animator.start({ ...from, yawRad: -Math.PI + 0.1, distance: 16, pitchRad: Math.PI / 2 }, 1000, 0, 'bookmark');
  expect(animator.tick(500)).toBe(true);
  expect(camera.snapshot().yawRad).toBeCloseTo(Math.PI, 12);
  expect(camera.snapshot().distance).toBeCloseTo(8, 12);
  animator.tick(1000);
  expect(camera.snapshot().pitchRad).toBeLessThan(Math.PI / 2);
  expect(end).toHaveBeenCalledWith({ requestId: 'bookmark', reason: 'completed' });
});

it('finishes an interaction with one settling frame and rejects benchmark flights', () => {
  const camera = new Camera64();
  const end = vi.fn(), animator = new CameraAnimator(camera, end), scheduler = new RenderScheduler();
  const target = { ...camera.snapshot(), distance: 16 };
  expect(animator.start(target, 100, 0, 'fly')).toBe(true);
  for (const time of [0, 16, 100]) {
    if (animator.tick(time)) scheduler.invalidate('camera', time);
    expect(scheduler.beginFrame(time)).toBe('interacting');
  }
  expect(scheduler.beginFrame(279)).toBeNull();
  expect(scheduler.beginFrame(280)).toBe('settling');
  scheduler.endFrame();
  expect(scheduler.state).toBe('idle');
  expect(scheduler.plan().frame).toBe(false);
  animator.start(target, 500, 300, 'old');
  animator.start(target, 500, 350, 'new');
  animator.cancel();
  expect(animator.start(target, 500, 350, 'blocked', true)).toBe(false);
  expect(end.mock.calls.map(([e]) => e)).toEqual([
    { requestId: 'fly', reason: 'completed' }, { requestId: 'old', reason: 'cancelled' },
    { requestId: 'new', reason: 'cancelled' }, { requestId: 'blocked', reason: 'rejected' },
  ]);
});
