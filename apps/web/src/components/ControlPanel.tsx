import { memo, useEffect, useState, type FocusEvent, type KeyboardEvent, type PointerEvent } from 'react';
import type { AssetLoadEvent, BenchmarkConfig, LayerState, AnnotationPin, DistanceMeasurement, CameraBookmark, PickResult, SceneMode, ViewerCommand, ViewerController, ViewerSettings } from '@webviewer/core';
import type { UrlOptions } from '../urlParams';
import type { WebBenchmarkResult } from '../hooks/useBenchmarkProbe';
import { LayersPanel } from './LayersPanel';
import { InspectPanel, type ToolMode } from './InspectPanel';
import { dispatchCommand as dispatchWithId } from '../commands';
import type { DesktopJob } from '../desktopBridge';

interface ControlPanelProps {
  viewer: ViewerController;
  options: UrlOptions;
  benchmarkResult: WebBenchmarkResult | null;
  running: boolean;
  onStartBenchmark: (config: BenchmarkConfig) => void;
  onCancelBenchmark: () => void;
  assetEvent?: AssetLoadEvent | null;
  loadedAssetName: string | null;
  onClearAsset?: () => void;
  mode: ToolMode;
  onModeChange: (mode: ToolMode) => void;
  pickResult: PickResult | null;
  layers: LayerState[];
  annotations: AnnotationPin[];
  measurements: DistanceMeasurement[];
  bookmarks: CameraBookmark[];
  desktopEnabled?: boolean;
  desktopJobs?: DesktopJob[];
  optimizableLayerIds?: string[];
  onOpenDesktopFile?: () => void;
  onOptimizeDesktopLayer?: (layerId: string) => void;
  onCancelDesktopJob?: (key: string) => void;
  onPlyFile?: (file: File) => void;
  onPlySource?: React.ComponentProps<typeof LayersPanel>['onPlySource'];
}
type SettingsPatch = Partial<ViewerSettings>;
const scenes: SceneMode[] = ['points', 'boxes', 'jitter', 'zfight', 'splats', 'splats_occluded', 'point_octree', 'city_hlod', 'integrated'];
const scales = [0.5, 0.67, 0.75, 1];

