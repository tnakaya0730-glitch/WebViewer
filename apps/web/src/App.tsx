import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AddLayerSource, AssetLoadEvent, BenchmarkConfig, CapabilityReport, CameraAnimationEndEvent, CommandResultEvent, PickResult, ViewerController, ViewerSnapshot } from '@webviewer/core';
import { ControlPanel } from './components/ControlPanel';
import { TelemetryHud } from './components/TelemetryHud';
import { useBenchmarkProbe, type WebBenchmarkResult } from './hooks/useBenchmarkProbe';
import { Viewport } from './Viewport';
import { parseUrlOptions } from './urlParams';
import { OverlayLabels } from './components/OverlayLabels';
import type { ToolMode } from './components/InspectPanel';
import { dispatchCommand } from './commands';
import { startWebPlySession, WebPlyJobStore, webPlySessionId, type WebPlyJobStatus } from './webPlyJobs';
import { DesktopJobStore, desktopCancelOptimize, desktopPickFile, desktopReleaseMount, desktopSource, desktopStartOptimize, isDesktopRuntime, listenDesktopEvent, redactLocalUrls, sanitizeDisplayName, type DesktopAssetHandle, type DesktopJob, type DesktopOptimizeComplete, type DesktopOptimizeProgress } from './desktopBridge';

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
  const [desktopEnabled, setDesktopEnabled] = useState(false);
  const [webEnabled, setWebEnabled] = useState(false);
  const [webPlyJobs, setWebPlyJobs] = useState<WebPlyJobStatus[]>([]);
  const [desktopJobs, setDesktopJobs] = useState<DesktopJob[]>([]);
  const [optimizableLayerIds, setOptimizableLayerIds] = useState<string[]>([]);
  const measureStart = useRef<PickResult | null>(null);
  const autoStarted = useRef(false);
  const desktopStore = useRef(new DesktopJobStore());
  const webPlyStore = useRef(new WebPlyJobStore());
  const desktopHandles = useRef(new Map<string, DesktopAssetHandle>());
  const handleDesktopCompleteRef = useRef<(event: DesktopOptimizeComplete) => void>(() => undefined);
  const handledCommandIds = useRef(new Set<string>());
  const snapshotRef = useRef<ViewerSnapshot | null>(null);
  const onComplete = useCallback((result: WebBenchmarkResult) => setBenchmarkResult(result), []);
  const clearAsset = useCallback(() => { setLoadedAssetName(null); setAssetEvent(null); }, []);
  const probe = useBenchmarkProbe(viewer, capabilities?.crossOriginIsolated ?? false, onComplete);

  const onReady = useCallback((controller: ViewerController) => {
    setViewer(controller);
    setCapabilities({ ...controller.capabilities });
  }, []);
  const onError = useCallback((message: string) => setFailure(message), []);

  const refreshDesktopJobs = useCallback(() => setDesktopJobs(desktopStore.current.all()), []);
  const desktopNotice = useCallback((message: string) => {
    setCommandNotice(redactLocalUrls(message));
    window.setTimeout(() => setCommandNotice(''), 6000);
  }, []);

  const waitForCommand = useCallback((commandId: string): Promise<CommandResultEvent> => new Promise(resolve => {
    const off = viewer?.onCommandResult(event => {
      if (event.commandId !== commandId) return;
      off?.();
      resolve(event);
    });
  }), [viewer]);

  const refreshWebPlyJobs = useCallback(() => setWebPlyJobs(webPlyStore.current.statuses()), []);
  const startWebPly = useCallback((source: Extract<AddLayerSource, { type: 'file' | 'url' }>, name: string, legacy = false) => {
    if (!viewer) return;
    void webPlyStore.current.load(viewer, source, name, legacy, waitForCommand, refreshWebPlyJobs, desktopNotice);
  }, [viewer, waitForCommand, refreshWebPlyJobs, desktopNotice]);
  const openWebPlyFile = useCallback((file: File) => {
    startWebPly({ type: 'file', file, name: file.name, formatHint: 'ply' }, file.name, true);
  }, [startWebPly]);
  const cancelWebPly = useCallback((id: string) => {
    if (!viewer) return;
    webPlyStore.current.cancel(id, viewer);
    refreshWebPlyJobs();
  }, [viewer, refreshWebPlyJobs]);

  const startDesktopJob = useCallback(async (key: string, handle: DesktopAssetHandle, replaceLayerId?: string) => {
    try {
      const started = await desktopStartOptimize(handle.sourceId, undefined, replaceLayerId, (progress: DesktopOptimizeProgress) => {
        desktopStore.current.updateProgress(progress);
        refreshDesktopJobs();
      });
      if (started) {
        const buffered = desktopStore.current.bindJobId(key, started.jobId);
        if (!desktopStore.current.getByJobId(started.jobId)) {
          await desktopCancelOptimize(started.jobId);
          await desktopReleaseMount(buffered?.mount?.mountId);
        } else if (buffered) void handleDesktopCompleteRef.current(buffered);
      }
      refreshDesktopJobs();
    } catch (error) {
      desktopStore.current.discard(key);
      refreshDesktopJobs();
      desktopNotice(`Optimization could not start for ${sanitizeDisplayName(handle.name)}: ${String(error)}`);
    }
  }, [refreshDesktopJobs, desktopNotice]);

  const addDesktopHandle = useCallback(async (handle: DesktopAssetHandle) => {
    if (!viewer) return;
    const name = sanitizeDisplayName(handle.name);
    if (handle.needsOptimization && !handle.canPreviewDirectly) {
      const key = `pending:${handle.sourceId}`;
      if (desktopStore.current.begin(key, handle.sourceId, undefined, name)) {
        desktopHandles.current.set(key, handle);
        refreshDesktopJobs();
        startDesktopJob(key, handle, undefined);
      }
      return;
    }
    const source = desktopSource(handle);
    if (!source) { await desktopReleaseMount(handle.mountId); desktopNotice(`Could not open ${name}: no local streaming URL was provided`); return; }
    const layerId = `layer-${crypto.randomUUID()}`;
    const commandId = crypto.randomUUID();
    const result = waitForCommand(commandId);
    handledCommandIds.current.add(commandId);
    dispatchCommand(viewer, { type: 'addLayer', id: layerId, commandId, kind: handle.kind, name, source, focus: true });
    const commandResult = await result;
    if (!commandResult.ok) {
      await desktopReleaseMount(handle.mountId);
      desktopNotice(`Could not add ${name}: ${commandResult.message ?? commandResult.code ?? 'command failed'}`);
      return;
    }
    desktopStore.current.registerLayerMount(layerId, handle.mountId);
    if (handle.needsOptimization) {
      desktopHandles.current.set(layerId, handle);
      setOptimizableLayerIds(current => current.includes(layerId) ? current : [...current, layerId]);
    }
    refreshDesktopJobs();
  }, [viewer, waitForCommand, refreshDesktopJobs, desktopNotice, startDesktopJob]);

  const openDesktopFile = useCallback(async () => {
    try {
      const handle = await desktopPickFile();
      if (handle) await addDesktopHandle(handle);
    } catch (error) {
      desktopNotice(`Could not open local file: ${String(error)}`);
    }
  }, [addDesktopHandle, desktopNotice]);

  const optimizeDesktopLayer = useCallback((layerId: string) => {
    const handle = desktopHandles.current.get(layerId);
    if (!handle || !desktopStore.current.begin(layerId, handle.sourceId, layerId, sanitizeDisplayName(handle.name))) return;
    refreshDesktopJobs();
    void startDesktopJob(layerId, handle, layerId);
  }, [refreshDesktopJobs, startDesktopJob]);

  const cancelDesktopJob = useCallback(async (key: string) => {
    const job = desktopStore.current.all().find(candidate => candidate.key === key);
    if (job?.jobId) {
      try { await desktopCancelOptimize(job.jobId); } catch (error) { desktopNotice(`Could not cancel optimization: ${String(error)}`); }
    }
    desktopStore.current.discard(key);
    if (key.startsWith('pending:')) desktopHandles.current.delete(key);
    refreshDesktopJobs();
  }, [desktopNotice, refreshDesktopJobs]);

  const handleDesktopComplete = useCallback(async (event: DesktopOptimizeComplete) => {
    const current = snapshotRef.current;
    const knownJob = desktopStore.current.getByJobId(event.jobId);
    const job = desktopStore.current.acceptCompletion(event.jobId, new Set(current?.layers.map(layer => layer.id) ?? []));
    if (!job) {
      if (knownJob || !desktopStore.current.bufferCompletion(event)) await desktopReleaseMount(event.mount?.mountId);
      return;
    }
    refreshDesktopJobs();
    if (!event.ok || !event.mount) {
      await desktopReleaseMount(event.mount?.mountId);
      if (!event.cancelled) desktopNotice(`${job.name ?? 'Asset'} optimization failed: ${event.error ?? 'unknown error'}`);
      if (job.key.startsWith('pending:')) desktopHandles.current.delete(job.key);
      return;
    }
    const source = desktopSource(event.mount);
    if (!source || !viewer) {
      await desktopReleaseMount(event.mount.mountId);
      if (job.key.startsWith('pending:')) desktopHandles.current.delete(job.key);
      desktopNotice(`Optimized asset ${sanitizeDisplayName(event.mount.name)} has no local streaming URL`);
      return;
    }
    if (job.replaceLayerId) {
      if (!snapshotRef.current?.layers.some(layer => layer.id === job.replaceLayerId)) {
        await desktopReleaseMount(event.mount.mountId);
        return;
      }
      const commandId = crypto.randomUUID();
      const result = waitForCommand(commandId);
      handledCommandIds.current.add(commandId);
      dispatchCommand(viewer, { type: 'replaceLayerSource', commandId, id: job.replaceLayerId, source, name: sanitizeDisplayName(event.mount.name) });
      const commandResult = await result;
      if (commandResult.ok) {
        const oldMount = desktopStore.current.setLayerMount(job.replaceLayerId, event.mount.mountId);
        await desktopReleaseMount(oldMount);
        desktopHandles.current.delete(job.replaceLayerId);
        setOptimizableLayerIds(currentIds => currentIds.filter(id => id !== job.replaceLayerId));
      } else {
        await desktopReleaseMount(event.mount.mountId);
        if (commandResult.code !== 'not_found') desktopNotice(`Could not replace ${job.name ?? 'asset'} with its optimized version: ${commandResult.message ?? commandResult.code ?? 'command failed'}`);
      }
      return;
    }
    const layerId = `layer-${crypto.randomUUID()}`;
    const commandId = crypto.randomUUID();
    const result = waitForCommand(commandId);
    handledCommandIds.current.add(commandId);
    dispatchCommand(viewer, { type: 'addLayer', id: layerId, commandId, kind: event.mount.kind, name: sanitizeDisplayName(event.mount.name), source, focus: true });
    const commandResult = await result;
    if (commandResult.ok) desktopStore.current.registerLayerMount(layerId, event.mount.mountId);
    else {
      await desktopReleaseMount(event.mount.mountId);
      desktopNotice(`Could not add optimized ${sanitizeDisplayName(event.mount.name)}: ${commandResult.message ?? commandResult.code ?? 'command failed'}`);
    }
    if (job.key.startsWith('pending:')) desktopHandles.current.delete(job.key);
    refreshDesktopJobs();
  }, [viewer, waitForCommand, refreshDesktopJobs, desktopNotice]);
  handleDesktopCompleteRef.current = handleDesktopComplete;
  const onCancelDesktopJob = useCallback((key: string) => { void cancelDesktopJob(key); }, [cancelDesktopJob]);

  useEffect(() => viewer?.onCapabilities((updated) => setCapabilities({ ...updated })), [viewer]);
  useEffect(() => {
    let active = true;
    void isDesktopRuntime().then(enabled => {
      if (!active) return;
      setDesktopEnabled(enabled);
      setWebEnabled(!enabled);
      if (enabled) console.info('[WebViewer Desktop]', { crossOriginIsolated: globalThis.crossOriginIsolated, gpuAvailable: Boolean(navigator.gpu) });
    });
    return () => { active = false; };
  }, []);
  useEffect(() => viewer?.onAssetLoad((event) => {
    setAssetEvent(event);
    if (event.ok && event.legacy === true) setLoadedAssetName(event.name);
    window.setTimeout(() => setAssetEvent((current) => current === event ? null : current), 10_000);
  }), [viewer]);
  useEffect(() => {
    if (!webEnabled || !viewer) return;
    void startWebPlySession().catch(() => {});
    const store = webPlyStore.current;
    const onPageHide = (event: PageTransitionEvent) => { if (!event.persisted) void store.clear(viewer); };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [viewer, webEnabled]);
  useEffect(() => {
    if (viewer && snapshot && webPlyStore.current.removeMissingLayers(new Set(snapshot.layers.map(({ id }) => id)), viewer)) {
      refreshWebPlyJobs();
    }
  }, [viewer, snapshot, refreshWebPlyJobs]);
  useEffect(() => viewer?.onFatal((reason) => setFatalReason(reason)), [viewer]);
  useEffect(() => {
    if (!viewer) return;
    setSnapshot(viewer.getSnapshot());
    snapshotRef.current = viewer.getSnapshot();
    return viewer.onSnapshotChange(next => {
      snapshotRef.current = next;
      setSnapshot(current => current && current.layers === next.layers && current.annotations === next.annotations && current.measurements === next.measurements && current.bookmarks === next.bookmarks ? current : next);
    });
  }, [viewer]);
  useEffect(() => {
    if (!desktopEnabled || !viewer) return;
    let offDrop: (() => void) | null = null;
    let offComplete: (() => void) | null = null;
    let active = true;
    void listenDesktopEvent<DesktopAssetHandle>('desktop:file-dropped', handle => { void addDesktopHandle(handle); }).then(off => { if (active) offDrop = off; else off?.(); });
    void listenDesktopEvent<DesktopOptimizeComplete>('desktop:optimize-complete', event => { void handleDesktopComplete(event); }).then(off => { if (active) offComplete = off; else off?.(); });
    return () => { active = false; offDrop?.(); offComplete?.(); };
  }, [desktopEnabled, viewer, addDesktopHandle, handleDesktopComplete]);
  useEffect(() => {
    if (!desktopEnabled || !snapshot) return;
    const liveIds = new Set(snapshot.layers.map(layer => layer.id));
    for (const job of desktopStore.current.all()) {
      if (!job.replaceLayerId || liveIds.has(job.replaceLayerId)) continue;
      const mountId = desktopStore.current.mountForLayer(job.replaceLayerId);
      const jobId = desktopStore.current.removeLayer(job.replaceLayerId);
      desktopHandles.current.delete(job.replaceLayerId);
      setOptimizableLayerIds(ids => ids.filter(id => id !== job.replaceLayerId));
      if (jobId) void desktopCancelOptimize(jobId).catch(() => undefined);
      void desktopReleaseMount(mountId);
      refreshDesktopJobs();
    }
    for (const [layerId, mountId] of desktopStore.current.layerMountEntries()) {
      if (liveIds.has(layerId)) continue;
      desktopStore.current.removeLayer(layerId);
      desktopHandles.current.delete(layerId);
      setOptimizableLayerIds(ids => ids.filter(id => id !== layerId));
      void desktopReleaseMount(mountId);
      refreshDesktopJobs();
    }
  }, [desktopEnabled, snapshot, refreshDesktopJobs]);
  useEffect(() => {
    if (!viewer) return;
    const notify = (message: string) => {
      if (desktopEnabled) desktopNotice(message);
      else {
        setCommandNotice(redactLocalUrls(message));
        window.setTimeout(() => setCommandNotice(''), 6000);
      }
    };
    const offCommand = viewer.onCommandResult((event: CommandResultEvent) => {
      if (handledCommandIds.current.delete(event.commandId)) return;
      if (!event.ok) notify(event.message ?? `${event.code ?? 'command'} failed`);
    });
    const offAnimation = viewer.onCameraAnimationEnd((event: CameraAnimationEndEvent) => {
      if (event.reason === 'rejected') notify('Camera animation rejected');
    });
    return () => { offCommand(); offAnimation(); };
  }, [viewer, desktopEnabled, desktopNotice]);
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

  const displayAssetEvent = assetEvent ? {
    ...assetEvent,
    name: sanitizeDisplayName(assetEvent.name),
    message: assetEvent.message ? redactLocalUrls(assetEvent.message) : undefined,
    warning: assetEvent.warning ? redactLocalUrls(assetEvent.warning) : undefined,
  } : null;

  return <main className="app-shell">
    <Viewport options={options} opfsSessionId={webPlySessionId} onReady={onReady} onError={onError} mode={mode} onPick={onCanvasPick} onPlySource={webEnabled ? startWebPly : undefined}/>
    {capabilities?.isFallbackAdapter && <div className="notice fallback">{'\u30bd\u30d5\u30c8\u30a6\u30a7\u30a2\u30a2\u30c0\u30d7\u30bf\u691c\u51fa\uff08\u6027\u80fd\u4f4e\u4e0b\u8b66\u544a\uff09'}</div>}
    {displayAssetEvent && <div className={`notice asset-notice ${displayAssetEvent.ok ? 'success' : 'failure'}`} role="status"><strong>{displayAssetEvent.ok ? 'Asset loaded' : 'Asset load failed'}</strong>{displayAssetEvent.ok ? <span>{displayAssetEvent.name}{formatAssetSplats(displayAssetEvent)}{displayAssetEvent.parseMs === undefined ? '' : ` | parse ${displayAssetEvent.parseMs.toFixed(1)} ms`}{formatAssetDetails(displayAssetEvent)}{displayAssetEvent.warning ? ` | ${displayAssetEvent.warning}` : ''}</span> : <span>{displayAssetEvent.name} | {displayAssetEvent.code === 'decoder_unavailable' ? 'decoder unavailable' : displayAssetEvent.code ?? 'unknown'} | {displayAssetEvent.message ?? (displayAssetEvent.code === 'decoder_unavailable' ? 'A required asset decoder could not be initialized.' : 'Load failed')}{formatAssetDetails(displayAssetEvent)}</span>}</div>}
    {commandNotice && <div className="command-notice" role="status">{commandNotice}</div>}
    {webPlyJobs.length > 0 && <aside className="web-ply-jobs" aria-label="PLY optimization jobs">{webPlyJobs.map(job =>
      <section key={job.id} className="desktop-job-progress web-ply-job">
        <div className="desktop-progress-heading" role="status">{job.phase === 'swapping' ? 'Preparing full Streamed SOG preview…' : `Building full Streamed SOG LOD… ${job.progress}%`}</div>
        <span className="submetric">{sanitizeDisplayName(job.name)}</span>
        <progress aria-label="PLY optimization progress" max={100} value={job.progress}/>
        <button className="full-button" onClick={() => cancelWebPly(job.id)}>Cancel</button>
      </section>)}</aside>}
    {viewer && snapshot && <OverlayLabels viewer={viewer} annotations={snapshot.annotations} measurements={snapshot.measurements}/>}
    {viewer && snapshot && capabilities && <><ControlPanel viewer={viewer} layers={snapshot.layers} annotations={snapshot.annotations} measurements={snapshot.measurements} bookmarks={snapshot.bookmarks} options={options} benchmarkResult={benchmarkResult} running={probe.running} onStartBenchmark={probe.startBenchmark} onCancelBenchmark={probe.cancelBenchmark} assetEvent={assetEvent} loadedAssetName={loadedAssetName} onClearAsset={clearAsset} mode={mode} onModeChange={setMode} pickResult={pickResult} desktopEnabled={desktopEnabled} desktopJobs={desktopJobs} optimizableLayerIds={optimizableLayerIds} onOpenDesktopFile={openDesktopFile} onOptimizeDesktopLayer={optimizeDesktopLayer} onCancelDesktopJob={onCancelDesktopJob} onPlyFile={webEnabled ? openWebPlyFile : undefined} onPlySource={webEnabled ? startWebPly : undefined}/><TelemetryHud viewer={viewer} capabilities={capabilities} jsHeapBytes={probe.jsHeapBytes}/></>}
    {!viewer && !failure && <div className="loading-status">Starting WebGPU viewer...</div>}
    {fatalReason && <div className="fatal-overlay" role="alert"><div><strong>{'\u63cf\u753b\u304c\u505c\u6b62\u3057\u307e\u3057\u305f'}</strong><p>{redactLocalUrls(fatalReason)}</p><button onClick={() => window.location.reload()}>{'\u518d\u8aad\u307f\u8fbc\u307f'}</button></div></div>}
  </main>;
}

function formatAssetSplats(event: AssetLoadEvent): string {
  const { preview, splatCount, sourceSplatCount, shDowngraded } = event;
  if (splatCount === undefined) return '';
  const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 2 });
  const count = preview && sourceSplatCount !== undefined
    ? `Preview: ${compact.format(splatCount)} / ${compact.format(sourceSplatCount)} splats`
    : `${splatCount.toLocaleString()} splats`;
  const degree = event.actualShDegree ?? event.shDegree;
  const sh = shDowngraded ? ' | SH0 (VRAM or device limit)' : degree === undefined ? '' : ` | SH${degree}`;
  return ` | ${count}${sh}`;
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
