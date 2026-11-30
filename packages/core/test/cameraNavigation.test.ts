import { afterEach, describe, expect, it, vi } from 'vitest';
import { createViewerState, reduceViewerCommand } from '../src/api/reducer';
import { initialSettings } from '../src/api/settings';
import type { ViewerCommand } from '../src/api/types';
import { Camera64, MinDistance } from '../src/camera/camera64';
import { orbitPosition } from '../src/camera/cameraAnimator';
import { cameraMoveSpeed, GestureTracker, maxMoveStepSeconds, MoveClock, MoveKeyState, PivotSessionController } from '../src/camera/navigationState';
import type { Vec3 } from '../src/scene/layerTransform';

const error = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);

function viewPoint(camera: Camera64, point: Vec3): Vec3 {
  const { yawRad, pitchRad } = camera.snapshot();
  const sy = Math.sin(yawRad), cy = Math.cos(yawRad), sp = Math.sin(pitchRad), cp = Math.cos(pitchRad);
  const x = point[0] - camera.position[0]!, y = point[1] - camera.position[1]!, z = point[2] - camera.position[2]!;
  return [x * cy - z * sy, -x * sy * sp + y * cp - z * cy * sp, x * sy * cp + y * sp + z * cy * cp];
}

describe('64-bit camera navigation', () => {
  it('matches legacy orbit about the target and falls back for invalid pivots', () => {
    const a = new Camera64(), b = new Camera64();
    a.reset([4, -1, 8], 3, 0.4, 1.2);
    b.reset(a.target, a.orbitDistance, 0.4, 1.2);
    a.orbitAround(a.target, 24, 700);
    b.orbit(24, 700);
    expect(a.snapshot()).toEqual(b.snapshot());
    expect(a.position).toEqual(b.position);
    expect(a.snapshot().pitchRad).toBeLessThan(Math.PI / 2);
    for (const pivot of [[NaN, 0, 0], a.position, [1, 2], undefined]) {
      expect(a.isValidPivot(pivot)).toBe(false);
      a.orbitAround(pivot, 12, -8);
      b.orbit(12, -8);
      expect(a.snapshot()).toEqual(b.snapshot());
    }
  });

  it('keeps an off-center pivot fixed in view through pole clamps at 10 million meters', () => {
    const camera = new Camera64();
    camera.reset([1e7, -1e7, 1e7], 8, 0.7, 0.35);
    const pivot = camera.cursorRayPoint(0.74, 0.28, 1.4);
    const before = viewPoint(camera, pivot);
    for (let i = 0; i < 32; i++) {
      camera.orbitAround(pivot, 5 + i, i % 2 ? 1000 : -1000);
      expect(error(viewPoint(camera, pivot), before)).toBeLessThan(1e-6);
      expect(error(camera.position, orbitPosition(camera.snapshot()))).toBe(0);
    }
    expect(camera.snapshot().pitchRad).toBeCloseTo(Math.PI / 2 - 0.001, 12);
    const position = camera.position.slice(), rotation = camera.rotation.slice();
    camera.rebaseDistance(camera.forwardDepth(pivot));
    expect(camera.position).toEqual(position);
    expect(camera.rotation).toEqual(rotation);
    expect(camera.orbitDistance).toBeCloseTo(-before[2], 7);
  });

  it('scales about a cursor ray using the clamped distance ratio', () => {
    const camera = new Camera64();
    camera.reset([1e7, 0, 4], 3, -0.45, 0.6);
    const screen = { u: 0.76, v: 0.29 }, aspect = 1.7;
    const pivot = camera.cursorRayPoint(screen.u, screen.v, aspect);
    const before = viewPoint(camera, pivot);
    expect(before[2]).toBeCloseTo(-3, 8);
    expect(before[0] / -before[2]).toBeCloseTo((2 * screen.u - 1) * Math.tan(camera.fovYRad / 2) * aspect, 8);
    expect(before[1] / -before[2]).toBeCloseTo((1 - 2 * screen.v) * Math.tan(camera.fovYRad / 2), 8);
    const behind = [...camera.position] as Vec3;
    expect(camera.isValidPivot(behind)).toBe(false);
    camera.zoomWithOptions(-1e7, { pivot: behind, screen, aspect });
    expect(camera.orbitDistance).toBe(MinDistance);
    const scaled = before.map((value) => value * MinDistance / 3);
    expect(error(viewPoint(camera, pivot), scaled)).toBeLessThan(3e-8);
    expect(error(camera.position, orbitPosition(camera.snapshot()))).toBe(0);
    const upper = new Camera64();
    const anchor = upper.cursorRayPoint(0.25, 0.5);
    const initial = viewPoint(upper, anchor);
    upper.zoomToward(anchor, 1e7);
    expect(upper.orbitDistance).toBe(1e9);
    expect(error(viewPoint(upper, anchor), initial.map((value) => value * 1e9 / 8))).toBeLessThan(1e-5);
    const a = new Camera64(), b = new Camera64();
    expect(a.isValidPivot([0, 0, 9])).toBe(false);
    a.zoomToward([0, 0, 9], -120);
    b.zoom(-120);
    expect(a.snapshot()).toEqual(b.snapshot());
  });

  it('keeps a deeper picked point on the same cursor ray after fallback zoom', () => {
    const camera = new Camera64();
    const screen = { u: 0.24, v: 0.61 }, aspect = 1.2;
    const plane = camera.cursorRayPoint(screen.u, screen.v, aspect);
    const picked = plane.map((point, i) => camera.position[i]! + 1.3 * (point - camera.position[i]!)) as Vec3;
    const project = () => {
      const [x, y, z] = viewPoint(camera, picked);
      return [x / -z, y / -z];
    };
    const before = project();
    camera.zoomWithOptions(-80, { screen, aspect });
    camera.zoomWithOptions(-100, { screen, aspect, pivot: picked });
    for (const [i, coordinate] of project().entries()) expect(coordinate).toBeCloseTo(before[i]!, 13);
  });

  it('moves in RUB axes, keeps position while looking, and clamps the speed floor', () => {
    const camera = new Camera64();
    camera.reset([1e7, 1e7, 1e7], 0.005, Math.PI / 2, Math.PI / 6);
    const before = camera.position.slice();
    camera.moveLocal(0.004, 0.002, 0.006);
    expect(error(camera.position, [before[0]! - Math.sqrt(3) * 0.002, before[1]! + 0.004, before[2]! - 0.002])).toBeLessThan(5e-9);
    expect(camera.orbitDistance).toBe(0.005);
    expect(cameraMoveSpeed(0.005)).toBe(0.02);
    expect(cameraMoveSpeed(10)).toBe(6);
    expect(cameraMoveSpeed(1e9)).toBe(5000);
    const moved = camera.position.slice(), pose = camera.snapshot();
    camera.look(12, 18, 600);
    expect(camera.position).toEqual(moved);
    expect(camera.snapshot().yawRad).toBeCloseTo(pose.yawRad + 12 * camera.fovYRad / 600, 12);
    expect(camera.snapshot().pitchRad).toBeCloseTo(pose.pitchRad - 18 * camera.fovYRad / 600, 12);
  });

  it('focuses using true point distance, preserves angles, and supports overrides', () => {
    const camera = new Camera64();
    camera.reset([0, 0, 0], 50, 0.1, -0.2);
    const { yawRad, pitchRad } = camera.snapshot();
    const point: Vec3 = [camera.position[0]! + 0.2, camera.position[1]!, camera.position[2]!];
    expect(camera.focusPointSnapshot(point)).toMatchObject({ target: point, yawRad, pitchRad });
    expect(camera.focusPointSnapshot(point)!.distance).toBeCloseTo(0.2, 12);
    const far: Vec3 = [camera.position[0]! + 10, point[1], point[2]];
    expect(camera.focusPointSnapshot(far)!.distance).toBeCloseTo(3.5, 12);
    expect(camera.focusPointSnapshot(point, 1e-6)?.distance).toBe(MinDistance);
    expect(camera.focusPointSnapshot(point, 1e12)?.distance).toBe(1e9);
    expect(camera.focusPointSnapshot(point, 0)).toBeNull();
  });
});

