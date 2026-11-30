import { createViewer } from '/src/index.ts';
import { orbitPosition } from '/src/camera/cameraAnimator.ts';
import { copcBounds, decodeCopcChunk, loadCopc } from '/src/pointcloud/copcLoader.ts';
import { pointTransform } from '/src/pointcloud/pointPacking.ts';
import { createLazDecoder } from '/src/workers/lazDecoder.ts';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const require = (condition, message) => { if (!condition) throw new Error(message); };
const distance = (a, b) => Math.hypot(...a.map((value, i) => value - b[i]));

async function until(check, description, timeout = 15000) {
  const deadline = performance.now() + timeout;
  do {
    const value = check();
    if (value) return value;
    await pause(10);
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

async function withViewer(options, work, width = 480, height = 360) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  document.body.append(canvas);
  let viewer;
  try {
    viewer = await createViewer({ canvas, hostMode: 'worker', limitsMode: 'default', ...options });
    require(viewer.capabilities.supported && viewer.capabilities.hostModeActual === 'worker',
      viewer.capabilities.reason || 'Chrome WebGPU render worker is unavailable.');
    return await work(viewer, canvas);
  } finally {
    viewer?.dispose();
    canvas.remove();
  }
}

function controls(viewer) {
  let nextId = 0;
  const send = (type, fields = {}) => viewer.dispatch({ type, ...fields });
  const frame = (predicate, description, timeout) => until(() => {
    const latest = viewer.getLatestTelemetry();
    require(!latest?.uncapturedErrorCount && !latest?.shaderDiagnostics.length && !latest?.lastError, JSON.stringify(latest));
    return latest && predicate(latest) && latest;
  }, description, timeout);
  const animation = async (type, fields) => {
    const requestId = 'nav-animation-' + ++nextId;
    let ended;
    const detach = viewer.onCameraAnimationEnd((event) => { if (event.requestId === requestId) ended = event; });
    try {
      send(type, { ...fields, requestId });
      const event = await until(() => ended, type + ' animation');
      require(event.reason === 'completed', JSON.stringify(event));
    } finally { detach(); }
  };
  const fly = (base, target) => animation('cameraFlyTo', { position: base, target, durationMs: 0 });
  const add = async (id, kind, source) => {
    let loaded;
    const detach = viewer.onAssetLoad((event) => { if (event.layerId === id) loaded = event; });
    try {
      send('addLayer', { id, kind, source });
      const event = await until(() => loaded, id + ' decoded');
      require(event.ok, JSON.stringify(event));
      return event;
    } finally { detach(); }
  };
  const stop = () => send('setCameraMoveInput', { forward: 0, right: 0, up: 0 });
  return { send, frame, animation, fly, add, stop };
}

function splatPly() {
  const columns = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
    'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  return new Blob([
    ['ply', 'format binary_little_endian 1.0', 'element vertex 1',
      ...columns.map((name) => 'property float ' + name), 'end_header', ''].join('\n'),
    Float32Array.of(0, 0, 0, 0.7, 0.5, 0.4, 6, -1.3, -1.3, -1.3, 1, 0, 0, 0),
  ]);
}

async function firstCopcPoint(file) {
  const { root } = await loadCopc({ kind: 'blob', blob: file });
  const node = root.content ? root : root.children.find(({ content }) => content);
  const chunk = node.content;
  const bounds = copcBounds(chunk.header, chunk.entry);
  const { linear, translation } = pointTransform(bounds, true);
  const [a, b] = await decodeCopcChunk(chunk, bounds, createLazDecoder());
  return [translation[0] + linear[0] * (a & 65535), translation[1] + linear[5] * (b & 65535),
    translation[2] + linear[7] * (a >>> 16)];
}

