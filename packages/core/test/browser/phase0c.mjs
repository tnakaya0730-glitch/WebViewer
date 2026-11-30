import { createViewer } from '/src/index.ts';
import { initialSettings } from '/src/api/settings.ts';
import { Camera64 } from '/src/camera/camera64.ts';
import { requestDevice } from '/src/gpu/device.ts';
import { Renderer } from '/src/gpu/renderer.ts';
import { FeatureIds } from '/src/mesh/featureState.ts';
import { createSyntheticCityHlod } from '/src/mesh/syntheticCityHlod.ts';
import { POINTS_PER_PAGE } from '/src/pointcloud/pointPacking.ts';
import { resetSyntheticCamera } from '/src/scene/syntheticScenes.ts';
import { DecodePool } from '/src/workers/decode.ts';

const expect = (condition, message) => { if (!condition) throw new Error(message); };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function frame(viewer, check, description, timeout = 15_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = viewer.getLatestTelemetry();
    if (value && check(value)) return value;
    await pause(35);
  }
  const telemetry = viewer.getLatestTelemetry();
  throw new Error('Timed out waiting for ' + description + ': ' + JSON.stringify({
    budget: telemetry?.budget, splat: telemetry?.splat, lastError: telemetry?.lastError, diagnostics: telemetry?.shaderDiagnostics,
  }));
}

async function edlPixels() {
  const canvas = document.createElement('canvas');
  canvas.width = 384;
  canvas.height = 256;
  document.body.append(canvas);
  const { device, format } = await requestDevice({
    hostModeRequested: 'main', hostModeActual: 'main', limitsMode: 'default', powerPreference: 'low',
  });
  expect(device && format, 'WebGPU is unavailable for EDL pixel verification.');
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
  const capture = async (texture) => {
    const row = Math.ceil(canvas.width * 4 / 256) * 256;
    const buffer = device.createBuffer({ size: row * canvas.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: row }, [canvas.width, canvas.height]);
    device.queue.submit([encoder.finish()]);
    try {
      await buffer.mapAsync(GPUMapMode.READ);
      return new Uint8Array(buffer.getMappedRange().slice(0));
    } finally {
      buffer.destroy();
    }
  };
  try {
    const settings = initialSettings({ scene: 'point_octree', edlRadiusPx: 2, pointSizePx: 3 });
    const assets = { point: null, mesh: createSyntheticCityHlod() };
    const camera = new Camera64();
    resetSyntheticCamera(camera, settings);
    const diagnostics = [];
    await renderer.initialize(diagnostics);
    renderer.attach(canvas);
    await renderer.prepare(canvas.width, canvas.height, settings, canvas, null, diagnostics, assets);
    let rendered;
    for (let i = 0; i < 12; i++) {
      rendered = renderer.render(camera, settings, 1, performance.now(), 'continuous', false, false, assets, null);
      if (rendered.budget.renderedPoints > 50_000 && rendered.budget.meshDrawCalls > 1) break;
      await pause(25);
    }
    expect(rendered.budget.renderedPoints && rendered.budget.renderedMeshParts, 'No opaque mesh/point pixels to test.');
    const [off, on] = await Promise.all(['Internal color A', 'Internal color B'].map((key) => capture(textures.get(key))));
    let meshPixels = 0, changedMesh = 0, pointPixels = 0, changedPoints = 0;
    const row = Math.ceil(canvas.width * 4 / 256) * 256;
    const isMesh = (rgba, i) => rgba[i + 3] === 0 && (rgba[i] !== 6 || rgba[i + 1] !== 8 || rgba[i + 2] !== 14);
    for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
      const i = y * row + x * 4;
      const changed = off[i] !== on[i] || off[i + 1] !== on[i + 1] || off[i + 2] !== on[i + 2] || off[i + 3] !== on[i + 3];
      if (off[i + 3] === 255) {
        pointPixels++;
        changedPoints += Number(changed);
      } else if (isMesh(off, i)) {
        meshPixels++;
        changedMesh += Number(changed);
      }
    }
    expect(!errors.length, 'EDL pixel GPU errors: ' + errors.join(', '));
    expect(meshPixels > 0 && changedMesh === 0 && pointPixels > 0 && changedPoints > 0,
      'EDL opaque mask failed: ' + JSON.stringify({ meshPixels, changedMesh, pointPixels, changedPoints }));
    const { points, manager } = renderer.streaming;
    const residentPoints = [...manager.entries.values()].reduce((sum, { resident }) =>
      resident?.value.kind === 'point' ? sum + resident.value.batch.count : sum, 0);
    const allocatedPointCapacity = Math.round(points.capacity * points.occupancy);
    const pageFill = residentPoints / allocatedPointCapacity;
    expect(points.capacity === 1024 * POINTS_PER_PAGE && pageFill >= 0.5,
      'Packed point arena capacity or page utilization failed: ' + JSON.stringify({ capacity: points.capacity, pageFill }));
    const featureBuffer = renderer.streaming.features.buffer;
    const hidden = new Uint32Array(featureBuffer.size / 4);
    for (let i = 1; i < hidden.length; i += 2) hidden[i] = 1;
    device.queue.writeBuffer(featureBuffer, 0, hidden);
    renderer.render(camera, settings, 1, performance.now(), 'continuous', false, false, assets, null);
    const hiddenImage = await capture(textures.get('Internal color A'));
    let hiddenMeshPixels = 0;
    for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
      hiddenMeshPixels += Number(isMesh(hiddenImage, y * row + x * 4));
    }
    expect(!errors.length && hiddenMeshPixels === 0, 'Hidden mesh vertices contributed opaque pixels or GPU errors.');
    return { meshPixels, changedMesh, pointPixels, changedPoints, pageFill, hiddenMeshPixels };
  } finally {
    pool.dispose();
    renderer.dispose();
    device.destroy();
    canvas.remove();
  }
}