describe('navigation input state', () => {
  it('handles opposing physical keys, modifiers, filtered keydown and unconditional release', () => {
    const keys = new MoveKeyState();
    expect(keys.keyDown('KeyW', { repeat: true })).toBeNull();
    expect(keys.keyDown('KeyW', { inputFocused: true })).toBeNull();
    expect(keys.keyDown('KeyW', { ctrlOrMeta: true })).toBeNull();
    expect(keys.keyDown('KeyR')).toBeNull();
    expect(keys.keyDown('ShiftLeft')).toBeNull();
    expect(keys.keyDown('KeyW')).toEqual({ active: true, forward: 1, right: 0, up: 0, speedMultiplier: 3 });
    expect(keys.keyDown('KeyW')).toBeNull();
    expect(keys.keyDown('AltRight')?.speedMultiplier).toBe(0.25);
    expect(keys.keyDown('KeyS')?.forward).toBe(0);
    expect(keys.active).toBe(true);
    expect(keys.keyUp('KeyW')?.forward).toBe(-1);
    expect(keys.keyDown('KeyD')?.right).toBe(1);
    expect(keys.keyDown('KeyA')?.right).toBe(0);
    expect(keys.keyDown('KeyE')?.up).toBe(1);
    expect(keys.keyDown('KeyQ')?.up).toBe(0);
    expect(keys.keyUp('KeyE')?.up).toBe(-1);
    expect(keys.keyUp('AltRight')?.speedMultiplier).toBe(3);
    expect(keys.keyDown('MetaLeft', { ctrlOrMeta: true })?.active).toBe(false);
    expect(keys.keyUp('KeyS')).toBeNull();
    expect(keys.keyDown('KeyW')?.forward).toBe(1);
    expect(keys.clear()?.active).toBe(false);
    expect(keys.clear()).toBeNull();
  });

  it('routes grab orbit, pan and fly look and applies the drag threshold', () => {
    const gestures = new GestureTracker();
    expect(gestures.pointerDown(1, 10, 10, 'mouse', 0, false, false, 0)).toEqual([{ type: 'orbitStart', x: 10, y: 10 }]);
    expect(gestures.pointerMove(1, 12, 11, false)).toEqual([]);
    expect(gestures.pointerMove(1, 15, 11, false)).toEqual([{ type: 'orbit', dx: 5, dy: 1 }]);
    expect(gestures.pointerMove(1, 18, 10, true)).toEqual([{ type: 'sessionEnd' }, { type: 'look', dx: 3, dy: -1 }]);
    expect(gestures.pointerUp(1, 18, 10, 40)).toEqual([{ type: 'sessionEnd' }]);
    for (const [button, shift] of [[0, true], [1, false], [2, false]] as const) {
      expect(gestures.pointerDown(1, 0, 0, 'mouse', button, shift, false, 100)).toEqual([]);
      expect(gestures.pointerMove(1, 4, 2, false)).toEqual([{ type: 'pan', dx: 4, dy: 2 }]);
      gestures.pointerCancel(1);
    }
    gestures.pointerDown(1, 0, 0, 'mouse', 0, true, true, 100);
    expect(gestures.pointerMove(1, 4, 0, true)).toEqual([{ type: 'look', dx: 4, dy: 0 }]);
    gestures.reset();
    gestures.pointerDown(4, 2, 3, 'pen', 0, false, false, 100);
    expect(gestures.pointerUp(4, 2, 3, 110)).toContainEqual({ type: 'click', pointerType: 'pen', x: 2, y: 3 });
  });

  it('combines pinch and midpoint pan, ignores a third finger, and restarts the one-finger threshold', () => {
    const gestures = new GestureTracker();
    const down = (id: number, x: number, y: number) => gestures.pointerDown(id, x, y, 'touch', 0, false, false, 0);
    expect(down(1, 0, 0)).toEqual([{ type: 'orbitStart', x: 0, y: 0 }]);
    expect(gestures.pointerMove(1, 2, 0, false)).toEqual([]);
    expect(down(2, 12, 0)).toEqual([{ type: 'sessionEnd' }]);
    expect(down(3, 10, 20)).toEqual([]);
    expect(gestures.pointerMove(3, 50, 50, false)).toEqual([]);
    expect(gestures.pointerMove(2, 22, 0, false)).toEqual([
      { type: 'pinch', delta: -1000 * Math.log(2), dx: 5, dy: 0, midX: 12, midY: 0 },
    ]);
    expect(gestures.pointerUp(2, 22, 0, 40)).toEqual([{ type: 'orbitStart', x: 2, y: 0 }]);
    expect(gestures.pointerMove(1, 5, 0, false)).toEqual([]);
    expect(gestures.pointerMove(1, 6, 0, false)).toEqual([{ type: 'orbit', dx: 4, dy: 0 }]);
  });

  it('detects close double taps and clears tap state on cancel or reset', () => {
    const gestures = new GestureTracker();
    const tap = (x: number, t: number) => {
      gestures.pointerDown(1, x, 0, 'touch', 0, false, false, t - 10);
      return gestures.pointerUp(1, x, 0, t);
    };
    const click = (x: number) => ({ type: 'click', x, y: 0, pointerType: 'touch' });
    expect(tap(0, 10)).toEqual([{ type: 'sessionEnd' }, click(0)]);
    expect(tap(15, 309)).toEqual([{ type: 'sessionEnd' }, { type: 'doubleTap', x: 15, y: 0 }]);
    tap(0, 400);
    expect(tap(16, 450)).toEqual([{ type: 'sessionEnd' }, click(16)]);
    expect(tap(16, 750)).toEqual([{ type: 'sessionEnd' }, click(16)]);
    gestures.pointerDown(1, 16, 0, 'touch', 0, false, false, 800);
    expect(gestures.pointerCancel(1)).toEqual([{ type: 'sessionEnd' }]);
    expect(tap(16, 850)).toEqual([{ type: 'sessionEnd' }, click(16)]);
    gestures.reset();
    expect(tap(16, 900)).toEqual([{ type: 'sessionEnd' }, click(16)]);
    gestures.pointerDown(1, 0, 0, 'touch', 0, false, false, 1000);
    gestures.pointerMove(1, 6, 0, false);
    expect(gestures.pointerUp(1, 6, 0, 1010)).toEqual([{ type: 'sessionEnd' }]);
  });

  it('emits a click for a single touch tap and a doubleTap (not a second click) for a close second tap', () => {
    const gestures = new GestureTracker();
    gestures.pointerDown(7, 40, 60, 'touch', 0, false, false, 0);
    const first = gestures.pointerUp(7, 41, 61, 50);
    expect(first).toContainEqual({ type: 'click', x: 41, y: 61, pointerType: 'touch' });
    expect(first.some((action) => action.type === 'doubleTap')).toBe(false);
    gestures.pointerDown(8, 44, 62, 'touch', 0, false, false, 200);
    const second = gestures.pointerUp(8, 44, 62, 250);
    expect(second).toContainEqual({ type: 'doubleTap', x: 44, y: 62 });
    expect(second.some((action) => action.type === 'click')).toBe(false);
  });

  it('ignores mixed mouse and touch pointers in one session', () => {
    const gestures = new GestureTracker();
    expect(gestures.pointerDown(1, 0, 0, 'touch', 0, false, false, 0)).toEqual([{ type: 'orbitStart', x: 0, y: 0 }]);
    expect(gestures.pointerDown(2, 5, 5, 'mouse', 0, false, false, 0)).toEqual([]);
    expect(gestures.pointerMove(2, 50, 50, false)).toEqual([]);
    expect(gestures.pointerUp(2, 50, 50, 10)).toEqual([]);
    expect(gestures.pointerMove(1, 10, 0, false)).toEqual([{ type: 'orbit', dx: 10, dy: 0 }]);
    expect(gestures.pointerUp(1, 10, 0, 20)).toEqual([{ type: 'sessionEnd' }]);
    expect(gestures.pointerDown(3, 0, 0, 'mouse', 0, false, false, 30)).toEqual([{ type: 'orbitStart', x: 0, y: 0 }]);
    expect(gestures.pointerDown(4, 9, 9, 'touch', 0, false, false, 30)).toEqual([]);
    expect(gestures.pointerMove(4, 30, 30, false)).toEqual([]);
    expect(gestures.pointerCancel(4)).toEqual([]);
    expect(gestures.pointerUp(3, 0, 0, 40)).toEqual([{ type: 'sessionEnd' }, { type: 'click', x: 0, y: 0, pointerType: 'mouse' }]);
  });

  it('ignores back/forward mouse buttons 3 and 4', () => {
    const gestures = new GestureTracker();
    for (const button of [3, 4]) {
      expect(gestures.pointerDown(1, 0, 0, 'mouse', button, false, false, 0)).toEqual([]);
      expect(gestures.pointerMove(1, 20, 0, false)).toEqual([]);
      expect(gestures.pointerUp(1, 0, 0, 10)).toEqual([]);
      expect(gestures.pointerCancel(1)).toEqual([]);
    }
  });

  it('cancels one of two fingers back to a one-finger orbit and clears tap state', () => {
    const gestures = new GestureTracker();
    gestures.pointerDown(1, 0, 0, 'touch', 0, false, false, 0);
    gestures.pointerUp(1, 0, 0, 10);
    gestures.pointerDown(1, 0, 0, 'touch', 0, false, false, 20);
    expect(gestures.pointerDown(2, 30, 0, 'touch', 0, false, false, 25)).toEqual([{ type: 'sessionEnd' }]);
    gestures.pointerMove(2, 40, 0, false);
    expect(gestures.pointerCancel(2)).toEqual([{ type: 'orbitStart', x: 0, y: 0 }]);
    expect(gestures.pointerMove(1, 2, 0, false)).toEqual([]);
    expect(gestures.pointerMove(1, 5, 0, false)).toEqual([{ type: 'orbit', dx: 5, dy: 0 }]);
    expect(gestures.pointerCancel(1)).toEqual([{ type: 'sessionEnd' }]);
    expect(gestures.pointerCancel(1)).toEqual([]);
    gestures.pointerDown(3, 0, 0, 'touch', 0, false, false, 60);
    expect(gestures.pointerUp(3, 0, 0, 70)).toEqual([{ type: 'sessionEnd' }, { type: 'click', x: 0, y: 0, pointerType: 'touch' }]);
  });
});

