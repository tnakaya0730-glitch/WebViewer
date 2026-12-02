import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { access, copyFile, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const coreRoot = fileURLToPath(new URL('../../', import.meta.url));
const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const phase0cBaselines = ['point-octree-1m', 'city-hlod-50k', 'integrated-balanced', 'integrated-quality-4k'];
const modes = process.env.CORE_SMOKE_MODES?.split(',') ?? ['worker', 'main', 'fallback', 'phase0b', 'phase0c', 'phase1a', 'phase1b', 'phase1c', 'phase2a', 'phase2b', 'phase2c'];

async function chromePath() {
  const { CHROME_PATH, LOCALAPPDATA, PATH, ProgramFiles } = process.env;
  if (CHROME_PATH) {
    await access(CHROME_PATH);
    return CHROME_PATH;
  }
  const names = process.platform === 'win32'
    ? ['chrome.exe', 'msedge.exe']
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];
  const windowsRoots = [ProgramFiles, process.env['ProgramFiles(x86)'], LOCALAPPDATA].filter(Boolean);
  const standard = process.platform === 'win32'
    ? windowsRoots.flatMap((root) => [
      join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(root, 'Chromium', 'Application', 'chrome.exe'),
    ])
    : [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  const fromPath = (PATH ?? '').split(delimiter).filter(Boolean).flatMap((directory) =>
    names.map((name) => join(directory.replace(/^"|"$/g, ''), name)));
  for (const candidate of [...standard, ...fromPath]) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next installation.
    }
  }
  throw new Error('Chrome or Chromium was not found. Set CHROME_PATH to its executable.');
}

async function waitFor(action, description) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await action();
    if (value) return value;
    await sleep(50);
  }
  throw new Error('Timed out waiting for ' + description);
}

async function connect(url) {
  const socket = new WebSocket(url);
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const request = pending.get(message.id);
    if (!request) return;
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const request of pending.values()) request.reject(new Error('Chrome DevTools disconnected.'));
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  return {
    send(method, params = {}) {
      const id = ++nextId;
      let timer;
      return new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(method + ' timed out.')), 300_000);
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      }).finally(() => {
        clearTimeout(timer);
        pending.delete(id);
      });
    },
    close: () => socket.close(),
  };
}