async function cityResidents() {
  const canvas = document.createElement('canvas');
  canvas.width = 960;
  canvas.height = 800;
  document.body.append(canvas);
  const NativeWorker = globalThis.Worker;
  let decodeWorkers = 0;
  let viewer;
  try {
    globalThis.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        if (String(args[0]).includes('decode.worker')) decodeWorkers++;
      }
    };
    viewer = await createViewer({ canvas, hostMode: 'main', limitsMode: 'default',
      initialScene: 'city_hlod', initialTileSsePx: 4, initialScale: 0.5, continuous: true });
  } finally {
    globalThis.Worker = NativeWorker;
    if (!viewer) canvas.remove();
  }
  try {
    expect(viewer.capabilities.supported && viewer.capabilities.hostModeActual === 'main' && decodeWorkers === 4,
      'Main host decode lane count was ' + decodeWorkers + '. ' + (viewer.capabilities.reason ?? ''));
    viewer.dispatch({ type: 'pointerOrbit', dx: 0, dy: 220 });
    viewer.dispatch({ type: 'pointerZoom', delta: 550 });
    const city = await frame(viewer, (t) => t.budget?.residentMeshTiles === 85 && t.budget?.renderedMeshParts === 50_000,
      'all 64 leaf tiles resident at the near city view');
    expect(city.uncapturedErrorCount === 0 && !city.lastError && city.budget.meshDrawCalls < 300,
      'Complete city residency exceeded the draw budget or caused a GPU error.');
    expect(city.passes.find(({ name }) => name === 'edl')?.gpuMs === null, 'EDL ran on the mesh-only city.');
    return { residentLeaves: 64, totalLeaves: 64, meshDrawCalls: city.budget.meshDrawCalls, decodeWorkers };
  } finally {
    viewer.dispose();
    canvas.remove();
  }
}

async function loadAsset(viewer, command, name) {
  let stop;
  let timeout;
  try {
    return await new Promise((resolve, reject) => {
      stop = viewer.onAssetLoad((event) => { if (event.name === name) resolve(event); });
      timeout = setTimeout(() => reject(new Error('No asset event for ' + name)), 7000);
      viewer.dispatch(command);
    });
  } finally {
    stop?.();
    clearTimeout(timeout);
  }
}