describe('navigation pivot sessions', () => {
  const hit = { hit: true, worldPosition: [1, 2, 3] as Vec3 };
  afterEach(() => vi.useRealTimers());

  it('buffers a drag, locks the picked pivot and rebases exactly once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let finish!: (result: typeof hit) => void;
    const pick = vi.fn(() => new Promise<typeof hit>((resolve) => { finish = resolve; }));
    const controller = new PivotSessionController(pick, 100, 200), orbit = vi.fn();
    controller.beginDrag(0.2, 0.7, performance.now(), orbit);
    controller.pushDragOrbit(8, 6, performance.now());
    controller.pushDragOrbit(2, -3, performance.now());
    expect(orbit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    finish(hit);
    await Promise.resolve();
    expect(orbit).toHaveBeenCalledWith(10, 3, hit.worldPosition, true);
    controller.pushDragOrbit(1, 2, performance.now());
    expect(orbit).toHaveBeenLastCalledWith(1, 2, hit.worldPosition, false);
    controller.endDrag();
    controller.pushDragOrbit(1, 2, performance.now());
    expect(orbit).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it('locks the fallback at 100 ms and discards late picks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let finish!: (result: typeof hit) => void;
    const controller = new PivotSessionController(() => new Promise((resolve) => { finish = resolve; }));
    const orbit = vi.fn();
    controller.beginDrag(0.5, 0.5, performance.now(), orbit);
    controller.pushDragOrbit(4, 0, performance.now());
    await vi.advanceTimersByTimeAsync(100);
    expect(orbit).toHaveBeenCalledWith(4, 0, undefined, false);
    finish(hit);
    await Promise.resolve();
    controller.pushDragOrbit(1, 2, performance.now());
    expect(orbit).toHaveBeenLastCalledWith(1, 2, undefined, false);
    controller.dispose();
  });

  it('handles pick rejection, invalid points and ended drag sessions', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const pick = vi.fn()
      .mockRejectedValueOnce(new Error('pick cancelled'))
      .mockResolvedValueOnce({ hit: true, worldPosition: [0, NaN, 0] })
      .mockResolvedValueOnce(hit);
    const orbit = vi.fn(), controller = new PivotSessionController(pick);
    for (let i = 0; i < 2; i++) {
      controller.beginDrag(0.2, 0.4, performance.now(), orbit);
      controller.pushDragOrbit(4, 1, performance.now());
      await vi.advanceTimersByTimeAsync(150);
      expect(orbit).toHaveBeenLastCalledWith(4, 1, undefined, false);
    }
    controller.beginDrag(0.2, 0.4, performance.now(), orbit);
    controller.pushDragOrbit(4, 1, performance.now());
    controller.endDrag();
    await vi.advanceTimersByTimeAsync(150);
    expect(orbit).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it('coalesces wheel picks, stays single-flight, and resets after movement or a pause', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const finishes: ((result: typeof hit) => void)[] = [];
    const pick = vi.fn((_u: number, _v: number) => new Promise<typeof hit>((resolve) => finishes.push(resolve)));
    const controller = new PivotSessionController(pick), zoom = vi.fn();
    const wheel = (x: number) => controller.wheel(-80, x / 100, 0.4, x, 40, performance.now(), zoom);
    wheel(20);
    wheel(30);
    wheel(40);
    expect(pick.mock.calls).toEqual([[0.2, 0.4]]);
    expect(zoom).toHaveBeenLastCalledWith(-80, undefined, { u: 0.4, v: 0.4 });
    finishes[0]!(hit);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(149);
    expect(pick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pick).toHaveBeenLastCalledWith(0.4, 0.4);
    finishes[1]!(hit);
    await Promise.resolve();
    wheel(42);
    expect(zoom).toHaveBeenLastCalledWith(-80, hit.worldPosition, { u: 0.42, v: 0.4 });
    controller.invalidateWheel();
    wheel(42);
    expect(zoom).toHaveBeenLastCalledWith(-80, undefined, { u: 0.42, v: 0.4 });
    await vi.advanceTimersByTimeAsync(210);
    wheel(42);
    expect(zoom).toHaveBeenCalledTimes(6);
    controller.dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(pick).toHaveBeenCalledTimes(3);
  });

  it('gives a drag started right after a wheel its picked pivot within 100 ms', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const finishes: ((result: typeof hit) => void)[] = [];
    const pick = vi.fn((_u: number, _v: number) => new Promise<typeof hit>((resolve) => finishes.push(resolve)));
    const controller = new PivotSessionController(pick), zoom = vi.fn(), orbit = vi.fn();
    controller.wheel(-80, 0.3, 0.3, 30, 30, performance.now(), zoom);
    expect(pick).toHaveBeenCalledTimes(1);
    finishes[0]!({ hit: true, worldPosition: [9, 9, 9] });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5);
    controller.beginDrag(0.6, 0.4, performance.now(), orbit);
    expect(pick).toHaveBeenCalledTimes(2);
    expect(pick).toHaveBeenLastCalledWith(0.6, 0.4);
    controller.pushDragOrbit(3, 2, performance.now());
    await vi.advanceTimersByTimeAsync(20);
    finishes[1]!(hit);
    await Promise.resolve();
    expect(orbit).toHaveBeenCalledWith(3, 2, hit.worldPosition, true);
    controller.endDrag();

    // A wheel pick still in flight keeps single-flight; the queued drag pick starts as soon as it settles,
    // even though the last pick started well under pickIntervalMs ago.
    await vi.advanceTimersByTimeAsync(150);
    controller.wheel(-80, 0.1, 0.1, 10, 10, performance.now(), zoom);
    expect(pick).toHaveBeenCalledTimes(3);
    controller.beginDrag(0.7, 0.2, performance.now(), orbit);
    controller.pushDragOrbit(1, 1, performance.now());
    expect(pick).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10);
    finishes[2]!(hit);
    await vi.advanceTimersByTimeAsync(0);
    expect(pick).toHaveBeenCalledTimes(4);
    expect(pick).toHaveBeenLastCalledWith(0.7, 0.2);
    finishes[3]!({ hit: true, worldPosition: [4, 5, 6] });
    await vi.advanceTimersByTimeAsync(0);
    expect(orbit).toHaveBeenLastCalledWith(1, 1, [4, 5, 6], true);
    controller.dispose();
  });
});

