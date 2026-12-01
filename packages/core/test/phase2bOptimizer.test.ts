// Cross-ecosystem checks: assets built by the Rust optimizer (tools/optimizer, `webviewer-opt`)
// are read by the production TypeScript loaders. Only committed fixtures are used; no cargo call.
// Regenerate with: node packages/core/test/fixtures/generate-phase2b-fixtures.mjs
import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { create as nodeLaz } from 'laz-perf/lib/node/index.js';
import { decodeGlb } from '../src/mesh/glbLoader';
import { parseTileset, type MeshNode } from '../src/mesh/tilesetLoader';
import { copcBounds, decodeCopcChunk, loadCopc, resolveCopcColorShift, type CopcChunk } from '../src/pointcloud/copcLoader';
import type { PointNode } from '../src/pointcloud/pointOctree';
import { loadSplatFile } from '../src/splat/loaders';
import { decodeSog, loadSog } from '../src/splat/sogLoader';
import { readStreamA, readStreamB } from '../src/splat/splatPacking';
import { parseStreamedSog, type SogNode } from '../src/splat/streamedSog';
import { createLazDecoder } from '../src/workers/lazDecoder';
import { decodeVp8l, vp8lWebpDecoder } from './vp8lDecoder';

const root = new URL('./fixtures/phase2b/', import.meta.url);
const bytes = async (path: string, fixtureRoot = root) => new Uint8Array(await readFile(new URL(path, fixtureRoot)));
const blob = async (path: string, fixtureRoot = root) => new Blob([await bytes(path, fixtureRoot)]);
const json = async (path: string, fixtureRoot = root): Promise<any> => JSON.parse(new TextDecoder().decode(await bytes(path, fixtureRoot)));
const signal = () => new AbortController().signal;
const base = 'https://fixtures.invalid/';

// Mirrors phase2bSources.mjs.
const POINTS = 5000, RECORD = 36, SPLATS = 1000, TRIANGLES = 9 * 12;
const BUILDING_X = [0, 1, 2, 4, 8, 16, 32, 64, 128];
// Building 1 has no attribute: its synthesized ID is node index 1 above the explicit range (max 108 -> base 109).
const FEATURES = BUILDING_X.map((_, k) => (k === 1 ? 109 + k : 100 + k));

const sortedRecords = (data: Uint8Array, length: number) => {
  const rows: string[] = [];
  for (let at = 0; at < data.length; at += length) rows.push(Array.from(data.subarray(at, at + length), (b) => b.toString(16).padStart(2, '0')).join(''));
  return rows.sort();
};

function pointNodes(node: PointNode, out: PointNode[] = []): PointNode[] {
  out.push(node);
  for (const child of node.children) pointNodes(child, out);
  return out;
}

