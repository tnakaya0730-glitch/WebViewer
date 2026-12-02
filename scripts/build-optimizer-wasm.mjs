import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = resolve(root, process.env.CARGO_TARGET_DIR ?? 'tools/optimizer/target');
const triple = 'wasm32-wasip1';
const build = spawnSync('cargo', [
  'build', '--release', '--target', triple, '--manifest-path', 'tools/optimizer/Cargo.toml',
  '-p', 'optimizer-cli', '--no-default-features', '--features', 'sog', '--locked',
], {
  cwd: root,
  env: { ...process.env, CARGO_TARGET_DIR: target, CARGO_PROFILE_RELEASE_STRIP: 'symbols' },
  stdio: 'inherit',
});
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);
const vendor = resolve(root, 'packages/core/vendor/optimizer-wasm');
const wasm = resolve(vendor, 'webviewer-opt.wasm');
await mkdir(vendor, { recursive: true });
await copyFile(resolve(target, triple, 'release/webviewer-opt.wasm'), wasm);
console.log(`Vendored webviewer-opt.wasm (${(await stat(wasm)).size.toLocaleString()} bytes)`);
