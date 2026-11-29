import { initialSettings } from '../../src/api/settings';
import { Camera64 } from '../../src/camera/camera64';
import { passBit } from '../../src/gpu/frameContext';
import { Renderer } from '../../src/gpu/renderer';
import { loadSplatFile } from '../../src/splat/loaders';
import { readStreamA, readStreamB, unpackColorOpacity } from '../../src/splat/splatPacking';

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function fixture(name, x, scales) {
  const fields = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
    'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const header = ['ply', 'format binary_little_endian 1.0', 'element vertex 1',
    ...fields.map((field) => 'property float ' + field), 'end_header', ''].join('\n');
  return loadSplatFile(name, new Blob([header, Float32Array.of(
    x, 0, 0, 1.2, -0.9, -0.35, 0, ...scales.map(Math.log), 1, 0, 0, 0,
  )]));
}

const width = 256;
const height = 192;
const offset = (x, y) => 4 * (y * width + x);

function verifyClipping(rgba, dataset, focal) {
  const [r, g, b, alpha] = unpackColorOpacity(readStreamA(dataset.a, 0).colorOpacity);
  const [logX, logY] = readStreamB(dataset.b, 0).logScale;
  const sigmaX = Math.sqrt((Math.exp(logX) * focal / 0.5) ** 2 + 0.3);
  const sigmaY = Math.sqrt((Math.exp(logY) * focal / 0.5) ** 2 + 0.3);
  const cutoff = Math.min(3, Math.sqrt(2 * Math.log(255 * alpha)));
  const maxRadius = width / 2;
  expect(cutoff * sigmaX > maxRadius && maxRadius * sigmaY / sigmaX < 75, 'The fixture must exercise clipping.');
  for (const [dx, dy] of [[0, 0], [35, 24], [80, 0]]) {
    const at = offset(width / 2 + dx, height / 2 + dy);
    const a = alpha * Math.exp(-0.5 * (((dx + 0.5) / sigmaX) ** 2 + ((dy + 0.5) / sigmaY) ** 2));
    const expected = [r * a + 0.022 * (1 - a), g * a + 0.033 * (1 - a), b * a + 0.055 * (1 - a), a];
    for (let channel = 0; channel < 4; channel++) {
      expect(Math.abs(rgba[at + channel] - Math.round(255 * expected[channel])) <= 2,
        'Clipped splat changed Gaussian color or alpha at ' + dx + ',' + dy + ' (channel ' + channel + ').');
    }
  }
  expect(rgba[offset(width / 2, height / 2 + 75) + 3] === 0, 'Clipped minor axis lost its aspect ratio.');
}

function psnrRgb(a, b) {
  let squaredError = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c++) squaredError += (a[i + c] - b[i + c]) ** 2;
  }
  const mse = squaredError / (width * height * 3);
  return mse ? 10 * Math.log10(255 ** 2 / mse) : Infinity;
}

export async function verifySplatPixels(device, tracker, diagnostics) {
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

    const close = await fixture('close.ply', 0, [0.4, 0.2, 0.12]);
    await renderer.prepare(width, height, settings, surface, close, diagnostics);
    camera.reset([0, 0, 0], 0.5);
    renderer.render(camera, settings, 1, performance.now(), 'idle', false, true);
    const { rgba } = await capture();
    const tanY = Math.tan(camera.fovYRad / 2);
    verifyClipping(rgba, close, height / (2 * tanY));

    const edge = await fixture('edge.ply', 2 * tanY * width / height + 0.2, [0.13, 0.13, 0.13]);
    await renderer.prepare(width, height, settings, surface, edge, diagnostics);
    camera.reset([0, 0, 0], 2);
    const unthrottled = { ...settings, splatSortThrottleHz: 0 };
    renderer.render(camera, unthrottled, 1, performance.now(), 'idle', false, true);
    const edgeImage = (await capture()).rgba;
    expect(edgeImage[offset(width - 2, height / 2) + 3] > 0,
      'GPU culling dropped a sphere whose center lies beyond the viewport.');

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
    return { psnrDb: Number.isFinite(psnr) ? psnr : 'identical', validatedRefs: sorted.refs.length,
      clippedCenterAlpha: rgba[offset(width / 2, height / 2) + 3] };
  } finally {
    if (colorRead) tracker.destroy(colorRead);
    if (orderRead) tracker.destroy(orderRead);
    if (pageRead) tracker.destroy(pageRead);
    renderer.dispose();
  }
}
