import { createViewer } from '/src/index.ts';
import { initialSettings } from '/src/api/settings.ts';
import { Camera64 } from '/src/camera/camera64.ts';
import { requestDevice } from '/src/gpu/device.ts';
import { Renderer } from '/src/gpu/renderer.ts';
import { FeatureIds } from '/src/mesh/featureState.ts';
import { decodeGlb } from '/src/mesh/glbLoader.ts';
import { loadCopc } from '/src/pointcloud/copcLoader.ts';
import { boundingSphere } from '/src/scene/streamingGeometry.ts';
import { DecodePool } from '/src/workers/decode.ts';

const fixture = (name) => '/test/fixtures/phase1b/' + name;
const getBlob = async (name) => (await fetch(fixture(name))).blob();
const getBytes = async (name) => new Uint8Array(await (await getBlob(name)).arrayBuffer());
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const require = (condition, message) => { if (!condition) throw new Error(message); };

async function until(check, description, timeout = 12000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const value = check();
    if (value) return value;
    await pause(25);
  }
  throw new Error('Timed out waiting for ' + description);
}

function makeCanvas(width = 384, height = 256) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  document.body.append(canvas);
  return canvas;
}

async function runSogWorker(request) {
  const worker = new Worker(new URL('./phase1b-webp.worker.mjs', import.meta.url), { type: 'module' });
  try {
    return await new Promise((resolve, reject) => {
      worker.onerror = (event) => reject(new Error(event.message));
      worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data);
      worker.postMessage(request);
    });
  } finally {
    worker.terminate();
  }
}

async function exactWebp() {
  const [blob, rgba] = await Promise.all([getBlob('exact-alpha.webp'), getBytes('exact-alpha.rgba')]);
  const paths = [];
  let fallbackBitExact = false;
  for (const fallback of [false, true]) {
    const image = await runSogWorker({ kind: 'webp', blob, fallback });
    const backend = fallback ? 'imageDecoder' : 'webgl2';
    require(image.backend === backend, 'Expected ' + backend + ' WebP decoding, got ' + image.backend);
    const exact = rgba.every((value, i) => value === image.rgba[i]);
    require(image.width === 4 && image.height === 2 && image.rgba.length === rgba.length, backend + ' dimensions differ.');
    if (fallback) {
      // ImageDecoder may premultiply before copyTo, even with straight alpha requested.
      require(rgba.every((value, i) => (i % 4 !== 3 && rgba[i | 3] !== 255) || value === image.rgba[i]),
        'ImageDecoder must preserve alpha and opaque pixel colors.');
      fallbackBitExact = exact;
    } else {
      require(exact, 'WebGL2 WebP bytes differ: ' + JSON.stringify({ expected: [...rgba], decoded: [...image.rgba] }));
    }
    paths.push(backend);
  }
  return { alpha: [...rgba.filter((_value, i) => i % 4 === 3)], paths, fallbackBitExact };
}

async function sogPlyParity() {
  const [sogBlob, plyBlob] = await Promise.all([getBlob('example.sog'), getBlob('equivalent.ply')]);
  const { sog, ply, backends } = await runSogWorker({ kind: 'parity', sog: sogBlob, ply: plyBlob });
  require(backends.length === 1 && backends[0] === 'webgl2', 'SOG parity did not use WebGL2 WebP decoding.');
  for (const [key, stream] of [['a', 'positions, colors and opacity'], ['b', 'log scales and quaternions'], ['c', 'spherical harmonics']]) {
    require(sog[key] && ply[key] && sog[key].length === ply[key].length && sog[key].every((value, i) => value === ply[key][i]),
      'SOG and PLY streams differ for ' + stream);
  }
  return sog.count;
}