async function pixelChecks(viewer, canvas) {
  const { send, frame, animation, fly, add, stop } = controls(viewer);
  send('setSettings', { patch: { dynamicScaleEnabled: false, settledScale: 1, pointSizePx: 8, edlEnabled: false } });
  for (const { id } of viewer.getSnapshot().layers) send('removeLayer', { id });
  const [u, v] = [Math.floor(canvas.width * 0.542), Math.floor(canvas.height * 0.531)]
    .map((pixel, i) => (pixel + 0.5) / (i ? canvas.height : canvas.width));
  const aspect = canvas.width / canvas.height;
  const positionSample = () => orbitPosition(viewer.getSnapshot().camera);
  const aim = async (world, depth) => {
    const h = depth * Math.tan(Math.PI / 6);
    const target = [world[0] - (2 * u - 1) * h * aspect, world[1] - (1 - 2 * v) * h, world[2]];
    await fly([target[0], target[1], world[2] + depth], target);
  };
  const repick = async (name, kind, layerId = null, relativeTolerance = 0.001) => {
    const check = async () => {
      const result = await viewer.pick(u, v);
      require(result.hit && result.kind === kind && result.layerId === layerId && result.worldPosition,
        name + ' pick failed ' + JSON.stringify(result));
      return result;
    };
    const first = await check();
    const pose = viewer.getSnapshot().camera;
    const eye = orbitPosition(pose), cosPitch = Math.cos(pose.pitchRad);
    const back = [Math.sin(pose.yawRad) * cosPitch, Math.sin(pose.pitchRad), Math.cos(pose.yawRad) * cosPitch];
    const depth = first.worldPosition.reduce((sum, value, i) => sum + (eye[i] - value) * back[i], 0);
    const maxError = relativeTolerance * depth;
    send('pointerOrbit', { dx: 13, dy: -9, pivot: first.worldPosition, rebase: true });
    const orbit = await check();
    send('pointerZoom', { delta: -135, pivot: first.worldPosition });
    const zoom = await check();
    const errors = [distance(first.worldPosition, orbit.worldPosition), distance(first.worldPosition, zoom.worldPosition)];
    require(errors.every((error) => error <= maxError), name + ' pivot slipped ' + JSON.stringify({ errors, maxError, first, orbit, zoom }));
    return { errors, depth, point: first.worldPosition };
  };
  const meshFile = await (await fetch('/test/browser/fixtures/triangle.glb')).blob();
  await add('anchor-mesh', 'mesh', { type: 'file', name: 'triangle.glb', file: meshFile });
  await aim([0, 0, 0], 4);
  await frame((t) => t.budget?.renderedMeshParts === 1, 'mesh in view');
  const mesh = await repick('mesh', 'mesh', 'anchor-mesh');
  const beforeFocus = positionSample();
  await animation('cameraFocusPoint', { point: mesh.point });
  const focused = viewer.getSnapshot().camera;
  const focusDistance = distance(mesh.point, beforeFocus);
  require(distance(focused.target, mesh.point) < 1e-9 &&
    Math.abs(focused.distance - Math.min(focusDistance, Math.max(0.5, 0.35 * focusDistance))) < 1e-8, 'Point focus ended at the wrong pose.');
  send('removeLayer', { id: 'anchor-mesh' });

  const cloud = await (await fetch('/test/fixtures/phase1b/points-6.copc.laz')).blob();
  const sample = await firstCopcPoint(cloud);
  await add('anchor-points', 'points', { type: 'file', name: 'points-6.copc.laz', file: cloud });
  await aim(sample, 4);
  await frame((t) => t.budget?.renderedPoints === 3, 'COPC points in view');
  const points = await repick('points', 'points', 'anchor-points', 0.001);
  send('removeLayer', { id: 'anchor-points' });

  await add('anchor-splat', 'splats', { type: 'file', name: 'anchor.ply', file: splatPly() });
  await aim([0, 0, 0], 4);
  await frame((t) => t.splat?.visibleSplats === 1, '3D Gaussian in view');
  const splats = await repick('3DGS', 'splats', 'anchor-splat', 0.015);
  send('removeLayer', { id: 'anchor-splat' });
  send('setSettings', { patch: { scene: 'jitter', useRtc: true, jitterOffsetMeters: 10000000 } });
  await frame((t) => t.schedulerState === 'idle' && t.submitsPerSec === 0 && !t.splat, '10-million-meter RTC grid');
  const jitter = await repick('RTC grid', 'mesh');
  require(jitter.point[0] > 9_999_999 && jitter.point[1] > 9_999_999, JSON.stringify(jitter));

  const startLook = viewer.getSnapshot().camera;
  send('cameraLook', { dx: 38, dy: -22, viewportHeightCss: canvas.height });
  const endLook = await until(() => {
    const current = viewer.getSnapshot().camera;
    return current.yawRad !== startLook.yawRad && current;
  }, 'camera look');
  const lookError = distance(orbitPosition(startLook), orbitPosition(endLook));
  require(lookError < 1e-8 && endLook.yawRad > startLook.yawRad && endLook.pitchRad > startLook.pitchRad,
    JSON.stringify({ lookError, startLook, endLook }));
  const moveStart = positionSample();
  send('setCameraMoveInput', { forward: 1, right: 0, up: 0, speedMultiplier: 3 });
  await frame((t) => t.schedulerState === 'interacting' && distance(positionSample(), moveStart) > 0.025, 'held WASD movement');
  const release = performance.now();
  stop();
  await frame((t) => t.schedulerState === 'idle', 'idle after key release', 500);
  const idleMs = performance.now() - release;
  await frame((t) => t.schedulerState === 'idle' && t.submitsPerSec === 0, 'submissions stopping after key release', Math.max(1, 800 - idleMs));
  const submitStopMs = performance.now() - release;
  require(idleMs <= 500 && submitStopMs <= 800, JSON.stringify({ idleMs, submitStopMs }));
  return { mesh, points, splats, jitter, lookError, idleMs, submitStopMs };
}

