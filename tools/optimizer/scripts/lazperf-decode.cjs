#!/usr/bin/env node
// Decodes LAZ chunks with the exact laz-perf@0.0.7 build the WebViewer runtime uses
// (ChunkDecoder.open(pdrf, recordLength, pointer) + getPoint) and writes the raw records.
//
// Usage: node lazperf-decode.cjs <manifest.json>
// manifest: { "chunks": [{ "input": "a.laz", "output": "a.raw", "pdrf": 7, "recordLength": 39, "count": 10 }] }
'use strict';

const fs = require('node:fs');
const path = require('node:path');

function findLazPerf() {
  if (process.env.LAZ_PERF_DIR) return process.env.LAZ_PERF_DIR;
  let dir = __dirname;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', 'laz-perf');
    if (fs.existsSync(path.join(candidate, 'lib', 'node', 'index.js'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('node_modules/laz-perf not found above ' + __dirname);
    dir = parent;
  }
}

async function main() {
  const manifestPath = process.argv[2];
  if (!manifestPath) throw new Error('usage: lazperf-decode.cjs <manifest.json>');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const root = findLazPerf();
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const { createLazPerf } = require(path.join(root, 'lib', 'node', 'index.js'));
  const module = await createLazPerf();
  let points = 0;
  for (const chunk of manifest.chunks) {
    const compressed = fs.readFileSync(chunk.input);
    const input = module._malloc(compressed.length);
    const output = module._malloc(chunk.recordLength);
    const decoded = Buffer.alloc(chunk.count * chunk.recordLength);
    const decoder = new module.ChunkDecoder();
    try {
      module.HEAPU8.set(compressed, input);
      decoder.open(chunk.pdrf, chunk.recordLength, input);
      for (let i = 0; i < chunk.count; i++) {
        decoder.getPoint(output);
        decoded.set(module.HEAPU8.subarray(output, output + chunk.recordLength), i * chunk.recordLength);
      }
    } finally {
      decoder.delete();
      module._free(output);
      module._free(input);
    }
    fs.writeFileSync(chunk.output, decoded);
    points += chunk.count;
  }
  process.stdout.write(JSON.stringify({ lazPerfVersion: version, chunks: manifest.chunks.length, points }) + '\n');
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack || error) + '\n');
  process.exit(1);
});