// This function runs in the isolated test page through Chrome DevTools.
async function runInBrowser(mode) {
  const { createViewer } = await import('/src/index.ts');
  const expect = (condition, message) => { if (!condition) throw new Error(message); };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function until(check, description) {
    const deadline = performance.now() + 6000;
    while (performance.now() < deadline) {
      const value = check();
      if (value) return value;
      await pause(20);
    }
    throw new Error('Timed out waiting for ' + description);
  }

  let worker;
  if (mode === 'worker') {
    const NativeWorker = globalThis.Worker;
    globalThis.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        if (String(args[0]).includes('render.worker')) worker = this;
      }
    };
  } else if (mode === 'fallback') {
    globalThis.Worker = undefined;
    const requestAdapter = navigator.gpu?.requestAdapter.bind(navigator.gpu);
    if (requestAdapter) {
      navigator.gpu.requestAdapter = async (options) => {
        const adapter = await requestAdapter(options);
        if (adapter) {
          const features = new Set(adapter.features);
          features.delete('timestamp-query');
          Object.defineProperty(adapter, 'features', { value: features });
        }
        return adapter;
      };
    }
  }

  const makeCanvas = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    document.body.append(canvas);
    return canvas;
  };
  const canvas = makeCanvas();
  const options = {
    canvas, hostMode: mode === 'main' ? 'main' : 'worker', limitsMode: mode === 'main' ? 'default' : 'adapter',
    initialScene: 'jitter', initialPointCount: 100_000, initialBoxCount: 10_000,
  };
  const [first, viewer] = await Promise.all([createViewer(options), createViewer(options)]);
  first.dispose();
  try {
    const initialCaps = viewer.capabilities;
    expect(initialCaps.supported, initialCaps.reason ?? 'No WebGPU adapter.');
    expect(initialCaps.hostModeActual === (mode === 'worker' ? 'worker' : 'main'), 'Unexpected rendering host.');
    expect(initialCaps.crossOriginIsolated, 'The test page must be cross-origin isolated.');
    if (mode === 'fallback') expect(!initialCaps.timestampQuerySupported, 'Timestamp fallback was not exercised.');
    const getFrame = (predicate, description) => until(() => {
      const telemetry = viewer.getLatestTelemetry();
      return telemetry && predicate(telemetry) ? telemetry : null;
    }, description);
    const idle = await getFrame((t) => t.submitsPerSec === 0 && t.resolution.rtAllocationCount > 0, 'initial frame');
    let gridStripes;
    if (mode === 'worker') {
      function countGridStripes() {
        const capture = new OffscreenCanvas(canvas.width, canvas.height);
        const ctx = capture.getContext('2d');
        ctx.drawImage(canvas, 0, 0);
        // Between horizontal marks, each visible vertical tick contributes one colored run.
        const row = ctx.getImageData(0, Math.floor(canvas.height / 2) + 6, canvas.width, 1).data;
        let runs = 0;
        let previous = false;
        for (let i = 0; i < row.length; i += 4) {
          const [r, g, b] = row.subarray(i, i + 3);
          const marked = (r < 140 && g > 125 && b > 190) || (r > 200 && g > 140 && b < 140);
          if (marked && !previous) runs++;
          previous = marked;
        }
        return runs;
      }
      async function sampleGrid(jitterOffsetMeters, useRtc) {
        const previous = viewer.getLatestTelemetry().timestamp;
        viewer.dispatch({ type: 'setSettings', patch: { jitterOffsetMeters, useRtc } });
        await getFrame((t) => t.timestamp > previous && t.submitsPerSec === 0, 'jitter grid update');
        return countGridStripes();
      }
      gridStripes = {
        rtc1e7: countGridStripes(),
        naive1e7: await sampleGrid(10_000_000, false),
        naive1e5: await sampleGrid(100_000, false),
        rtc1e5: await sampleGrid(100_000, true),
      };
      expect(gridStripes.rtc1e7 >= 18 && gridStripes.rtc1e5 >= 18, 'RTC grid does not resolve the mm ticks.');
      expect(gridStripes.naive1e5 > 0 && gridStripes.naive1e5 <= 4 && gridStripes.naive1e7 === 0,
        'Naive f32 did not quantize and collapse the grid as expected.');
    }
    const orbitAt = performance.now();
    viewer.dispatch({ type: 'pointerOrbit', dx: 12, dy: 8 });
    await getFrame((t) => t.schedulerState === 'interacting' && t.resolution.activeScale === 0.75, 'interaction scale');
    const settled = await getFrame(
      (t) => t.schedulerState === 'idle' && !t.submitsPerSec && t.resolution.activeScale === 1,
      'idle convergence',
    );
    expect(performance.now() - orbitAt < 500, 'Idle did not converge within 0.5 seconds.');
    expect(settled.resolution.rtAllocationCount === idle.resolution.rtAllocationCount, 'Scale reallocated targets.');
    const capsUpdates = [];
    const fatalReasons = [];
    viewer.onCapabilities((report) => capsUpdates.push(report));
    viewer.onFatal((reason) => fatalReasons.push(reason));

    if (mode === 'worker') {
      viewer.dispatch({ type: 'cameraFocusAabb', min: null, max: [0, 0, 0] });
      await getFrame((t) => t.lastError, 'ordinary worker command error');
      expect(fatalReasons.length === 0, 'An ordinary command error stopped the Worker.');
    }

    viewer.dispatch({ type: 'resize', width: 640, height: 440, dpr: 1.5 });
    const resized = await getFrame((t) => t.resolution.canvasHeight === 440, 'resized targets');
    expect(resized.resolution.rtAllocationCount === idle.resolution.rtAllocationCount + 1, 'Unexpected resize count.');

    const pointCount = mode === 'main' ? 5_000_000 : 100_000;
    const boxCount = mode === 'main' ? 50_000 : 10_000;
    viewer.dispatch({ type: 'setSettings', patch: { scene: 'boxes', boxCount } });
    await getFrame((t) => t.counts.instances === boxCount, 'box instances');
    viewer.dispatch({
      type: 'setSettings', patch: { scene: 'points', pointCount, interactingScale: 0.5, pointSizePx: 1, jitterOffsetMeters: 100_000 },
    });
    const points = await getFrame((t) => t.counts.points === pointCount, 'vertex-pulled points');
    expect(points.vram.byCategory['scene-points'] === pointCount * 16, 'Point memory was not tracked.');
    if (!initialCaps.timestampQuerySupported) {
      await getFrame((t) => t.submitLatencyMs > 0, 'queue latency fallback');
    }

    function benchmark(config) {
      const promise = new Promise((resolve) => {
        const unsubscribe = viewer.onBenchmarkComplete((result) => {
          unsubscribe();
          resolve(result);
        });
      });
      viewer.dispatch({ type: 'startBenchmark', config });
      return promise;
    }
    const config = {
      name: 'orbit', scene: 'jitter', pointCount: 100_000, boxCount: 10_000, scale: 0.5,
      warmupSeconds: 0.05, durationSeconds: 0.35,
    };
    const run = benchmark(config);
    const result = await run;
    expect(result.totalFrames > 1 && result.frameTimeMs.p95 > 0, 'The benchmark had too few samples.');
    expect(result.settings.scene === 'jitter' && result.settings.continuous && result.settings.interactingScale === 0.5 &&
      result.settings.jitterOffsetMeters === 100_000, 'Benchmark settings are incomplete.');
    const { resolution } = result;
    expect(resolution.canvasWidth === 640 && resolution.canvasHeight === 440 &&
      resolution.internalWidth === 320 && resolution.internalHeight === 220 && resolution.dpr === 1.5,
    'Benchmark resolution is incorrect.');
    expect(result.rtAllocationDelta === 0 && !result.deviceLostDuringRun, 'Unexpected benchmark allocation or device loss.');
    expect(result.uncapturedErrorCount === 0, 'Unexpected uncaptured GPU error during the benchmark.');
    expect((result.passGpuMs.scene.p95 !== null) === initialCaps.timestampQuerySupported, 'Timestamp reporting is incorrect.');

    const withLoss = benchmark({ ...config, scale: 0.67, durationSeconds: 0.65 });
    await getFrame((t) => t.schedulerState === 'continuous' && t.resolution.activeScale === 0.67, 'benchmark before loss');
    viewer.dispatch({ type: 'destroyDeviceForTest' });
    const recovered = await getFrame((t) => t.recoveredCount === 1 && t.deviceLostCount === 1, 'recovered device');
    expect(capsUpdates.length === 1 && viewer.capabilities === capsUpdates[0] &&
      initialCaps !== viewer.capabilities && viewer.capabilities.supported, 'Capabilities were not refreshed on recovery.');
    expect(recovered.uncapturedErrorCount === 0 && recovered.shaderDiagnostics.length === 0, 'GPU validation or shader error.');
    const lossResult = await withLoss;
    expect(lossResult.rtAllocationDelta === 1 && lossResult.deviceLostDuringRun, 'The benchmark lost its recovery metadata.');

    if (mode === 'worker') {
      worker.dispatchEvent(new MessageEvent('message', { data: { type: 'failed', reason: 'smoke: fatal worker message' } }));
      expect(fatalReasons.length === 1 && !viewer.capabilities.supported &&
        fatalReasons[0] === viewer.capabilities.reason, 'Fatal worker failures did not notify independently.');
      expect(capsUpdates.length === 1, 'Fatal worker failures leaked into capability notifications.');

      const errorViewer = await createViewer({ ...options, canvas: makeCanvas() });
      try {
        const reason = new Promise((resolve) => errorViewer.onFatal(resolve));
        worker.dispatchEvent(new ErrorEvent('error', { message: 'smoke: worker error event', cancelable: true }));
        expect(await reason === 'smoke: worker error event' && !errorViewer.capabilities.supported, 'Worker error was not fatal.');
      } finally {
        errorViewer.dispose();
      }
    }

    return {
      host: initialCaps.hostModeActual, limits: initialCaps.limitsMode, timestampQuery: initialCaps.timestampQuerySupported,
      pointCount, boxCount, frames: result.totalFrames, resolution,
      gridStripes,
      capabilityUpdates: capsUpdates.length, recovered: recovered.recoveredCount, uncapturedErrors: recovered.uncapturedErrorCount,
    };
  } finally {
    viewer.dispose();
  }
}

