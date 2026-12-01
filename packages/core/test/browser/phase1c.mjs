import { createViewer } from '/src/index.ts';
import { initialSettings } from '/src/api/settings.ts';
import { Camera64 } from '/src/camera/camera64.ts';
import { MAX_SCAN_ELEMENTS } from '/src/gpu/arenaAllocator.ts';
import { requestDevice } from '/src/gpu/device.ts';
import { Renderer } from '/src/gpu/renderer.ts';
import { FeatureIds } from '/src/mesh/featureState.ts';
import { decodeGlb } from '/src/mesh/glbLoader.ts';
import { loadCopc } from '/src/pointcloud/copcLoader.ts';
import { boundingSphere } from '/src/scene/streamingGeometry.ts';
import { MAX_ACTIVE_PAGES, MAX_LOGICAL_PAGES, SUB_PAGE_ELEMENTS } from '/src/splat/subPageAllocator.ts';
import { DecodePool } from '/src/workers/decode.ts';
import { regression } from './phase1b.mjs';

const fixture = (name) => '/test/fixtures/phase1c/' + name;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const require = (condition, message) => { if (!condition) throw new Error(message); };
const pageBudget = 8 * 1024 * 1024;
const compressedBytes = 349_552, rgbaBytes = 1_398_100;

function canvas() {
  const result = document.createElement('canvas');
  result.width = 384;
  result.height = 256;
  document.body.append(result);
  return result;
}