describe('Rust COPC 1.0 (cloud.copc.laz) through loadCopc and laz-perf@0.0.7', () => {
  it('decodes every point record exactly, with bounds and 16-bit RGB preserved', async () => {
    const wasm = new Uint8Array(await readFile(new URL('../../../node_modules/laz-perf/lib/node/laz-perf.wasm', import.meta.url)));
    const laz = createLazDecoder(wasm, nodeLaz);
    const file = await bytes('cloud.copc.laz');
    const tree = await loadCopc({ kind: 'blob', blob: new Blob([file]) });
    const header = tree.copcHeader!;
    expect(tree.count).toBe(POINTS);
    expect(header.pointFormat).toBe(7);
    expect(header.recordLength).toBe(RECORD);
    expect(header.scale).toEqual([0.001, 0.001, 0.001]);
    const nodes = pointNodes(tree.root).filter((node) => node.content?.kind === 'copc');
    expect(nodes.length).toBeGreaterThan(8);
    const records = new Uint8Array(POINTS * RECORD);
    let filled = 0;
    for (const node of nodes) {
      const { entry } = node.content as CopcChunk;
      const decoded = await laz.decode(file.slice(entry.offset, entry.offset + entry.byteSize), header, entry.pointCount);
      expect(decoded.length).toBe(entry.pointCount * RECORD);
      records.set(decoded, filled);
      filled += decoded.length;
      // Every record lies inside its node's copcBounds.
      const bounds = copcBounds(header, entry);
      const view = new DataView(decoded.buffer);
      for (let at = 0; at < decoded.length; at += RECORD) {
        for (let axis = 0; axis < 3; axis++) {
          const value = view.getInt32(at + axis * 4, true) * header.scale[axis]! + header.offset[axis]!;
          expect(value).toBeGreaterThanOrEqual(bounds.min[axis]! - 1e-9);
          expect(value).toBeLessThanOrEqual(bounds.max[axis]! + 1e-9);
        }
      }
    }
    expect(filled).toBe(POINTS * RECORD);
    const source = await bytes('sources/cloud.las');
    expect(sortedRecords(records, RECORD)).toEqual(sortedRecords(source.subarray(375), RECORD));
    // Header bounds equal the source header bounds (dequantized extremes).
    const copcView = new DataView(file.buffer), sourceView = new DataView(source.buffer);
    for (const at of [179, 187, 195, 203, 211, 219]) expect(copcView.getFloat64(at, true)).toBeCloseTo(sourceView.getFloat64(at, true), 9);
    // Production packing path: dataset-wide 16-bit color detection and quantized chunks.
    await resolveCopcColorShift(tree, laz);
    expect(header.colorShift).toBe(8);
    let packed = 0;
    for (const node of nodes) {
      const chunk = node.content as CopcChunk;
      packed += (await decodeCopcChunk(chunk, copcBounds(header, chunk.entry), laz)).length / 3;
    }
    expect(packed).toBe(POINTS);
  });
});

describe('Rust SOG v2 bundle (splats.sog) through loadSog', () => {
  it('decodes real VP8L planes and matches the source PLY within SOG quantization', async () => {
    const sog = await loadSog({ blob: await blob('splats.sog') }, 'splats.sog', signal(), vp8lWebpDecoder);
    const ply = await loadSplatFile('splats.ply', await blob('sources/splats.ply'));
    expect(sog.formatVersion).toBe('sog-v2');
    expect(sog.count).toBe(SPLATS);
    expect(ply.count).toBe(SPLATS);
    expect(sog.c).not.toBeNull();
    expect(sog.c!.length).toBe(SPLATS * 48);
    expect(sog.chunks[0]!.linear).toEqual(ply.chunks[0]!.linear);
    for (let axis = 0; axis < 3; axis++) {
      expect(sog.bounds.min[axis]).toBeCloseTo(ply.bounds.min[axis]!, 2);
      expect(sog.bounds.max[axis]).toBeCloseTo(ply.bounds.max[axis]!, 2);
    }
    let worstPosition = 0, worstColor = 0, worstScale = 0, worstSh = 0, worstRotation = 1;
    for (let i = 0; i < SPLATS; i++) {
      const a = readStreamA(sog.a, i), b = readStreamA(ply.a, i);
      for (let c = 0; c < 3; c++) worstPosition = Math.max(worstPosition, Math.abs(a.pos[c]! - b.pos[c]!));
      for (let shift = 0; shift < 32; shift += 8) {
        worstColor = Math.max(worstColor, Math.abs(((a.colorOpacity >>> shift) & 255) - ((b.colorOpacity >>> shift) & 255)));
      }
      const sa = readStreamB(sog.b, i), sb = readStreamB(ply.b, i);
      for (let c = 0; c < 3; c++) worstScale = Math.max(worstScale, Math.abs(sa.logScale[c]! - sb.logScale[c]!));
      const dot = Math.abs(sa.rotation.reduce((sum, v, k) => sum + v * sb.rotation[k]!, 0));
      worstRotation = Math.min(worstRotation, dot);
      for (let k = 0; k < 45; k++) worstSh = Math.max(worstSh, Math.abs(sog.c![i * 48 + k]! - ply.c![i * 48 + k]!));
    }
    expect(worstPosition).toBeLessThan(2e-3);
    expect(worstColor).toBeLessThanOrEqual(3);
    expect(worstScale).toBeLessThan(0.03);
    expect(worstRotation).toBeGreaterThan(0.995);
    expect(worstSh).toBeLessThanOrEqual(3);
  });

  it('uses lossless VP8L with A=255 on non-alpha planes and A=252..255 quaternion modes', async () => {
    const meta = await json('streamed-sog/lod0_0/meta.json');
    for (const name of ['means_l', 'scales', 'quats', 'sh0', 'shN_centroids'] as const) {
      const file = await bytes('streamed-sog/lod0_0/' + name + '.webp');
      expect(new TextDecoder().decode(file.subarray(12, 16))).toBe('VP8L');
      const image = decodeVp8l(file);
      const alphas = new Set(Array.from({ length: meta.count as number }, (_, i) => image.rgba[i * 4 + 3]));
      if (name === 'means_l' || name === 'scales' || name === 'shN_centroids') expect([...alphas]).toEqual([255]);
      if (name === 'quats') expect([...alphas].every((a) => a! >= 252 && a! <= 255)).toBe(true);
    }
  });
});

