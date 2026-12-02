import { initialSettings } from '../../src/api/settings';
import { Camera64 } from '../../src/camera/camera64';
import { passBit } from '../../src/gpu/frameContext';
import { Renderer } from '../../src/gpu/renderer';
import { SCAN_TILE } from '../../src/gpu/arenaAllocator';
import { PickQueue } from '../../src/picking/picker';
import { bufferGroup, computePipelines } from '../../src/splat/gpuRadixSort';
import { addPosition, allocate, finish, loadSplatFile } from '../../src/splat/loaders';
import { MAX_SPLAT_CUTOFF, PROJECTED_SPLAT_WGSL, readStreamA, readStreamB, unpackColorOpacity } from '../../src/splat/splatPacking';
import { SplatPipeline } from '../../src/splat/splatPipeline';
import { fixedSplatCount } from '../../src/splat/subPageAllocator';
import common from '../../src/splat/shaders/common.wgsl?raw';
import project from '../../src/splat/shaders/project.wgsl?raw';
import scan from '../../src/splat/shaders/scan.wgsl?raw';
import radix from '../../src/splat/shaders/radix.wgsl?raw';

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function fixture(name, x, scales, opacity = 0) {
  const fields = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
    'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const header = ['ply', 'format binary_little_endian 1.0', 'element vertex 1',
    ...fields.map((field) => 'property float ' + field), 'end_header', ''].join('\n');
  return loadSplatFile(name, new Blob([header, Float32Array.of(
    x, 0, 0, 1.2, -0.9, -0.35, opacity, ...scales.map(Math.log), 1, 0, 0, 0,
  )]));
}

const width = 256;
const height = 192;
const offset = (x, y) => 4 * (y * width + x);

function verifyClipping(rgba, dataset, focal, oversized) {
  const [r, g, b, alpha] = unpackColorOpacity(readStreamA(dataset.a, 0).colorOpacity);
  const sigma = readStreamB(dataset.b, 0).logScale.slice(0, 2)
    .map((logScale) => Math.sqrt((Math.exp(logScale) * focal / 0.5) ** 2 + 0.3));
  const cutoff = Math.sqrt(2 * Math.log(255 * alpha));
  const radii = sigma.map((s) => cutoff * s);
  const maxRadius = Math.min(2 * Math.max(width, height), 32768);
  expect(cutoff > 3 && radii[1] < maxRadius && (radii[0] > maxRadius) === oversized,
    'The fixture must exercise the expected cutoff and axis clamp.');

  const pixelAt = (dx, dy) => offset(width / 2 + dx, height / 2 + dy);
  const alphaAt = (dx, dy) => rgba[pixelAt(dx, dy) + 3];
  const samples = oversized ? [[0, 0], [91, 34], [120, 0], [0, 64]] : [[0, 0], [35, 24], [85, 0], [0, 61]];
  for (const [dx, dy] of samples) {
    const at = pixelAt(dx, dy);
    const a = alpha * Math.exp(-0.5 * (((dx + 0.5) / sigma[0]) ** 2 + ((dy + 0.5) / sigma[1]) ** 2));
    const expected = [r * a + 0.022 * (1 - a), g * a + 0.033 * (1 - a), b * a + 0.055 * (1 - a), a];
    for (let channel = 0; channel < 4; channel++) {
      expect(Math.abs(rgba[at + channel] - Math.round(255 * expected[channel])) <= 2,
        'Splat changed Gaussian color or alpha at ' + dx + ',' + dy + ' (channel ' + channel + ').');
    }
  }

  for (const [axis, half] of [width / 2, height / 2].entries()) {
    const alongAxis = axis === 0 ? alphaAt : (d, tangent) => alphaAt(tangent, d);
    const sample = (d) => alongAxis(d, 0);
    for (let d = 1; d < half; d++) {
      expect(sample(d) <= sample(d - 1), 'Splat alpha increased along axis ' + axis + ' at pixel ' + d + '.');
    }
    if (axis === 0 && oversized) continue; // The clamped major edge is off-screen.
    const border = Math.floor(radii[axis]);
    expect(border + 2 < half, 'The fixture must show the quad border.');
    expect(sample(border - 2) > 0, 'The splat was clipped before its Gaussian tail.');
    const tangentHalf = axis === 0 ? height / 2 : width / 2;
    let borderAlpha = 0;
    for (let tangent = -tangentHalf; tangent < tangentHalf; tangent++) {
      borderAlpha = Math.max(borderAlpha, alongAxis(border, tangent), alongAxis(-border - 1, tangent));
    }
    expect(borderAlpha <= 1 && sample(border + 2) === 0,
      'The splat has a visible hard edge on axis ' + axis + '.');
  }
  if (oversized) {
    const sharedMinorRadius = maxRadius * sigma[1] / sigma[0];
    const dy = Math.ceil(sharedMinorRadius) + 3;
    expect(dy < radii[1] && alphaAt(0, dy) > 1, 'Clamping the major axis shortened the unclamped minor axis.');
  }
}

