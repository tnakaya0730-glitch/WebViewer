import { createViewer } from '/src/index.ts';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (condition, message) => { if (!condition) throw new Error(message); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function until(read, description, timeout = 20000) {
  const deadline = performance.now() + timeout;
  do {
    const value = read();
    if (value) return value;
    await wait(25);
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

export async function runPhase2c() {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 384;
  document.body.append(canvas);
  const viewer = await createViewer({ canvas, hostMode: 'worker', limitsMode: 'default', initialScene: 'city_hlod' });
  const replies = new Map();
  const loaded = [];
  const id = 'city';
  const send = (type, fields = {}) => viewer.dispatch({ type, ...fields });
  const state = () => viewer.getSnapshot();
  const layer = () => state().layers.find((entry) => entry.id === id);
  const sampleCanvas = new OffscreenCanvas(128, 96);
  const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
  const sample = () => {
    ctx.drawImage(canvas, 0, 0, 128, 96);
    const { data } = ctx.getImageData(0, 0, 128, 96);
    let rendered = 0;
    // The pins and measurement are outside this central region.
    for (let y = 30; y < 64; y++) {
      for (let x = 39; x < 90; x++) {
        const index = 4 * (y * 128 + x);
        if (data[index] + data[index + 1] + data[index + 2] > 80) rendered++;
      }
    }
    return rendered;
  };
  let capture;
  const frames = [];
  const captureFrame = () => {
    frames.push(sample());
    capture = requestAnimationFrame(captureFrame);
  };
  try {
    check(viewer.capabilities.supported && viewer.capabilities.hostModeActual === 'worker',
      viewer.capabilities.reason ?? 'Chrome WebGPU worker did not start.');
    viewer.onCommandResult((event) => replies.set(event.commandId, event));
    viewer.onAssetLoad((event) => loaded.push(event));
    for (const { id: preset } of state().layers) send('removeLayer', { id: preset });
    send('setSettings', { patch: { continuous: true, vramBudgetMb: 256 } });
    send('addLayer', { id, kind: 'mesh', name: 'Preview', source: {
      type: 'url', url: '/test/fixtures/phase2b/sources/city.glb',
    } });
    await until(() => layer()?.status === 'ready', 'the original GLB');
    send('updateLayer', { id, patch: { opacity: 0.72, pickable: false,
      transform: { translation: [0.07, 0.05, 0.03], rotationDeg: [2, 0, 0], scale: 1.03 } } });
    send('cameraFlyTo', { position: [0.08, 2.3, 3.9], target: [0.08, 0.53, 0.03], durationMs: 0 });
    send('addAnnotation', { pin: { id: 'pin', label: 'Pinned', position: [-1.8, 1, 0], layerId: id } });
    send('addMeasurement', { id: 'length', start: [-1.8, 0, 0], end: [-1.8, 1, 0], startLayerId: id, endLayerId: id });
    const originalPixels = await until(() => {
      const count = sample();
      return count > 100 && count;
    }, 'the rendered GLB pixels');
    const before = state();
    const previous = layer();
    check(before.annotations[0]?.layerId === id && before.measurements[0]?.startLayerId === id, 'Missing overlay attachments.');

    captureFrame();
    send('replaceLayerSource', { id, commandId: 'replace', name: 'Optimized',
      source: { type: 'url', url: '/__phase2c_tiles__/tileset.json', formatHint: '3dtiles' } });
    await wait(250);
    check(layer().name === previous.name && !replies.has('replace'), 'The preview changed before the tiles were available.');
    send('updateLayer', { id, patch: { opacity: 0.64 } });
    const result = await until(() => replies.get('replace'), 'atomic swap');
    check(result.ok, JSON.stringify(result));
    await until(() => sample() > 100 && layer().name === 'Optimized', 'the visible optimized tiles');
    await wait(200);
    const after = state();
    check(same(layer().transform, previous.transform), 'Replacement changed the layer transform or pivot.');
    check(layer().id === id && layer().visible === previous.visible && layer().pickable === previous.pickable &&
      layer().opacity === 0.64, 'Replacement discarded user edits.');
    check(same(after.annotations, before.annotations) && same(after.measurements, before.measurements), 'Replacement detached overlays.');
    check(same(after.camera, before.camera), 'Replacement moved the camera.');

    send('replaceLayerSource', { id, commandId: 'broken', name: 'Broken',
      source: { type: 'file', name: 'broken.glb', file: new Blob(['invalid GLB']) } });
    const failure = await until(() => replies.get('broken'), 'load failure');
    check(!failure.ok && loaded.some((event) => !event.ok && event.layerId === id && event.name === 'Broken'),
      'Replacement did not report its load error.');
    check(same(state().layers, after.layers), 'Load failure changed the published layer.');
    send('replaceLayerSource', { id, commandId: 'missing-tile', name: 'Missing tile',
      source: { type: 'url', url: '/__phase2c_tiles__/broken.json', formatHint: '3dtiles' } });
    const missingTile = await until(() => replies.get('missing-tile'), 'streaming tile error');
    check(!missingTile.ok && loaded.some((event) => !event.ok && event.layerId === id && event.name === 'Missing tile'),
      'A streaming child load failure did not roll back the replacement.');
    check(same(state().layers, after.layers), 'Streaming rollback changed the published layer.');
    check(frames.length >= 10 && frames.every((count) => count > 100),
      'The displayed layer flickered: ' + JSON.stringify({ originalPixels, frames }));
    cancelAnimationFrame(capture);
    capture = undefined;
    send('removeLayer', { id });
    send('addLayer', { id: 'splats', kind: 'splats', name: 'PLY', source: {
      type: 'url', url: '/test/fixtures/phase2b/sources/splats.ply',
    } });
    send('cameraFlyTo', { position: [0, 1, 3.5], target: [0, 0, 0], durationMs: 0 });
    await until(() => viewer.getLatestTelemetry()?.splat?.visibleSplats > 0, 'the rendered PLY');
    send('replaceLayerSource', { id: 'splats', commandId: 'streamed-sog', name: 'Streamed SOG',
      source: { type: 'url', url: '/test/fixtures/phase2b/streamed-sog/lod-meta.json' } });
    const splats = await until(() => replies.get('streamed-sog'), 'the streamed SOG cutover');
    check(splats.ok, JSON.stringify(splats));
    const sog = loaded.find((event) => event.ok && event.name === 'Streamed SOG');
    check(sog?.format === 'streamed-sog' && sog.splatCount > 0, 'The streamed asset event is missing.');
    await until(() => {
      const splat = viewer.getLatestTelemetry()?.splat;
      return splat?.datasetTotalSplats === sog.splatCount && splat.visibleSplats > 0;
    }, 'the rendered SOG');
    const uncapturedErrors = viewer.getLatestTelemetry()?.uncapturedErrorCount;
    check(uncapturedErrors === 0, 'Unexpected WebGPU errors: ' + uncapturedErrors);
    return { sampledFrames: frames.length, minGeometryPixels: Math.min(...frames), streamedSog: true, uncapturedErrors };
  } finally {
    if (capture !== undefined) cancelAnimationFrame(capture);
    viewer.dispose();
    canvas.remove();
  }
}
