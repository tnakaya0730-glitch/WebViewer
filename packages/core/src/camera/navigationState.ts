import type { PickResult } from '../api/types';
import type { Vec3 } from '../scene/layerTransform';

export const cameraMoveSpeed = (distance: number): number => Math.min(5000, Math.max(0.02, distance * 0.6));

export interface CameraMoveState {
  forward: number;
  right: number;
  up: number;
  speedMultiplier: number;
  active: boolean;
}

const movementKeys = ['KeyW', 'KeyS', 'KeyD', 'KeyA', 'KeyE', 'KeyQ'];
const modifiers = ['ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight'];
const shortcuts = ['MetaLeft', 'MetaRight', 'ControlLeft', 'ControlRight'];

export class MoveKeyState {
  private readonly keys = new Set<string>();

  get active(): boolean { return movementKeys.some((code) => this.keys.has(code)); }

  keyDown(code: string, options: { repeat?: boolean; inputFocused?: boolean; ctrlOrMeta?: boolean } = {}): CameraMoveState | null {
    if (shortcuts.includes(code)) return this.clear();
    if (options.repeat || options.inputFocused || options.ctrlOrMeta || this.keys.has(code) ||
        (!movementKeys.includes(code) && !modifiers.includes(code))) return null;
    const before = this.snapshot();
    this.keys.add(code);
    return this.changed(before);
  }

  keyUp(code: string): CameraMoveState | null {
    if (!this.keys.has(code)) return null;
    const before = this.snapshot();
    this.keys.delete(code);
    return this.changed(before);
  }

  clear(): CameraMoveState | null {
    const before = this.snapshot();
    this.keys.clear();
    return this.changed(before);
  }

  private snapshot(): CameraMoveState {
    const forward = Number(this.keys.has('KeyW')) - Number(this.keys.has('KeyS'));
    const right = Number(this.keys.has('KeyD')) - Number(this.keys.has('KeyA'));
    const up = Number(this.keys.has('KeyE')) - Number(this.keys.has('KeyQ'));
    const active = Boolean(forward || right || up);
    const slow = this.keys.has('AltLeft') || this.keys.has('AltRight');
    const fast = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
    return { forward, right, up, active, speedMultiplier: active ? slow ? 0.25 : fast ? 3 : 1 : 1 };
  }

  private changed(before: CameraMoveState): CameraMoveState | null {
    const after = this.snapshot();
    return before.forward !== after.forward || before.right !== after.right || before.up !== after.up ||
      before.speedMultiplier !== after.speedMultiplier ? after : null;
  }
}

/** Max simulated seconds per WASD move step, so a stalled frame never teleports the camera. */
export const maxMoveStepSeconds = 0.05;

/** Frame clock for keyboard flight: dt is clamped to [0, maxMoveStepSeconds] and restarts on each move start. */
export class MoveClock {
  private lastMoveAt = 0;

  get last(): number { return this.lastMoveAt; }

  /** Call when movement goes from inactive to active so idle time before the press is not integrated. */
  start(now: number): void { this.lastMoveAt = now; }

  /** Returns the clamped step in seconds; 0 means no step (and the clock is not advanced). */
  advance(now: number): number {
    const dt = Math.min(maxMoveStepSeconds, Math.max(0, (now - this.lastMoveAt) / 1000));
    if (dt > 0) this.lastMoveAt = now;
    return dt;
  }
}

export type GestureAction =
  | { type: 'orbitStart' | 'doubleTap'; x: number; y: number }
  | { type: 'click'; x: number; y: number; pointerType: string }
  | { type: 'orbit' | 'pan' | 'look'; dx: number; dy: number }
  | { type: 'pinch'; delta: number; dx: number; dy: number; midX: number; midY: number }
  | { type: 'sessionEnd' };
type DragMode = 'orbit' | 'pan' | 'look';

interface Pointer {
  x: number;
  y: number;
  startX: number;
  startY: number;
  pointerType: string;
  button: number;
  shift: boolean;
  mode: DragMode;
  dragging: boolean;
  mayTap: boolean;
}

const dragThreshold = 4;

function dragMode(pointerType: string, button: number, shift: boolean, moving: boolean): DragMode {
  if (pointerType === 'touch') return 'orbit';
  if (moving && (button === 0 || button === 2)) return 'look';
  return button === 0 && !shift ? 'orbit' : 'pan';
}

export class GestureTracker {
  private readonly pointers = new Map<number, Pointer>();
  private lastTap: { x: number; y: number; time: number } | undefined;

