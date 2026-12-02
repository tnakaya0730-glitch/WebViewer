import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialSettings } from '../src/api/settings';
import { PAGE_ELEMENTS } from '../src/gpu/arenaAllocator';
import { RenderEngine } from '../src/host/renderEngine';
import { loadSplatFile, MAX_FILE_BYTES } from '../src/splat/loaders';
import { loadPlyFile, loadPlyResponse, probePlyHeader } from '../src/splat/plyLoader';
import { planStaticSplatFileLoad } from '../src/splat/staticSplatPlan';
import { allocate } from '../src/splat/splatFileData';
import { DecodePool, processDecodePort, type DecodeMessage } from '../src/workers/decode';

const fields = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
  'rot_0', 'rot_1', 'rot_2', 'rot_3'];
const encoder = new TextEncoder();

function makePly(count: number, { extra = false, hasSh = false, invalidRow = -1 } = {}): File {
  const props = hasSh ? [...fields, ...Array.from({ length: 9 }, (_, i) => 'f_rest_' + i)] : fields;
  const header = ['ply', 'format binary_little_endian 1.0', 'comment 日本語 end_header',
    ...(extra ? ['element misc 1', 'property ushort tag', 'element face 1', 'property list uchar int indices'] : []),
    'element vertex ' + count, ...props.map((name) => 'property float ' + name),
    ...(extra ? ['element edge 1', 'property list uchar short indices', 'property uchar flag'] : []), 'end_header', ''].join('\r\n');
  const before = extra ? Uint8Array.of(0x11, 0x22, 1, 7, 0, 0, 0) : new Uint8Array();
  const after = extra ? Uint8Array.of(1, 0, 1, 0x33) : new Uint8Array();
  const rows = new ArrayBuffer(props.length * count * 4);
  const view = new DataView(rows);
  for (let i = 0; i < count; i++) {
    const base = i * props.length * 4;
    view.setFloat32(base, i === invalidRow ? NaN : i, true);
    view.setFloat32(base + 4, -i, true);
    view.setFloat32(base + 10 * 4, 1, true);
    if (hasSh) view.setFloat32(base + 14 * 4, 0.5 + i % 4 / 10, true);
  }
  return new File([encoder.encode(header), before, rows, after], 'stream.ply');
}

function responseOf(bytes: Uint8Array, chunkSize: number, headers?: HeadersInit): Response {
  let sent = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === bytes.length) { controller.close(); return; }
      const end = Math.min(sent + chunkSize, bytes.length);
      controller.enqueue(bytes.subarray(sent, end));
      sent = end;
    },
  }), { headers });
}

function decodePorts() {
  const pairs = Array.from({ length: 4 }, () => new MessageChannel());
  const requests: DecodeMessage[][] = pairs.map(() => []);
  for (const [i, { port2 }] of pairs.entries()) {
    processDecodePort(port2);
    port2.addEventListener('message', ({ data }: MessageEvent<DecodeMessage>) => requests[i]!.push(data));
  }
  const pool = new DecodePool(pairs.map(({ port1 }) => port1));
  return { pool, requests, close() { pool.dispose(); for (const { port2 } of pairs) port2.close(); } };
}

afterEach(() => vi.unstubAllGlobals());