function psnrRgb(a, b) {
  let squaredError = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c++) squaredError += (a[i + c] - b[i + c]) ** 2;
  }
  const mse = squaredError / (width * height * 3);
  return mse ? 10 * Math.log10(255 ** 2 / mse) : Infinity;
}

async function verifyDesktopRadixScan(device, tracker, diagnostics) {
  const count = fixedSplatCount(2048);
  const tiles = Math.ceil(count / SCAN_TILE);
  expect(tiles > SCAN_TILE, 'The desktop fixture must exercise the second radix scan tile.');
  const { csScanHistSuper } = await computePipelines(device, common + scan + radix, ['csScanHistSuper'], diagnostics);
  const words = Uint32Array.from({ length: tiles }, (_, i) => (i % 13) + 1);
  const make = (label, size, usage) => tracker.createBuffer({ label, size, usage }, 'splat-work');
  const copyDst = GPUBufferUsage.COPY_DST;
  const [settings, control, supers, readback] = await Promise.all([
    make('Desktop radix settings', 32, GPUBufferUsage.UNIFORM | copyDst),
    make('Desktop radix control', 64, GPUBufferUsage.STORAGE | copyDst),
    make('Desktop radix tile sums', words.byteLength, GPUBufferUsage.STORAGE | copyDst | GPUBufferUsage.COPY_SRC),
    make('Desktop radix readback', words.byteLength, GPUBufferUsage.MAP_READ | copyDst),
  ]);
  try {
    device.queue.writeBuffer(settings, 4, Uint32Array.of(count));
    device.queue.writeBuffer(control, 60, Uint32Array.of(count));
    device.queue.writeBuffer(supers, 0, words);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(csScanHistSuper);
    pass.setBindGroup(0, bufferGroup(device, csScanHistSuper, { 1: settings, 7: supers, 8: control }));
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(supers, 0, readback, 0, words.byteLength);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    let offset = 0;
    const actual = new Uint32Array(readback.getMappedRange());
    expect(actual.every((value, i) => {
      const matches = value === offset;
      offset += words[i];
      return matches;
    }), 'Desktop radix prefix sums changed across the tile boundary.');
  } finally {
    for (const buffer of [settings, control, supers, readback]) tracker.destroy(buffer);
  }
  return tiles;
}