  pointerDown(id: number, x: number, y: number, pointerType: string, button: number,
    shift: boolean, moving: boolean, _now: number): GestureAction[] {
    if (this.pointers.has(id) || this.pointers.size >= 2 || ![0, 1, 2].includes(button)) return [];
    const first = this.pointers.values().next().value;
    if (first && (first.pointerType !== 'touch' || pointerType !== 'touch')) return [];
    const mode = dragMode(pointerType, button, shift, moving);
    this.pointers.set(id, { x, y, startX: x, startY: y, pointerType, button, shift, mode, dragging: false, mayTap: !first });
    if (first) {
      first.mayTap = false;
      this.lastTap = undefined;
      return [{ type: 'sessionEnd' }];
    }
    return mode === 'orbit' ? [{ type: 'orbitStart', x, y }] : [];
  }

  pointerMove(id: number, x: number, y: number, moving: boolean): GestureAction[] {
    const pointer = this.pointers.get(id);
    if (!pointer) return [];
    const lastX = pointer.x, lastY = pointer.y;
    pointer.x = x;
    pointer.y = y;
    if (this.pointers.size === 2) {
      const other = [...this.pointers.values()].find((entry) => entry !== pointer)!;
      const dx = x - lastX, dy = y - lastY;
      const previous = Math.hypot(lastX - other.x, lastY - other.y);
      const distance = Math.hypot(x - other.x, y - other.y);
      if (!dx && !dy) return [];
      const delta = previous > 0 && distance > 0 ? -1000 * Math.log(distance / previous) : 0;
      return [{ type: 'pinch', delta, dx: dx / 2, dy: dy / 2, midX: (x + other.x) / 2, midY: (y + other.y) / 2 }];
    }
    const dx = x - (pointer.dragging ? lastX : pointer.startX);
    const dy = y - (pointer.dragging ? lastY : pointer.startY);
    if ((!dx && !dy) || (!pointer.dragging && Math.hypot(dx, dy) < dragThreshold)) return [];
    const mode = dragMode(pointer.pointerType, pointer.button, pointer.shift, moving);
    const actions: GestureAction[] = [];
    if (mode !== pointer.mode) {
      if (pointer.mode === 'orbit') actions.push({ type: 'sessionEnd' });
      if (mode === 'orbit') actions.push({ type: 'orbitStart', x: lastX, y: lastY });
      pointer.mode = mode;
    }
    pointer.dragging = true;
    actions.push({ type: mode, dx, dy });
    return actions;
  }

  pointerUp(id: number, x: number, y: number, now: number): GestureAction[] {
    const pointer = this.pointers.get(id);
    if (!pointer) return [];
    const actions = this.endPointer(id);
    if (!pointer.mayTap || pointer.dragging || pointer.button !== 0 || Math.hypot(x - pointer.startX, y - pointer.startY) >= dragThreshold) {
      this.lastTap = undefined;
      return actions;
    }
    if (pointer.pointerType !== 'touch') {
      actions.push({ type: 'click', x, y, pointerType: pointer.pointerType });
    } else {
      // A single tap is a click (pick/pin/measure); a close second tap is a doubleTap (focus) instead.
      const prior = this.lastTap;
      if (prior && now >= prior.time && now - prior.time < 300 && Math.hypot(x - prior.x, y - prior.y) < 16) {
        actions.push({ type: 'doubleTap', x, y });
        this.lastTap = undefined;
      } else {
        actions.push({ type: 'click', x, y, pointerType: pointer.pointerType });
        this.lastTap = { x, y, time: now };
      }
    }
    return actions;
  }

  pointerCancel(id: number): GestureAction[] {
    if (!this.pointers.has(id)) return [];
    this.lastTap = undefined;
    return this.endPointer(id);
  }

  reset(): void {
    this.pointers.clear();
    this.lastTap = undefined;
  }

  private endPointer(id: number): GestureAction[] {
    this.pointers.delete(id);
    const remaining = this.pointers.values().next().value;
    if (!remaining) return [{ type: 'sessionEnd' }];
    remaining.dragging = false;
    remaining.startX = remaining.x;
    remaining.startY = remaining.y;
    return [{ type: 'orbitStart', x: remaining.x, y: remaining.y }];
  }
}

type NavigationPick = (u: number, v: number) => Promise<Pick<PickResult, 'hit' | 'worldPosition'>>;
type Orbit = (dx: number, dy: number, pivot?: Vec3, rebase?: boolean) => void;
type Zoom = (delta: number, pivot?: Vec3, screen?: { u: number; v: number }) => void;

interface DragSession {
  deadline: number;
  orbit: Orbit;
  dx: number;
  dy: number;
  locked: boolean;
  pivot?: Vec3;
  rebase: boolean;
}
interface WheelSession {
  x: number;
  y: number;
  time: number;
  pivot?: Vec3;
}
interface PickJob {
  u: number;
  v: number;
  /** Drag-start picks bypass pickIntervalMs (still single-flight) so a drag right after a wheel gets its pivot. */
  urgent: boolean;
  valid(): boolean;
  finish(pivot?: Vec3): void;
}