async function assetFixtures(viewer) {
  const path = '/test/fixtures/phase1b/points-7.copc.laz';
  const response = await fetch(path, { headers: { Range: 'bytes=704-767' } });
  expect(response.status === 206 && (await response.arrayBuffer()).byteLength === 64, 'Vite did not serve the COPC Range with 206.');
  const result = await loadAsset(viewer, { type: 'loadCopcUrl', url: path }, path);
  expect(result.ok && result.legacy === true && result.layerId === 'legacy-points' && result.compression?.includes('laz') && result.bounds.min[0] === -2,
    'Worker did not decode COPC: ' + JSON.stringify(result));
  await frame(viewer, (t) => t.budget?.pointDatasetTotal === 3 && t.budget?.renderedPoints === 3, 'loaded COPC telemetry');
  const invalid = await loadAsset(viewer, { type: 'loadCopcUrl', url: '/__core_smoke__' }, '/__core_smoke__');
  expect(!invalid.ok && invalid.code === 'network', 'A server without Range support did not notify a network error.');

  const file = await (await fetch('/test/browser/fixtures/triangle.glb')).blob();
  const glb = await loadAsset(viewer, { type: 'loadGlbFile', name: 'triangle.glb', file }, 'triangle.glb');
  expect(glb.ok && glb.bounds.min[0] === -1, 'Worker did not decode the GLB file: ' + JSON.stringify(glb));
  const loadedGlb = await frame(viewer, (t) => t.budget?.renderedMeshParts === 1, 'rendered GLB mesh');
  viewer.dispatch({ type: 'setFeatureHighlight', featureId: 0 });
  const tileset = 'test/browser/fixtures/tileset.json';
  const tiled = await loadAsset(viewer, { type: 'loadTilesetUrl', url: tileset }, tileset);
  expect(tiled.ok, 'Worker did not load the relative tileset URL: ' + JSON.stringify(tiled));
  await frame(viewer, (t) => t.timestamp > loadedGlb.timestamp && t.budget?.renderedMeshParts === 1, 'rendered 3D Tiles mesh');
  viewer.dispatch({ type: 'clearLoadedSceneAssets' });
  const cleared = await frame(viewer, (t) => t.budget?.pointDatasetTotal === 100_000_000 && t.budget?.renderedMeshParts > 1,
    'synthetic layers after clearing loaded assets');
  expect(cleared.uncapturedErrorCount === 0, 'Validation error while replacing assets.');
  return { copcStatus: response.status, noRangeCode: invalid.code, fileGlb: glb.ok, tileset: tiled.ok };
}