export const ControlPanel = memo(function ControlPanel({ viewer, options, benchmarkResult, running, onStartBenchmark, onCancelBenchmark, assetEvent, loadedAssetName, onClearAsset, mode, onModeChange, pickResult, layers, annotations, measurements, bookmarks, desktopEnabled = false, desktopJobs = [], optimizableLayerIds = [], onOpenDesktopFile, onOptimizeDesktopLayer, onCancelDesktopJob, onPlyFile, onPlySource }: ControlPanelProps) {
  const [open, setOpen] = useState(true);
  const [tab, setTab] = useState<'Bench' | 'Layers' | 'Inspect'>('Bench');
  const [settings, setSettings] = useState(() => viewer.getSettings());
  const currentScene = settings.scene;
  const [simulateInteraction, setSimulateInteraction] = useState(options.simulateInteraction);
  const [splatCountDraft, setSplatCountDraft] = useState(settings.splatCount);
  const [vramDraft, setVramDraft] = useState(settings.vramBudgetMb);
  const [pointBudgetDraft, setPointBudgetDraft] = useState(settings.pointBudget);
  const [featureId, setFeatureId] = useState('');
  const [copcUrl, setCopcUrl] = useState('');
  const [tilesetUrl, setTilesetUrl] = useState('');
  useEffect(() => setSettings(viewer.getSettings()), [viewer, assetEvent]);
  useEffect(() => setSplatCountDraft(settings.splatCount), [settings.splatCount]);
  useEffect(() => setVramDraft(settings.vramBudgetMb), [settings]);
  useEffect(() => setPointBudgetDraft(settings.pointBudget), [settings]);

  function update(patch: SettingsPatch) {
    dispatchWithId(viewer, { type: 'setSettings', patch });
    setSettings(viewer.getSettings());
  }
  function runBenchmark() {
    const current = viewer.getSettings();
    onStartBenchmark({
      name: 'orbit', scene: current.scene, pointCount: current.pointCount, boxCount: current.boxCount,
      scale: current.interactingScale, warmupSeconds: options.warmup, durationSeconds: options.duration,
      splatCount: current.splatCount, splatSortBackend: current.splatSortBackend,
      splatSortKeyBits: current.splatSortKeyBits, splatShDegree: current.splatShDegree,
      splatSortThrottleHz: current.splatSortThrottleHz, simulateInteraction,
      edlEnabled: current.edlEnabled,
      vramBudgetMb: current.vramBudgetMb,
      pointBudget: current.pointBudget,
      pointSsePx: current.pointSsePx,
      tileSsePx: current.tileSsePx,
      runOrderLabel: options.runOrder,
    });
  }
  function commitSplatCount() {
    const current = viewer.getSettings();
    if (current.splatCount !== splatCountDraft) {
      dispatchWithId(viewer, { type: 'setSettings', patch: { splatCount: splatCountDraft } });
      setSettings(viewer.getSettings());
    }
  }
  function focusScene() {
    const current = viewer.getSettings();
    const offset = current.scene === 'jitter' ? current.jitterOffsetMeters : 0;
    const span = current.scene === 'zfight' ? 5_100 : current.scene === 'jitter' ? 100 : 50;
    dispatchWithId(viewer, { type: 'cameraFocusAabb', min: [offset - span, -span, -span], max: [offset + span, span, span] });
  }
  function downloadResult() {
    if (!benchmarkResult) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(benchmarkResult, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = 'webviewer-benchmark.json'; link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
  function dispatchCommand(command: ViewerCommand) {
    dispatchWithId(viewer, command);
    setSettings(viewer.getSettings());
  }
  const benchmarkBudget = benchmarkResult?.budget;

  return <aside className={`control-panel ${open ? '' : 'collapsed'}`}>
    <button className="panel-toggle" onClick={() => setOpen((value) => !value)} aria-expanded={open}>{open ? 'Hide controls' : 'Controls'} <span>{open ? '-' : '+'}</span></button>
    {open && <><nav className="panel-tabs" aria-label="Viewer panels">{(['Bench', 'Layers', 'Inspect'] as const).map(item => <button key={item} className={tab === item ? 'active' : ''} onClick={() => setTab(item)}>{item}</button>)}</nav>{tab === 'Bench' && <div className="panel-content">
      <div className="panel-heading"><span className="eyebrow">WEBGPU LAB</span><h2>Viewer controls</h2></div>
      <label>Scene<select value={currentScene} onChange={(event) => { const scene = scenes.find((candidate) => candidate === event.target.value); if (scene) update({ scene }); }}>{scenes.map((scene) => <option key={scene} value={scene}>{scene === 'points' ? 'Point cloud' : scene === 'boxes' ? 'Instanced boxes' : scene === 'jitter' ? '1e7 m jitter test' : scene === 'zfight' ? '5 km / 1 cm Z-fight' : scene === 'splats' ? '3DGS splats' : scene === 'splats_occluded' ? '3DGS + opaque depth' : scene === 'point_octree' ? 'Point Octree (100M)' : scene === 'city_hlod' ? 'City HLOD (50k parts)' : 'Integrated (All 3)'}</option>)}</select></label>
      <section className={`splat-controls ${settings.scene === 'splats' || settings.scene === 'splats_occluded' ? 'active' : ''}`} aria-label="3DGS controls">
        <h3>3DGS</h3>
        <Slider label="Splat count" value={splatCountDraft} min={100_000} max={2_500_000} step={50_000} disabled={Boolean(loadedAssetName)} format={(value) => value.toLocaleString()} onChange={setSplatCountDraft} onCommit={commitSplatCount}/>
        {loadedAssetName && <p className="submetric">Loaded asset active: {loadedAssetName}</p>}
        <label>Sort backend<select value={settings.splatSortBackend} onChange={(event) => update({ splatSortBackend: event.target.value as ViewerSettings['splatSortBackend'] })}><option value="gpu">GPU Radix</option><option value="cpu">CPU Worker</option></select></label>
        <label>Sort key bits<select value={settings.splatSortKeyBits} onChange={(event) => update({ splatSortKeyBits: Number(event.target.value) as ViewerSettings['splatSortKeyBits'] })}><option value={16}>16-bit</option><option value={24}>24-bit</option><option value={32}>32-bit</option></select></label>
        <label>SH degree<select value={settings.splatShDegree} onChange={(event) => update({ splatShDegree: Number(event.target.value) as ViewerSettings['splatShDegree'] })}><option value={0}>SH0 (fast)</option><option value={3}>SH3 (view-dep)</option></select></label>
        <label>Sort throttle<select value={settings.splatSortThrottleHz} onChange={(event) => update({ splatSortThrottleHz: Number(event.target.value) as ViewerSettings['splatSortThrottleHz'] })}><option value={0}>Off (every frame)</option><option value={30}>30 Hz (interacting)</option></select></label>
        <label className="file-picker">Load .ply / .spz<input type="file" accept=".ply,.spz" onChange={(event) => {
          const file = event.target.files?.[0];
          if (file && onPlyFile && /\.ply$/i.test(file.name)) onPlyFile(file);
          else if (file) {
            update({ scene: 'splats' });
            dispatchWithId(viewer, { type: 'loadSplatFile', name: file.name, file });
            setSettings(viewer.getSettings());
          }
          event.currentTarget.value = '';
        }}/></label>
        {loadedAssetName && <div className="asset-loaded"><span>{loadedAssetName}</span><button onClick={() => { dispatchWithId(viewer, { type: 'clearLoadedSplat' }); setSettings(viewer.getSettings()); onClearAsset?.(); }}>Clear asset</button></div>}
      </section>
      {['point_octree', 'city_hlod', 'integrated'].includes(currentScene) && <section className="streaming-controls active" aria-label="Streaming and EDL">
        <h3>Streaming &amp; EDL</h3>
        <Toggle label="EDL enabled" checked={settings.edlEnabled} onChange={(value) => update({ edlEnabled: value })}/>
        <Slider label="EDL strength" value={settings.edlStrength} min={0} max={3} step={0.1} format={(value) => value.toFixed(1)} onChange={(value) => update({ edlStrength: value })}/>
        <Slider label="EDL radius px" value={settings.edlRadiusPx} min={0.5} max={4} step={0.1} format={(value) => value.toFixed(1)} onChange={(value) => update({ edlRadiusPx: value })}/>
        <Slider label="VRAM budget (MB)" value={vramDraft} min={256} max={2048} step={64} format={(value) => `${value} MB`} onChange={setVramDraft} onCommit={() => update({ vramBudgetMb: vramDraft })}/>
        <Slider label="Point budget" value={pointBudgetDraft} min={500_000} max={3_000_000} step={50_000} format={(value) => value.toLocaleString()} onChange={setPointBudgetDraft} onCommit={(value) => update({ pointBudget: value ?? pointBudgetDraft })}/>
        <Slider label="Point SSE (px)" value={settings.pointSsePx} min={0.5} max={8} step={0.1} format={(value) => value.toFixed(1)} onChange={(value) => update({ pointSsePx: value })}/>
        <Slider label="Tile SSE (px)" value={settings.tileSsePx} min={4} max={64} step={1} format={(value) => value.toFixed(0)} onChange={(value) => update({ tileSsePx: value })}/>
        <label>Feature highlight ID<input type="number" min="0" value={featureId} onChange={(event) => setFeatureId(event.target.value)} /></label>
        <div className="button-row"><button onClick={() => { const value = Number(featureId); if (Number.isSafeInteger(value) && value >= 0) dispatchCommand({ type: 'setFeatureHighlight', featureId: value }); }}>Apply highlight</button><button onClick={() => { setFeatureId(''); dispatchCommand({ type: 'setFeatureHighlight', featureId: null }); }}>Clear highlight</button></div>
        <label className="file-picker">Load .glb<input type="file" accept=".glb" onChange={(event) => { const file = event.target.files?.[0]; if (file) dispatchCommand({ type: 'loadGlbFile', name: file.name, file }); event.currentTarget.value = ''; }}/></label>
        <label>COPC URL<input type="url" value={copcUrl} onChange={(event) => setCopcUrl(event.target.value)} placeholder="https://.../cloud.copc.laz"/></label>
        <div className="button-row"><button onClick={() => dispatchCommand({ type: 'loadCopcUrl', url: copcUrl })} disabled={!copcUrl.trim()}>Load COPC</button></div>
        <label>3D Tiles tileset.json URL<input type="url" value={tilesetUrl} onChange={(event) => setTilesetUrl(event.target.value)} placeholder="https://.../tileset.json"/></label>
        <div className="button-row"><button onClick={() => dispatchCommand({ type: 'loadTilesetUrl', url: tilesetUrl })} disabled={!tilesetUrl.trim()}>Load tileset</button></div>
        <div className="button-row"><button onClick={() => { dispatchCommand({ type: 'clearLoadedSceneAssets' }); onClearAsset?.(); }}>Clear loaded assets</button></div>
      </section>}
      <Slider label="Points" value={settings.pointCount} min={100_000} max={5_000_000} step={100_000} format={(value) => `${(value / 1_000_000).toFixed(1)} M`} onChange={(value) => update({ pointCount: value })}/>
      <Slider label="Boxes" value={settings.boxCount} min={10_000} max={50_000} step={1_000} format={(value) => value.toLocaleString()} onChange={(value) => update({ boxCount: value })}/>
      <Slider label="Point size" value={settings.pointSizePx} min={1} max={8} step={1} format={(value) => `${value} px`} onChange={(value) => update({ pointSizePx: value })}/>
      <label>Quality preset<select value={settings.preset} onChange={(event) => update({ preset: event.target.value as ViewerSettings['preset'] })}><option value="performance">Performance</option><option value="balanced">Balanced</option><option value="quality">Quality</option></select></label>
      <label>Interaction scale<select value={settings.interactingScale} onChange={(event) => update({ interactingScale: Number(event.target.value) })}>{scales.map((scale) => <option key={scale} value={scale}>{scale.toFixed(scale === 1 ? 1 : 2)}x</option>)}</select></label>
      <Toggle label="Dynamic scale" checked={settings.dynamicScaleEnabled} onChange={(value) => update({ dynamicScaleEnabled: value })}/>
      <Toggle label="Continuous rendering" checked={settings.continuous} onChange={(value) => update({ continuous: value })}/>
      <Toggle label="RTC coordinates" checked={settings.useRtc} disabled={settings.scene !== 'jitter'} onChange={(value) => update({ useRtc: value })}/>
      <label>Jitter offset<select value={settings.jitterOffsetMeters} disabled={settings.scene !== 'jitter'} onChange={(event) => update({ jitterOffsetMeters: Number(event.target.value) as 100_000 | 10_000_000 })}><option value={100_000}>1e5 m</option><option value={10_000_000}>1e7 m</option></select></label>
      <div className="button-row"><button onClick={() => dispatchWithId(viewer, { type: 'cameraReset' })}>Reset camera</button><button onClick={focusScene}>Focus</button></div>
      <button className="recovery-button" onClick={() => dispatchWithId(viewer, { type: 'destroyDeviceForTest' })}>Test device recovery</button>
      <div className="benchmark-block"><div className="benchmark-title"><h3>Orbit benchmark</h3><span>{options.warmup}s warmup | {options.duration}s</span></div><div className="button-row"><button className="primary" onClick={runBenchmark} disabled={running}>Run</button><button onClick={onCancelBenchmark} disabled={!running}>Cancel</button></div>
        <Toggle label="Simulate interaction (throttle test)" checked={simulateInteraction} onChange={setSimulateInteraction}/>
        {running && <p className="submetric">Benchmark running...</p>}
        {benchmarkResult && <><p className="result-summary">p50 {benchmarkResult.frameTimeMs.p50.toFixed(2)} ms | p95 {benchmarkResult.frameTimeMs.p95.toFixed(2)} ms | p99 {benchmarkResult.frameTimeMs.p99.toFixed(2)} ms<br/>long tasks {benchmarkResult.longTaskSupported ? benchmarkResult.longTaskCount : 'N/A'} | hidden {benchmarkResult.hiddenDuringRun ? 'yes' : 'no'} | heap {benchmarkResult.jsHeapBytes === null ? 'N/A' : `${(benchmarkResult.jsHeapBytes / 1_048_576).toFixed(1)} MB`}<br/>{benchmarkResult.totalFrames.toLocaleString()} frames</p>{benchmarkBudget && <p className="result-summary">Budget point occupancy max {(benchmarkBudget.pointOccupancyMax * 100).toFixed(1)}% | mesh draws max {benchmarkBudget.meshDrawCallsMax} | LRU evictions {benchmarkBudget.lruEvictionsTotal} | bundle reuse {(benchmarkBudget.bundleReuseRatio * 100).toFixed(1)}%</p>}{benchmarkResult.splat && <p className="result-summary">Splat {benchmarkResult.splat.sortBackend.toUpperCase()} order p50 {benchmarkResult.splat.orderMsP50 === null ? 'N/A' : `${benchmarkResult.splat.orderMsP50.toFixed(2)} ms`} | sort p50 {benchmarkResult.splat.sortMsP50 === null ? 'N/A' : `${benchmarkResult.splat.sortMsP50.toFixed(2)} ms`} | overdraw p50 {benchmarkResult.splat.overdrawRatioP50.toFixed(2)}x | sorts/sec {benchmarkResult.splat.sortsPerSec.toFixed(1)}</p>}<button className="download-result" onClick={downloadResult}>Download benchmark JSON</button></>}
      </div>
    </div>}{tab === 'Layers' && <LayersPanel layers={layers} viewer={viewer} desktopEnabled={desktopEnabled} desktopJobs={desktopJobs} optimizableLayerIds={optimizableLayerIds} onOpenDesktopFile={onOpenDesktopFile} onOptimizeDesktopLayer={onOptimizeDesktopLayer} onCancelDesktopJob={onCancelDesktopJob} onPlySource={onPlySource}/>}{tab === 'Inspect' && <InspectPanel viewer={viewer} annotations={annotations} measurements={measurements} bookmarks={bookmarks} mode={mode} onModeChange={onModeChange} pickResult={pickResult}/>}</>}
  </aside>;
});
function Slider({ label, value, min, max, step, format, onChange, onCommit, disabled = false }: { label: string; value: number; min: number; max: number; step: number; format: (value: number) => string; onChange: (value: number) => void; onCommit?: (value?: number) => void; disabled?: boolean }) {
  const commit = (event: PointerEvent<HTMLInputElement> | KeyboardEvent<HTMLInputElement> | FocusEvent<HTMLInputElement>) => onCommit?.(Number(event.currentTarget.value));
  return <label className="slider-label"><span>{label}<strong>{format(value)}</strong></span><input type="range" min={min} max={max} step={step} value={value} disabled={disabled} onChange={(event) => onChange(Number(event.target.value))} onPointerUp={commit} onKeyUp={commit} onBlur={commit}/></label>;
}
function Toggle({ label, checked, disabled = false, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void }) {
  return <label className="toggle-row"><span>{label}</span><input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)}/></label>;
}