describe('streamed PLY payloads', () => {
  it.each([1, 13])('parses split header markers, pre-vertex elements, and rows in %i-byte chunks', async (chunkSize) => {
    const file = makePly(5, { extra: true, hasSh: true });
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mirrored = new Uint8Array(bytes.length);
    let mirroredBytes = 0;
    const plan = (header: Awaited<ReturnType<typeof probePlyHeader>>) =>
      planStaticSplatFileLoad(header, { vramBudgetMb: 512, maxPreviewSplats: 3 });
    const header = await probePlyHeader(file);
    const local = await loadPlyFile(file, file.name, header, plan(header));
    const streamed = await loadPlyResponse(responseOf(bytes, chunkSize), file.name, plan, {
      async onChunk(chunk) { mirrored.set(chunk, mirroredBytes); mirroredBytes += chunk.length; },
    });
    expect(mirroredBytes).toBe(bytes.length);
    expect(mirrored).toEqual(bytes);
    expect(streamed).toEqual(local);
    const floats = new Float32Array(streamed.a.buffer);
    expect([floats[0], floats[4], floats[8]]).toEqual([0, 1, 3]);
    expect(streamed).toMatchObject({ count: 3, sourceSplatCount: 5, preview: true, shDowngraded: false });
  });

  it('uses fixed-width properties before the vertex element to compute the local byte offset', async () => {
    const file = makePly(1);
    const header = await probePlyHeader(file);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const text = new TextDecoder().decode(bytes.subarray(0, header.headerBytes));
    const prefix = text.replace('element vertex', 'element misc 2\r\nproperty double metric\r\nproperty uchar tag\r\nelement vertex');
    const revised = new Blob([encoder.encode(prefix), new Uint8Array(18), bytes.subarray(header.headerBytes)]);
    const info = await probePlyHeader(revised);
    expect(info.dataOffset).toBe(encoder.encode(prefix).length + 18);
    expect((await loadSplatFile('prefix.ply', revised)).count).toBe(1);
  });

  it('validates decoded bytes independently of Content-Length and detects truncated rows and trailing elements', async () => {
    const file = makePly(5, { extra: true });
    const bytes = new Uint8Array(await file.arrayBuffer());
    const headers = { 'Content-Encoding': 'gzip', 'Content-Length': '3' };
    const plan = (header: Awaited<ReturnType<typeof probePlyHeader>>) => planStaticSplatFileLoad(header, { vramBudgetMb: 512 });
    expect((await loadPlyResponse(responseOf(bytes, 16, headers), file.name, plan)).count).toBe(5);
    await expect(loadPlyResponse(responseOf(bytes.subarray(0, -8), 16, headers), file.name, plan))
      .rejects.toMatchObject({ code: 'truncated', message: 'PLY vertex data is incomplete.' });
    await expect(loadPlyResponse(responseOf(bytes.subarray(0, -1), 16, headers), file.name, plan))
      .rejects.toMatchObject({ code: 'truncated' });
    await expect(loadPlyResponse(new Response(null), file.name, plan)).rejects.toMatchObject({ code: 'network' });
  });

  it('uses a one-request URL worker handshake and cancels the response if planning rejects', async () => {
    const { pool, close, requests } = decodePorts();
    const file = makePly(9);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const cancel = vi.fn();
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes); }, cancel })))
      .mockImplementation(async () => responseOf(bytes, 17, { 'Content-Length': String(MAX_FILE_BYTES + 1) }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    try {
      const denied = new Error('No remaining static slots');
      await expect(pool.decodePly(file.name, { url: 'https://example.test/stream.ply' }, () => { throw denied; }, signal))
        .rejects.toBe(denied);
      const result = await pool.decodePly(file.name, { url: 'https://example.test/stream.ply' },
        (header) => planStaticSplatFileLoad(header, { vramBudgetMb: 512, maxPreviewSplats: 5 }), signal);
      expect(cancel).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ count: 5, preview: true, sourceSplatCount: 9 });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(requests.map((lane) => lane.filter((msg) => 'request' in msg && msg.request.type === 'ply-url').length))
        .toEqual([0, 0, 2, 0]);
    } finally { close(); }
  });

  it('keeps the probe bounded and accepts local PLY above the old byte limit', async () => {
    const original = makePly(1);
    const blob = new Blob([original]);
    Object.defineProperty(blob, 'size', { value: MAX_FILE_BYTES + 1 });
    const slice = vi.spyOn(blob, 'slice');
    expect((await loadSplatFile('large.ply', blob)).count).toBe(1);
    expect(slice).toHaveBeenNthCalledWith(1, 0, 1024 ** 2);
    await expect(probePlyHeader(new Blob(['ply\nformat binary_little_endian 1.0\ncomment ',
      'a'.repeat(1024 ** 2), '\nend_header\n']))).rejects.toMatchObject({ code: 'bad_header' });
  });
});

