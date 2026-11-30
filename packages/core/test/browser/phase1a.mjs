import { createViewer } from '/src/index.ts';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const require = (condition, description) => { if (!condition) throw new Error(description); };

async function until(check, description) {
  const deadline = performance.now() + 12000;
  while (performance.now() < deadline) {
    const value = check();
    if (value) return value;
    await pause(20);
  }
  throw new Error('Timed out waiting for ' + description);
}

function splatPly(world, sh3 = false, count = 1) {
  const fields = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
    'rot_0', 'rot_1', 'rot_2', 'rot_3', ...(sh3 ? Array.from({ length: 45 }, (_, i) => 'f_rest_' + i) : [])];
  const header = ['ply', 'format binary_little_endian 1.0', 'element vertex ' + count,
    ...fields.map((field) => 'property float ' + field), 'end_header', ''].join('\n');
  const row = Float32Array.of(world[0], -world[1], -world[2], 0.4, 0.6, -0.25,
    -100, -1.7, -1.7, -1.7, 1, 0, 0, 0, ...(sh3 ? Array(45).fill(0) : []));
  const body = new Float32Array(row.length * count);
  for (let i = 0; i < count; i++) body.set(row, i * row.length);
  // Only the last element contributes. The cull mask must address the tail of each layer.
  body[(count - 1) * row.length + 6] = 6;
  return new Blob([header, body]);
}

