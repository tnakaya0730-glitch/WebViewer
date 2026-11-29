import { useEffect, useRef, useState } from 'react';
import type { ViewerController } from '@webviewer/core';
import { createViewer } from '@webviewer/core';
import type { UrlOptions } from './urlParams';

interface ViewportProps {
  options: UrlOptions;
  onReady: (viewer: ViewerController) => void;
  onError: (message: string) => void;
}

export function Viewport({ options, onReady, onError }: ViewportProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [unsupported, setUnsupported] = useState('');
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let active = true;
    let viewer: ViewerController | null = null;
    let resizeTimer = 0;
    let pointer: { id: number; x: number; y: number; pan: boolean } | null = null;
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
      controller.dispatch({ type: 'resize', width: Math.max(1, Math.round(bounds.width * initialDpr)), height: Math.max(1, Math.round(bounds.height * initialDpr)), dpr: initialDpr });
      if (!controller.capabilities.supported) {
        notifyError(controller.capabilities.reason ?? 'WebGPU is unavailable. Open this page in a WebGPU-compatible browser.');
      } else {
        controller.dispatch({ type: 'setSettings', patch: { scene: options.scene, pointSizePx: options.pointSize, useRtc: options.rtc, continuous: options.continuous, splatCount: options.splatCount, splatSortBackend: options.sort, splatSortKeyBits: options.sortBits, splatShDegree: options.sh, splatSortThrottleHz: options.sortThrottle, edlEnabled: options.edlEnabled, edlStrength: options.edlStrength, edlRadiusPx: options.edlRadiusPx, vramBudgetMb: options.vramBudgetMb, pointBudget: options.pointBudget, pointSsePx: options.pointSsePx, tileSsePx: options.tileSsePx } });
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
      resizeTimer = window.setTimeout(() => viewer?.dispatch({ type: 'resize', width, height, dpr }), 80);
    });
    try { observer.observe(canvas, { box: 'device-pixel-content-box' }); }
    catch { observer.observe(canvas); }

    const onPointerDown = (event: PointerEvent) => {
      if (!viewer || (event.button !== 0 && event.button !== 2)) return;
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, pan: event.button === 2 || event.shiftKey };
      canvas.setPointerCapture(event.pointerId);
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!pointer || !viewer || pointer.id !== event.pointerId) return;
      const dx = event.clientX - pointer.x;
      const dy = event.clientY - pointer.y;
      pointer.x = event.clientX; pointer.y = event.clientY;
      viewer.dispatch(pointer.pan ? { type: 'pointerPan', dx, dy } : { type: 'pointerOrbit', dx, dy });
    };
    const onPointerEnd = (event: PointerEvent) => { if (pointer?.id === event.pointerId) pointer = null; };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const multiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? canvas.clientHeight : 1;
      viewer?.dispatch({ type: 'pointerZoom', delta: event.deltaY * multiplier });
    };
    const onDoubleClick = () => viewer?.dispatch({ type: 'cameraReset' });
    const onContext = (event: MouseEvent) => event.preventDefault();
    const isSupportedFile = (file: File) => /\.(ply|spz|glb)$/i.test(file.name);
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
      if (/\.glb$/i.test(file.name)) {
        viewer.dispatch({ type: 'setSettings', patch: { scene: 'city_hlod' } });
        viewer.dispatch({ type: 'loadGlbFile', name: file.name, file });
      } else {
        viewer.dispatch({ type: 'setSettings', patch: { scene: 'splats' } });
        viewer.dispatch({ type: 'loadSplatFile', name: file.name, file });
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === 'r' && !/input|textarea|select/i.test((event.target as HTMLElement | null)?.tagName ?? '')) viewer?.dispatch({ type: 'cameraReset' });
    };
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerEnd);
    canvas.addEventListener('pointercancel', onPointerEnd);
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
      canvas.removeEventListener('pointerup', onPointerEnd);
      canvas.removeEventListener('pointercancel', onPointerEnd);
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
    {dragging && <div className="drop-hint">Drop a .ply or .spz file to load 3DGS, or a .glb file to load City HLOD</div>}
    {unsupported && <div className="notice unsupported"><strong>WebGPU unavailable</strong><span>{unsupported}</span><span>Check COOP / COEP headers and use a browser with WebGPU support.</span></div>}
  </>;
}