export async function runPhase0c(orbitSeconds = 13) {
  const pixels = await edlPixels();
  const city = await cityResidents();
  const canvas = document.createElement('canvas');
  canvas.width = 480;
  canvas.height = 300;
  document.body.append(canvas);
  const viewer = await createViewer({ canvas, hostMode: 'worker', limitsMode: 'default',
    initialScene: 'integrated', initialPointSsePx: 1, continuous: true });
  expect(viewer.capabilities.supported && viewer.capabilities.hostModeActual === 'worker' &&
    viewer.capabilities.limitsMode === 'default', 'Default-limit worker WebGPU is required: ' + viewer.capabilities.reason);
  try {
    const active = (t) => t.budget?.renderedPoints > 0 && t.budget?.meshDrawCalls > 0 && t.splat?.visibleSplats > 0;
    const initial = await frame(viewer, active, 'all three integrated layers');
    const check = (t) => {
      expect(t.uncapturedErrorCount === 0 && !t.lastError, 'GPU validation error: ' + t.lastError);
      expect(t.budget.meshDrawCalls < 300 && t.budget.renderedPoints <= viewer.getSettings().pointBudget && t.budget.pointDatasetTotal === 100_000_000,
        'Integrated draw budget failed: ' + JSON.stringify(t.budget));
      expect(t.budget.physicalBytes <= t.budget.vramBudgetBytes, 'Physical VRAM budget exceeded.');
      expect(t.budget.uploadBytesThisFrame <= 8 * 1024 * 1024, 'Upload slice exceeded 8 MiB.');
    };
    check(initial);
    const filled = await frame(viewer, (t) => active(t) && t.budget.renderedPoints >= 0.9 * viewer.getSettings().pointBudget,
      '90% point-budget utilization in the integrated view');
    check(filled);
    viewer.dispatch({ type: 'setSettings', patch: { edlEnabled: false, interactingScale: 0.5 } });
    const off = await frame(viewer, (t) => t.timestamp > initial.timestamp && t.resolution.activeScale === 0.5 &&
      t.passes.find(({ name }) => name === 'edl')?.gpuMs === null, 'EDL off');
    viewer.dispatch({ type: 'setSettings', patch: { edlEnabled: true, interactingScale: 0.75 } });
    const on = await frame(viewer, (t) => t.timestamp > off.timestamp && t.resolution.activeScale === 0.75 &&
      (!viewer.capabilities.timestampQuerySupported || t.passes.find(({ name }) => name === 'edl')?.gpuMs != null), 'EDL on');
    expect(on.resolution.rtAllocationCount === initial.resolution.rtAllocationCount, 'EDL and scale switched render targets.');
    const occupation = [];
    const start = performance.now();
    while (performance.now() - start < orbitSeconds * 1000) {
      viewer.dispatch({ type: 'pointerOrbit', dx: 13, dy: Math.sin((performance.now() - start) / 1500) * 2 });
      const current = viewer.getLatestTelemetry();
      if (current && active(current)) {
        check(current);
        if (occupation.at(-1)?.timestamp !== current.timestamp) occupation.push(current);
      }
      await pause(100);
    }
    const final = viewer.getLatestTelemetry();
    expect(occupation.length >= 12, 'Not enough orbit samples to establish steady-state behavior.');
    const late = occupation.slice(Math.floor(occupation.length / 2));
    const occupancy = (key) => [Math.min(...late.map((t) => t.budget[key])), Math.max(...late.map((t) => t.budget[key]))];
    const pointOccupancy = occupancy('pointOccupancyRatio');
    const meshOccupancy = occupancy('meshOccupancyRatio');
    const lateStart = late[0];
    const evictionsPerSecond = (final.budget.lruEvictionsTotal - lateStart.budget.lruEvictionsTotal) * 1000 /
      Math.max(1, final.timestamp - lateStart.timestamp);
    expect(pointOccupancy[1] <= 1 && evictionsPerSecond <= 1,
      'Steady-state orbit failed to converge: ' + JSON.stringify({ pointOccupancy, evictionsPerSecond }));
    expect(meshOccupancy[1] <= 0.92, 'Mesh cache grew past its high watermark allowance: ' + meshOccupancy);
    expect(final.budget.bundleReuseRatio > 0.75, 'Mesh bundles were not reused during orbit.');
    viewer.dispatch({ type: 'setSettings', patch: { preset: 'performance' } });
    const preset = await frame(viewer, (t) => t.splat?.totalSplats === 250_000 && t.resolution.activeScale === 0.5, 'performance preset');
    expect(preset.vram.byCategory['splat-arena'] === initial.vram.byCategory['splat-arena'] &&
      preset.budget.arenaReallocationCount === 0 && preset.resolution.rtAllocationCount === initial.resolution.rtAllocationCount,
    'Preset change reallocated an arena or render target.');
    viewer.dispatch({ type: 'setSettings', patch: { vramBudgetMb: 384 } });
    const resized = await frame(viewer, (t) => t.budget?.arenaReallocationCount === initial.budget.arenaReallocationCount + 2,
      'Point/mesh arena and splat pipeline reallocations');
    expect(resized.budget.vramBudgetBytes === 384 * 1024 * 1024 && resized.resolution.rtAllocationCount === initial.resolution.rtAllocationCount,
      'VRAM budget did not replace arenas independently of render targets.');
    viewer.dispatch({ type: 'destroyDeviceForTest' });
    const restored = await frame(viewer, (t) => t.deviceLostCount === 1 && t.recoveredCount === 1 && active(t), 'recovery of all three layers');
    expect(restored.uncapturedErrorCount === 0, 'Unexpected validation error after device loss.');
    const assets = await assetFixtures(viewer);
    return { pixels, assets, city, budgetPointCount: filled.budget.renderedPoints, evictionsPerSecond,
      pointOccupancy, meshOccupancy, physicalBytes: initial.budget.physicalBytes,
      streamed: final.budget, recovered: restored.recoveredCount };
  } finally {
    viewer.dispose();
    canvas.remove();
  }
}