export async function runPhase1a() {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 240;
  document.body.append(canvas);
  const viewer = await createViewer({ canvas, hostMode: 'worker',
    limitsMode: new URLSearchParams(location.search).get('limits') ?? 'default',
    initialScene: 'city_hlod', initialSplatCount: 100000, initialScale: 0.5,
  });
  require(viewer.capabilities.supported && viewer.capabilities.hostModeActual === 'worker' &&
    viewer.capabilities.limitsMode === 'default', viewer.capabilities.reason || 'Default-limit worker is required.');
  const send = (type, fields = {}) => viewer.dispatch({ type, ...fields });
  const layer = (id) => viewer.getSnapshot().layers.find((entry) => entry.id === id);
  const telemetry = (test, description) => until(() => {
    const frame = viewer.getLatestTelemetry();
    require(!frame?.uncapturedErrorCount, frame?.lastError);
    require(!frame?.shaderDiagnostics.length, frame?.shaderDiagnostics.join('\n'));
    return frame && test(frame) && frame;
  }, description);
  const update = () => viewer.getLatestTelemetry()?.timestamp ?? -1;
  const settled = (after, description) => telemetry((t) => t.timestamp > after && t.submitsPerSec === 0 &&
    t.schedulerState === 'idle', description);
  const project = (position) => {
    const camera = viewer.getSnapshot().camera;
    const distance = camera.target[2] + camera.distance - position[2];
    const scale = 0.5 * Math.sqrt(3) / distance;
    return [0.5 + (position[0] - camera.target[0]) * scale * canvas.height / canvas.width,
      0.5 - (position[1] - camera.target[1]) * scale];
  };
  const screenCapture = () => {
    const pixels = new OffscreenCanvas(canvas.width, canvas.height);
    const context = pixels.getContext('2d');
    context.drawImage(canvas, 0, 0);
    return context.getImageData(0, 0, canvas.width, canvas.height);
  };
  const animation = async (position, target, durationMs, requestId) => {
    const finished = new Promise((resolve) => {
      const off = viewer.onCameraAnimationEnd((event) => {
        if (event.requestId !== requestId) return;
        off();
        resolve(event);
      });
    });
    send('cameraFlyTo', { position, target, durationMs, requestId });
    return finished;
  };
  const checkHit = (result, kind, id, xyz, tolerance) => {
    require(result.hit && result.kind === kind && result.layerId === id && result.frameId > 0, JSON.stringify(result));
    if (xyz) require(Math.hypot(...result.worldPosition.map((v, i) => v - xyz[i])) <= tolerance,
      kind + ' world position ' + JSON.stringify(result.worldPosition) + ' differs from ' + JSON.stringify(xyz));
    return result;
  };
  const addSplat = (id, world, sh3, count) => send('addLayer', { id, kind: 'splats', source: { type: 'file', name: id + '.ply', file: splatPly(world, sh3, count) } });
  const revisions = [], projections = [], pickEvents = new Map(), results = new Map(), assets = new Map(), cameras = [];
  let publishedSnapshot, sharedSnapshots = true, cameraCurrent = true;
  viewer.onAssetLoad((event) => assets.set(event.layerId, event));
  viewer.onCameraChange((camera) => {
    cameras.push(camera.distance);
    cameraCurrent &&= viewer.getSnapshot().camera.distance === camera.distance;
  });
  viewer.onCommandResult((event) => results.set(event.commandId, event));
  viewer.onSnapshotChange((snapshot) => {
    publishedSnapshot = snapshot;
    revisions.push(snapshot.revision);
  });
  viewer.onSnapshotChange((snapshot) => {
    sharedSnapshots &&= snapshot === publishedSnapshot && Object.isFrozen(snapshot) &&
      Object.isFrozen(snapshot.layers) && Object.isFrozen(snapshot.camera.target);
  });
  viewer.onOverlayProjections((packet) => projections.push(packet));
  viewer.onPickResult(({ requestId }) => pickEvents.set(requestId, (pickEvents.get(requestId) ?? 0) + 1));
  try {
    const preset = viewer.getSnapshot().layers[0]?.id;
    await until(() => layer(preset)?.status === 'ready', 'initial worker layer metadata');
    send('updateLayer', { id: preset, patch: { opacity: NaN }, commandId: 'rejected-opacity' });
    const rejected = await until(() => results.get('rejected-opacity'), 'invalid command result');
    require(!rejected.ok && rejected.code === 'invalid_argument' && layer(preset)?.opacity === 1, 'Invalid opacity mutated the snapshot.');
    send('removeLayer', { id: preset, commandId: 'remove-preset' });
    require(!layer(preset), 'The host did not update its snapshot synchronously.');
    require((await until(() => results.get('remove-preset'), 'successful command result')).ok, 'Valid command was rejected.');
    const file = await (await fetch('/test/browser/fixtures/triangle.glb')).blob();
    send('addLayer', { id: 'mesh', kind: 'mesh', source: { type: 'file', name: 'triangle.glb', file } });
    send('updateLayer', { id: 'mesh', patch: { transform: { scale: 2 } }, commandId: 'unready-transform' });
    require((await until(() => results.get('unready-transform'), 'loading transform rejection')).code === 'busy',
      'A transform was accepted before the mesh bounds were known.');
    await animation([0, 0, 4], [0, 0, 0], 0, 'mesh-view');
    const meshAsset = await until(() => assets.get('mesh'), 'mesh asset identity');
    require(meshAsset.ok && meshAsset.legacy === false, 'addLayer was reported as a legacy load.');
    let last = await telemetry((t) => t.budget?.renderedMeshParts === 1 && t.submitsPerSec === 0, 'GLB mesh');
    const mesh = checkHit(await viewer.pick(0.5, 0.5), 'mesh', 'mesh', [0, 0, 0], 0.025);
    require(mesh.featureKey?.tileUri === 'file:triangle.glb' && Number.isInteger(mesh.featureId), 'Mesh feature identity was not returned.');

    const checkPin = async (id, worldPosition) => {
      const prior = update(), count = projections.length;
      send('addAnnotation', { pin: { id, label: id, color: '#ff0030', position: worldPosition } });
      await settled(prior, id + ' marker');
      const packet = await until(() => projections.length > count && projections.at(-1), id + ' DOM projection');
      const at = packet.keys.indexOf('pin:' + id);
      require(at >= 0 && packet.ids[at] === at && packet.uvFlags[at * 3 + 2] === 1, 'Incorrect projection packet.');
      const expected = project(worldPosition);
      const x = Math.floor(packet.uvFlags[at * 3] * canvas.width);
      const y = Math.floor(packet.uvFlags[at * 3 + 1] * canvas.height);
      require(Math.abs(x - expected[0] * canvas.width) <= 2 && Math.abs(y - expected[1] * canvas.height) <= 2, 'DOM position drifted.');
      const { data, width } = screenCapture();
      return data[(y * width + x) * 4];
    };
    const ghost = await checkPin('ghost', [-0.28, 0.05, -0.2]);
    send('removeAnnotation', { id: 'ghost' });
    const lit = await checkPin('lit', [-0.28 * 3.8 / 4.2, 0.05 * 3.8 / 4.2, 0.2]);
    require(lit >= 245 && ghost < lit - 25 && ghost > 55, 'Incorrect visible and ghost alpha: ' + JSON.stringify({ lit, ghost }));
    const noChange = projections.length;
    await pause(330);
    require(projections.length === noChange, 'An idle frame emitted projections.');
    send('removeAnnotation', { id: 'lit' });

    send('addLayer', { id: 'point-cloud', kind: 'points', source: { type: 'synthetic', preset: 'point_octree' } });
    await until(() => layer('point-cloud')?.status === 'ready', 'point cloud bounds');
    send('updateLayer', { id: 'point-cloud', patch: { transform: { translation: [0, 0, -12], scale: 0.45 } } });
    last = await telemetry((t) => t.budget?.renderedPoints > 0 && t.budget?.renderedMeshParts === 1, 'points plus mesh');
    const on = checkHit(await viewer.pick(0.5, 0.5), 'mesh', 'mesh', [0, 0, 0], 0.025);
    send('setSettings', { patch: { edlEnabled: false } });
    await telemetry((t) => t.timestamp > last.timestamp && t.passes.find((p) => p.name === 'edl').gpuMs === null, 'EDL off');
    const off = checkHit(await viewer.pick(0.5, 0.5), 'mesh', 'mesh', [0, 0, 0], 0.025);
    require(off.featureId === on.featureId && off.featureId === mesh.featureId, 'EDL changed feature identity.');
    send('setSettings', { patch: { edlEnabled: true } });

    const firstCount = viewer.getLatestTelemetry().budget.bundleRecordCount;
    send('updateLayer', { id: 'mesh', patch: { opacity: 0.8 } });
    last = await telemetry((t) => t.budget?.bundleRecordCount > firstCount && t.submitsPerSec === 0, 'dither pipeline');
    const sliderCount = last.budget.bundleRecordCount;
    for (const opacity of [0.7, 0.32, 0.56, 0.9]) {
      const after = update();
      send('updateLayer', { id: 'mesh', patch: { opacity } });
      last = await settled(after, 'opacity slider frame');
      require(last.budget.bundleRecordCount === sliderCount && last.budget.uploadBytesThisFrame === 0,
        'A slider step re-recorded a bundle or uploaded vertices.');
    }
    send('updateLayer', { id: 'mesh', patch: { visible: false } });
    const point = checkHit(await viewer.pick(0.5, 0.55), 'points', 'point-cloud', [0, -0.706, -8.757], 0.18);
    require(point.worldPosition[2] >= -17.5 && point.worldPosition[2] <= -6.5 && point.worldPosition[1] < 0,
      'Point cloud decoded outside its transformed bounds.');
    send('updateLayer', { id: 'point-cloud', patch: { opacity: 0 } });
    require(!(await viewer.pick(0.5, 0.55)).hit, 'Point ID path ignored opacity.');
    send('removeLayer', { id: 'point-cloud' });
    send('removeLayer', { id: 'mesh' });

    send('setSettings', { patch: { splatShDegree: 3 } });
    addSplat('back', [0, 0, 0], true, 32769);
    await until(() => layer('back')?.status === 'ready', 'first fragmenting splat layer');
    addSplat('front', [0, 0, 0.6], false, 98303);
    await telemetry((t) => t.splat?.totalSplats === 131072 && t.splat.visibleSplats === 2 &&
      t.splat.actualShDegree === 3, 'mixed SH0 and SH3 with 514 cull blocks');
    send('setSettings', { patch: { splatShDegree: 0 } });
    await telemetry((t) => t.splat?.totalSplats === 131072 && t.splat.visibleSplats === 2 &&
      t.splat.actualShDegree === 0, 'forcing SH0 on a mixed dataset');
    send('setSettings', { patch: { splatShDegree: 3 } });
    await telemetry((t) => t.splat?.actualShDegree === 3, 'restoring SH3');
    const front = checkHit(await viewer.pick(0.5, 0.5), 'splats', 'front', [0, 0, 0.6], 0.025);
    require(front.approximate === true, 'Splat results must give approximate center depth.');
    send('addLayer', { id: 'shield', kind: 'mesh', source: { type: 'file', name: 'triangle.glb', file } });
    await until(() => layer('shield')?.status === 'ready', 'dithered opaque neighbor');
    send('updateLayer', { id: 'shield', patch: { opacity: 0.5, transform: { translation: [0, 0, 0.8] } } });
    await telemetry((t) => t.budget?.renderedMeshParts === 1, 'opaque depth next to a Bayer hole');
    checkHit(await viewer.pick(0.5, 0.5), 'mesh', 'shield', [0, 0, 0.8], 0.025);
    checkHit(await viewer.pick(161.5 / canvas.width, 0.5), 'splats', 'front', [0, 0, 0.6], 0.04);
    send('removeLayer', { id: 'shield' });
    send('updateLayer', { id: 'front', patch: { opacity: 0.15 } });
    checkHit(await viewer.pick(0.5, 0.5), 'splats', 'back', [0, 0, 0], 0.025);
    send('updateLayer', { id: 'front', patch: { visible: false } });
    const beforeSettings = update();
    send('setSettings', { patch: { splatSortThrottleHz: 30, interactingScale: 0.5, settledScale: 1 } });
    await settled(beforeSettings, 'splat settings before flight');
    const revisionBeforeFlight = viewer.getSnapshot().revision;
    const priorCameraEvents = cameras.length;
    const flight = animation([0, 0, 4.5], [0, 0, 0], 750, 'interaction');
    await telemetry((t) => t.schedulerState === 'interacting' && t.resolution.activeScale === 0.5, 'interacting scale');
    await until(() => cameras.length >= priorCameraEvents + 3, 'camera-only notifications during flight');
    require(viewer.getSnapshot().revision === revisionBeforeFlight && publishedSnapshot.revision === revisionBeforeFlight,
      'Camera-only movement changed the snapshot revision.');
    checkHit(await viewer.pick(0.5, 0.5), 'splats', 'back', [0, 0, 0], 0.04);
    require((await flight).reason === 'completed', 'flyTo did not complete.');
    await telemetry((t) => t.schedulerState === 'idle' && t.resolution.activeScale === 1 && t.submitsPerSec === 0, 'idle after flyTo');
    require(publishedSnapshot.revision === revisionBeforeFlight + 1 && publishedSnapshot.camera.distance === 4.5 &&
      cameraCurrent && sharedSnapshots, 'Camera settle or immutable shared snapshot delivery failed.');
    checkHit(await viewer.pick(0.5, 0.5), 'splats', 'back', [0, 0, 0], 0.025);
    send('setSettings', { patch: { splatSortBackend: 'cpu' } });
    await telemetry((t) => t.splat?.sortMs > 0 && t.splat?.uploadMs !== null, 'CPU sort');
    checkHit(await viewer.pick(0.5, 0.5), 'splats', 'back', [0, 0, 0], 0.025);

    const burst = await Promise.all(Array.from({ length: 10 }, () => viewer.pick(0.5, 0.5)));
    require(new Set(burst.map((r) => r.requestId)).size === 10 && burst.every((r) => pickEvents.get(r.requestId) === 1),
      'Pick requests did not resolve exactly once.');
    require(burst.every((r) => r.hit || r.reason === 'busy') && burst.some((r) => r.reason === 'busy'), 'The readback pool did not apply backpressure.');
    send('resize', { width: 321, height: 241, dpr: 1 });
    checkHit(await viewer.pick(0.5, 0.5), 'splats', 'back', [0, 0, 0], 0.025);
    require((await viewer.pick(1, 0.5)).reason === 'out_of_bounds', 'Out-of-bounds pick was accepted.');
    send('destroyDeviceForTest');
    const lost = await viewer.pick(0.5, 0.5);
    require(lost.reason === 'device_lost', 'Unexpected pick during device loss: ' + JSON.stringify(lost));
    await telemetry((t) => t.recoveredCount === 1 && t.splat?.visibleSplats > 0 && t.submitsPerSec === 0, 'device recovery');
    checkHit(await viewer.pick(0.5, 0.5), 'splats', 'back', [0, 0, 0], 0.025);

    send('removeLayer', { id: 'front' });
    send('removeLayer', { id: 'back' });
    send('setSettings', { patch: { scene: 'splats_occluded', splatSortBackend: 'gpu' } });
    await until(() => viewer.getSnapshot().layers.some((entry) => entry.kind === 'splats'), 'occlusion preset');
    const occlusionPreset = viewer.getSnapshot().layers.find((entry) => entry.kind === 'splats');
    send('removeLayer', { id: occlusionPreset.id });
    addSplat('inside-box', [-1.15, -0.42, 2.85], false);
    const box = [-1.15, -0.42, 2.85];
    await animation([box[0], box[1], box[2] + 4], box, 0, 'box-view');
    await telemetry((t) => t.counts.instances === 5 && t.splat?.visibleSplats === 1, 'occluded splat');
    checkHit(await viewer.pick(0.5, 0.5), 'mesh', 'preset-mesh', [-1.15, -0.42, 3.7], 0.04);
    require(revisions.length >= 4 && revisions.every((revision, i) => !i || revision > revisions[i - 1]), 'Snapshot revisions were not monotonic.');
    const interrupted = animation([0, 0, 4.5], [0, 0, 0], 1000, 'interrupted-by-clear');
    send('clearLoadedSceneAssets');
    require((await interrupted).reason === 'cancelled', 'A programmatic clear left the camera flight active.');
    const pendingAtDispose = viewer.pick(0.5, 0.5);
    viewer.dispose();
    require((await pendingAtDispose).reason === 'disposed', 'Disposal did not resolve a pending pick.');
    return { mesh: mesh.featureKey, point: point.worldPosition, ghost, lit, mixedShDegree: 3, mixedSplats: 131072, cullBlocks: 514,
      burst: burst.length, busy: burst.filter((r) => r.reason === 'busy').length, recovered: 1, uncapturedErrors: 0 };
  } finally {
    viewer.dispose();
    canvas.remove();
  }
}