function sogNodes(node: SogNode, out: SogNode[] = []): SogNode[] {
  out.push(node);
  for (const child of node.children) sogNodes(child, out);
  return out;
}

describe('Rust Streamed SOG (streamed-sog/lod-meta.json) through parseStreamedSog', () => {
  it('is a hierarchical REPLACE tree without empty nodes whose chunks decode cleanly', async () => {
    const raw = await json('streamed-sog/lod-meta.json');
    expect(raw.version).toBe(1);
    expect(raw.hierarchical).toBe(true);
    expect(raw.environment).toBeUndefined();
    const index = parseStreamedSog(raw, base + 'streamed-sog/lod-meta.json');
    expect(index.roots.length).toBe(1);
    const nodes = sogNodes(index.roots[0]!);
    expect(index.roots[0]!.level).toBe(raw.lodLevels - 1);
    for (const node of nodes) {
      expect(node.range && node.range.count > 0).toBe(true);
      expect(node.children.length).toBeLessThanOrEqual(8);
      if (!node.children.length) expect(node.level).toBe(0);
      else {
        const childTotal = node.children.reduce((sum, child) => sum + child.range!.count, 0);
        expect(node.range!.count).toBeLessThan(childTotal);
        for (const child of node.children) expect(child.level).toBeLessThan(node.level);
      }
    }
    const leaves = nodes.filter((node) => !node.children.length);
    expect(leaves.reduce((sum, node) => sum + node.range!.count, 0)).toBe(SPLATS);
    expect(index.count).toBe(nodes.reduce((sum, node) => sum + node.range!.count, 0));
    // Decode every unbundled chunk with the production SOG decoder.
    const decoded = new Map<string, Awaited<ReturnType<typeof decodeSog>>>();
    for (const name of raw.filenames as string[]) {
      const directory = name.slice(0, name.lastIndexOf('/') + 1);
      const meta = await json('streamed-sog/' + name);
      const reader = async (file: string) => blob('streamed-sog/' + directory + file);
      const data = await decodeSog(meta, reader, name, signal(), vp8lWebpDecoder);
      expect(data.count).toBe(meta.count);
      expect(data.c?.length).toBe(meta.count * 48);
      decoded.set(base + 'streamed-sog/' + name, data);
    }
    for (const node of nodes) {
      const data = decoded.get(node.url!)!;
      expect(node.range!.offset + node.range!.count).toBeLessThanOrEqual(data.count);
    }
    // The leaves partition the source splats exactly once (matched to quantization tolerance).
    const ply = await loadSplatFile('splats.ply', await blob('sources/splats.ply'));
    const used = new Uint8Array(SPLATS);
    for (const leaf of leaves) {
      const data = decoded.get(leaf.url!)!;
      for (let i = leaf.range!.offset; i < leaf.range!.offset + leaf.range!.count; i++) {
        const p = readStreamA(data.a, i).pos;
        let best = -1, distance = Infinity;
        for (let j = 0; j < SPLATS; j++) {
          if (used[j]) continue;
          const q = readStreamA(ply.a, j).pos;
          const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
          if (d < distance) [best, distance] = [j, d];
        }
        expect(distance).toBeLessThan(2e-3);
        used[best] = 1;
      }
    }
    expect(used.every((value) => value === 1)).toBe(true);
  });

  it('decodes a forced out-of-core Merge tree with recursively spilled coincident SH1 splats', async () => {
    // Generated by optimizer-core/examples/generate_spilled_merge_fixture.rs.
    const fixtureRoot = new URL('./fixtures/adr0005-spilled-merge/', import.meta.url);
    const fixtureBase = base + 'adr0005-spilled-merge/';
    const raw = await json('lod-meta.json', fixtureRoot);
    const index = parseStreamedSog(raw, fixtureBase + 'lod-meta.json');
    const coarse = index.roots[0]!;
    expect(coarse.level).toBe(3);
    const nodes = sogNodes(coarse);
    expect(nodes).toHaveLength(15);
    const leaves = nodes.filter((node) => node.children.length === 0);
    expect(leaves).toHaveLength(8);
    expect(leaves.map((node) => node.range!.count)).toEqual(Array(8).fill(4));

    const decoded = new Map<string, Awaited<ReturnType<typeof decodeSog>>>();
    for (const name of raw.filenames as string[]) {
      const directory = name.slice(0, name.lastIndexOf('/') + 1);
      const meta = await json(name, fixtureRoot);
      const data = await decodeSog(meta, (file) => blob(directory + file, fixtureRoot), name, signal(), vp8lWebpDecoder);
      expect(meta.shN.bands).toBe(1);
      expect(data.c?.length).toBe(data.count * 48);
      expect(data.bounds.min).toEqual([0.25, 0.5, -0.75]);
      expect(data.bounds.max).toEqual(data.bounds.min);
      const url = fixtureBase + name;
      const ranges = nodes.filter((node) => node.url === url).map((node) => node.range!).sort((a, b) => a.offset - b.offset);
      let end = 0;
      for (const range of ranges) {
        expect(range.offset).toBe(end);
        end += range.count;
      }
      expect(end).toBe(data.count);
      decoded.set(url, data);
    }
    expect([...decoded.values()].reduce((sum, data) => sum + data.count, 0)).toBe(index.count);
    for (const leaf of leaves) {
      const data = decoded.get(leaf.url!)!;
      const { offset, count } = leaf.range!;
      for (let i = offset; i < offset + count; i++) {
        expect(readStreamA(data.a, i).pos).toEqual([0.25, -0.5, 0.75]);
      }
    }
    expect(coarse.range!.count).toBe(1);
    const rootSplat = readStreamA(decoded.get(coarse.url!)!.a, coarse.range!.offset);
    const transmittance = 1 - 1 / (1 + Math.exp(2));
    expect(rootSplat.colorOpacity >>> 24).toBe(Math.round((1 - transmittance ** 32) * 255));
  });
});