async function runPhase0b(mode) {
  const { createViewer } = await import('/src/index.ts');
  const { GpuResourceTracker } = await import('/src/gpu/resourceTracker.ts');
  const { GpuRadixSort, makeArguments } = await import('/src/splat/gpuRadixSort.ts');
  const { CpuRadixSort } = await import('/src/splat/cpuSplatSort.ts');
  const { verifySplatPixels } = await import('/test/browser/splatPixels.mjs');
  const expect = (condition, message) => { if (!condition) throw new Error(message); };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const adapter = await navigator.gpu.requestAdapter();
  expect(adapter, 'WebGPU adapter unavailable.');
  const timestamps = adapter.features.has('timestamp-query');
  const device = await adapter.requestDevice({ requiredFeatures: timestamps ? ['timestamp-query'] : [] });
  const errors = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const tracker = new GpuResourceTracker(device);
  const diagnostics = [];
  const verified = [];
  let pixelChecks;
  try {
    if (mode === 'splatPixels') {
      const result = await verifySplatPixels(device, tracker, diagnostics);
      expect(errors.length === 0 && diagnostics.length === 0, [...errors, ...diagnostics].join('\n'));
      return { ...result, uncapturedErrors: errors.length };
    }
    const radix = await GpuRadixSort.create(device, tracker, diagnostics);
    expect(diagnostics.length === 0, diagnostics.join('\n'));
    const make = (label, size, usage) => tracker.createBuffer({ label, size, usage }, 'splat-work');
    const control = await make('test control', 64, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const args = await make('test indirect', 32, GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST);
    let seed = 0x12345678;
    for (const [count, bits, equal] of [[1, 16], [255, 24], [256, 32], [65537, 16], [1000000, 32], [65537, 24, true]]) {
      const keys = new Uint32Array(count);
      const identity = new Uint32Array(count);
      for (let i = 0; i < count; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        keys[i] = equal ? 0xff12 : i % 3 ? seed & 0xffffffff : 0xffffffff;
        identity[i] = i;
      }
      const expected = new CpuRadixSort(count).sort(keys.slice(), identity.slice(), count, bits);
      const work = await radix.prepare(count, control, args);
      const read = await make('test refs', count * 4, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      const params = makeArguments(count);
      device.queue.writeBuffer(control, 0, params);
      device.queue.writeBuffer(args, 0, params.subarray(0, 8));
      device.queue.writeBuffer(work.keys[0], 0, keys);
      device.queue.writeBuffer(work.refs[0], 0, identity);
      const cmd = device.createCommandEncoder();
      const pass = cmd.beginComputePass();
      const output = work.record(pass, bits);
      expect(output === work.refs[bits === 24 ? 1 : 0], 'Unexpected radix output buffer.');
      pass.end();
      cmd.copyBufferToBuffer(output, 0, read, 0, count * 4);
      device.queue.submit([cmd.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const actual = new Uint32Array(read.getMappedRange());
      expect(errors.length === 0, errors.join('\n'));
      const mismatch = actual.findIndex((ref, i) => ref !== expected[i]);
      expect(mismatch === -1, 'Radix permutation differs for ' + count + ' at ' + mismatch);
      read.unmap();
      tracker.destroy(read);
      work.dispose();
      verified.push({ count, bits, equal: !!equal });
    }
    pixelChecks = await verifySplatPixels(device, tracker, diagnostics);
    expect(errors.length === 0 && diagnostics.length === 0, [...errors, ...diagnostics].join('\n'));
  } finally {
    tracker.dispose();
    device.destroy();
  }

  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 240;
  document.body.append(canvas);
  const viewer = await createViewer({
    canvas, hostMode: 'worker', limitsMode: new URLSearchParams(location.search).get('limits'),
    initialScene: 'splats', initialSplatCount: 2_500_000, initialScale: 0.5,
  });
  try {
    expect(viewer.capabilities.supported, viewer.capabilities.reason);
    expect(viewer.capabilities.limits.maxStorageBufferBindingSize === 128 * 1024 * 1024, 'Default limits were not active.');
    async function frame(predicate, description) {
      const deadline = performance.now() + 25000;
      while (performance.now() < deadline) {
        const telemetry = viewer.getLatestTelemetry();
        expect(!telemetry?.uncapturedErrorCount, telemetry?.lastError);
        expect(!telemetry?.shaderDiagnostics.length, telemetry?.shaderDiagnostics.join('\n'));
        if (telemetry?.splat && predicate(telemetry)) return telemetry;
        await sleep(40);
      }
      throw new Error('Timed out waiting for ' + description + ': ' + JSON.stringify(viewer.getLatestTelemetry()));
    }
    const scale = { settledScale: 0.5, interactingScale: 0.5 };
    viewer.dispatch({ type: 'setSettings', patch: scale });
    const large = await frame((t) => t.splat.totalSplats === 2_500_000 && t.splat.visibleSplats > 0,
      '2.5 million splats');
    expect(large.splat.actualShDegree === 0 && large.splat.visibleSplats + large.splat.culledSplats === 2_500_000,
      'Unexpected visibility accounting.');

    const assetCount = 2_752_513;
    const compressed = new Blob([(() => {
      const header = new Uint8Array(16);
      const view = new DataView(header.buffer);
      view.setUint32(0, 0x5053474e, true);
      view.setUint32(4, 3, true);
      view.setUint32(8, assetCount, true);
      header[12] = 3;
      return header;
    })(), new Uint8Array(assetCount * 9), Uint8Array.of(190), new Uint8Array(assetCount * 56 - 1)]);
    const gzip = await new Response(compressed.stream().pipeThrough(new CompressionStream('gzip'))).blob();
    viewer.dispatch({ type: 'setSettings', patch: { splatShDegree: 3, splatCount: 100_000 } });
    const load = new Promise((resolve) => {
      const off = viewer.onAssetLoad((event) => { off(); resolve(event); });
    });
    viewer.dispatch({ type: 'loadSplatFile', name: 'downgrade.spz', file: gzip });
    const asset = await load;
    expect(asset.ok && asset.shDegree === 3 && asset.actualShDegree === 0 && asset.splatCount === assetCount,
      JSON.stringify(asset));
    focusFixedBounds();
    await frame((t) => t.splat.loadedAssetName === 'downgrade.spz' && t.splat.actualShDegree === 0 && t.splat.visibleSplats === 1,
      'loaded SH3 downgrade');
    viewer.dispatch({ type: 'setSettings', patch: { splatCount: 100_000, splatShDegree: 3, splatSortThrottleHz: 30 } });
    viewer.dispatch({ type: 'clearLoadedSplat' });
    const lit = await frame((t) => t.splat.loadedAssetName === null && t.splat.totalSplats === 100_000 &&
      t.splat.actualShDegree === 3 && t.splat.visibleSplats > 0 && t.submitsPerSec === 0, 'synthetic SH3');
    function pixels() {
      const capture = new OffscreenCanvas(canvas.width, canvas.height);
      const ctx = capture.getContext('2d');
      ctx.drawImage(canvas, 0, 0);
      return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    }
    const bare = pixels();
    viewer.dispatch({ type: 'setSettings', patch: { scene: 'splats_occluded' } });
    const occluded = await frame((t) => t.timestamp > lit.timestamp && t.counts.instances > 0 && t.submitsPerSec === 0,
      'opaque boxes and splats');
    const mixed = pixels();
    expect(mixed.some((value, i) => Math.abs(value - bare[i]) > 30), 'Occlusion did not change the rendered pixels.');
    expect(occluded.splat.visibleSplats > 0, 'Splats disappeared behind the opaque pass.');

    async function bench(sortBackend, runOrderLabel) {
      const result = new Promise((resolve) => {
        const off = viewer.onBenchmarkComplete((value) => { off(); resolve(value); });
      });
      viewer.dispatch({ type: 'startBenchmark', config: {
        name: 'orbit', scene: 'splats_occluded', scale: 0.5, pointCount: 100000, boxCount: 10000,
        splatCount: 100000, splatShDegree: 0, splatSortBackend: sortBackend, splatSortThrottleHz: 30,
        simulateInteraction: true, runOrderLabel, warmupSeconds: 0.35, durationSeconds: 1.1,
      } });
      return result;
    }
    const gpu = await bench('gpu', '1-gpu');
    const cpu = await bench('cpu', '2-cpu');
    expect(gpu.passExecutedCounts.edl === 0 && cpu.passExecutedCounts.edl === 0, 'EDL ran without point draws.');
    expect(gpu.splat.runOrderLabel === '1-gpu' && cpu.splat.runOrderLabel === '2-cpu', 'Benchmark order missing.');
    expect(gpu.passExecutedCounts.splatOrder === gpu.passExecutedCounts.splatSort &&
      gpu.passExecutedCounts.splatSort > 0 && gpu.passExecutedCounts.splatSort < gpu.totalFrames &&
      gpu.passExecutedCounts.splatProject === gpu.totalFrames &&
      gpu.passExecutedCounts.splatRaster === gpu.totalFrames && gpu.splat.orderStalenessP95 > 0,
      'Skipped GPU sort frames lost their raster pass or persistent order: ' + JSON.stringify(gpu));
    expect(cpu.splat.sortMsP50 > 0 && cpu.splat.uploadMsP50 !== null && cpu.splat.visibleSplatsP50 > 0 &&
      cpu.passExecutedCounts.splatOrder === 0 && cpu.passExecutedCounts.splatSort === 0 &&
      cpu.passExecutedCounts.splatProject === cpu.totalFrames && cpu.passExecutedCounts.splatRaster === cpu.totalFrames,
      'CPU Worker did not produce a comparable benchmark: ' + JSON.stringify(cpu));
    if (viewer.capabilities.timestampQuerySupported) {
      expect(gpu.splat.orderMsP50 >= gpu.splat.sortMsP50 && gpu.splat.orderMsP95 >= gpu.splat.sortMsP95 &&
        gpu.passGpuMs.splatOrder.p50 !== null && gpu.passGpuMs.splatProject.p50 !== null,
      'GPU order timings did not include cull, scan and compact.');
    }
    expect(cpu.splat.orderMsP50 >= cpu.splat.sortMsP50 && cpu.splat.orderMsP95 >= cpu.splat.sortMsP95,
      'CPU order timings did not include Worker sorting and upload.');
    expect(gpu.splat.sortDomainCount > 0 && gpu.splat.sortDomainCount <= 100000 &&
      cpu.splat.sortDomainCount > 0 && cpu.splat.sortDomainCount <= 100000, 'Compacted sort domain was missing.');
    expect(gpu.rtAllocationDelta === 0 && cpu.rtAllocationDelta === 0 && !gpu.uncapturedErrorCount &&
      !cpu.uncapturedErrorCount && !viewer.getLatestTelemetry().uncapturedErrorCount, 'Unexpected GPU errors or RT allocation.');
    const occlusionHeader = [
      'ply', 'format binary_little_endian 1.0', 'element vertex 1',
      ...['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
        'rot_0', 'rot_1', 'rot_2', 'rot_3'].map((name) => 'property float ' + name),
      'end_header', '',
    ].join('\n');
    // In viewer coordinates this point is at the center of the first opaque box.
    const coloredSplat = new Blob([occlusionHeader, Float32Array.of(
      -1.15, 0.42, -2.85, -1.77, 1.77, -1.77, 6, -2.9, -2.9, -2.9, 1, 0, 0, 0,
    )]);
    function greenPixels() {
      const rgba = pixels();
      let green = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i] < 65 && rgba[i + 1] > 165 && rgba[i + 2] < 65) green++;
      }
      return green;
    }
    function focusFixedBounds() {
      viewer.dispatch({ type: 'cameraFocusAabb', min: [-2, -2, -2], max: [2, 2, 2] });
    }
    viewer.dispatch({ type: 'setSettings', patch: { scene: 'splats', ...scale } });
    viewer.dispatch({ type: 'loadSplatFile', name: 'occlusion.ply', file: coloredSplat });
    const loaded = await frame((t) => t.splat.loadedAssetName === 'occlusion.ply', 'occlusion fixture');
    focusFixedBounds();
    const front = await frame((t) => t.timestamp > loaded.timestamp && t.splat.visibleSplats === 1 && t.submitsPerSec === 0,
      'green splat before opaque depth');
    const visibleGreen = greenPixels();
    expect(visibleGreen > 0, 'The green occlusion fixture did not render.');
    viewer.dispatch({ type: 'setSettings', patch: { scene: 'splats_occluded' } });
    focusFixedBounds();
    const behind = await frame((t) => t.timestamp > front.timestamp && t.counts.instances > 0 &&
      t.splat.visibleSplats === 1 && t.submitsPerSec === 0, 'green splat behind opaque depth');
    expect(greenPixels() === 0, 'The opaque depth attachment did not occlude the green splat.');
    viewer.dispatch({ type: 'destroyDeviceForTest' });
    const restored = await frame((t) => t.timestamp > behind.timestamp && t.recoveredCount === 1 &&
      t.splat.loadedAssetName === 'occlusion.ply' && t.splat.visibleSplats === 1 && t.submitsPerSec === 0,
    'occluded loaded data after GPU recovery');
    expect(restored.deviceLostCount === 1 && greenPixels() === 0, 'Loaded data or depth was lost during GPU recovery.');

    return { verified, pixelChecks, large: large.splat.totalSplats, downgraded: asset.splatCount,
      earlyZ: { visibleGreen, occludedGreen: 0 }, loadedAssetRecovered: restored.splat.loadedAssetName,
      gpu: gpu.splat, cpu: cpu.splat, gpuPasses: gpu.passExecutedCounts, cpuPasses: cpu.passExecutedCounts };
  } finally {
    viewer.dispose();
  }
}

function smokeServer(root, cacheDir, nativeOptimizerOutput) {
  return createServer({
    root, cacheDir, configFile: false,
    optimizeDeps: { include: ['laz-perf/lib/worker/laz-perf.js', 'meshoptimizer/decoder'], exclude: ['@webviewer/core'] },
    plugins: [{
      name: 'core-smoke-page',
      configureServer(vite) {
        if (nativeOptimizerOutput) {
          vite.middlewares.use('/__optimizer_native__', (request, response, next) => {
            const parts = request.url.slice(1).split('/');
            if (!parts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..')) return next();
            return readFile(join(nativeOptimizerOutput, ...parts)).then((bytes) => {
              response.setHeader('Content-Type', parts.at(-1).endsWith('.webp') ? 'image/webp' : 'application/json');
              response.end(bytes);
            }).catch(next);
          });
        }
        vite.middlewares.use((request, response, next) => {
          if (!request.url?.startsWith('/__phase2c_tiles__/')) return next();
          if (request.url === '/__phase2c_tiles__/broken.json') {
            return readFile(join(root, 'test/fixtures/phase2b/tiles/tileset.json'), 'utf8').then((source) => {
              const manifest = JSON.parse(source);
              manifest.root.content = { uri: 'missing.glb' };
              response.setHeader('Content-Type', 'application/json');
              response.end(JSON.stringify(manifest));
            }).catch(next);
          }
          request.url = request.url.replace('/__phase2c_tiles__/', '/test/fixtures/phase2b/tiles/');
          if (request.url.endsWith('.glb')) setTimeout(next, 450);
          else next();
        });
        vite.middlewares.use('/__core_smoke__', (request, response) => {
          response.setHeader('Content-Type', 'text/html');
          if (!request.url.includes('mode=plyOptimizerInline')) {
            response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
            response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
          }
          response.end('<!doctype html><html><body></body></html>');
        });
      },
    }],
    server: {
      host: '127.0.0.1', watch: null, hmr: false, fs: { allow: [root, repositoryRoot] },
      headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    },
  });
}

async function benchmarkOn(cdp, port, baseline) {
  const url = 'http://127.0.0.1:' + port + '/__core_smoke__?mode=timing';
  await cdp.send('Page.navigate', { url });
  await waitFor(async () => {
    const entry = await cdp.send('Runtime.evaluate', { expression: 'document.readyState === "complete" && location.href === ' + JSON.stringify(url),
      returnByValue: true });
    return entry.result.value === true;
  }, 'benchmark page');
  const result = await cdp.send('Runtime.evaluate', {
    expression: "import('/test/browser/phase1b.mjs').then(({ regression }) => regression(" +
      JSON.stringify([baseline]) + ', false).then(([measurement]) => measurement))',
    awaitPromise: true, returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}

const timingWithin1b = (measurement, frame, scene) => measurement.frame[1] <= frame * 1.02 &&
  measurement.scene[1] <= Math.max(scene * 1.02, scene + 0.10);
const median = (samples) => [...samples].sort((a, b) => a - b)[1];

async function verifyPhase1bRegression(cdp, vitePort, phase0c, phase1b, results) {
  const repeat = [];
  const publishedComparisons = [];
  for (const result of results) {
    const baseline = phase1b.find((entry) => entry.condition === result.condition);
    assert.ok(baseline, 'Missing Phase 1B baseline for ' + result.condition);
    assert.ok(result.vram[1] <= baseline.vramPeakPhase1bBytes + 1024 * 1024 && result.texturePeak <= 4 &&
      result.errors === 0 && result.allocations === 0 && result.stableBundleSamples >= 3,
    'Phase 1B structural regression: ' + JSON.stringify(result));
    const published = { condition: result.condition, frame: [baseline.frameP95Phase1bMs, result.frame[1]],
      scene: [baseline.sceneGpuP95Phase1bMs, result.scene[1]] };
    publishedComparisons.push(published);
    if (!timingWithin1b(result, published.frame[0], published.scene[0])) repeat.push(published);
  }
  if (!repeat.length) return { published: publishedComparisons, interleaved: [] };

  // GPU clocks can shift enough for the unchanged Phase 1B code to exceed its
  // published millisecond thresholds. Repeat the affected conditions against
  // that revision on the same device, with the same thresholds.
  const temporaryRoot = await realpath(tmpdir());
  const workspace = await mkdtemp(join(temporaryRoot, 'webviewer-phase1b-control-'));
  const dependencies = join(workspace, 'node_modules');
  let linked = false;
  let server;
  try {
    const archive = join(workspace, 'baseline.tar');
    execFileSync('git', ['archive', '--format=tar', '--output', archive, 'a482c95',
      'packages/core', 'tsconfig.base.json', 'package.json'], { cwd: repositoryRoot });
    execFileSync('tar', ['-xf', archive, '-C', workspace]);
    await symlink(await realpath(join(repositoryRoot, 'node_modules')), dependencies,
      process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
    const root = join(workspace, 'packages', 'core');
    await copyFile(join(coreRoot, 'test/browser/phase1b.mjs'), join(root, 'test/browser/phase1b.mjs'));
    server = await smokeServer(root, join(workspace, 'vite-cache'));
    await server.listen();
    const controlPort = server.httpServer.address().port;
    const comparisons = [];
    for (const published of repeat) {
      const scenario = phase0c.find(({ config }) => config.runOrderLabel === published.condition);
      assert.ok(scenario, 'Missing Phase 0-C scenario for ' + published.condition);
      const samples = [[], []];
      const ports = [controlPort, vitePort];
      // Alternate which revision goes first in the three pairs.
      for (const pair of [[0, 1], [1, 0], [0, 1]]) {
        for (const side of pair) samples[side].push(await benchmarkOn(cdp, ports[side], scenario));
      }
      const frame = samples.map((group) => median(group.map((sample) => sample.frame[1])));
      const scene = samples.map((group) => median(group.map((sample) => sample.scene[1])));
      const measurement = { published, interleavedMedian: { frame, scene },
        samples: samples.map((group) => group.map((sample) => ({ frame: sample.frame[1], scene: sample.scene[1] }))) };
      // The archived run must still resemble its own published baseline.
      // Fixed floors cover timer noise, while the relative bounds reject clock-state changes.
      const frameDrift = Math.max(2, published.frame[0] * 0.12);
      const sceneDrift = Math.max(0.25, published.scene[0] * 0.30);
      assert.ok(Math.abs(frame[0] - published.frame[0]) <= frameDrift && Math.abs(scene[0] - published.scene[0]) <= sceneDrift,
        'Phase 1B timing control outside the published drift band: ' + JSON.stringify(measurement));
      const referenceFrame = scenario.frameTimeMs.p95, referenceScene = scenario.passGpuMs.scene.p95;
      assert.ok(frame[1] <= referenceFrame * 1.03 && scene[1] <= Math.max(referenceScene * 1.05, referenceScene + 0.20),
        'Phase 0-C timing regression in the candidate median: ' + JSON.stringify(measurement));
      assert.ok(timingWithin1b({ frame, scene }, frame[0], scene[0]),
        'Phase 1B timing regression against the same-run control: ' + JSON.stringify(measurement));
      comparisons.push(measurement);
    }
    return { published: publishedComparisons, interleaved: comparisons };
  } finally {
    await server?.close();
    assert.equal(dirname(workspace), temporaryRoot);
    if (linked) await unlink(dependencies);
    await rm(workspace, { recursive: true, force: true });
  }
}

async function main() {
  const executable = await chromePath();
  const profile = await mkdtemp(join(tmpdir(), 'webviewer-core-smoke-'));
  let optimizerFixtureDir;
  let server;
  let chrome;
  let exited;
  let cdp;
  try {
    if (modes.some((mode) => mode === 'plyOptimizer' || mode === 'plyOptimizerInline')) {
      optimizerFixtureDir = await mkdtemp(join(tmpdir(), 'webviewer-optimizer-parity-'));
      const { optimizerFixture } = await import('./plyOptimizer.mjs');
      const input = join(optimizerFixtureDir, 'input.ply');
      await writeFile(input, optimizerFixture());
      execFileSync('cargo', ['run', '--quiet', '--release', '--manifest-path', 'tools/optimizer/Cargo.toml', '-p', 'optimizer-cli',
        '--locked', '--', 'sog', input, '-o', join(optimizerFixtureDir, 'out'), '--mode', 'streamed', '--no-atomic-publish',
        '--browser-budget', '--memory-budget-mb', '512', '--max-file-splats', '65536', '--min-node-splats', '8192'],
      { cwd: repositoryRoot, windowsHide: true });
    }
    server = await smokeServer(coreRoot, undefined, optimizerFixtureDir && join(optimizerFixtureDir, 'out'));
    await server.listen();
    const vitePort = server.httpServer.address().port;
    chrome = spawn(executable, [
      '--headless=new', '--no-first-run', '--no-default-browser-check', '--enable-unsafe-webgpu',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--use-gpu-in-tests',
      '--ignore-gpu-blocklist', '--remote-debugging-port=0', '--window-size=900,700',
      '--user-data-dir=' + profile, 'about:blank',
    ], { stdio: 'ignore', windowsHide: true });
    let chromeError;
    exited = new Promise((resolve) => {
      chrome.once('exit', resolve);
      chrome.once('error', (error) => { chromeError = error; resolve(); });
    });
    const devTools = await waitFor(async () => {
      if (chromeError) throw chromeError;
      return readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
    }, 'Chrome DevTools');
    const devToolsPort = Number(devTools.split(/\r?\n/)[0]);
    const targets = await (await fetch('http://127.0.0.1:' + devToolsPort + '/json/list')).json();
    const target = targets.find((entry) => entry.type === 'page');
    assert.ok(target, 'Chrome DevTools did not expose a page.');
    cdp = await connect(target.webSocketDebuggerUrl);
    let measuredPhase1b = null;
    for (const mode of modes) {
      const url = 'http://127.0.0.1:' + vitePort + '/__core_smoke__?mode=' + mode + (mode.startsWith('phase') ? '&limits=default' : '');
      const response = await fetch(url);
      assert.ok(response.ok, `Smoke test server returned HTTP ${response.status} for ${url}`);
      const navigation = await cdp.send('Page.navigate', { url });
      assert.equal(navigation.errorText, undefined, `Chrome could not navigate to ${url}: ${navigation.errorText}`);
      await waitFor(async () => {
        const evaluation = await cdp.send('Runtime.evaluate', {
          expression: `new URLSearchParams(location.search).get('mode') === '${mode}' && document.readyState !== 'loading'`,
          returnByValue: true,
        });
        return evaluation.result.value === true;
      }, mode + ' page');
      const benchmarkBaselines = ['phase1a-bench', 'phase1b', 'phase1c'].includes(mode) ? await Promise.all(phase0cBaselines.map(async (name) =>
        JSON.parse(await readFile(new URL('../../../../reports/phase-0c/bench-' + name + '.json', import.meta.url), 'utf8')))) : null;
      const phase1bBaselines = mode === 'phase1c' ? JSON.parse(await readFile(
        new URL('../../../../reports/phase-1b/regression-bench.json', import.meta.url), 'utf8')).regressionVsPhase0c : null;
      const phase1cVram = mode === 'phase2a' ? JSON.parse(await readFile(
        new URL('../../../../reports/phase-1c/capture-summary.json', import.meta.url), 'utf8')).integrated.vram : null;
      const evaluation = await cdp.send('Runtime.evaluate', {
        expression: mode === 'phase0c' ? "import('/test/browser/phase0c.mjs').then((module) => module.runPhase0c(" +
          JSON.stringify(Math.max(10, Number(process.env.CORE_SMOKE_ORBIT_SECONDS) || 13)) + '))'
          : mode === 'phase1b' ? "import('/test/browser/phase1b.mjs').then((module) => module.runPhase1b(" +
            JSON.stringify(benchmarkBaselines) + '))'
          : mode === 'phase1c' ? "import('/test/browser/phase1c.mjs').then((module) => module.runPhase1c(" +
            [benchmarkBaselines, measuredPhase1b].map((value) => JSON.stringify(value)).join(',') + '))'
          : mode === 'phase2a' ? "import('/test/browser/phase2a.mjs').then((module) => module.runPhase2a(" +
            JSON.stringify(phase1cVram) + '))'
          : mode === 'phase2b' ? "import('/test/browser/phase2b.mjs').then((module) => module.runPhase2b())"
          : mode === 'phase2c' ? "import('/test/browser/phase2c.mjs').then((module) => module.runPhase2c())"
          : mode === 'plyOptimizer' || mode === 'plyOptimizerInline'
            ? "import('/test/browser/plyOptimizer.mjs').then((module) => module.runPlyOptimizer(" +
              JSON.stringify(mode === 'plyOptimizerInline') + '))'
          : benchmarkBaselines ? "import('/test/browser/phase1a.mjs').then((module) => module.benchmarkPhase1a(" +
            JSON.stringify(benchmarkBaselines) + '))'
          : mode === 'phase1a' ? "import('/test/browser/phase1a.mjs').then((module) => module.runPhase1a())"
          : '(' + (mode === 'phase0b' || mode === 'splatPixels' ? runPhase0b : runInBrowser).toString() + ')(' + JSON.stringify(mode) + ')',
        awaitPromise: true, returnByValue: true,
      });
      if (evaluation.exceptionDetails) {
        throw new Error(mode + ': ' + (evaluation.exceptionDetails.exception?.description ?? evaluation.exceptionDetails.text));
      }
      if (mode === 'phase1b') measuredPhase1b = evaluation.result.value.regression;
      if (mode === 'phase1c') {
        const phase1c = evaluation.result.value;
        phase1c.timingControls = await verifyPhase1bRegression(cdp, vitePort, benchmarkBaselines, phase1bBaselines, phase1c.regression);
      }
      console.log(mode, JSON.stringify(evaluation.result.value));
    }
  } finally {
    if (cdp) {
      await cdp.send('Browser.close').catch(() => {});
      cdp.close();
    }
    if (chrome && exited) {
      const stopped = await Promise.race([exited.then(() => true), sleep(2500, false)]);
      if (!stopped) {
        chrome.kill();
        await exited;
      }
    }
    await server?.close();
    if (optimizerFixtureDir) await rm(optimizerFixtureDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

await main();