const pickIntervalMs = 150;
const screenCoordinate = (value: number) => Math.max(0, Math.min(1, value));

export class PivotSessionController {
  private drag: DragSession | undefined;
  private scroll: WheelSession | undefined;
  private pending: PickJob | undefined;
  private dragTimer?: ReturnType<typeof setTimeout>;
  private pickTimer?: ReturnType<typeof setTimeout>;
  private lastPickAt = -Infinity;
  private inFlight = false;
  private disposed = false;

  constructor(private readonly pick: NavigationPick, private readonly dragWaitMs = 100,
    private readonly wheelGapMs = 200) {}

  beginDrag(u: number, v: number, now: number, orbit: Orbit): void {
    if (this.disposed) return;
    this.endDrag();
    this.invalidateWheel();
    const drag: DragSession = { deadline: now + this.dragWaitMs, orbit, dx: 0, dy: 0, locked: false, rebase: false };
    this.drag = drag;
    this.dragTimer = setTimeout(() => this.lockDrag(drag), this.dragWaitMs);
    this.enqueue(u, v, () => this.drag === drag && !drag.locked && performance.now() < drag.deadline,
      (pivot) => this.lockDrag(drag, pivot), true);
  }

  pushDragOrbit(dx: number, dy: number, now: number): void {
    const drag = this.drag;
    if (!drag || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    drag.dx += dx;
    drag.dy += dy;
    if (!drag.locked && now >= drag.deadline) this.lockDrag(drag);
    else if (drag.locked) this.emitDrag(drag);
  }

  endDrag(): void {
    this.drag = undefined;
    clearTimeout(this.dragTimer);
    this.dragTimer = undefined;
  }

  wheel(delta: number, u: number, v: number, x: number, y: number, now: number, zoom: Zoom): void {
    if (this.disposed || !Number.isFinite(delta) || delta === 0) return;
    let scroll = this.scroll;
    const screen = { u: screenCoordinate(u), v: screenCoordinate(v) };
    if (!scroll || now - scroll.time >= this.wheelGapMs || Math.hypot(x - scroll.x, y - scroll.y) > 4) {
      const started: WheelSession = { x, y, time: now };
      this.scroll = scroll = started;
      this.enqueue(screen.u, screen.v,
        () => this.scroll === started && performance.now() - started.time < this.wheelGapMs,
        (pivot) => { started.pivot = pivot; }, false);
    } else scroll.time = now;
    zoom(delta, scroll.pivot, screen);
  }

  invalidateWheel(): void { this.scroll = undefined; }

  dispose(): void {
    this.disposed = true;
    this.endDrag();
    this.invalidateWheel();
    clearTimeout(this.pickTimer);
    this.pickTimer = undefined;
    this.pending = undefined;
  }

  private lockDrag(drag: DragSession, pivot?: Vec3): void {
    if (this.drag !== drag || drag.locked) return;
    clearTimeout(this.dragTimer);
    this.dragTimer = undefined;
    drag.locked = true;
    drag.pivot = pivot;
    drag.rebase = pivot !== undefined;
    this.emitDrag(drag);
  }

  private emitDrag(drag: DragSession): void {
    if (drag.dx === 0 && drag.dy === 0) return;
    const { dx, dy, pivot, rebase } = drag;
    drag.dx = drag.dy = 0;
    drag.rebase = false;
    drag.orbit(dx, dy, pivot, rebase);
  }

  private enqueue(u: number, v: number, valid: PickJob['valid'], finish: PickJob['finish'], urgent: boolean): void {
    this.pending = { u: screenCoordinate(u), v: screenCoordinate(v), urgent, valid, finish };
    this.pump();
  }

  private pump(): void {
    if (this.disposed || this.inFlight) return;
    const job = this.pending;
    if (!job) return;
    if (!job.valid()) {
      this.pending = undefined;
      return;
    }
    const now = performance.now();
    const wait = job.urgent ? 0 : this.lastPickAt + pickIntervalMs - now;
    if (wait > 0) {
      this.pickTimer ??= setTimeout(() => {
        this.pickTimer = undefined;
        this.pump();
      }, wait);
      return;
    }
    clearTimeout(this.pickTimer);
    this.pickTimer = undefined;
    this.pending = undefined;
    this.inFlight = true;
    this.lastPickAt = now;
    void this.resolve(job);
  }

  private async resolve(job: PickJob): Promise<void> {
    let pivot: Vec3 | undefined;
    try {
      const result = await this.pick(job.u, job.v);
      if (result.hit && result.worldPosition?.length === 3 && result.worldPosition.every(Number.isFinite)) {
        pivot = [...result.worldPosition];
      }
    } catch {
      // A rejected pick follows the same fallback path as a miss.
    }
    try {
      if (!this.disposed && job.valid()) job.finish(pivot);
    } finally {
      this.inFlight = false;
      this.pump();
    }
  }
}