async function loadTiles(): Promise<{ nodes: MeshNode[]; files: Set<string> }> {
  const files = new Set<string>();
  const expand = async (node: MeshNode, out: MeshNode[]) => {
    out.push(node);
    for (const child of node.children) await expand(child, out);
    if (node.externalUri && node.externalContext) {
      const path = node.externalUri.slice(base.length);
      files.add(path);
      const sub = parseTileset(await json(path), node.externalUri, node.externalContext);
      expect(sub.refine).toBe('replace');
      node.children.push(sub);
      await expand(sub, out);
    }
  };
  const tileset = await json('tiles/tileset.json');
  expect(tileset.asset.version).toBe('1.1');
  expect(tileset.extensionsRequired).toBeUndefined();
  const rootNode = parseTileset(tileset, base + 'tiles/tileset.json');
  const nodes: MeshNode[] = [];
  await expand(rootNode, nodes);
  return { nodes, files };
}

describe('Rust 3D Tiles 1.1 (tiles/tileset.json) through parseTileset and decodeGlb', () => {
  it('expands nested sub-tilesets into a strictly refining REPLACE tree', async () => {
    const { nodes, files } = await loadTiles();
    expect(files.size).toBe(2);
    expect([...files].every((name) => /^tiles\/sub_\d+\.json$/.test(name))).toBe(true);
    for (const node of nodes) {
      expect(node.refine).toBe('replace');
      for (const child of node.children) expect(child.error).toBeLessThan(node.error);
      if (node.externalUri) expect(node.content).toBeNull();
      else expect(node.content?.kind).toBe('tile');
    }
    expect(Math.max(...nodes.map((node) => node.externalDepth ?? 0))).toBe(1);
  });

  it('writes each shared texture once and references it from the tile GLBs by relative URI', async () => {
    const { nodes } = await loadTiles();
    const png = await bytes('tiles/tiles/textures/0.png');
    expect([...png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    const glbs = nodes.filter((node) => node.content?.kind === 'tile').map((node) => (node.content as { urls: string[] }).urls[0]!);
    let referencing = 0, tileBytes = 0;
    for (const url of glbs) {
      expect(url.startsWith(base + 'tiles/tiles/')).toBe(true);
      const glb = await bytes(url.slice(base.length));
      tileBytes += glb.length;
      const view = new DataView(glb.buffer);
      const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + view.getUint32(12, true))));
      for (const image of doc.images ?? []) {
        expect(image).toMatchObject({ uri: 'textures/0.png', mimeType: 'image/png' });
        expect(image.bufferView).toBeUndefined();
        expect(new URL(image.uri, url).href).toBe(base + 'tiles/tiles/textures/0.png');
        referencing++;
      }
      // No tile embeds a copy of the texture bytes.
      const needle = png.subarray(0, 64);
      const embedded = glb.some((_, at) => needle.every((byte, k) => glb[at + k] === byte));
      expect(embedded).toBe(false);
    }
    // Several tiles share the one texture file, which is stored exactly once.
    expect(referencing).toBeGreaterThan(3);
    expect(tileBytes).toBeGreaterThan(0);
  });

  it('keeps Y-up GLB geometry inside the Z-up boxes, RTC translations and feature IDs', async () => {
    const { nodes } = await loadTiles();
    // Tile GLBs reference tiles/textures/<n>.png; serve the fixture directory to decodeGlb's fetch.
    const fetched: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(url);
      return url.startsWith(base) ? new Response(await bytes(url.slice(base.length))) : new Response(null, { status: 404 });
    });
    const leafFeatures = new Set<number>();
    let leafTriangles = 0, textured = 0;
    const union = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    for (const node of nodes) {
      if (node.content?.kind !== 'tile') continue;
      const { urls, transform, origin } = node.content;
      const path = urls[0]!.slice(base.length);
      const glb = await bytes(path);
      // Raw GLB: one root node carrying the f64 RTC translation, no CESIUM_RTC, EXT_mesh_features.
      const view = new DataView(glb.buffer);
      const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + view.getUint32(12, true))));
      expect(doc.nodes.length).toBe(1);
      expect(doc.nodes[0].translation).toHaveLength(3);
      expect(doc.extensionsUsed).toContain('EXT_mesh_features');
      expect(JSON.stringify(doc)).not.toContain('CESIUM_RTC');
      for (const primitive of doc.meshes[0].primitives) {
        expect(primitive.attributes._FEATURE_ID_0).toBeTypeOf('number');
        expect(primitive.extensions.EXT_mesh_features.featureIds[0].attribute).toBe(0);
        // glTF-valid feature ID component types only: UNSIGNED_SHORT for these small IDs, never UNSIGNED_INT.
        expect(doc.accessors[primitive.attributes._FEATURE_ID_0].componentType).toBe(5123);
        expect(doc.bufferViews[doc.accessors[primitive.attributes._FEATURE_ID_0].bufferView].byteStride).toBe(4);
      }
      const mesh = await decodeGlb(glb, { tile: { transform, origin }, url: urls[0] });
      // Viewer space equals glTF Y-up space; the decoded mesh must sit inside the tile's sphere bounds.
      for (let axis = 0; axis < 3; axis++) {
        expect(mesh.bounds.min[axis]).toBeGreaterThanOrEqual(node.bounds.min[axis]! - 1e-6);
        expect(mesh.bounds.max[axis]).toBeLessThanOrEqual(node.bounds.max[axis]! + 1e-6);
      }
      if (!node.children.length) {
        const translation = doc.nodes[0].translation as number[];
        // A leaf's box covers exactly its content: the RTC centre is the box centre (Z-up -> Y-up).
        expect(Math.hypot(...translation.map((v, i) => v - node.sphere.center[i]!))).toBeLessThan(1e-6);
        for (const primitive of mesh.primitives) {
          for (const feature of primitive.features) leafFeatures.add(feature);
          leafTriangles += primitive.indices.length / 3;
          if (primitive.material?.image) textured++;
        }
        for (let axis = 0; axis < 3; axis++) {
          union.min[axis] = Math.min(union.min[axis]!, mesh.bounds.min[axis]!);
          union.max[axis] = Math.max(union.max[axis]!, mesh.bounds.max[axis]!);
        }
      }
    }
    vi.unstubAllGlobals();
    expect(leafTriangles).toBe(TRIANGLES);
    expect([...leafFeatures].sort((a, b) => a - b)).toEqual([...FEATURES].sort((a, b) => a - b));
    expect(textured).toBeGreaterThan(0);
    expect(new Set(fetched)).toEqual(new Set([base + 'tiles/tiles/textures/0.png']));
    // Buildings stand upright on +Y (no 90 degree tilt), along +X.
    const expected = { min: [-0.4, 0, -0.4], max: [128.4, 1, 0.4] };
    for (let axis = 0; axis < 3; axis++) {
      expect(union.min[axis]).toBeCloseTo(expected.min[axis]!, 4);
      expect(union.max[axis]).toBeCloseTo(expected.max[axis]!, 4);
    }
  });
});