async function assetChecks() {
  const canvas = makeCanvas();
  const viewer = await createViewer({ canvas, hostMode: 'worker', limitsMode: 'default', initialScene: 'city_hlod' });
  require(viewer.capabilities.supported && viewer.capabilities.hostModeActual === 'worker', viewer.capabilities.reason || 'No worker host.');
  const events = new Map();
  viewer.onAssetLoad((event) => { if (!events.has(event.layerId)) events.set(event.layerId, event); });
  const send = (type, fields) => viewer.dispatch({ type, ...fields });
  const remove = (id) => send('removeLayer', { id });
  const add = async (id, name, kind, local = false) => {
    const source = local ? { type: 'file', name, file: await getBlob(name) } : { type: 'url', url: fixture(name) };
    send('addLayer', { id, kind, source });
    const event = await until(() => events.get(id), name);
    require(event.ok, JSON.stringify(event));
    return event;
  };
  const frame = (check, description) => until(() => {
    const t = viewer.getLatestTelemetry();
    require(!t?.uncapturedErrorCount && !t?.shaderDiagnostics.length, JSON.stringify(t?.lastError ?? t?.shaderDiagnostics));
    return t && check(t) && t;
  }, description);
  const camera = (z) => send('cameraFlyTo', { position: [0, 0, z], target: [0, 0, 0], durationMs: 0 });
  try {
    viewer.getSnapshot().layers.forEach(({ id }) => remove(id));
    camera(4);
    const p7 = await add('copc-url', 'points-7.copc.laz', 'points');
    require(p7.format === 'copc' && p7.compression[0] === 'laz', JSON.stringify(p7));
    await frame((t) => t.budget?.pointDatasetTotal === 3 && t.budget?.renderedPoints === 3, 'URL LAZ points');
    remove('copc-url');
    const p8 = await add('copc-blob', 'points-8.copc.laz', 'points', true);
    require(p8.formatVersion === 'copc-1.0', JSON.stringify(p8));
    const both = await frame((t) => t.budget?.pointDatasetTotal === 3 && t.budget?.renderedPoints === 3, 'local LAZ points');
    remove('copc-blob');
    await add('pdrf6', 'points-6.copc.laz', 'points', true);
    await frame((t) => t.timestamp > both.timestamp && t.budget?.pointDatasetTotal === 3 && t.budget?.renderedPoints === 3,
      'streamed PDRF 6 point chunk');
    remove('pdrf6');
    const sog = await add('bundle', 'example.sog', 'splats', true);
    require(sog.formatVersion === 'sog-v2' && sog.splatCount === 8, JSON.stringify(sog));
    await frame((t) => t.splat?.totalSplats === 8, 'SOG splat streams');
    remove('bundle');
    const unbundled = await add('planes', 'sog/meta.json', 'mesh');
    require(unbundled.format === 'sog' && viewer.getSnapshot().layers.find(({ id }) => id === 'planes').kind === 'splats',
      'JSON content did not override the guessed kind.');
    remove('planes');
    const lodged = await add('lod', 'lod-meta.json', 'splats');
    require(lodged.formatVersion === 'streamed-sog-v1' && lodged.splatCount === 11, JSON.stringify(lodged));
    await frame((t) => t.splat?.totalSplats === 9, 'high-detail streamed SOG');
    camera(5000);
    await frame((t) => t.splat?.totalSplats === 3, 'camera-distant SOG LOD');
    remove('lod');
    camera(4);
    const draco = await add('draco', 'draco.glb', 'mesh', true);
    require(draco.compression[0] === 'draco' && draco.textureCount === 1 && draco.bounds.min[0] === 99, JSON.stringify(draco));
    remove('draco');
    const meshopt = await add('meshopt', 'meshopt.glb', 'mesh');
    require(meshopt.compression[0] === 'meshopt' && meshopt.textureCount === 1, JSON.stringify(meshopt));
    await frame((t) => t.budget?.textureLayersUsed === 1 && t.budget?.renderedMeshParts > 0, 'drawn Meshopt texture');
    remove('meshopt');
    const masked = await add('mask', 'mask.glb', 'mesh');
    require(masked.textureCount === 1, JSON.stringify(masked));
    await frame((t) => t.budget?.renderedMeshParts === 1 && t.budget?.textureLayersUsed === 1, 'WebP MASK material');
    const [left, right] = await Promise.all([viewer.pick(0.44, 0.53), viewer.pick(0.56, 0.53)]);
    require(!left.hit && right.layerId === 'mask', 'Alpha-masked picks: ' + JSON.stringify({ left, right }));
    remove('mask');
    const localTiles = { type: 'file', name: 'tileset.json', file: await getBlob('tiles/tileset.json') };
    send('addLayer', { id: 'local-tiles', kind: 'mesh', source: localTiles });
    const rejected = await until(() => events.get('local-tiles'), 'local tileset rejection');
    require(!rejected.ok && rejected.code === 'unsupported_format' && rejected.message.includes('require a URL'),
      JSON.stringify(rejected));
    remove('local-tiles');
    const nested = await add('nested', 'tiles/tileset.json', 'mesh');
    require(nested.format === '3dtiles' && nested.formatVersion === 'tileset-1.1' && !Object.hasOwn(nested, 'textureCount'),
      JSON.stringify(nested));
    const expanded = await frame((t) => t.budget?.externalTilesetsExpanded === 2 && t.budget?.residentMeshTiles === 2, 'nested 3D Tiles');
    require(expanded.budget.externalTilesetMaxDepth === 2 && expanded.budget.externalTilesetFailures === 0 &&
      expanded.budget.renderedMeshParts === 1, JSON.stringify(expanded.budget));
    const caps = viewer.capabilities.decoders;
    require(['laz', 'draco', 'meshopt', 'sog'].every((name) => caps[name].status === 'ready') &&
      caps.ktx2.status === 'available', JSON.stringify(caps));
    return { points: both.budget.renderedPoints, sog: sog.splatCount, lod: [9, 3], textures: meshopt.textureCount,
      expansions: expanded.budget.externalTilesetsExpanded, decoders: Object.keys(caps), uncapturedErrors: 0 };
  } finally {
    viewer.dispose();
    canvas.remove();
  }
}

