import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AssetLoadEvent, BenchmarkConfig, CapabilityReport, CameraAnimationEndEvent, CommandResultEvent, PickResult, ViewerController, ViewerSnapshot } from '@webviewer/core';
import { ControlPanel } from './components/ControlPanel';
import { TelemetryHud } from './components/TelemetryHud';
import { useBenchmarkProbe, type WebBenchmarkResult } from './hooks/useBenchmarkProbe';
import { Viewport } from './Viewport';
import { parseUrlOptions } from './urlParams';
import { OverlayLabels } from './components/OverlayLabels';
import type { ToolMode } from './components/InspectPanel';
import { dispatchCommand } from './commands';

export function App() {
  const options = useMemo(() => parseUrlOptions(window.location.search), []);
  const [viewer, setViewer] = useState<ViewerController | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilityReport | null>(null);
  const [failure, setFailure] = useState('');
  const [fatalReason, setFatalReason] = useState('');
  const [benchmarkResult, setBenchmarkResult] = useState<WebBenchmarkResult | null>(null);
  const [assetEvent, setAssetEvent] = useState<AssetLoadEvent | null>(null);
  const [loadedAssetName, setLoadedAssetName] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<ViewerSnapshot | null>(null);
  const [mode, setMode] = useState<ToolMode>('navigate');
  const [pickResult, setPickResult] = useState<PickResult | null>(null);
  const [commandNotice, setCommandNotice] = useState('');
  const measureStart = useRef<PickResult | null>(null);
  const autoStarted = useRef(false);
  const onComplete = useCallback((result: WebBenchmarkResult) => setBenchmarkResult(result), []);
  const clearAsset = useCallback(() => { setLoadedAssetName(null); setAssetEvent(null); }, []);
  const probe = useBenchmarkProbe(viewer, capabilities?.crossOriginIsolated ?? false, onComplete);

  const onReady = useCallback((controller: ViewerController) => {
    setViewer(controller);
    setCapabilities({ ...controller.capabilities });
  }, []);
  const onError = useCallback((message: string) => setFailure(message), []);

  useEffect(() => viewer?.onCapabilities((updated) => setCapabilities({ ...updated })), [viewer]);
  useEffect(() => viewer?.onAssetLoad((event) => {
    setAssetEvent(event);
    if (event.ok && event.legacy === true) setLoadedAssetName(event.name);
    window.setTimeout(() => setAssetEvent((current) => current === event ? null : current), 10_000);
  }), [viewer]);
  useEffect(() => viewer?.onFatal((reason) => setFatalReason(reason)), [viewer]);
  useEffect(() => {
    if (!viewer) return;
    setSnapshot(viewer.getSnapshot());
    return viewer.onSnapshotChange(next => setSnapshot(current => current &&
      current.layers === next.layers && current.annotations === next.annotations &&
      current.measurements === next.measurements && current.bookmarks === next.bookmarks ? current : next));
  }, [viewer]);
  useEffect(() => {
    if (!viewer) return;
    const notify = (message: string) => {
      setCommandNotice(message);
      window.setTimeout(() => setCommandNotice(''), 6000);
    };
    const offCommand = viewer.onCommandResult((event: CommandResultEvent) => {
      if (!event.ok) notify(event.message ?? `${event.code ?? 'command'} failed`);
    });
    const offAnimation = viewer.onCameraAnimationEnd((event: CameraAnimationEndEvent) => {
      if (event.reason === 'rejected') notify('Camera animation rejected');
    });
    return () => { offCommand(); offAnimation(); };
  }, [viewer]);
  useEffect(() => {
    if (!viewer) return;
    if (import.meta.env.DEV || new URLSearchParams(window.location.search).get('dev') === '1') {
      (globalThis as Record<string, unknown>).__webviewerApi = viewer;
    }
  }, [viewer]);
  const onCanvasPick = useCallback((result: PickResult) => {
    setPickResult(result);
    if (!result.hit || !result.worldPosition || !viewer) return;
    const api = viewer;
    if (mode === 'pick') {
      if (result.kind === 'mesh' && result.featureId != null) dispatchCommand(api, { type: 'setFeatureHighlight', featureId: result.featureId });
    } else if (mode === 'pin') {
      dispatchCommand(api, { type: 'addAnnotation', pin: { label: 'Pin', note: '', position: result.worldPosition, layerId: result.layerId ?? null } });
    } else if (mode === 'measure') {
      if (!measureStart.current) measureStart.current = result;
      else {
        const first = measureStart.current;
        if (first.worldPosition) dispatchCommand(api, { type: 'addMeasurement', start: first.worldPosition, end: result.worldPosition, startLayerId: first.layerId ?? null, endLayerId: result.layerId ?? null, approximate: Boolean(first.approximate || result.approximate) });
        measureStart.current = null;
      }
    }
  }, [mode, viewer]);
  useEffect(() => { measureStart.current = null; }, [mode]);
  useEffect(() => {
    if (!viewer || !options.bench || autoStarted.current) return;
    autoStarted.current = true;
    const settings = viewer.getSettings();
    const config: BenchmarkConfig = {
      name: 'orbit', scene: settings.scene, pointCount: settings.pointCount, boxCount: settings.boxCount,
      scale: settings.interactingScale, warmupSeconds: options.warmup, durationSeconds: options.duration,
      splatCount: settings.splatCount, splatSortBackend: settings.splatSortBackend,
      splatSortKeyBits: settings.splatSortKeyBits, splatShDegree: settings.splatShDegree,
      splatSortThrottleHz: settings.splatSortThrottleHz, simulateInteraction: options.simulateInteraction,
      edlEnabled: settings.edlEnabled,
      vramBudgetMb: settings.vramBudgetMb,
      pointBudget: settings.pointBudget,
      pointSsePx: settings.pointSsePx,
      tileSsePx: settings.tileSsePx,
      runOrderLabel: options.runOrder,
    };
    probe.startBenchmark(config);
  }, [options, probe.startBenchmark, viewer]);

  return <main className="app-shell">
    <Viewport options={options} onReady={onReady} onError={onError} mode={mode} onPick={onCanvasPick}/>
    {capabilities?.isFallbackAdapter && <div className="notice fallback">{'\u30bd\u30d5\u30c8\u30a6\u30a7\u30a2\u30a2\u30c0\u30d7\u30bf\u691c\u51fa\uff08\u6027\u80fd\u4f4e\u4e0b\u8b66\u544a\uff09'}</div>}
    {assetEvent && <div className={`notice asset-notice ${assetEvent.ok ? 'success' : 'failure'}`} role="status"><strong>{assetEvent.ok ? 'Asset loaded' : 'Asset load failed'}</strong>{assetEvent.ok ? <span>{assetEvent.name}{assetEvent.splatCount === undefined ? '' : ` | ${assetEvent.splatCount.toLocaleString()} splats`}{assetEvent.actualShDegree === undefined && assetEvent.shDegree === undefined ? '' : ` | SH${assetEvent.actualShDegree ?? assetEvent.shDegree}`}{assetEvent.parseMs === undefined ? '' : ` | parse ${assetEvent.parseMs.toFixed(1)} ms`}{formatAssetDetails(assetEvent)}{assetEvent.warning ? ` | ${assetEvent.warning}` : ''}</span> : <span>{assetEvent.name} | {assetEvent.code === 'decoder_unavailable' ? 'decoder unavailable' : assetEvent.code ?? 'unknown'} | {assetEvent.message ?? (assetEvent.code === 'decoder_unavailable' ? 'A required asset decoder could not be initialized.' : 'Load failed')}{formatAssetDetails(assetEvent)}</span>}</div>}
    {commandNotice && <div className="command-notice" role="status">{commandNotice}</div>}
    {viewer && snapshot && <OverlayLabels viewer={viewer} annotations={snapshot.annotations} measurements={snapshot.measurements}/>}
    {viewer && snapshot && capabilities && <><ControlPanel viewer={viewer} layers={snapshot.layers} annotations={snapshot.annotations} measurements={snapshot.measurements} bookmarks={snapshot.bookmarks} options={options} benchmarkResult={benchmarkResult} running={probe.running} onStartBenchmark={probe.startBenchmark} onCancelBenchmark={probe.cancelBenchmark} assetEvent={assetEvent} loadedAssetName={loadedAssetName} onClearAsset={clearAsset} mode={mode} onModeChange={setMode} pickResult={pickResult}/><TelemetryHud viewer={viewer} capabilities={capabilities} jsHeapBytes={probe.jsHeapBytes}/></>}
    {!viewer && !failure && <div className="loading-status">Starting WebGPU viewer...</div>}
    {fatalReason && <div className="fatal-overlay" role="alert"><div><strong>{'\u63cf\u753b\u304c\u505c\u6b62\u3057\u307e\u3057\u305f'}</strong><p>{fatalReason}</p><button onClick={() => window.location.reload()}>{'\u518d\u8aad\u307f\u8fbc\u307f'}</button></div></div>}
  </main>;
}

function formatAssetDetails(event: AssetLoadEvent): string {
  const details: string[] = [];
  if (event.format) details.push(`format ${event.format}`);
  if (event.formatVersion) details.push(`version ${event.formatVersion}`);
  if (event.compression?.length) {
    const labels: Record<string, string> = { ktx2: 'KTX2', bc7: 'BC7', uastc: 'UASTC', etc1s: 'ETC1S' };
    const compression = event.compression.map((tag) => labels[tag.toLowerCase()] ?? tag.trim()).filter(Boolean);
    if (compression.length) details.push(`compression ${compression.join(', ')}`);
  }
  if (event.textureCount !== undefined) details.push(`${event.textureCount} textures`);
  return details.length ? ` | ${details.join(' | ')}` : '';
}