describe('CLI OptimizeReport and NDJSON progress captured by the generator', () => {
  it('uses schemaVersion 1 and camelCase fields', async () => {
    const stages = ['read', 'normalize', 'index', 'simplify', 'encode', 'write', 'finalize', 'done'];
    for (const [name, pipeline, items] of [['copc', 'copc', POINTS], ['sog', 'sog', SPLATS], ['streamed-sog', 'sog', SPLATS],
      ['tiles', 'tiles', TRIANGLES]] as const) {
      const report = await json('reports/' + name + '.report.json');
      expect(report).toMatchObject({ type: 'report', schemaVersion: 1, pipeline, items, warnings: [] });
      expect(Object.keys(report).sort()).toEqual(['details', 'elapsedMs', 'input', 'inputBytes', 'items', 'maxDepth', 'nodes',
        'output', 'outputBytes', 'pipeline', 'schemaVersion', 'type', 'warnings']);
      const lines = new TextDecoder().decode(await bytes('reports/' + name + '.progress.ndjson')).trim().split('\n');
      const events = lines.map((line) => JSON.parse(line));
      for (const event of events) {
        expect(Object.keys(event)).toEqual(['type', 'schemaVersion', 'pipeline', 'stage', 'done', 'total', 'fraction']);
        expect(event).toMatchObject({ type: 'progress', schemaVersion: 1, pipeline });
        expect(stages).toContain(event.stage);
        expect(event.fraction).toBeGreaterThanOrEqual(0);
        expect(event.fraction).toBeLessThanOrEqual(1);
      }
      expect(events.at(-1)).toMatchObject({ stage: 'done', fraction: 1 });
    }
    const copc = await json('reports/copc.report.json');
    expect(copc.details).toMatchObject({ pointFormat: 7, recordLength: 36, rgbScaled8To16: false });
    const tiles = await json('reports/tiles.report.json');
    expect(tiles.details.externalTilesets).toBe(2);
    const bundle = await json('reports/sog.report.json');
    expect(bundle.details).toMatchObject({ mode: 'bundle', execution: 'in-memory' });
    expect(bundle.details).not.toHaveProperty('coarsen');
    const streamed = await json('reports/streamed-sog.report.json');
    expect(streamed.details).toMatchObject({ mode: 'streamed', coarsen: 'merge' });
  });
});
