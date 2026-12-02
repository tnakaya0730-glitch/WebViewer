export function optimizerFixture() {
  const properties = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
    'rot_0', 'rot_1', 'rot_2', 'rot_3', ...Array.from({ length: 9 }, (_, i) => 'f_rest_' + i)];
  const count = 96_000;
  const header = new TextEncoder().encode(['ply', 'format binary_little_endian 1.0', 'element vertex ' + count,
    ...properties.map((name) => 'property float ' + name), 'end_header', ''].join('\n'));
  const bytes = new Uint8Array(header.length + count * properties.length * 4);
  bytes.set(header);
  const view = new DataView(bytes.buffer, header.length);
  for (let i = 0; i < count; i++) {
    const values = [i % 48 / 10, Math.floor(i / 48) % 40 / 10, Math.floor(i / 1920) / 10,
      (i % 5) / 10, (i % 7) / 11, (i % 9) / 10, 1, -2, -2.5, -3, 1, 0, 0, 0,
      ...Array.from({ length: 9 }, (_, k) => ((i + k) % 11 - 5) / 16)];
    for (const [k, value] of values.entries()) view.setFloat32((i * properties.length + k) * 4, value, true);
  }
  return bytes;
}

async function outputFiles(root, path = '') {
  const files = new Map();
  for await (const [name, entry] of root.entries()) {
    const full = path + name;
    if (entry.kind === 'directory') {
      for (const [relative, file] of await outputFiles(entry, full + '/')) files.set(relative, file);
    } else {
      const digest = await crypto.subtle.digest('SHA-256', await (await entry.getFile()).arrayBuffer());
      files.set(full, Array.from(new Uint8Array(digest)).join(','));
    }
  }
  return [...files].sort(([a], [b]) => a.localeCompare(b));
}

const check = (condition, message) => { if (!condition) throw new Error(message); };

function equalFloatBits(a, b) {
  // IEEE bit patterns are adjacent within one ulp for same-sign positions.
  return Math.abs(a - b) <= 1 || (a & 0x7fffffff) === 0 && (b & 0x7fffffff) === 0;
}

export async function runPlyOptimizer(inlineOnly = false) {
  const { startPlyOptimizerJob, openPlyJobDirectory, removePlyJobDirectory, setOpfsSessionId } = await import('/src/index.ts');
  const { fetchAsset } = await import('/src/scene/assetError.ts');
  const { SogFileCache } = await import('/src/splat/sogFileCache.ts');
  check(crossOriginIsolated !== inlineOnly, 'Unexpected WASI fixture isolation mode.');
  const file = new File([optimizerFixture()], 'input.ply');
  const sessionId = crypto.randomUUID();
  const signal = new AbortController().signal;
  const jobs = [];
  const output = [];
  setOpfsSessionId(sessionId);
  try {
    for (const encoderCount of inlineOnly ? [0] : [1, 4, 4, 0]) {
      const jobId = crypto.randomUUID();
      jobs.push(jobId);
      let reportedChunkProgress = false;
      const url = await startPlyOptimizerJob({
        sessionId, jobId, file, signal, inputBytes: file.size, encoderCount, maxShDegree: 1,
        progress: ({ stage, done, total }) => {
          if (stage === 'encode' && done > 0 && (total === 0 || done < total)) reportedChunkProgress = true;
        },
      });
      if (encoderCount > 0) check(reportedChunkProgress, 'External encoders must report progress before the final drain.');
      const dir = await openPlyJobDirectory(sessionId, jobId);
      const files = await outputFiles(await dir.getDirectoryHandle('out'));
      output.push({ encoderCount, files, url });
    }
    const first = output[0];
    check(first.files.length > 8, 'The fixture must exercise more than one encoder task.');
    for (const item of output.slice(1)) {
      check(JSON.stringify(item.files) === JSON.stringify(first.files), 'WASM output differs across encoder sizes or runs.');
    }
    const manifest = await (await fetchAsset(first.url)).json();
    const nativeUrl = new URL('/__optimizer_native__/lod-meta.json', location.href).href;
    const native = await (await fetchAsset(nativeUrl)).json();
    check(JSON.stringify(manifest.filenames) === JSON.stringify(native.filenames), 'WASM and native packed different chunk sets.');
    const wasmCache = new SogFileCache(), nativeCache = new SogFileCache();
    let splats = 0;
    for (const name of manifest.filenames) {
      const wasmUrl = new URL(name, first.url).href;
      const nativeChunk = new URL(name, nativeUrl).href;
      const metadata = await (await fetchAsset(wasmUrl)).json();
      const ranges = [{ offset: 0, count: metadata.count }];
      const [[wasm], [native]] = await Promise.all([wasmCache.slices(wasmUrl, ranges, signal), nativeCache.slices(nativeChunk, ranges, signal)]);
      check(native.a.length === wasm.a.length, 'WASM and native chunk counts differ.');
      for (let i = 0; i < wasm.a.length; i++) {
        check(i % 4 === 3 ? wasm.a[i] === native.a[i] : equalFloatBits(wasm.a[i], native.a[i]),
          'WASM/native position or packed color differs beyond tolerance.');
        check(wasm.b[i] === native.b[i], 'WASM/native packed quaternion or scale differs.');
      }
      check(wasm.c.length === native.c.length && wasm.c.every((value, i) => value === native.c[i]), 'WASM/native SH differs.');
      splats += metadata.count;
    }
    const cancelled = new AbortController();
    const jobId = crypto.randomUUID();
    jobs.push(jobId);
    const stopped = await startPlyOptimizerJob({ sessionId, jobId, file, inputBytes: file.size, encoderCount: 4,
      maxShDegree: 1, signal: cancelled.signal, progress: () => cancelled.abort() })
      .then(() => false, (error) => error instanceof DOMException && error.name === 'AbortError');
    check(stopped, 'An aborted optimizer job should reject.');
    const removed = await openPlyJobDirectory(sessionId, jobId).then(() => false, (error) =>
      error instanceof DOMException && error.name === 'NotFoundError');
    check(removed, 'The aborted optimizer job directory still exists.');
    return { encoders: output.map(({ encoderCount }) => encoderCount), files: first.files.length, comparedSplats: splats, cancelled: removed };
  } finally {
    await Promise.all(jobs.map((jobId) => removePlyJobDirectory(sessionId, jobId)));
    setOpfsSessionId(undefined);
  }
}