async function until(check, description, timeout = 15000) {
  const deadline = performance.now() + timeout;
  do {
    const result = check();
    if (result) return result;
    await pause(25);
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

async function workerChecks() {
  const surface = canvas();
  const viewer = await createViewer({ canvas: surface, hostMode: 'worker', limitsMode: 'default', initialScene: 'city_hlod' });
  const events = new Map();
  let maxUpload = 0, maxPages = 0, maxPending = 0, maxOverlaps = 0, overlapSamples = 0, lastError;
  viewer.onAssetLoad((event) => {
    events.set(event.layerId, event);
    if (!event.ok) lastError = JSON.stringify(event);
  });
  viewer.onTelemetry((t) => {
    const splat = t.splat;
    maxUpload = Math.max(maxUpload, t.budget?.uploadBytesThisFrame ?? 0);
    maxPages = Math.max(maxPages, splat?.activePages ?? 0);
    maxPending = Math.max(maxPending, splat?.pendingRetirePages ?? 0);
    if (splat?.datasetTotalSplats !== undefined) {
      overlapSamples++;
      maxOverlaps = Math.max(maxOverlaps, splat.ancestorDescendantOverlaps ?? Infinity);
    }
    if (t.uncapturedErrorCount || t.shaderDiagnostics.length || t.lastError) lastError = JSON.stringify(t);
    if ((splat?.logicalSlotsInUse ?? 0) > MAX_LOGICAL_PAGES || maxPages > MAX_ACTIVE_PAGES || maxUpload > pageBudget ||
        (splat?.totalSplats ?? 0) > MAX_SCAN_ELEMENTS) lastError = 'Exceeded an upload or streaming capacity.';
  });
  const frame = (test, name) => until(() => {
    require(!lastError, lastError);
    const latest = viewer.getLatestTelemetry();
    return latest && test(latest) && latest;
  }, name + ' ' + JSON.stringify(viewer.getLatestTelemetry()?.splat));
  const add = async (name, kind, path = fixture(name)) => {
    const id = name.replace(/\W/g, '-');
    events.delete(id);
    viewer.dispatch({ type: 'addLayer', id, kind, source: { type: 'url', url: path } });
    const event = await until(() => events.get(id), name + ' load event');
    require(event.ok, JSON.stringify(event));
    return { id, event };
  };
  const move = (x, y, z) => viewer.dispatch({ type: 'cameraFlyTo', position: [x, y, z], target: [x, y, 0], durationMs: 0 });
  const remove = (id) => viewer.dispatch({ type: 'removeLayer', id });
  try {
    require(viewer.capabilities.supported && viewer.capabilities.hostModeActual === 'worker', 'Render worker or WebGPU unavailable.');
    require(viewer.capabilities.compressedTextureFormat === 'bc7-rgba-unorm', 'Browser regression requires a BC7-capable WebGPU adapter.');
    for (const { id } of viewer.getSnapshot().layers) remove(id);
    viewer.dispatch({ type: 'setSettings', patch: { splatSortBackend: 'cpu', splatSortThrottleHz: 30, splatShDegree: 3 } });
    move(0, 0, 4);
    for (const name of ['flat-lod-meta.json', 'hierarchical-lod-meta.json']) {
      const { id, event } = await add(name, 'splats');
      require(event.splatCount === 12, JSON.stringify(event));
      const fine = await frame((t) => t.splat?.loadedAssetName?.includes(name) && t.splat.totalSplats === 9 &&
        t.splat.visibleSplats > 0 && t.splat.pendingRetirePages === 0, name + ' fine LOD');
      require(fine.splat.sortBackend === 'gpu' && fine.splat.actualShDegree === 3, JSON.stringify(fine.splat));
      require(fine.splat.activePages === (name.startsWith('flat') ? 2 : 4), JSON.stringify(fine.splat));
      move(0, 0, 5000);
      await frame((t) => t.timestamp > fine.timestamp && t.splat?.totalSplats === 4 && t.splat.pendingRetirePages === 0, name + ' coarse LOD');
      remove(id);
      await frame((t) => t.splat === null, 'cleared Streamed SOG layer');
      move(0, 0, 4);
    }
    const { id, event } = await add('synthetic-lod-meta.json', 'splats');
    require(event.splatCount === 12_000_000, JSON.stringify(event));
    move(6, -6, 11);
    const begin = await frame((t) => t.splat?.datasetTotalSplats === 12_000_000 && t.splat.cutoversTotal >= 3 &&
      t.splat.totalSplats > 300_000 && t.schedulerState === 'idle' && t.submitsPerSec === 0 &&
      t.splat.pendingRetirePages === 0, 'synthetic refined pages');
    const count = begin.budget.arenaReallocationCount;
    viewer.dispatch({ type: 'setSettings', patch: { splatShDegree: 0 } });
    const lower = await frame((t) => t.timestamp > begin.timestamp && t.splat?.actualShDegree === 0 &&
      t.splat.splatUploadBytesThisFrame === 0, 'SH0 pipeline switch');
    require(lower.splat.cutoversTotal === begin.splat.cutoversTotal, JSON.stringify(lower.splat));
    viewer.dispatch({ type: 'setSettings', patch: { splatShDegree: 3 } });
    await frame((t) => t.timestamp > lower.timestamp && t.splat?.actualShDegree === 3, 'SH3 resident restream');

    let cutovers = begin.splat.cutoversTotal;
    for (let i = 1; i < 9; i++) {
      move(6 + i % 8 * 16, -6 - (i >> 3) * 16, 11);
      const moved = await frame((t) => t.splat?.cutoversTotal > cutovers && t.splat.totalSplats > 300_000 &&
        t.splat.pendingRetirePages === 0, 'synthetic camera cutover ' + i);
      cutovers = moved.splat.cutoversTotal;
      require(moved.budget.arenaReallocationCount === count, JSON.stringify(moved.budget));
    }
    const idle = await frame((t) => t.schedulerState === 'idle' && t.submitsPerSec === 0 && t.splat?.pendingRetirePages === 0 &&
      t.splat.streamingEvictionsTotal > 0 && t.splat.splatUploadBytesThisFrame === 0, 'settled synthetic streaming with evictions');
    await pause(200);
    require(viewer.getLatestTelemetry().timestamp === idle.timestamp, 'Idle splat scene kept scheduling frames.');
    // Upload and retirement can complete between telemetry packets. The fresh
    // fine cut verifies the upload, and the idle gate verifies retirement drains.
    require(idle.budget.arenaReallocationCount === count, JSON.stringify(idle.splat));
    remove(id);

    move(0, 0, 4);
    viewer.dispatch({ type: 'setSettings', patch: { splatCount: 100_000 } });
    viewer.dispatch({ type: 'addLayer', id: 'static-splats', kind: 'splats', source: { type: 'synthetic', preset: 'splats' } });
    await until(() => events.get('static-splats')?.ok, 'static splat layer');
    const point = await add('points-6.copc.laz', 'points', '/test/fixtures/phase1b/points-6.copc.laz');
    const mixed = await add('hierarchical-lod-meta.json', 'splats');
    const composite = await frame((t) => t.splat?.activePages === Math.ceil(100_000 / SUB_PAGE_ELEMENTS) + 4 &&
      t.splat.totalSplats === 100_009 && t.splat.pendingRetirePages === 0 && t.budget.renderedPoints === 3,
      'static subpages plus four streamed pages');
    viewer.dispatch({ type: 'setSettings', patch: { splatShDegree: 0 } });
    const compositeSh0 = await frame((t) => t.timestamp > composite.timestamp && t.splat?.actualShDegree === 0 &&
      t.splat.splatUploadBytesThisFrame === 0, 'mixed static streaming SH0');
    require(compositeSh0.splat.totalSplats === 100_009 && compositeSh0.budget.arenaReallocationCount ===
      composite.budget.arenaReallocationCount, JSON.stringify(compositeSh0));
    remove('static-splats');
    remove(point.id);
    remove(mixed.id);

    const masked = await add('uastc-mask.glb', 'mesh');
    require(masked.event.compression.includes('ktx2'), JSON.stringify(masked.event));
    await frame((t) => t.budget?.compressedTextureLayersUsed === 1 && t.budget.renderedMeshParts === 1, 'worker KTX2 mask');
    const [left, right] = await Promise.all([viewer.pick(0.44, 0.53), viewer.pick(0.56, 0.53)]);
    require(!left.hit && right.layerId === masked.id, JSON.stringify({ left, right }));
    require(viewer.capabilities.decoders.ktx2.status === 'ready' && !lastError, JSON.stringify(viewer.capabilities.decoders));
    require(overlapSamples > 0 && maxOverlaps === 0, 'Streamed SOG activated overlapping ancestor and descendant nodes.');
    return { count: idle.splat.datasetTotalSplats, cutovers: idle.splat.cutoversTotal, evictions: idle.splat.streamingEvictionsTotal,
      maxPages, maxPending, maxUpload, maxOverlaps, overlapSamples,
      arenaReallocationDelta: idle.budget.arenaReallocationCount - count, uncapturedErrors: 0 };
  } finally {
    viewer.dispose();
    surface.remove();
  }
}

async function textureChecks() {
  const surface = canvas();
  const { device, format, report } = await requestDevice({
    hostModeRequested: 'main', hostModeActual: 'main', limitsMode: 'default', powerPreference: 'low',
  });
  require(device && format && report.compressedTextureFormat === 'bc7-rgba-unorm', 'Native BC7 device unavailable.');
  const errors = [], diagnostics = [];
  const pool = new DecodePool([]);
  pool.ktx2Target = report.compressedTextureFormat;
  const renderer = new Renderer(device, format, null, false, () => {}, {
    decoder: pool, ids: new FeatureIds(), ready() {}, error: (_content, error) => errors.push(String(error)),
  });
  device.addEventListener('uncapturederror', ({ error }) => errors.push(error.message));
  const textures = new Map();
  const allocate = renderer.tracker.createTexture.bind(renderer.tracker);
  renderer.tracker.createTexture = async (description, ...args) => {
    const texture = await allocate(description, ...args);
    textures.set(description.label, texture);
    return texture;
  };
  const row = Math.ceil(surface.width * 4 / 256) * 256;
  const capture = async (label) => {
    const buffer = device.createBuffer({ size: row * surface.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: textures.get(label) }, { buffer, bytesPerRow: row }, [surface.width, surface.height]);
    device.queue.submit([encoder.finish()]);
    try {
      await buffer.mapAsync(GPUMapMode.READ);
      return new Uint8Array(buffer.getMappedRange().slice(0));
    } finally { buffer.destroy(); }
  };
  const load = async (name, path = fixture(name)) => {
    const bytes = new Uint8Array(await (await fetch(path)).arrayBuffer());
    const mesh = await decodeGlb(bytes, { ktx2Target: report.compressedTextureFormat });
    return { id: name, lodLevel: 0, bounds: mesh.bounds, sphere: boundingSphere(mesh.bounds), error: 0,
      children: [], content: { kind: 'decoded', mesh, tileUri: name } };
  };
  try {
    const settings = initialSettings({ scene: 'city_hlod', edlEnabled: true });
    const point = await loadCopc({ kind: 'blob', blob: await (await fetch('/test/fixtures/phase1b/points-6.copc.laz')).blob() });
    const plain = await load('plain.glb', '/test/fixtures/phase1b/plain.glb');
    const assets = { mesh: plain, point };
    const camera = new Camera64();
    camera.focusAabb([-1, -1, 0], [1, 1, 0], surface.width / surface.height);
    await renderer.initialize(diagnostics);
    renderer.attach(surface);
    await renderer.prepare(surface.width, surface.height, settings, surface, null, diagnostics, assets);
    const render = () => {
      require(!errors.length && !diagnostics.length, JSON.stringify({ errors, diagnostics }));
      return renderer.render(camera, settings, 1, performance.now(), 'continuous', false, false, assets);
    };
    const textured = async (name, compressed) => {
      assets.mesh = await load(name);
      const image = assets.mesh.content.mesh.primitives[0].material.image;
      require(image.kind === (compressed ? 'compressed' : 'rgba') && image.width === (compressed ? 512 : 256), JSON.stringify(image.kind));
      const byteCost = compressed ? compressedBytes : rgbaBytes;
      return until(() => {
        const f = render();
        return f.budget.renderedMeshParts > 0 && f.budget.renderedPoints > 0 &&
          f.budget.uploadBytesThisFrame >= byteCost && f;
      }, name + ' atlas activation and upload');
    };
    const untextured = await until(() => {
      const f = render();
      return f.budget.renderedMeshParts && f.budget.renderedPoints && f;
    }, 'untextured mesh and point cloud');
    require(renderer.tracker.snapshot().byCategory['scene-texture'] === 4 && renderer.streaming.mesh.atlasBundleRecordCount === 0,
      'Untextured scene must allocate one shared 4-byte texture.');
    const first = await textured('uastc-512.glb', true);
    const atlas = textures.get('Mesh compressed base-color array');
    require(first.budget.bundleRecordCount === untextured.budget.bundleRecordCount + 1 &&
      renderer.streaming.mesh.atlasBundleRecordCount === 1 &&
      first.budget.compressedTextureLayersCapacity === 191 && first.budget.textureLayersCapacity === 0 &&
      atlas.format === 'bc7-rgba-unorm' && atlas.mipLevelCount === 10 &&
      atlas.usage === (GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING), JSON.stringify(first.budget));
    require(renderer.tracker.snapshot().byCategory['scene-texture'] === 191 * compressedBytes + 4 &&
      Math.abs(4 * compressedBytes - rgbaBytes) < 128, 'Unexpected native texture footprint.');
    const pixel = async () => {
      const [source, edl] = await Promise.all([capture('Internal color A'), capture('Internal color B')]);
      let gray = 0;
      for (let i = 0; i < source.length; i += 4) {
        if (source[i] !== 128 || source[i + 1] !== 128 || source[i + 2] !== 128) continue;
        require(source[i + 3] === 0 && source.subarray(i, i + 4).every((value, j) => value === edl[i + j]), 'EDL modified a mesh pixel.');
        gray++;
      }
      require(gray > 100, 'Missing 0x80 gray pixels.');
      return gray;
    };
    const pixels = [await pixel()];
    for (const name of ['etc1s-512.glb', 'uastc-1024.glb']) {
      await textured(name, true);
      pixels.push(await pixel());
      require(renderer.streaming.mesh.atlasBundleRecordCount === 1, 'A reused compressed atlas re-recorded its bindings.');
    }
    const fallback = await textured('uastc-256.glb', false);
    require(fallback.budget.textureLayersUsed === 1 && fallback.budget.textureLayersCapacity === 16 &&
      renderer.streaming.mesh.atlasBundleRecordCount === 2 &&
      renderer.tracker.snapshot().byCategory['scene-texture'] === 191 * compressedBytes + 16 * rgbaBytes, JSON.stringify(fallback.budget));
    pixels.push(await pixel());
    for (let i = 0; i < 4; i++) require(render().budget.bundleRecordCount === fallback.budget.bundleRecordCount,
      'Stable atlas and mesh caused a bundle recording.');
    require(errors.length === 0 && diagnostics.length === 0, JSON.stringify({ errors, diagnostics }));
    return { pixels, nativeLayers: 191, rgbaLayers: 16, atlasBundleRecords: 2, uncapturedErrors: 0 };
  } finally {
    pool.dispose();
    renderer.dispose();
    device.destroy();
    surface.remove();
  }
}

export async function runPhase1c(phase0c, measured) {
  const streaming = await workerChecks();
  const textures = await textureChecks();
  return { streaming, textures, regression: measured ?? await regression(phase0c) };
}
