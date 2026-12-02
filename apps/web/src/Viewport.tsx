import { useEffect, useRef, useState } from 'react';
import type { AddLayerSource, PickResult, ViewerController } from '@webviewer/core';
import { createViewer, GestureTracker, MoveKeyState, PivotSessionController } from '@webviewer/core';
import { recommendAsset } from './assetFormat';
import type { UrlOptions } from './urlParams';
import type { ToolMode } from './components/InspectPanel';
import { dispatchCommand } from './commands';

interface ViewportProps {
  options: UrlOptions;
  opfsSessionId?: string;
  onReady: (viewer: ViewerController) => void;
  onError: (message: string) => void;
  mode: ToolMode;
  onPick: (result: PickResult) => void;
  onPlySource?: (source: Extract<AddLayerSource, { type: 'file' | 'url' }>, name: string) => void;
}

// Input types that never take text entry; WASD/R shortcuts stay live while these are focused.
const NON_TEXT_INPUT_TYPES = new Set(['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'color', 'hidden']);

type GestureAction = { type: string; dx?: number; dy?: number; delta?: number; midX?: number; midY?: number; x?: number; y?: number; pointerType?: string };

export function Viewport({ options, opfsSessionId, onReady, onError, mode, onPick, onPlySource }: ViewportProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const modeRef = useRef(mode);
  const onPickRef = useRef(onPick);
  const onPlySourceRef = useRef(onPlySource);
  modeRef.current = mode;
  onPickRef.current = onPick;
  onPlySourceRef.current = onPlySource;
  const [unsupported, setUnsupported] = useState('');
  const [dragging, setDragging] = useState(false);
  const [showNavigationHelp, setShowNavigationHelp] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let active = true;
    let viewer: ViewerController | null = null;
    let resizeTimer = 0;
    let pickInFlight = false;
    const pendingNavigationPicks: Array<{ u: number; v: number; resolve: (result: PickResult) => void; reject: (error: unknown) => void }> = [];
    const pointers = new Set<number>();
    const moveKeys = new MoveKeyState();
    const gestureTracker = new GestureTracker();
    const navigationPick = (u: number, v: number): Promise<PickResult> => new Promise((resolve, reject) => {
      if (pickInFlight) {
        pendingNavigationPicks.push({ u, v, resolve, reject });
        return;
      }
      const run = (pickU: number, pickV: number, done: (result: PickResult) => void, fail: (error: unknown) => void) => {
        if (!viewer) { done({ hit: false } as PickResult); return; }
        pickInFlight = true;
        void viewer.pick(pickU, pickV).then(done, fail).finally(() => {
          pickInFlight = false;
          const next = pendingNavigationPicks.shift();
          if (next) run(next.u, next.v, next.resolve, next.reject);
        });
      };
      run(u, v, resolve, reject);
    });
    const pivot = new PivotSessionController(navigationPick, 100, 200);
    const notifyError = (message: string) => {
      if (active) { setUnsupported(message); onError(message); }
    };
    const now = () => performance.now();
    const screenPoint = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect();
      return { u: rect.width ? (clientX - rect.left) / rect.width : 0.5, v: rect.height ? (clientY - rect.top) / rect.height : 0.5 };
    };
    const dispatchMove = (state: { forward: number; right: number; up: number; speedMultiplier: number; active: boolean } | null) => {
      if (!state) return;
      if (state.active) pivot.invalidateWheel();
      if (viewer) viewer.dispatch({ type: 'setCameraMoveInput', forward: state.forward, right: state.right, up: state.up, speedMultiplier: state.speedMultiplier });
    };
    const clearMoveKeys = () => {
      moveKeys.clear();
      pivot.invalidateWheel();
      if (viewer) viewer.dispatch({ type: 'setCameraMoveInput', forward: 0, right: 0, up: 0, speedMultiplier: 1 });
    };
    const focusAt = (u: number, v: number) => {
      if (!viewer || modeRef.current !== 'navigate') return;
      clearMoveKeys();
      void navigationPick(u, v).then((result) => {
        if (result.hit && result.worldPosition && viewer) {
          dispatchCommand(viewer, { type: 'cameraFocusPoint', point: result.worldPosition, durationMs: 350 });
        }
      }).catch((error: unknown) => onError(`Pick failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    const emitOrbit = (dx: number, dy: number, pickedPivot?: [number, number, number], rebase?: boolean) => {
      if (!viewer) return;
      if (moveKeys.active) viewer.dispatch({ type: 'cameraLook', dx, dy, viewportHeightCss: canvas.clientHeight });
      else viewer.dispatch({ type: 'pointerOrbit', dx, dy, ...(pickedPivot ? { pivot: pickedPivot } : {}), ...(rebase ? { rebase: true } : {}) });
    };
    const emitZoom = (delta: number, pickedPivot?: [number, number, number], screen?: { u: number; v: number }) => {
      if (viewer) viewer.dispatch({ type: 'pointerZoom', delta, ...(pickedPivot ? { pivot: pickedPivot } : {}), ...(screen ? { screen } : {}) });
    };
    const handleGestureActions = (result: unknown) => {
      const actions = (Array.isArray(result) ? result : result ? [result] : []) as GestureAction[];
      for (const action of actions) {
        if (action.type === 'orbitStart' && action.x !== undefined && action.y !== undefined) {
          const position = screenPoint(action.x, action.y);
          pivot.beginDrag(position.u, position.v, now(), emitOrbit);
        } else if (action.type === 'orbit') {
          pivot.pushDragOrbit(action.dx ?? 0, action.dy ?? 0, now());
          pivot.invalidateWheel();
        } else if (action.type === 'pan') {
          if (viewer) viewer.dispatch({ type: 'pointerPan', dx: action.dx ?? 0, dy: action.dy ?? 0 });
          pivot.invalidateWheel();
        } else if (action.type === 'look') {
          viewer?.dispatch({ type: 'cameraLook', dx: action.dx ?? 0, dy: action.dy ?? 0, viewportHeightCss: canvas.clientHeight });
          pivot.invalidateWheel();
        } else if (action.type === 'pinch' || action.type === 'zoom') {
          const position = screenPoint(action.midX ?? 0, action.midY ?? 0);
          emitZoom(action.delta ?? 0, undefined, position);
          if (action.dx || action.dy) viewer?.dispatch({ type: 'pointerPan', dx: action.dx ?? 0, dy: action.dy ?? 0 });
          pivot.invalidateWheel();
        } else if (action.type === 'doubleTap' && action.x !== undefined && action.y !== undefined) {
          const position = screenPoint(action.x, action.y);
          focusAt(position.u, position.v);
        } else if (action.type === 'click' && modeRef.current !== 'navigate' && viewer && action.x !== undefined && action.y !== undefined) {
          const position = screenPoint(action.x, action.y);
          void viewer.pick(position.u, position.v).then((result) => onPickRef.current(result)).catch((error: unknown) => onError(`Pick failed: ${error instanceof Error ? error.message : String(error)}`));
        } else if (action.type === 'sessionEnd') {
          pivot.endDrag();
        }
      }
    };

    void createViewer({
      canvas,
      opfsSessionId,
      hostMode: options.host,
      limitsMode: options.limits,
      powerPreference: options.power,
      initialScene: options.scene,
      initialPointCount: options.points,
      initialBoxCount: options.boxes,
      initialScale: options.scale,
      continuous: options.continuous,
      initialSplatCount: options.splatCount,
      initialSplatSortBackend: options.sort,
      initialSplatSortKeyBits: options.sortBits,
      initialSplatShDegree: options.sh,
      initialSplatSortThrottleHz: options.sortThrottle,
    }).then((controller) => {
      if (!active) { controller.dispose(); return; }
      viewer = controller;
      const bounds = canvas.getBoundingClientRect();
      const initialDpr = window.devicePixelRatio || 1;
      dispatchCommand(controller, { type: 'resize', width: Math.max(1, Math.round(bounds.width * initialDpr)), height: Math.max(1, Math.round(bounds.height * initialDpr)), dpr: initialDpr });
      if (!controller.capabilities.supported) {
        notifyError(controller.capabilities.reason ?? 'WebGPU is unavailable. Open this page in a WebGPU-compatible browser.');
      } else {
        dispatchCommand(controller, { type: 'setSettings', patch: { scene: options.scene, pointSizePx: options.pointSize, useRtc: options.rtc, continuous: options.continuous, splatCount: options.splatCount, splatSortBackend: options.sort, splatSortKeyBits: options.sortBits, splatShDegree: options.sh, splatSortThrottleHz: options.sortThrottle, edlEnabled: options.edlEnabled, edlStrength: options.edlStrength, edlRadiusPx: options.edlRadiusPx, vramBudgetMb: options.vramBudgetMb, pointBudget: options.pointBudget, pointSsePx: options.pointSsePx, tileSsePx: options.tileSsePx } });
        setUnsupported('');
        onReady(controller);
      }
    }).catch((error: unknown) => {
      notifyError(`Could not initialize the viewer: ${error instanceof Error ? error.message : String(error)}`);
    });

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || !viewer) return;
      const physical = entry.devicePixelContentBoxSize?.[0];
      const dpr = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(physical?.inlineSize ?? entry.contentRect.width * dpr));
      const height = Math.max(1, Math.round(physical?.blockSize ?? entry.contentRect.height * dpr));
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => { if (viewer) dispatchCommand(viewer, { type: 'resize', width, height, dpr }); }, 80);
    });
    try { observer.observe(canvas, { box: 'device-pixel-content-box' }); }
    catch { observer.observe(canvas); }

    const onPointerDown = (event: PointerEvent) => {
      if (!viewer || ![0, 1, 2].includes(event.button)) return;
      if (event.button === 1) event.preventDefault();
      pointers.add(event.pointerId);
      const moveActive = moveKeys.active;
      const actions = gestureTracker.pointerDown(event.pointerId, event.clientX, event.clientY, event.pointerType, event.button, event.shiftKey, moveActive, now());
      handleGestureActions(actions);
      canvas.setPointerCapture(event.pointerId);
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!pointers.has(event.pointerId) || !viewer) return;
      handleGestureActions(gestureTracker.pointerMove(event.pointerId, event.clientX, event.clientY, moveKeys.active));
    };
    const onPointerUp = (event: PointerEvent) => {
      if (!pointers.has(event.pointerId)) return;
      handleGestureActions(gestureTracker.pointerUp(event.pointerId, event.clientX, event.clientY, now()));
      pointers.delete(event.pointerId);
      if (pointers.size === 0) pivot.endDrag();
    };
    const onPointerCancel = (event: PointerEvent) => {
      pointers.delete(event.pointerId);
      handleGestureActions(gestureTracker.pointerCancel(event.pointerId));
      if (pointers.size === 0) pivot.endDrag();
    };
    const onLostPointerCapture = (event: PointerEvent) => {
      // lostpointercapture also fires after every normal pointerup/pointercancel; only an
      // abnormal capture loss (pointer still tracked) should stop flight and cancel the gesture.
      if (!pointers.has(event.pointerId)) return;
      pointers.delete(event.pointerId);
      clearMoveKeys();
      handleGestureActions(gestureTracker.pointerCancel(event.pointerId));
      if (pointers.size === 0) pivot.endDrag();
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const multiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? canvas.clientHeight : 1;
      const position = screenPoint(event.clientX, event.clientY);
      pivot.wheel(event.deltaY * multiplier, position.u, position.v, event.clientX, event.clientY, now(), emitZoom);
    };
    const onDoubleClick = (event: MouseEvent) => {
      if (modeRef.current === 'navigate') {
        const position = screenPoint(event.clientX, event.clientY);
        focusAt(position.u, position.v);
      }
    };
    const preventMiddleDefault = (event: MouseEvent) => { if (event.button === 1) event.preventDefault(); };
    const onContext = (event: MouseEvent) => event.preventDefault();
    const isSupportedFile = (file: File) => recommendAsset(file.name) !== null;
    const onDragOver = (event: DragEvent) => {
      if (!Array.from(event.dataTransfer?.items ?? []).some((item) => item.kind === 'file')) return;
      event.preventDefault(); setDragging(true);
    };
    const onDragLeave = (event: DragEvent) => {
      if (event.relatedTarget instanceof Node && canvas.contains(event.relatedTarget)) return;
      setDragging(false);
    };
    const onDrop = (event: DragEvent) => {
      event.preventDefault(); setDragging(false);
      const file = Array.from(event.dataTransfer?.files ?? []).find(isSupportedFile);
      if (!viewer || !file) return;
      const recommendation = recommendAsset(file.name);
      if (!recommendation) return;
      if (recommendation.kind === 'splats' && recommendation.formatHint === 'ply' && onPlySourceRef.current) {
        onPlySourceRef.current({ type: 'file', name: file.name, file, formatHint: 'ply' }, file.name);
        return;
      }
      dispatchCommand(viewer, { type: 'addLayer', kind: recommendation.kind, name: file.name, source: { type: 'file', name: file.name, file, formatHint: recommendation.formatHint }, focus: true });
    };
    const isInputFocused = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
      if (target instanceof HTMLInputElement) return !NON_TEXT_INPUT_TYPES.has(target.type.toLowerCase());
      return false;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === 'ControlLeft' || event.code === 'ControlRight' || event.code === 'MetaLeft' || event.code === 'MetaRight') {
        clearMoveKeys();
        return;
      }
      const result = moveKeys.keyDown(event.code, { repeat: event.repeat, inputFocused: isInputFocused(event.target), ctrlOrMeta: event.ctrlKey || event.metaKey });
      dispatchMove(result);
      if ((event.code === 'AltLeft' || event.code === 'AltRight') && moveKeys.active) event.preventDefault();
      if (event.code === 'KeyR' && !event.repeat && !isInputFocused(event.target) && !event.ctrlKey && !event.metaKey && viewer) {
        clearMoveKeys();
        dispatchCommand(viewer, { type: 'cameraReset' });
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      const hadMovement = moveKeys.active;
      const result = moveKeys.keyUp(event.code);
      dispatchMove(result);
      if ((event.code === 'AltLeft' || event.code === 'AltRight') && hadMovement) event.preventDefault();
    };
    const onVisibilityChange = () => { if (document.visibilityState === 'hidden') clearMoveKeys(); };
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerCancel);
    canvas.addEventListener('lostpointercapture', onLostPointerCapture);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDoubleClick);
    canvas.addEventListener('mousedown', preventMiddleDefault);
    canvas.addEventListener('auxclick', preventMiddleDefault);
    canvas.addEventListener('contextmenu', onContext);
    canvas.addEventListener('dragover', onDragOver);
    canvas.addEventListener('dragleave', onDragLeave);
    canvas.addEventListener('drop', onDrop);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', clearMoveKeys);
    window.addEventListener('pagehide', clearMoveKeys);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      observer.disconnect();
      window.clearTimeout(resizeTimer);
      clearMoveKeys();
      gestureTracker.reset();
      pivot.dispose();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerCancel);
      canvas.removeEventListener('lostpointercapture', onLostPointerCapture);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('dblclick', onDoubleClick);
      canvas.removeEventListener('mousedown', preventMiddleDefault);
      canvas.removeEventListener('auxclick', preventMiddleDefault);
      canvas.removeEventListener('contextmenu', onContext);
      canvas.removeEventListener('dragover', onDragOver);
      canvas.removeEventListener('dragleave', onDragLeave);
      canvas.removeEventListener('drop', onDrop);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', clearMoveKeys);
      window.removeEventListener('pagehide', clearMoveKeys);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      viewer?.dispose();
    };
  }, [options, opfsSessionId, onReady, onError]);

  return <>
    <canvas ref={canvasRef} className="viewport-canvas" aria-label="WebGPU 3D viewer" />
    <div className={`navigation-help${showNavigationHelp ? ' expanded' : ''}`}>
      <button type="button" aria-expanded={showNavigationHelp} onClick={() => setShowNavigationHelp((visible) => !visible)}>{showNavigationHelp ? 'Hide controls' : '? Controls'}</button>
      {showNavigationHelp && <div className="navigation-help-content">
        <div>Left drag: Pivot orbit</div>
        <div>Right/Middle/Shift+Left drag: Pan</div>
        <div>Wheel / Pinch: Cursor zoom</div>
        <div>Double-click/tap: Focus point</div>
        <div>WASD + Q/E: Fly move (Shift 3x, Alt 0.25x)</div>
        <div>Drag while moving: Look</div>
        <div>R: Reset</div>
      </div>}
    </div>
    {dragging && <div className="drop-hint">Drop a .ply, .spz, .sog, .glb, .copc.laz, .las, or .laz file to load it</div>}
    {unsupported && <div className="notice unsupported"><strong>WebGPU unavailable</strong><span>{unsupported}</span><span>Check COOP / COEP headers and use a browser with WebGPU support.</span></div>}
  </>;
}
