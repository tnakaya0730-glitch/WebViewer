#!/usr/bin/env node
// Independent COPC check with the runtime's laz-perf@0.0.7: parses the LAS 1.4 header, the COPC
// info VLR and the hierarchy EVLR exactly like copcLoader.ts, decodes every node chunk with
// ChunkDecoder.open(pdrf, recordLength, ptr), and verifies counts and copcBounds membership.
//
// Usage: node lazperf-verify-copc.cjs <file.copc.laz>
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function findLazPerf() {
  let dir = __dirname;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', 'laz-perf');
    if (fs.existsSync(path.join(candidate, 'lib', 'node', 'index.js'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('node_modules/laz-perf not found');
    dir = parent;
  }
}

async function main() {
  const file = process.argv[2];
  const bytes = fs.readFileSync(file);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (at, n) => bytes.subarray(at, at + n).toString('latin1').split('\0')[0];
  if (text(0, 4) !== 'LASF' || bytes[24] !== 1 || bytes[25] !== 4 || v.getUint16(94, true) !== 375) throw new Error('not LAS 1.4');
  if (text(377, 16) !== 'copc' || v.getUint16(393, true) !== 1 || v.getUint16(395, true) !== 160) throw new Error('COPC info VLR is not first');
  const pdrf = v.getUint8(104) & 63, recordLength = v.getUint16(105, true);
  const count = Number(v.getBigUint64(247, true));
  const scale = [131, 139, 147].map((at) => v.getFloat64(at, true));
  const offset = [155, 163, 171].map((at) => v.getFloat64(at, true));
  const center = [429, 437, 445].map((at) => v.getFloat64(at, true));
  const halfsize = v.getFloat64(453, true);
  const rootOffset = Number(v.getBigUint64(469, true)), rootSize = Number(v.getBigUint64(477, true));
  const root = findLazPerf();
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const { createLazPerf } = require(path.join(root, 'lib', 'node', 'index.js'));
  const module = await createLazPerf();
  const hash = crypto.createHash('sha256');
  let decoded = 0, nodes = 0, maxDepth = 0;
  const seen = new Set();
  for (let at = rootOffset; at < rootOffset + rootSize; at += 32) {
    const d = v.getInt32(at, true), x = v.getInt32(at + 4, true), y = v.getInt32(at + 8, true), z = v.getInt32(at + 12, true);
    const chunkAt = Number(v.getBigUint64(at + 16, true)), size = v.getInt32(at + 24, true), points = v.getInt32(at + 28, true);
    const key = `${d}-${x}-${y}-${z}`;
    if (seen.has(key)) throw new Error('duplicate node ' + key);
    seen.add(key);
    if (points <= 0) throw new Error('empty node ' + key);
    const cell = 2 * halfsize / 2 ** d;
    const min = [x, y, z].map((k, i) => center[i] - halfsize + k * cell);
    const input = module._malloc(size), output = module._malloc(recordLength);
    const decoder = new module.ChunkDecoder();
    try {
      module.HEAPU8.set(bytes.subarray(chunkAt, chunkAt + size), input);
      decoder.open(pdrf, recordLength, input);
      for (let i = 0; i < points; i++) {
        decoder.getPoint(output);
        const record = module.HEAPU8.subarray(output, output + recordLength);
        hash.update(record);
        const r = new DataView(record.buffer, record.byteOffset, recordLength);
        for (let axis = 0; axis < 3; axis++) {
          const p = r.getInt32(axis * 4, true) * scale[axis] + offset[axis];
          const rootMax = center[axis] + halfsize;
          if (p < min[axis] || (p >= min[axis] + cell && min[axis] + cell < rootMax)) {
            throw new Error(`point outside node ${key} on axis ${axis}`);
          }
        }
      }
    } finally {
      decoder.delete();
      module._free(output);
      module._free(input);
    }
    decoded += points;
    nodes++;
    maxDepth = Math.max(maxDepth, d);
  }
  if (decoded !== count) throw new Error(`decoded ${decoded} points, header says ${count}`);
  process.stdout.write(JSON.stringify({ lazPerfVersion: version, pdrf, recordLength, points: decoded, nodes, maxDepth,
    sha256: hash.digest('hex') }) + '\n');
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack || error) + '\n');
  process.exit(1);
});