async function flightCheck(viewer) {
  const { send, frame, fly, add, stop } = controls(viewer);
  for (const { id } of viewer.getSnapshot().layers) send('removeLayer', { id });
  await fly([6, -6, 11], [6, -6, 0]);
  await add('sog-flight', 'splats', { type: 'url', url: '/test/fixtures/phase1c/synthetic-lod-meta.json' });
  const before = await frame((t) => t.splat?.datasetTotalSplats === 12_000_000 && t.splat.totalSplats > 300_000 &&
    t.schedulerState === 'idle' && t.submitsPerSec === 0 && t.splat.pendingRetirePages === 0, 'initial 12M Streamed SOG refinement');
  send('setCameraMoveInput', { forward: 0, right: 1, up: 0, speedMultiplier: 3 });
  const during = await frame((t) => t.schedulerState === 'interacting' && viewer.getSnapshot().camera.target[0] > 30 &&
    t.splat?.cutoversTotal > before.splat.cutoversTotal, 'streamed pages changing during a held fly input');
  stop();
  const settled = await frame((t) => t.schedulerState === 'idle' && t.submitsPerSec === 0 && t.splat?.pendingRetirePages === 0,
    'streamed fly input settling');
  require([during, settled].every((t) => t.resolution.rtAllocationCount === before.resolution.rtAllocationCount &&
    t.budget.arenaReallocationCount === before.budget.arenaReallocationCount && t.splat.ancestorDescendantOverlaps === 0), JSON.stringify(settled));
  return { cutovers: settled.splat.cutoversTotal - before.splat.cutoversTotal, rtAllocationDelta: 0, uncapturedErrors: 0 };
}

async function vramCheck(viewer, baseline) {
  const current = await controls(viewer).frame((t) => t.splat?.totalSplats === 500_000 && t.budget?.renderedPoints > 0 &&
    t.budget.renderedMeshParts > 0, 'integrated Phase 1C capture configuration');
  require(current.vram.totalBytes === baseline.totalBytes &&
    JSON.stringify(Object.entries(current.vram.byCategory).sort()) === JSON.stringify(Object.entries(baseline.byCategory).sort()),
  'Phase 1C VRAM comparison ' + JSON.stringify({ baseline, current: current.vram }));
  return current.vram;
}

export async function runPhase2a(baseline) {
  const navigation = await withViewer({ initialScene: 'city_hlod' }, pixelChecks);
  const streaming = await withViewer({ initialScene: 'city_hlod' }, flightCheck);
  const vram = await withViewer({ initialScene: 'integrated', initialSplatCount: 500_000 }, (viewer) => vramCheck(viewer, baseline), 1280, 800);
  return { navigation, streaming, vram, uncapturedErrors: 0 };
}
