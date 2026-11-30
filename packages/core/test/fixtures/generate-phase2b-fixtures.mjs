// Regenerates the Phase 2B golden fixtures with the Rust optimizer CLI (tools/optimizer).
//
//   cargo build --release --manifest-path tools/optimizer/Cargo.toml
//   node packages/core/test/fixtures/generate-phase2b-fixtures.mjs           (regenerate)
//   node packages/core/test/fixtures/generate-phase2b-fixtures.mjs --check   (golden drift check)
//
// Inputs are synthesized deterministically (phase2bSources.mjs). Every conversion runs twice
// into separate temporary directories and the outputs must be byte-identical before they
// replace packages/core/test/fixtures/phase2b/. Each file must stay below 256 KiB.
// `--check` never touches the working tree: it byte-compares the fresh output with the
// committed fixtures and fails (listing every drifted file) on any difference.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeGlb, makeLas, makePly } from './phase2bSources.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repository = fileURLToPath(new URL('../../../../', import.meta.url));
const target = join(here, 'phase2b');
const MAX_FILE_BYTES = 256 * 1024;
const exe = process.platform === 'win32' ? '.exe' : '';
const check = process.argv.includes('--check');

function optimizerBinary() {
  if (process.env.WEBVIEWER_OPT) return process.env.WEBVIEWER_OPT;
  for (const profile of ['release', 'debug']) {
    const candidate = join(repository, 'tools', 'optimizer', 'target', profile, 'webviewer-opt' + exe);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('webviewer-opt was not built. Run: cargo build --release --manifest-path tools/optimizer/Cargo.toml');
}

/** Conversions: [report name, CLI arguments relative to the work directory]. */
const conversions = [
  ['copc', ['copc', 'sources/cloud.las', '-o', 'cloud.copc.laz', '--leaf-points', '600']],
  ['sog', ['sog', 'sources/splats.ply', '-o', 'splats.sog', '--mode', 'bundle']],
  ['streamed-sog', ['sog', 'sources/splats.ply', '-o', 'streamed-sog', '--mode', 'streamed', '--min-node-splats', '32']],
  ['tiles', ['tiles', 'sources/city.glb', '-o', 'tiles', '--nested', '--nested-levels', '4', '--max-triangles', '12', '--simplify-grid', '16']],
];

const posix = (path) => path.split(sep).join('/');

/** Keeps the last event of every stage, in order of first appearance (stable across runs). */
function normalizeProgress(lines) {
  const order = [], last = new Map();
  for (const line of lines) {
    const event = JSON.parse(line);
    if (!last.has(event.stage)) order.push(event.stage);
    last.set(event.stage, event);
  }
  return order.map((stage) => JSON.stringify(last.get(stage))).join('\n') + '\n';
}

async function generate(binary, work) {
  await mkdir(join(work, 'sources'), { recursive: true });
  await mkdir(join(work, 'reports'), { recursive: true });
  await writeFile(join(work, 'sources', 'cloud.las'), makeLas());
  await writeFile(join(work, 'sources', 'splats.ply'), makePly());
  await writeFile(join(work, 'sources', 'city.glb'), makeGlb());
  for (const [name, args] of conversions) {
    const run = spawnSync(binary, [...args, '--progress', 'json', '--force'], { cwd: work, encoding: 'utf8' });
    assert.equal(run.status, 0, name + ' failed: ' + run.stdout + run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.type, 'report');
    assert.equal(report.schemaVersion, 1);
    // Machine-specific fields: relative POSIX paths and a zero duration keep the report reproducible.
    report.input = posix(relative(work, join(work, args[1])));
    report.output = posix(relative(work, join(work, args[3])));
    report.elapsedMs = 0;
    await writeFile(join(work, 'reports', name + '.report.json'), JSON.stringify(report, null, 2) + '\n');
    const lines = run.stderr.split(/\r?\n/).filter(Boolean);
    assert.ok(lines.length > 0, name + ' produced no progress');
    await writeFile(join(work, 'reports', name + '.progress.ndjson'), normalizeProgress(lines));
  }
}

async function files(root, dir = root) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await files(root, path));
    else out.push(posix(relative(root, path)));
  }
  return out.sort();
}

async function main() {
  const binary = optimizerBinary();
  const scratch = await mkdtemp(join(tmpdir(), 'webviewer-phase2b-'));
  try {
    const [first, second] = [join(scratch, 'a'), join(scratch, 'b')];
    await generate(binary, first);
    await generate(binary, second);
    const names = await files(first);
    assert.deepEqual(await files(second), names, 'file lists differ between runs');
    for (const name of names) {
      const [a, b] = await Promise.all([readFile(join(first, name)), readFile(join(second, name))]);
      assert.ok(a.equals(b), name + ' is not deterministic');
      assert.ok(a.length < MAX_FILE_BYTES, name + ' exceeds 256 KiB (' + a.length + ' bytes)');
    }
    if (check) {
      const committed = existsSync(target) ? await files(target) : [];
      const drift = [
        ...names.filter((name) => !committed.includes(name)).map((name) => 'new: ' + name),
        ...committed.filter((name) => !names.includes(name)).map((name) => 'missing: ' + name),
      ];
      for (const name of names.filter((n) => committed.includes(n))) {
        const [fresh, golden] = await Promise.all([readFile(join(first, name)), readFile(join(target, name))]);
        // Git can check out text fixtures with CRLF on Windows.
        const checked = /\.(json|ndjson)$/.test(name)
          ? Buffer.from(golden.toString('utf8').replace(/\r\n/g, '\n')) : golden;
        if (!fresh.equals(checked)) drift.push('changed: ' + name + ' (' + checked.length + ' -> ' + fresh.length + ' bytes)');
      }
      if (drift.length) {
        console.error(['Phase 2B golden fixtures drifted from the optimizer output:', ...drift.map((line) => '  ' + line),
          'Regenerate with: node packages/core/test/fixtures/generate-phase2b-fixtures.mjs'].join('\n'));
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify({ binary: posix(relative(repository, binary)), files: names.length, deterministic: true, drift: 0 }));
      return;
    }
    await rm(target, { recursive: true, force: true });
    await cp(first, target, { recursive: true });
    let total = 0;
    for (const name of names) total += (await stat(join(target, name))).size;
    console.log(JSON.stringify({ binary: posix(relative(repository, binary)), files: names.length, totalBytes: total,
      deterministic: true, largest: Math.max(...await Promise.all(names.map(async (n) => (await stat(join(target, n))).size))) }));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

await main();
