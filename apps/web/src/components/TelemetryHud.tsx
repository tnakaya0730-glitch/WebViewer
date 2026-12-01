import { useEffect, useRef } from 'react';
import type { BudgetTelemetry, CapabilityReport, CompressedTextureFormat, DecoderCapabilities, FrameTelemetry, SplatTelemetry, ViewerController } from '@webviewer/core';

interface TelemetryHudProps { viewer: ViewerController; capabilities: CapabilityReport; jsHeapBytes: number | null; }
const mb = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MB`;
const ms = (value: number | null) => value === null ? 'N/A' : `${value.toFixed(2)} ms`;
const count = (value: number | undefined) => value === undefined ? 'N/A' : value.toLocaleString();
const compactSplats = (value: number | undefined) => value === undefined ? 'N/A' : value >= 1_000_000 ? `${(value / 1_000_000).toFixed(2)}M` : value >= 1_000 ? `${(value / 1_000).toFixed(2)}K` : value.toLocaleString();

function saveJson(name: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = name; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function TelemetryHud({ viewer, capabilities, jsHeapBytes }: TelemetryHudProps) {
  const rootRef = useRef<HTMLElement>(null);
  const latestRef = useRef<FrameTelemetry | null>(viewer.getLatestTelemetry());
  const heapBytesRef = useRef(jsHeapBytes);
  const sparkRef = useRef<HTMLCanvasElement>(null);
  const capsJson = JSON.stringify(capabilities, null, 2);
  heapBytesRef.current = jsHeapBytes;

  useEffect(() => {
    latestRef.current = viewer.getLatestTelemetry();
    const unsubscribe = viewer.onTelemetry((telemetry) => { latestRef.current = telemetry; });
    const timer = window.setInterval(() => {
      const telemetry = latestRef.current;
      const root = rootRef.current;
      if (!telemetry || !root) return;
      const settings = viewer.getSettings();
      const budget: BudgetTelemetry | null = telemetry.budget;
      const splat: SplatTelemetry | null = telemetry.splat;
      const streamState = splat?.streamingState;
      const inFlightRequests = splat?.inFlightRequests ?? 0;
      const splatStreamStatus = !splat || streamState === 'idle' ? 'Idle'
        : streamState === 'budget-capped' ? settings.vramBudgetMb < 2048 ? 'Budget capped (raise VRAM)' : 'Budget capped (max VRAM)'
        : streamState === 'max-detail' ? 'Max detail (LOD 0)'
        : streamState === 'streaming' ? inFlightRequests > 0 ? `Streaming (${inFlightRequests} chunks)` : 'Streaming'
        : inFlightRequests > 0 ? `Streaming (${inFlightRequests} chunks)`
        : 'Idle';
      const splatBudgetStatus = splat?.streamingBudgetSplats !== undefined && splat.datasetTotalSplats !== undefined
        ? `${compactSplats(splat.totalSplats)} / ${compactSplats(splat.streamingBudgetSplats)} (of ${compactSplats(splat.datasetTotalSplats)})`
        : 'N/A';
      const compressedTextureFormat: CompressedTextureFormat | null | undefined = capabilities.compressedTextureFormat;
      const decoderStatus = (name: keyof DecoderCapabilities) => {
        const entry = capabilities.decoders?.[name];
        if (!entry) return 'N/A';
        return `${entry.status ?? 'unknown'}${entry.initMs === undefined ? '' : ` (${entry.initMs.toFixed(1)} ms)`}${entry.error ? `: ${entry.error}` : ''}`;
      };
      const budgetData = budget ? {
        budgetPhysical: `${mb(budget.physicalBytes)} / ${mb(budget.vramBudgetBytes)}`,
        pointOccupancy: `${(budget.pointOccupancyRatio * 100).toFixed(1)}%`,
        meshOccupancy: `${(budget.meshOccupancyRatio * 100).toFixed(1)}%`,
        pointNodes: `${budget.residentPointNodes.toLocaleString()} / ${budget.renderedPoints.toLocaleString()} | ${budget.pointDatasetTotal >= 1_000_000 ? `${(budget.pointDatasetTotal / 1_000_000).toFixed(0)}M` : budget.pointDatasetTotal.toLocaleString()}`,
        meshTiles: `${budget.residentMeshTiles.toLocaleString()} / ${budget.meshDrawCalls.toLocaleString()} / ${budget.renderedMeshParts.toLocaleString()}`,
        loadQueue: `${budget.loadQueueLength.toLocaleString()} / ${mb(budget.uploadBytesThisFrame)}`,
        lru: `${budget.lruEvictionsTotal.toLocaleString()} / ${budget.lruEvictionsPerSec.toFixed(1)}`,
        bundle: `${budget.bundleRecordCount.toLocaleString()} / ${(budget.bundleReuseRatio * 100).toFixed(1)}%`,
        chunkTable: `${budget.chunkTableUsed.toLocaleString()} / ${budget.chunkTableCapacity.toLocaleString()}`,
        arenaReallocs: budget.arenaReallocationCount.toLocaleString(),
        textureLayers: budget.textureLayersUsed === undefined || budget.textureLayersCapacity === undefined ? 'N/A' : `${budget.textureLayersUsed} / ${budget.textureLayersCapacity}`,
        compressedTextureLayers: budget.compressedTextureLayersUsed === undefined || budget.compressedTextureLayersCapacity === undefined ? 'N/A' : `${budget.compressedTextureLayersUsed} / ${budget.compressedTextureLayersCapacity}`,
        externalTilesets: budget.externalTilesetsExpanded === undefined ? 'N/A' : `${budget.externalTilesetsExpanded} expanded / depth ${budget.externalTilesetMaxDepth ?? 'N/A'} / ${budget.externalTilesetFailures ?? 0} failures`,
      } : { budgetPhysical: '-', pointOccupancy: '-', meshOccupancy: '-', pointNodes: '-', meshTiles: '-', loadQueue: '-', lru: '-', bundle: '-', chunkTable: '-', arenaReallocs: '-', textureLayers: '-', compressedTextureLayers: '-', externalTilesets: '-' };
      const data: Record<string, string> = {
        isolated: capabilities.crossOriginIsolated ? 'isolated' : 'not isolated',
        host: capabilities.hostModeActual,
        limits: capabilities.limitsMode,
        scheduler: telemetry.schedulerState,
        submits: telemetry.submitsPerSec.toFixed(1),
        cpu: ms(telemetry.cpuEncodeMs), raf: ms(telemetry.rafIntervalMs),
        gpu: telemetry.gpuTotalMs === null ? `N/A (submit latency: ${ms(telemetry.submitLatencyMs)})` : ms(telemetry.gpuTotalMs),
        sceneGpu: ms(telemetry.passes.find((pass) => pass.name === 'scene')?.gpuMs ?? null),
        edlGpu: ms(telemetry.passes.find((pass) => pass.name === 'edl')?.gpuMs ?? null),
        splatOrderGpu: ms(telemetry.passes.find((pass) => pass.name === 'splatOrder')?.gpuMs ?? null),
        splatSortGpu: ms(telemetry.passes.find((pass) => pass.name === 'splatSort')?.gpuMs ?? null),
        splatProjectGpu: ms(telemetry.passes.find((pass) => pass.name === 'splatProject')?.gpuMs ?? null),
        splatRasterGpu: ms(telemetry.passes.find((pass) => pass.name === 'splatRaster')?.gpuMs ?? null),
        upscaleGpu: ms(telemetry.passes.find((pass) => pass.name === 'upscale')?.gpuMs ?? null),
        overlayGpu: ms(telemetry.passes.find((pass) => pass.name === 'overlay')?.gpuMs ?? null),
        p50: ms(telemetry.frameTimeStats.p50Ms), p95: ms(telemetry.frameTimeStats.p95Ms), p99: ms(telemetry.frameTimeStats.p99Ms),
        slow: String(telemetry.frameTimeStats.over33msCount), draws: String(telemetry.counts.drawCalls),
        vertices: telemetry.counts.vertices.toLocaleString(), instances: telemetry.counts.instances.toLocaleString(), points: telemetry.counts.points.toLocaleString(),
        canvas: `${telemetry.resolution.canvasWidth} x ${telemetry.resolution.canvasHeight}`,
        internal: `${telemetry.resolution.internalWidth} x ${telemetry.resolution.internalHeight}`,
        scale: `${telemetry.resolution.activeScale.toFixed(2)}x`, rt: String(telemetry.resolution.rtAllocationCount),
        vram: mb(telemetry.vram.totalBytes), heap: heapBytesRef.current === null ? 'N/A' : mb(heapBytesRef.current),
        errors: String(telemetry.uncapturedErrorCount), lastError: telemetry.lastError ?? 'none',
        lost: String(telemetry.deviceLostCount), recovered: String(telemetry.recoveredCount),
        diagnostics: telemetry.shaderDiagnostics.length ? telemetry.shaderDiagnostics.join(' | ') : 'none',
        scene: settings.scene,
        splatTotal: splat ? splat.totalSplats.toLocaleString() : '-',
        splatStreamStatus,
        splatBudgetStatus,
        splatVisible: splat ? `${splat.visibleSplats.toLocaleString()} / ${splat.culledSplats.toLocaleString()}` : '-',
        splatArea: splat ? `${splat.quadAreaPx.toFixed(0)} px | ${splat.overdrawRatio.toFixed(2)}x` : '-',
        splatSh: splat ? `SH${splat.actualShDegree}${splat.actualShDegree === settings.splatShDegree ? '' : ` (requested SH${settings.splatShDegree})`}` : '-',
        splatSortUpload: splat ? `${ms(splat.sortMs)} | ${ms(splat.uploadMs)}` : '-',
        splatRateSkip: splat ? `${splat.sortsPerSec.toFixed(1)} / sec | ${(splat.sortSkipRatio * 100).toFixed(1)}%` : '-',
        splatStaleness: splat ? String(splat.orderStalenessFrames) : '-',
        splatAsset: splat?.loadedAssetName ?? '-',
        splatDatasetTotal: splat ? count(splat.datasetTotalSplats) : '-',
        splatResidentPages: splat ? count(splat.residentPages) : '-',
        splatActivePages: splat ? count(splat.activePages) : '-',
        splatCutovers: splat ? count(splat.cutoversTotal) : '-',
        splatStreamingEvictions: splat ? count(splat.streamingEvictionsTotal) : '-',
        splatPendingRetirePages: splat ? count(splat.pendingRetirePages) : '-',
        splatUploadBytes: splat ? count(splat.splatUploadBytesThisFrame) : '-',
        splatLogicalSlots: splat ? count(splat.logicalSlotsInUse) : '-',
        splatRefineBlocked: splat ? count(splat.refineBlockedByBudget) : '-',
        splatSortBackend: splat?.sortBackend ?? 'N/A',
        ...budgetData,
        decoderLaz: decoderStatus('laz'), decoderDraco: decoderStatus('draco'),
        decoderMeshopt: decoderStatus('meshopt'), decoderSog: decoderStatus('sog'),
        decoderKtx2: decoderStatus('ktx2'),
        compressedTextureFormat: compressedTextureFormat === null ? 'none' : compressedTextureFormat ?? 'N/A',
      };
      for (const [key, value] of Object.entries(data)) {
        const node = root.querySelector<HTMLElement>(`[data-metric="${key}"]`);
        if (node && node.textContent !== value) node.textContent = value;
      }
      const categories = root.querySelector<HTMLElement>('[data-metric="vramCategories"]');
      if (categories) categories.textContent = Object.entries(telemetry.vram.byCategory).map(([key, value]) => `${key}: ${mb(value)}`).join(' | ') || 'none';
      const sceneTexture = root.querySelector<HTMLElement>('[data-metric="sceneTextureVram"]');
      const sceneTextureBytes = telemetry.vram.byCategory?.['scene-texture'] ?? 0;
      if (sceneTexture) sceneTexture.textContent = sceneTextureBytes > 0 ? mb(sceneTextureBytes) : '-';
      const canvas = sparkRef.current;
      const context = canvas?.getContext('2d');
      if (canvas && context) {
        const samples = telemetry.frameTimeStats.recentMs;
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.strokeStyle = '#6ee7c8'; context.lineWidth = 1.5; context.beginPath();
        const max = Math.max(33, ...samples);
        samples.forEach((sample, index) => {
          const x = samples.length < 2 ? 0 : index * (canvas.width - 1) / (samples.length - 1);
          const y = canvas.height - 2 - sample / max * (canvas.height - 4);
          if (index === 0) context.moveTo(x, y); else context.lineTo(x, y);
        });
        context.stroke();
      }
    }, 250);
    return () => { unsubscribe(); window.clearInterval(timer); };
  }, [viewer, capabilities]);

  async function copyCaps() {
    await navigator.clipboard?.writeText(capsJson);
  }
  const adapter = capabilities.adapterInfo;
  const hasSubgroups = capabilities.enabledFeatures.includes('subgroups');
  return <aside className="hud" ref={rootRef} aria-label="Performance telemetry">
    <div className="hud-header"><div><span className="eyebrow">LIVE TELEMETRY</span><h2>Performance HUD</h2></div><span className="live-dot">LIVE</span></div>
    <section className="hud-section"><h3>Runtime</h3><div className="metric-grid">
      <Metric label="Isolation" id="isolated" /><Metric label="Host" id="host" /><Metric label="Limits" id="limits" /><Metric label="Scheduler" id="scheduler" /><Metric label="Submits / sec" id="submits" />
    </div></section>
    <section className="hud-section"><h3>Decoders</h3><div className="metric-grid"><Metric label="LAZ" id="decoderLaz"/><Metric label="Draco" id="decoderDraco"/><Metric label="Meshopt" id="decoderMeshopt"/><Metric label="SOG" id="decoderSog"/><Metric label="KTX2" id="decoderKtx2"/></div></section>
    <section className="hud-section"><h3>Adapter</h3><div className="metric-grid">
      <StaticMetric label="Vendor" value={adapter.vendor} /><StaticMetric label="Architecture" value={adapter.architecture} /><StaticMetric label="Description" value={adapter.description} />
      <StaticMetric label="Fallback adapter" value={capabilities.isFallbackAdapter ? 'Yes' : 'No'} /><StaticMetric label="timestamp-query" value={capabilities.timestampQuerySupported ? 'Supported' : 'Unavailable'} />
      <StaticMetric label="subgroups" value={hasSubgroups ? 'Supported' : 'Unavailable'} />
      <Metric label="Compressed texture format" id="compressedTextureFormat" />
      <StaticMetric label="Features requested / enabled" value={`${capabilities.requestedFeatures.length} / ${capabilities.enabledFeatures.length}`} />
    </div></section>
    <section className="hud-section"><h3>Frame timing</h3><div className="metric-grid"><Metric label="CPU encode" id="cpu" /><Metric label="rAF interval" id="raf" /><Metric label="GPU total" id="gpu" /><Metric label="Scene pass" id="sceneGpu" /><Metric label="EDL pass" id="edlGpu" /><Metric label="Splat order" id="splatOrderGpu" /><Metric label="Splat sort" id="splatSortGpu" /><Metric label="Splat project" id="splatProjectGpu" /><Metric label="Splat raster" id="splatRasterGpu" /><Metric label="Upscale pass" id="upscaleGpu" /><Metric label="Overlay pass" id="overlayGpu" /><Metric label="p50" id="p50"/><Metric label="p95" id="p95"/><Metric label="p99" id="p99"/><Metric label="> 33 ms frames" id="slow"/></div><canvas className="sparkline" ref={sparkRef} width={260} height={44} aria-label="Recent frame time sparkline" /></section>
    <section className="hud-section"><h3>Budget &amp; Streaming</h3><div className="metric-grid"><Metric label="Physical / Budget" id="budgetPhysical"/><Metric label="Point occupancy" id="pointOccupancy"/><Metric label="Mesh occupancy" id="meshOccupancy"/><Metric label="Point nodes / Rendered pts | Total" id="pointNodes"/><Metric label="Mesh tiles / Draws / Parts" id="meshTiles"/><Metric label="Load queue / Upload MB" id="loadQueue"/><Metric label="LRU evictions total / per sec" id="lru"/><Metric label="Bundle records / Reuse %" id="bundle"/><Metric label="ChunkTable used / capacity" id="chunkTable"/><Metric label="Arena reallocs" id="arenaReallocs"/><Metric label="Texture atlas layers used / capacity" id="textureLayers"/><Metric label="Compressed texture atlas layers used / capacity" id="compressedTextureLayers"/><Metric label="External tilesets / max depth / failures" id="externalTilesets"/></div></section>
    <section className="hud-section"><h3>3DGS</h3><div className="metric-grid"><Metric label="Splat stream" id="splatStreamStatus"/><Metric label="Splat budget" id="splatBudgetStatus"/><Metric label="Total" id="splatTotal"/><Metric label="Streamed dataset splats" id="splatDatasetTotal"/><Metric label="Resident pages" id="splatResidentPages"/><Metric label="Active pages" id="splatActivePages"/><Metric label="Logical slots in use" id="splatLogicalSlots"/><Metric label="Refinements blocked by budget" id="splatRefineBlocked"/><Metric label="Streaming sort backend" id="splatSortBackend"/><Metric label="LOD cutovers total" id="splatCutovers"/><Metric label="Streaming evictions total" id="splatStreamingEvictions"/><Metric label="Pending retire pages" id="splatPendingRetirePages"/><Metric label="Splat upload bytes this frame" id="splatUploadBytes"/><Metric label="Visible / Culled" id="splatVisible"/><Metric label="Quad area / Overdraw" id="splatArea"/><Metric label="Actual SH" id="splatSh"/><Metric label="Sort ms / Upload ms" id="splatSortUpload"/><Metric label="Sorts/sec / Skip %" id="splatRateSkip"/><Metric label="Order staleness (frames)" id="splatStaleness"/><Metric label="Loaded asset" id="splatAsset"/></div></section>
    <section className="hud-section"><h3>Workload</h3><div className="metric-grid"><Metric label="Scene" id="scene"/><Metric label="Draw calls" id="draws"/><Metric label="Vertices" id="vertices"/><Metric label="Instances" id="instances"/><Metric label="Points" id="points"/><Metric label="Canvas" id="canvas"/><Metric label="Internal" id="internal"/><Metric label="Scale" id="scale"/><Metric label="RT reallocations" id="rt"/></div></section>
    <section className="hud-section"><h3>Memory & recovery</h3><div className="metric-grid"><Metric label="Estimated VRAM" id="vram"/><Metric label="Scene textures" id="sceneTextureVram"/><Metric label="JS heap" id="heap"/><Metric label="Uncaptured errors" id="errors"/><Metric label="Device lost" id="lost"/><Metric label="Recoveries" id="recovered"/></div><p className="submetric" data-metric="vramCategories">none</p><p className="submetric error-text" data-metric="lastError">none</p><p className="submetric" data-metric="diagnostics">none</p></section>
    <div className="hud-actions"><button onClick={() => void copyCaps()}>Copy CapabilityReport JSON</button><button onClick={() => saveJson('webviewer-capabilities.json', capabilities)}>Download JSON</button></div>
  </aside>;
}
function Metric({ label, id }: { label: string; id: string }) { return <div className="metric"><span>{label}</span><strong data-metric={id}>-</strong></div>; }
function StaticMetric({ label, value }: { label: string; value: unknown }) { return <div className="metric"><span>{label}</span><strong>{value === undefined ? 'N/A' : String(value)}</strong></div>; }