export async function benchmarkPhase1a(baselines) {
  const measurements = [];
  for (const path of ['legacy', 'layers']) for (const reference of baselines) {
    const { config, settings, resolution, environment } = reference;
    const canvas = document.createElement('canvas');
    canvas.width = resolution.canvasWidth;
    canvas.height = resolution.canvasHeight;
    document.body.append(canvas);
    const viewer = await createViewer({
      canvas, hostMode: 'worker', limitsMode: environment.limitsMode, powerPreference: environment.powerPreference,
      initialScene: settings.scene, initialSplatCount: settings.splatCount, initialScale: settings.interactingScale,
    });
    try {
      require(viewer.capabilities.supported, viewer.capabilities.reason || 'WebGPU is required.');
      viewer.dispatch({ type: 'setSettings', patch: { ...settings, continuous: false } });
      const result = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timed out running ' + config.runOrderLabel)), 25000);
        const unsubscribe = viewer.onBenchmarkComplete((value) => {
          unsubscribe();
          clearTimeout(timeout);
          resolve(value);
        });
        viewer.dispatch({ type: 'startBenchmark', config: { ...config, path } });
      });
      const baselineMs = reference.frameTimeMs.p95;
      const currentMs = result.frameTimeMs.p95;
      const degradationPct = (currentMs / baselineMs - 1) * 100;
      const equivalentAdapter = result.environment.adapterInfo.vendor === environment.adapterInfo.vendor &&
        result.environment.adapterInfo.architecture === environment.adapterInfo.architecture;
      require(result.config.path === path && result.uncapturedErrorCount === 0, 'Incorrect benchmark path or WebGPU errors.');
      measurements.push({ condition: config.runOrderLabel, path, baselineMs, currentMs, degradationPct, equivalentAdapter,
        frames: result.totalFrames, uncapturedErrors: result.uncapturedErrorCount });
    } finally {
      viewer.dispose();
      canvas.remove();
      await pause(150);
    }
  }
  const failures = measurements.filter(({ path, equivalentAdapter, degradationPct }) =>
    path === 'layers' && (!equivalentAdapter || !Number.isFinite(degradationPct) || degradationPct > 3));
  require(failures.length === 0, 'Layer benchmark regression: ' + JSON.stringify(measurements));
  return measurements;
}