describe('keyboard flight clock', () => {
  it('clamps each step to 50 ms and restarts from the move start instead of time 0', () => {
    expect(maxMoveStepSeconds).toBe(0.05);
    const clock = new MoveClock();
    expect(clock.last).toBe(0);
    clock.start(10_000);
    expect(clock.last).toBe(10_000);
    expect(clock.advance(10_000)).toBe(0);
    expect(clock.advance(10_016)).toBeCloseTo(0.016, 12);
    expect(clock.last).toBe(10_016);
    expect(clock.advance(12_000)).toBe(0.05);
    expect(clock.last).toBe(12_000);
    expect(clock.advance(11_000)).toBe(0);
    expect(clock.last).toBe(12_000);
    const fresh = new MoveClock();
    expect(fresh.advance(5_000)).toBe(0.05);
    const restarted = new MoveClock();
    restarted.start(5_000);
    expect(restarted.advance(5_010)).toBeCloseTo(0.01, 12);
  });
});

it('validates navigation commands without mutating the snapshot', () => {
  const state = createViewerState(initialSettings({ scene: 'jitter' }));
  const good: ViewerCommand[] = [
    { type: 'pointerOrbit', dx: 1, dy: -2, pivot: [4, 5, 6], rebase: true },
    { type: 'pointerOrbit', dx: 0, dy: 0 },
    { type: 'pointerZoom', delta: -1, pivot: [1, 2, 3], screen: { u: 0, v: 1 } },
    { type: 'pointerZoom', delta: 1 },
    { type: 'cameraLook', dx: 1, dy: 2, viewportHeightCss: 240 },
    { type: 'setCameraMoveInput', forward: 0, right: 0, up: 0 },
    { type: 'setCameraMoveInput', forward: 1, right: -1, up: 0, speedMultiplier: 0.25 },
    { type: 'cameraFocusPoint', point: [4, 5, 6] },
    { type: 'cameraFocusPoint', point: [4, 5, 6], distance: 1, durationMs: 350, requestId: 'focus' },
    { type: 'setCameraMoveInput', forward: -1, right: 1, up: -1, speedMultiplier: 20 },
  ];
  for (const command of good) expect(reduceViewerCommand(state, command)).toEqual({ state, effects: ['camera'] });
  for (const [index, patch] of [
    [0, { pivot: [1, 2] }], [0, { rebase: 1 }], [0, { dx: Infinity }],
    [2, { screen: { u: 0.2, v: -1 } }], [2, { screen: { u: NaN, v: 0.2 } }], [2, { pivot: [1, NaN, 3] }],
    [4, { dy: NaN }], [4, { viewportHeightCss: Infinity }],
    [6, { up: NaN }], [6, { speedMultiplier: -1 }], [6, { speedMultiplier: Infinity }],
    [6, { forward: 1.5 }], [6, { right: -1.01 }], [6, { up: 2 }], [6, { forward: -Infinity }],
    [6, { speedMultiplier: 0 }], [6, { speedMultiplier: 20.01 }], [6, { speedMultiplier: 1e6 }],
    [8, { point: [1, 2, Infinity] }], [8, { distance: 0 }], [8, { durationMs: 5001 }], [8, { requestId: '?' }],
  ] as const) {
    const bad = { ...good[index], ...patch } as ViewerCommand;
    expect(reduceViewerCommand(state, bad).error?.code, JSON.stringify(bad)).toBe('invalid_argument');
  }
});