async function texturePixels() {
  const canvas = makeCanvas();
  const { device, format } = await requestDevice({
    hostModeRequested: 'main', hostModeActual: 'main', limitsMode: 'default', powerPreference: 'low',
  });
  require(device && format, 'No WebGPU available for texture readback.');
  const errors = [];
  const pool = new DecodePool([]);
  const renderer = new Renderer(device, format, null, false, () => {}, {
    decoder: pool, ids: new FeatureIds(), ready() {}, error: (_content, error) => errors.push(String(error)),
  });
  device.addEventListener('uncapturederror', ({ error }) => errors.push(error.message));
  const textures = new Map();
  const create = renderer.tracker.createTexture.bind(renderer.tracker);
  renderer.tracker.createTexture = async (description, ...args) => {
    const texture = await create(description, ...args);
    textures.set(description.label, texture);
    return texture;
  };
  const row = Math.ceil(canvas.width * 4 / 256) * 256;
  const capture = async (name) => {
    const buffer = device.createBuffer({ size: row * canvas.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: textures.get(name) }, { buffer, bytesPerRow: row }, [canvas.width, canvas.height]);
    device.queue.submit([encoder.finish()]);
    try {
      await buffer.mapAsync(GPUMapMode.READ);
      return new Uint8Array(buffer.getMappedRange().slice(0));
    } finally {
      buffer.destroy();
    }
  };
  const meshNode = async (name) => {
    const mesh = await decodeGlb(await getBytes(name));
    return { id: name, lodLevel: 0, bounds: mesh.bounds, sphere: boundingSphere(mesh.bounds), error: 0,
      content: { kind: 'decoded', mesh, tileUri: name }, children: [] };
  };
  try {
    const settings = initialSettings({ scene: 'city_hlod', edlEnabled: true });
    const camera = new Camera64();
    camera.setOrbit(0, 0);
    camera.focusAabb([-1, -1, 0], [1, 1, 0], canvas.width / canvas.height);
    const untextured = await meshNode('plain.glb');
    const textured = await meshNode('textured.glb');
    const point = await loadCopc({ kind: 'blob', blob: await getBlob('points-6.copc.laz') });
    const assets = { mesh: untextured, point };
    const diagnostics = [];
    await renderer.initialize(diagnostics);
    renderer.attach(canvas);
    await renderer.prepare(canvas.width, canvas.height, settings, canvas, null, diagnostics, assets);
    const render = () => renderer.render(camera, settings, 1, performance.now(), 'continuous', false, false, assets, null);
    const plain = await until(() => {
      const f = render();
      return f.budget.renderedMeshParts && f.budget.renderedPoints && f;
    }, 'untextured draw before atlas creation');
    require(renderer.tracker.snapshot().byCategory['scene-texture'] === 4 && !textures.has('Mesh base-color array'),
      'Allocated the atlas before a textured asset.');
    require(renderer.streaming.mesh.atlasBundleRecordCount === 0, 'Recorded an atlas-related bundle before activation.');
    assets.mesh = textured;
    const loaded = await until(() => {
      const f = render();
      return f.budget.textureLayersUsed === 1 && f.budget.renderedMeshParts && f;
    }, 'textured draw');
    require(loaded.budget.bundleRecordCount === plain.budget.bundleRecordCount + 1, JSON.stringify(loaded.budget));
    require(renderer.streaming.mesh.atlasBundleRecordCount === 1, 'Atlas activation must cause exactly one bundle recording.');
    for (let i = 0; i < 4; i++) {
      const f = render();
      require(f.budget.bundleRecordCount === loaded.budget.bundleRecordCount &&
        renderer.streaming.mesh.atlasBundleRecordCount === 1, 'The unchanged atlas or mesh batches caused another recording.');
    }
    require(loaded.budget.textureLayersCapacity === 48 && textures.get('Mesh base-color array').mipLevelCount === 10,
      'Unexpected texture array dimensions.');
    const color = await capture('Internal color A');
    const edl = await capture('Internal color B');
    let grayPixels = 0, edlMask = 0;
    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        const i = y * row + 4 * x;
        if (color[i] !== 128 || color[i + 1] !== 128 || color[i + 2] !== 128) continue;
        grayPixels++;
        if (color[i + 3] === 0 && color.subarray(i, i + 4).every((value, c) => value === edl[i + c])) edlMask++;
      }
    }
    require(grayPixels > 100 && grayPixels === edlMask && errors.length === 0 && diagnostics.length === 0,
      JSON.stringify({ grayPixels, edlMask, errors, diagnostics }));
    return { grayPixels, edlMask, atlasBundleRecords: renderer.streaming.mesh.atlasBundleRecordCount };
  } finally {
    pool.dispose();
    renderer.dispose();
    device.destroy();
    canvas.remove();
  }
}

