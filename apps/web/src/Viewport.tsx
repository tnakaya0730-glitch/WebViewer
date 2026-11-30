import { useEffect, useRef, useState } from 'react';
import type { PickResult, ViewerController } from '@webviewer/core';
import { createViewer } from '@webviewer/core';
import { recommendAsset } from './assetFormat';
import type { UrlOptions } from './urlParams';
import type { ToolMode } from './components/InspectPanel';
import { dispatchCommand } from './commands';

interface ViewportProps {
  options: UrlOptions;
  onReady: (viewer: ViewerController) => void;
  onError: (message: string) => void;
  mode: ToolMode;
  onPick: (result: PickResult) => void;
}

export function Viewport({ options, onReady, onError, mode, onPick }: ViewportProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const modeRef = useRef(mode);
  const onPickRef = useRef(onPick);
  modeRef.current = mode;
  onPickRef.current = onPick;
  const [unsupported, setUnsupported] = useState('');
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let active = true;
    let viewer: ViewerController | null = null;
    let resizeTimer = 0;
    let pointer: { id: number; x: number; y: number; startX: number; startY: number; pan: boolean; moved: boolean } | null = null;
    const notifyError = (message: string) => {
      if (active) { setUnsupported(message); onError(message); }
    };

    void createViewer({
      canvas,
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
      if (!viewer || (event.button !== 0 && event.button !== 2)) return;
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY, pan: event.button === 2 || event.shiftKey, moved: false };
      canvas.setPointerCapture(event.pointerId);
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!pointer || !viewer || pointer.id !== event.pointerId) return;
      const dx = event.clientX - pointer.x;
      const dy = event.clientY - pointer.y;
      if (!pointer.moved && Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) <= 4) return;
      pointer.moved = true;
      pointer.x = event.clientX; pointer.y = event.clientY;
      viewer.dispatch(pointer.pan ? { type: 'pointerPan', dx, dy } : { type: 'pointerOrbit', dx, dy });
    };
    const onPointerUp = (event: PointerEvent) => {
      if (pointer?.id !== event.pointerId) return;
      const wasClick = !pointer.moved;
      pointer = null;
      if (!wasClick || event.button !== 0 || modeRef.current === 'navigate' || !viewer) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const u = (event.clientX - rect.left) / rect.width;
      const v = (event.clientY - rect.top) / rect.height;
      void viewer.pick(u, v).then(result => onPickRef.current(result)).catch(error => onError(`Pick failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    const onPointerCancel = (event: PointerEvent) => { if (pointer?.id === event.pointerId) pointer = null; };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const multiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? canvas.clientHeight : 1;
      viewer?.dispatch({ type: 'pointerZoom', delta: event.deltaY * multiplier });
    };
    const onDoubleClick = () => { if (modeRef.current === 'navigate' && viewer) dispatchCommand(viewer, { type: 'cameraReset' }); };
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
      dispatchCommand(viewer, { type: 'addLayer', kind: recommendation.kind, name: file.name, source: { type: 'file', name: file.name, file, formatHint: recommendation.formatHint }, focus: true });
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === 'r' && !/input|textarea|select/i.test((event.target as HTMLElement | null)?.tagName ?? '') && viewer) dispatchCommand(viewer, { type: 'cameraReset' });
    };
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerCancel);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDoubleClick);
    canvas.addEventListener('contextmenu', onContext);
    canvas.addEventListener('dragover', onDragOver);
    canvas.addEventListener('dragleave', onDragLeave);
    canvas.addEventListener('drop', onDrop);
    window.addEventListener('keydown', onKey);
    return () => {
      active = false;
      observer.disconnect();
      window.clearTimeout(resizeTimer);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerCancel);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('dblclick', onDoubleClick);
      canvas.removeEventListener('contextmenu', onContext);
      canvas.removeEventListener('dragover', onDragOver);
      canvas.removeEventListener('dragleave', onDragLeave);
      canvas.removeEventListener('drop', onDrop);
      window.removeEventListener('keydown', onKey);
      viewer?.dispose();
    };
  }, [options, onReady, onError]);

  return <>
    <canvas ref={canvasRef} className="viewport-canvas" aria-label="WebGPU 3D viewer" />
    {dragging && <div className="drop-hint">Drop a .ply, .spz, .sog, .glb, .copc.laz, .las, or .laz file to load it</div>}
    {unsupported && <div className="notice unsupported"><strong>WebGPU unavailable</strong><span>{unsupported}</span><span>Check COOP / COEP headers and use a browser with WebGPU support.</span></div>}
  </>;
}