async function verifyFootprintPrecision(device, tracker, diagnostics) {
  const probe = `
@group(0) @binding(3) var<storage, read_write> footprintProbe: array<vec4<f32>, 5>;

@compute @workgroup_size(1)
fn csProbeFootprints() {
  let cases = array(vec2(1e18, 4e17), vec2(1e9, 0.1), vec2(1e18, 0.1), vec2(3.0, 2.0));
  for (var i = 0u; i < 4u; i++) {
    let s = cases[i];
    let linear = mat3x3(vec3(s.x, 0.0, 0.0), vec3(0.0, s.y, 0.0), vec3(0.0, 0.0, 1.0));
    let footprint = makeFootprint(vec4(0u, 0u, 0u, 0xff000000u), vec4(0xc0000000u, 0u, 0u, 1u),
      linear, vec3(0.0, 0.0, -1.0), 1.0);
    footprintProbe[i] = vec4(footprint.major.x, footprint.minor, footprint.cutMinor, footprint.alpha);
  }
  // The unscaled shader's arithmetic for the ordinary case above.
  let screenX = vec3(3.0 * uFrame.focal.x, 0.0, 0.0);
  let screenY = vec3(0.0, 2.0 * uFrame.focal.y, 0.0);
  let rawX = dot(screenX, screenX);
  let rawY = dot(screenY, screenY);
  let covX = rawX + 0.3;
  let covY = rawY + 0.3;
  let crossScreen = cross(screenX, screenY);
  let detRaw = dot(crossScreen, crossScreen);
  let detFiltered = detRaw + 0.3 * (rawX + rawY) + 0.09;
  let alpha = sqrt(detRaw / max(detFiltered, 1e-12));
  let cutoff = sqrt(2.0 * log(255.0 * alpha));
  let eigenMajor = 0.5 * (covX + covY) + length(vec2(0.5 * (covX - covY), 0.0));
  let sigmaMinor = sqrt(max(0.3, detFiltered / eigenMajor));
  let minor = min(cutoff * sigmaMinor, uSplat.maxRadius);
  footprintProbe[4] = vec4(min(cutoff * sqrt(eigenMajor), uSplat.maxRadius), minor, minor / sigmaMinor, min(0.99, alpha));
}
`;
  const { csProbeFootprints } = await computePipelines(device, PROJECTED_SPLAT_WGSL + common + project + probe,
    ['csProbeFootprints'], diagnostics);
  const make = (label, size, usage) => tracker.createBuffer({ label, size, usage }, 'splat-work');
  const [frame, settings, output, readback] = await Promise.all([
    make('Footprint probe frame', 96, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
    make('Footprint probe settings', 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
    make('Footprint probe output', 80, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC),
    make('Footprint probe readback', 80, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
  ]);
  try {
    device.queue.writeBuffer(frame, 0, Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
      width, height, 1, 1, 1, 1, 0.01, 0));
    device.queue.writeBuffer(settings, 28, Float32Array.of(512));
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(csProbeFootprints);
    pass.setBindGroup(0, bufferGroup(device, csProbeFootprints, { 0: frame, 1: settings, 3: output }));
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 80);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const actual = new Float32Array(readback.getMappedRange());
    expect(actual.every(Number.isFinite) && actual[0] === 512 && actual[1] === 512 && actual[3] > 0.98,
      'A projected sigma near 1e18 produced an invalid footprint: ' + actual.slice(0, 4));
    for (const index of [4, 8]) {
      const sigmaMinor = actual[index + 1] / actual[index + 2];
      expect(actual[index] === 512 && Math.abs(sigmaMinor - Math.sqrt(0.31)) < 1e-6,
        'The elongated Gaussian lost its filtered minor axis: ' + actual.slice(index, index + 4));
    }
    const words = new Uint32Array(actual.buffer);
    const cutoffByte = (i) => Math.ceil(Math.min(1, actual[i] / MAX_SPLAT_CUTOFF) * 255);
    expect(words[12] === words[16] && words[13] === words[17] && words[15] === words[19] &&
      cutoffByte(14) === cutoffByte(18), 'Scaling changed the ordinary projected footprint bits: ' + words.slice(12, 20));
  } finally {
    for (const buffer of [frame, settings, output, readback]) tracker.destroy(buffer);
  }
}

export async function verifySplatPixels(device, tracker, diagnostics) {
  const desktopRadixScanTiles = await verifyDesktopRadixScan(device, tracker, diagnostics);
  await verifyFootprintPrecision(device, tracker, diagnostics);
  const staticSplats = await SplatPipeline.create(device, tracker, 'rgba8unorm', 'depth32float', diagnostics,
    null, false, () => {}, 2048);
  let desktopStaticShDegree;
  try {
    const data = allocate(1, 3, 'Desktop SH3 fixture', false);
    addPosition(data, new Float32Array(data.a.buffer), [0, 0, 0], 0);
    await staticSplats.prepareStatic(initialSettings({ vramBudgetMb: 2048, splatShDegree: 3 }), finish(data));
    desktopStaticShDegree = staticSplats.telemetry(1, 1).actualShDegree;
    expect(desktopStaticShDegree === 3, 'The 2048 MiB budget downgraded a static SH3 splat.');
  } finally {
    staticSplats.dispose();
  }
  const makeBuffer = (label, size) => tracker.createBuffer({
    label, size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  }, 'splat-work');
  const surface = new OffscreenCanvas(width, height);
  const renderer = new Renderer(device, navigator.gpu.getPreferredCanvasFormat(), null, false, () => {});
  const camera = new Camera64();
  const settings = initialSettings({ scene: 'splats', splatCount: 100000, splatSortThrottleHz: 30, edlEnabled: false });
  let colorRead;
  let orderRead;
  let pageRead;
  try {
    await renderer.initialize(diagnostics);
    renderer.attach(surface);
    colorRead = await makeBuffer('Pixel validation', width * height * 4);
    orderRead = await makeBuffer('Sorted-reference validation', settings.splatCount * 4 + 64);
    pageRead = await makeBuffer('PageTable validation', 65536);
    const capture = async (readOrder = false) => {
      const cmd = device.createCommandEncoder();
      cmd.copyTextureToBuffer({ texture: renderer.targets.colors[0] }, {
        buffer: colorRead, bytesPerRow: width * 4,
      }, [width, height]);
      if (readOrder) {
        const pipeline = renderer.splats;
        cmd.copyBufferToBuffer(pipeline.control, 0, orderRead, 0, 64);
        cmd.copyBufferToBuffer(pipeline.sortedRefs, 0, orderRead, 64, settings.splatCount * 4);
        cmd.copyBufferToBuffer(pipeline.pageUniform, 0, pageRead, 0, 65536);
      }
      device.queue.submit([cmd.finish()]);
      await colorRead.mapAsync(GPUMapMode.READ);
      const rgba = new Uint8Array(colorRead.getMappedRange()).slice();
      colorRead.unmap();
      if (!readOrder) return { rgba };
      await Promise.all([orderRead.mapAsync(GPUMapMode.READ), pageRead.mapAsync(GPUMapMode.READ)]);
      const words = new Uint32Array(orderRead.getMappedRange());
      const count = words[15];
      const refs = words.slice(16, 16 + count);
      const pages = new Uint32Array(pageRead.getMappedRange());
      expect(count > 0 && count <= settings.splatCount && refs.length === count, 'Invalid indirect sort count.');
      const seen = new Set();
      for (const ref of refs) {
        const page = (ref >>> 16) * 4;
        const local = ref & 65535;
        expect(page + 3 < pages.length && pages[page] === 0 && local < pages[page + 2] &&
          pages[page + 1] + local < settings.splatCount,
        'sortedRefs contains a page or element outside the current GPU PageTable: ' + ref);
        seen.add(ref);
      }
      expect(seen.size === count, 'sortedRefs contains duplicates.');
      orderRead.unmap();
      pageRead.unmap();
      return { rgba, refs };
    };

    camera.reset([0, 0, 0], 0.5);
    const tanY = Math.tan(camera.fovYRad / 2);
    const centerAlphas = [];
    for (const [scales, oversized] of [[[0.11, 0.075, 0.05], false], [[0.85, 0.075, 0.05], true]]) {
      const close = await fixture('close.ply', 0, scales, Math.log(9));
      await renderer.prepare(width, height, settings, surface, close, diagnostics);
      renderer.render(camera, settings, 1, performance.now(), 'idle', false, true);
      const { rgba } = await capture();
      verifyClipping(rgba, close, height / (2 * tanY), oversized);
      centerAlphas.push(rgba[offset(width / 2, height / 2) + 3]);
    }

    const pickSplat = await fixture('pick.ply', 0, [0.11, 0.075, 0.05], Math.log(0.58 / 0.42));
    await renderer.prepare(width, height, settings, surface, pickSplat, diagnostics);
    const picks = new Promise((resolve) => {
      const results = new Map();
      const queue = new PickQueue((result) => {
        results.set(result.requestId, result);
        if (results.size === 2) resolve(results);
      });
      for (const [requestId, dx, dy] of [['inside', 14, 4], ['corner', 100, 70]]) {
        queue.add({ type: 'pick', requestId, u: (width / 2 + dx + 0.5) / width, v: (height / 2 + dy + 0.5) / height });
      }
      renderer.render(camera, settings, 1, performance.now(), 'idle', false, true,
        undefined, null, pickSplat, undefined, undefined, queue, 1);
    });
    const pickResults = await picks;
    const inside = pickResults.get('inside'), corner = pickResults.get('corner');
    expect(inside.hit && inside.kind === 'splats', 'Off-center pick inside the elongated splat missed: ' + JSON.stringify(inside));
    expect(!corner.hit && !corner.reason, 'Pick outside the ellipse hit or failed: ' + JSON.stringify(corner));

    const edge = await fixture('edge.ply', 2 * tanY * width / height + 0.2, [0.13, 0.13, 0.13]);
    await renderer.prepare(width, height, settings, surface, edge, diagnostics);
    camera.reset([0, 0, 0], 2);
    const unthrottled = { ...settings, splatSortThrottleHz: 0 };
    renderer.render(camera, unthrottled, 1, performance.now(), 'idle', false, true);
    const edgeImage = (await capture()).rgba;
    expect(edgeImage[offset(width - 2, height / 2) + 3] > 0,
      'GPU culling dropped a sphere whose center lies beyond the viewport.');

    const focal = height / (2 * tanY);
    const filteredEdge = await fixture('filtered-edge.ply', 2 * tanY * width / height + 2 / focal,
      [0.0012, 0.0012, 0.0012], Math.log(9));
    await renderer.prepare(width, height, settings, surface, filteredEdge, diagnostics);
    renderer.render(camera, unthrottled, 1, performance.now(), 'idle', false, true);
    const guardOne = (await capture()).rgba;
    renderer.render(camera, settings, 1, performance.now(), 'idle', false, true);
    const guardWider = (await capture()).rgba;
    expect(guardWider[offset(width - 1, height / 2) + 3] > 2,
      'The pixel fixture does not exercise the filter-only edge coverage.');
    expect(guardOne.every((value, i) => value === guardWider[i]),
      'The GPU culling guardband changed the filtered Gaussian edge pixels.');

    await renderer.prepare(width, height, settings, surface, null, diagnostics);
    camera.reset([0, 0, 0], 9, 0.18, 0.12);
    const now = performance.now();
    const initial = renderer.render(camera, settings, 1, now, 'continuous', true, true);
    expect(initial.passMask & passBit('splatSort'), 'Initial order was not generated.');
    const before = await capture(true);
    camera.orbit(0.12, 0.08);
    const skipped = renderer.render(camera, settings, 1, now + 12, 'continuous', true, false);
    expect(!(skipped.passMask & (passBit('splatOrder') | passBit('splatSort'))) &&
      (skipped.passMask & passBit('splatProject')), 'Expected a projection-only order reuse frame.');
    const reused = await capture(true);
    expect(reused.refs.length === before.refs.length && reused.refs.every((ref, i) => ref === before.refs[i]),
      'The skipped frame changed the persistent order.');
    expect(reused.rgba.some((value, i) => value !== before.rgba[i]), 'The skipped frame did not reproject the camera motion.');
    if (device.features.has('timestamp-query')) {
      const { passes } = await skipped.timing;
      expect(passes.length === 8 && passes.find((pass) => pass.name === 'edl').gpuMs === null &&
        passes.find((pass) => pass.name === 'splatOrder').gpuMs === null &&
        passes.find((pass) => pass.name === 'splatSort').gpuMs === null &&
        passes.find((pass) => pass.name === 'splatProject').gpuMs !== null, 'Skipped stages appeared in timestamp readback.');
    }

    const full = renderer.render(camera, unthrottled, 1, now + 24, 'continuous', true, false);
    expect(full.passMask & passBit('splatSort'), 'Disabling throttle did not sort.');
    const sorted = await capture(true);
    const psnr = psnrRgb(reused.rgba, sorted.rgba);
    expect(psnr >= 40, 'Throttled vs. fresh order at the same pose: PSNR ' + psnr + ' dB.');
    expect(renderer.frameCounts(full).vertices === 13 + 4 * sorted.refs.length, 'Sorted splat vertices were omitted.');
    return { psnrDb: Number.isFinite(psnr) ? psnr : 'identical', validatedRefs: sorted.refs.length, desktopRadixScanTiles, desktopStaticShDegree,
      unclampedCenterAlpha: centerAlphas[0], clippedCenterAlpha: centerAlphas[1], splatPicks: { inside: inside.hit, corner: corner.hit } };
  } finally {
    if (colorRead) tracker.destroy(colorRead);
    if (orderRead) tracker.destroy(orderRead);
    if (pageRead) tracker.destroy(pageRead);
    renderer.dispose();
  }
}