export async function regression(baselines, verifyTiming = true) {
  const measure = async (baseline) => {
    const { config, settings, resolution, environment } = baseline;
    const warmupSeconds = Math.max(config.warmupSeconds, 6);
    const canvas = makeCanvas(resolution.canvasWidth, resolution.canvasHeight);
    const viewer = await createViewer({
      canvas, hostMode: 'worker', limitsMode: 'default', powerPreference: environment.powerPreference,
      initialScene: settings.scene, initialSplatCount: settings.splatCount, initialScale: settings.interactingScale,
    });
    try {
      require(viewer.capabilities.supported && viewer.capabilities.limitsMode === 'default', 'No default-limit WebGPU.');
      let texturePeak = 0;
      const budgetSamples = [];
      let steadySamplingAt = Infinity;
      const stop = viewer.onTelemetry((t) => {
        texturePeak = Math.max(texturePeak, t.vram.byCategory['scene-texture'] ?? 0);
        if (t.budget && performance.now() >= steadySamplingAt) budgetSamples.push(t.budget);
      });
      viewer.dispatch({ type: 'setSettings', patch: { ...settings, continuous: false } });
      await until(() => {
        const t = viewer.getLatestTelemetry();
        return t?.budget && t.schedulerState === 'idle' && t.resolution.canvasWidth === resolution.canvasWidth &&
          t.resolution.canvasHeight === resolution.canvasHeight && (!config.splatCount || settings.scene !== 'integrated' ||
            t.splat?.totalSplats === config.splatCount);
      }, 'settled benchmark allocations');
      const result = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timed out running ' + config.runOrderLabel)),
          (warmupSeconds + config.durationSeconds + 20) * 1000);
        const off = viewer.onBenchmarkComplete((value) => { clearTimeout(timeout); off(); resolve(value); });
        steadySamplingAt = performance.now() + (warmupSeconds + config.durationSeconds * 0.5) * 1000;
        viewer.dispatch({ type: 'startBenchmark', config: { ...config, warmupSeconds, path: 'layers' } });
      });
      stop();
      const referenceScene = baseline.passGpuMs.scene.p95;
      const scene = result.passGpuMs.scene.p95;
      const adapter = result.environment.adapterInfo;
      const expectedAdapter = environment.adapterInfo;
      const equivalentAdapter = adapter.vendor === expectedAdapter.vendor && adapter.architecture === expectedAdapter.architecture;
      const stableRecords = budgetSamples.filter((sample) => sample.meshDrawCalls === result.budget?.meshDrawCallsMax)
        .map((sample) => sample.bundleRecordCount);
      const bundleStable = stableRecords.length >= 3 && stableRecords.every((count) => count === result.budget.bundleRecordCount);
      const measurement = { condition: config.runOrderLabel, equivalentAdapter, adapter: [adapter.vendor, adapter.architecture],
        frame: [baseline.frameTimeMs.p95, result.frameTimeMs.p95], scene: [referenceScene, scene],
        vram: [baseline.vramPeakBytes, result.vramPeakBytes], texturePeak, errors: result.uncapturedErrorCount,
        allocations: result.rtAllocationDelta, bundleRecords: result.budget?.bundleRecordCount, stableBundleSamples: stableRecords.length };
      require(equivalentAdapter && result.config.path === 'layers' && scene !== null && referenceScene !== null &&
        result.vramPeakBytes <= baseline.vramPeakBytes + 10 * 1024 * 1024 && texturePeak <= 4 &&
        result.uncapturedErrorCount === 0 && result.rtAllocationDelta === 0 && !result.deviceLostDuringRun && bundleStable,
      'Phase 0-C structural regression: ' + JSON.stringify(measurement));
      return measurement;
    } finally {
      viewer.dispose();
      canvas.remove();
      await pause(150);
    }
  };
  const validTiming = ({ frame, scene }) => frame[1] <= frame[0] * 1.03 &&
    scene[1] <= Math.max(scene[0] * 1.05, scene[0] + 0.20);
  const samples = baselines.map(() => []);
  const runs = verifyTiming ? 3 : 1;
  // Collect the same number of warmed samples for every scenario, independent of results.
  for (let run = 0; run < runs; run++) {
    for (const [i, baseline] of baselines.entries()) samples[i].push(await measure(baseline));
  }
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  return samples.map((group) => {
    const first = group[0];
    const timingSamples = {
      frame: group.map(({ frame }) => frame[1]),
      scene: group.map(({ scene }) => scene[1]),
    };
    const measurement = { ...first, frame: [first.frame[0], median(timingSamples.frame)],
      scene: [first.scene[0], median(timingSamples.scene)], timingSamples,
      vram: [first.vram[0], Math.max(...group.map(({ vram }) => vram[1]))],
      texturePeak: Math.max(...group.map(({ texturePeak }) => texturePeak)),
      stableBundleSamples: Math.min(...group.map(({ stableBundleSamples }) => stableBundleSamples)),
    };
    require(!verifyTiming || validTiming(measurement), 'Phase 0-C timing regression: ' + JSON.stringify(measurement));
    return measurement;
  });
}

export async function runPhase1b(baselines) {
  const webp = await exactWebp();
  const parityCount = await sogPlyParity();
  const assets = await assetChecks();
  const pixels = await texturePixels();
  return { webp, parityCount, assets, pixels, regression: await regression(baselines) };
}