describe('parallel local PLY previews', () => {
  it('counts committed layers and releases concurrent reservations after failure or cancellation', async () => {
    const file = makePly(1);
    const header = await probePlyHeader(file);
    const plans = new Map<string, number>();
    const decode = vi.spyOn(DecodePool.prototype, 'decodePly').mockImplementation(async (name, _source, plan, signal) => {
      const { count } = plan({ ...header, headerCount: name === 'existing.ply' ? 40 * PAGE_ELEMENTS : 10_000_000 });
      plans.set(name, count);
      if (name === 'pending.ply') {
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      if (name === 'failed.ply') throw new Error('Simulated decode failure');
      const data = allocate(1, 0, name, true);
      data.count = count;
      data.bounds = { min: [0, 0, 0], max: [0, 0, 0] };
      return data;
    });
    const assetLoad = vi.fn();
    const noop = () => {};
    const engine = new RenderEngine({ hostModeRequested: 'worker', hostModeActual: 'worker', limitsMode: 'default', powerPreference: 'high' },
      initialSettings({ scene: 'jitter' }),
      { assetLoad, benchmark: noop, cameraAnimationEnd: noop, cameraChange: noop, capabilities: noop,
        commandResult: noop, overlayProjections: noop, pickResult: noop, snapshotPatch: noop, telemetry: noop },
      null, [], 'https://example.test/');
    const add = (id: string, maxPreviewSplats?: number) => engine.dispatch({ type: 'addLayer', id, kind: 'splats',
      source: { type: 'file', name: id + '.ply', file, maxPreviewSplats } });
    try {
      add('existing');
      await vi.waitFor(() => expect(assetLoad).toHaveBeenCalledWith(expect.objectContaining({ ok: true, layerId: 'existing' })));
      add('pending', 10 * PAGE_ELEMENTS);
      add('failed');
      expect(plans.get('pending.ply')).toBe(10 * PAGE_ELEMENTS);
      expect(plans.get('failed.ply')).toBe(14 * PAGE_ELEMENTS);
      await vi.waitFor(() => expect(assetLoad).toHaveBeenCalledWith(expect.objectContaining({ ok: false, layerId: 'failed' })));
      engine.dispatch({ type: 'removeLayer', id: 'pending' });
      add('retry');
      expect(plans.get('retry.ply')).toBe(24 * PAGE_ELEMENTS);
    } finally {
      engine.dispose();
      decode.mockRestore();
    }
  });

  it('matches the exact row-stride formula across all pages and keeps the splat-stream lane free', async () => {
    const target = 3 * PAGE_ELEMENTS;
    const count = 4 * PAGE_ELEMENTS + 9;
    const file = makePly(count, { hasSh: true, invalidRow: 0 });
    const { pool, close, requests } = decodePorts();
    const serial = new DecodePool([]);
    const signal = new AbortController().signal;
    const plan = (header: Awaited<ReturnType<typeof probePlyHeader>>) =>
      planStaticSplatFileLoad(header, { vramBudgetMb: 512, maxPreviewSplats: target });
    try {
      const single = await serial.decodePly(file.name, { blob: file }, plan, signal);
      const parallel = await pool.decodePly(file.name, { blob: file }, plan, signal);
      expect(requests.map((lane) => lane.filter((msg) => 'request' in msg && msg.request.type === 'ply-page').length))
        .toEqual([1, 1, 1, 0]);
      expect(parallel.count).toBe(target - 1);
      expect(parallel.bounds).toEqual(single.bounds);
      expect(parallel.pageChunks).toHaveLength(3);
      for (const key of ['a', 'b', 'c'] as const) {
        const actual = parallel[key]!, expected = single[key]!;
        expect(actual.length).toBe(expected.length);
        expect(actual.every((value, i) => value === expected[i])).toBe(true);
      }
      const floats = new Float32Array(parallel.a.buffer);
      for (let i = 1; i < target; i++) {
        if (floats[(i - 1) * 4] !== Math.floor(i * count / target)) throw new Error('Unexpected source row at sample ' + i);
      }
    } finally { close(); serial.dispose(); }
  }, 15_000);
});
