// Opt-in end-to-end check of the Rust optimizer against the TypeScript runtime (`npm run test:optimizer`):
//   1. cargo test --workspace            (Rust unit/integration tests, laz-perf@0.0.7 cross-check required,
//                                         license allow-list + no cc/cmake/*-sys via cargo metadata --locked)
//   2. cargo clippy -D warnings          (all targets)
//   3. cargo build --release             (webviewer-opt)
//   4. generate-phase2b-fixtures --check (real CLI conversions, determinism + size gates, zero golden drift;
//                                         never writes to the working tree)
//   5. vitest phase2bOptimizer.test.ts   (loaders: loadCopc + laz-perf, loadSog, parseStreamedSog, parseTileset + decodeGlb)
//   6. CORE_SMOKE_MODES=phase2b smoke    (Chrome WebGPU rendering, picking and streaming)
// Plain `npm test` never invokes cargo; it reads the committed fixtures only.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../../../../', import.meta.url));
const core = fileURLToPath(new URL('../../', import.meta.url));
const optimizer = fileURLToPath(new URL('../../../../tools/optimizer/', import.meta.url));
const node = process.execPath;
// Resolve vitest the way the core workspace does (hoisted or package-local node_modules).
const vitest = join(dirname(createRequire(join(core, 'package.json')).resolve('vitest/package.json')), 'vitest.mjs');

const steps = [
  ['cargo test', 'cargo', ['test', '--workspace'], optimizer, { WEBVIEWER_REQUIRE_NODE: '1' }],
  ['cargo clippy -D warnings', 'cargo', ['clippy', '--manifest-path', join(optimizer, 'Cargo.toml'), '--workspace', '--all-targets',
    '--', '-D', 'warnings'], repository, {}],
  ['cargo build --release', 'cargo', ['build', '--release'], optimizer, {}],
  ['golden fixture drift check', node, [fileURLToPath(new URL('./generate-phase2b-fixtures.mjs', import.meta.url)), '--check'],
    repository, {}],
  ['vitest phase2b', node, [vitest, 'run', 'test/phase2bOptimizer.test.ts'], core, {}],
  ['browser smoke phase2b', node, [fileURLToPath(new URL('../browser/smoke.mjs', import.meta.url))], repository,
    { CORE_SMOKE_MODES: 'phase2b' }],
];

for (const [name, command, args, cwd, env] of steps) {
  const started = performance.now();
  console.log('\n=== ' + name + ' ===');
  const run = spawnSync(command, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });
  if (run.error) {
    console.error(name + ' could not start: ' + run.error.message);
    process.exit(1);
  }
  if (run.status !== 0) {
    console.error(name + ' failed with exit code ' + run.status);
    process.exit(run.status ?? 1);
  }
  console.log('=== ' + name + ' passed in ' + ((performance.now() - started) / 1000).toFixed(1) + ' s ===');
}
console.log('\nPhase 2B optimizer end-to-end checks passed.');
