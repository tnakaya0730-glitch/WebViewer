import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialSettings } from '../src/api/settings';
import type { LayerState } from '../src/api/types';
import { Camera64 } from '../src/camera/camera64';
import { loadCopc, materializeCopcPage, MAX_COPC_NODES, readCopcPage, resolveCopcColorShift,
  type CopcEntry, type CopcSource } from '../src/pointcloud/copcLoader';
import type { PointNode, PointOctree } from '../src/pointcloud/pointOctree';
import { clearProvisionalPointColors, rgba8 } from '../src/pointcloud/pointPacking';
import type { PointBatch } from '../src/pointcloud/pointPipeline';
import type { StreamLayer } from '../src/scene/layerManager';
import { identityLayerTransform, worldPosition } from '../src/scene/layerTransform';
import { StreamingScene, type StreamServices } from '../src/scene/streamingScene';
import { DecodePool, processDecodePort } from '../src/workers/decode';

const url = 'https://fixtures.invalid/lazy.copc.laz';
const rootOffset = 640, pageA = 736, pageB = 832, nestedPage = 864;
const root: CopcEntry = { depth: 0, x: 0, y: 0, z: 0, offset: 600, byteSize: 8, pointCount: 1 };
const a: CopcEntry = { ...root, depth: 1, x: 1, z: 1, offset: 608 };
const b: CopcEntry = { ...root, depth: 1, offset: 616 };
const leaf: CopcEntry = { ...a, depth: 2, x: 2, z: 2, offset: 624 };
const nested: CopcEntry = { ...a, depth: 2, x: 3, y: 1, z: 3, offset: 632 };
const stub = (entry: CopcEntry, offset: number, byteSize = 32): CopcEntry => ({ ...entry, offset, byteSize, pointCount: -1 });

function writeEntry(bytes: Uint8Array, at: number, { depth, x, y, z, offset, byteSize, pointCount }: CopcEntry) {
  const v = new DataView(bytes.buffer);
  [depth, x, y, z].forEach((value, i) => v.setInt32(at + 4 * i, value, true));
  v.setBigUint64(at + 16, BigInt(offset), true);
  v.setInt32(at + 24, byteSize, true);
  v.setInt32(at + 28, pointCount, true);
}

function fixture() {
  const bytes = new Uint8Array(nestedPage + 32);
  const v = new DataView(bytes.buffer);
  const encoder = new TextEncoder();
  bytes.set(encoder.encode('LASF'));
  bytes.set([1, 4], 24);
  v.setUint16(94, 375, true);
  v.setUint32(96, 589, true);
  v.setUint32(100, 1, true);
  bytes[104] = 135;
  v.setUint16(105, 36, true);
  v.setBigUint64(247, 5n, true);
  [131, 139, 147].forEach((at) => v.setFloat64(at, 0.01, true));
  bytes.set(encoder.encode('copc'), 377);
  v.setUint16(393, 1, true);
  v.setUint16(395, 160, true);
  v.setFloat64(453, 16, true);
  v.setFloat64(461, 2, true);
  v.setBigUint64(469, BigInt(rootOffset), true);
  v.setBigUint64(477, 96n, true);
  const entries = [root, stub(a, pageA, 96), stub(b, pageB), a, leaf, stub(nested, nestedPage), b, nested];
  entries.forEach((entry, i) => writeEntry(bytes, rootOffset + i * 32, entry));
  return bytes;
}

function regionsFixture() {
  const rootSize = 128, pageSize = 96;
  const bytes = new Uint8Array(rootOffset + rootSize + 3 * (pageSize + 32));
  bytes.set(fixture().subarray(0, rootOffset));
  const header = new DataView(bytes.buffer);
  header.setBigUint64(247, 19n, true);
  header.setBigUint64(477, BigInt(rootSize), true);
  writeEntry(bytes, rootOffset, root);
  const regions = [b, { ...b, x: 1 }, a];
  for (const [i, region] of regions.entries()) {
    const offset = rootOffset + rootSize + i * (pageSize + 32);
    const data = { ...region, pointCount: 2 };
    const child = { ...data, depth: 2, x: 2 * data.x, z: 2 * data.z };
    const nextPage = { ...child, x: child.x + 1 };
    writeEntry(bytes, rootOffset + (i + 1) * 32, stub(region, offset, pageSize));
    writeEntry(bytes, offset, data);
    writeEntry(bytes, offset + 32, child);
    writeEntry(bytes, offset + 64, stub(nextPage, offset + pageSize));
    writeEntry(bytes, offset + pageSize, nextPage);
  }
  return bytes;
}

function serveRanges(bytes: Uint8Array<ArrayBuffer>) {
  const reads: [number, number][] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { headers: { Range: string } }) => {
    const [start, end] = init.headers.Range.slice('bytes='.length).split('-').map(Number) as [number, number];
    reads.push([start, end - start + 1]);
    return new Response(bytes.slice(start, end + 1), { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } });
  });
  return reads;
}

function sceneFor(decoder: DecodePool, laz?: StreamServices['laz'], maxCopcNodes = MAX_COPC_NODES) {
  const allocate = vi.fn(() => 0);
  const errors = vi.fn();
  const gpuPoints = new Map<PointBatch, Uint32Array<ArrayBuffer>>();
  const reserve = vi.fn((data: Uint32Array<ArrayBuffer>) => {
    const batch = { count: data.length / 3, pages: [] };
    const uploaded = new Uint32Array(data.length);
    gpuPoints.set(batch, uploaded);
    return { batch, bytes: data.byteLength,
      write: (offset: number, bytes: number) => uploaded.set(data.subarray(offset / 4, (offset + bytes) / 4), offset / 4),
      release: () => gpuPoints.delete(batch) };
  });
  const recolor = vi.fn((batches: readonly PointBatch[]) => {
    for (const batch of batches) clearProvisionalPointColors(gpuPoints.get(batch)!);
  });
  const scene = Reflect.construct(StreamingScene, [
    {}, {}, { allocate, release() {} },
    { capacity: 100, occupancy: 0, reserve, clearProvisionalColors: recolor },
    {}, { occupancy: 0 }, { covers: () => true, activate() {}, discard() {} },
    { capacity: () => 1, used: () => 0, releaseUnused() {} },
    { decoder, laz, ready() {}, error: errors }, 64, maxCopcNodes,
  ]) as StreamingScene;
  return { scene, allocate, errors, gpuPoints, reserve, recolor };
}

function layerFor(dataset: PointOctree) {
  const layer: StreamLayer = { id: 'cloud', layerSlot: 3, legacy: false, preset: false, dataset };
  const state: LayerState = { id: layer.id, name: 'cloud', kind: 'points', source: 'url', status: 'ready', visible: true,
    pickable: true, opacity: 0.5, bounds: null, capabilities: { opacity: true, transform: true, pick: true },
    transform: { ...identityLayerTransform(), translation: [1000, 2000, 3000], scale: 2 } };
  return { layer, state };
}

afterEach(() => vi.unstubAllGlobals());

describe('lazy COPC hierarchy pages', () => {
  it('reads only the root page at open and samples only its own point chunks', async () => {
    const reads = serveRanges(fixture());
    const dataset = await loadCopc(url);
    expect(reads).toEqual([[0, 589], [rootOffset, 96]]);
    expect(dataset.root.content).toMatchObject({ entry: root });
    for (const [i, offset] of [pageA, pageB].entries()) {
      const node = dataset.root.children[i]!;
      expect(node).toMatchObject({ content: null, children: [], externalState: 'unexpanded', copcPage: { offset } });
      expect(Object.isFrozen(node.copcPage)).toBe(true);
      expect(node.copcPage?.header).toBe(dataset.copcHeader);
    }
    await resolveCopcColorShift(dataset, { decode: async () => new Uint8Array(36) });
    expect(reads).toEqual([[0, 589], [rootOffset, 96], [root.offset, root.byteSize]]);
  });

  it('opens a single root page with more entries than the lazy expansion cap', async () => {
    const count = MAX_COPC_NODES + 1;
    const bytes = new Uint8Array(rootOffset + count * 32);
    bytes.set(fixture().subarray(0, rootOffset));
    const view = new DataView(bytes.buffer);
    view.setBigUint64(477, BigInt(count * 32), true);
    view.setBigUint64(247, 1n, true);
    let i = 0;
    for (let depth = 0; i < count; depth++) {
      const width = 2 ** depth;
      for (let key = 0; key < width ** 3 && i < count; key++, i++) {
        const offset = rootOffset + i * 32;
        view.setInt32(offset, depth, true);
        view.setInt32(offset + 4, key % width, true);
        view.setInt32(offset + 8, Math.floor(key / width) % width, true);
        view.setInt32(offset + 12, Math.floor(key / width ** 2), true);
      }
    }
    writeEntry(bytes, rootOffset, root);
    const dataset = await loadCopc({ kind: 'blob', blob: new Blob([bytes]) });
    const countNodes = (node: PointNode): number => 1 + node.children.reduce((sum, child) => sum + countNodes(child), 0);
    expect(countNodes(dataset.root)).toBe(count);

    view.setBigUint64(477, BigInt(1_000_001 * 32), true);
    await expect(loadCopc({ kind: 'blob', blob: new Blob([bytes.subarray(0, 589)]) })).rejects.toMatchObject({ code: 'too_large' });
  });

  it('caps materialized root nodes including the missing ancestors of sparse deep entries', async () => {
    const count = 85_000;
    const bytes = new Uint8Array(rootOffset + (count + 1) * 32);
    bytes.set(fixture().subarray(0, rootOffset));
    new DataView(bytes.buffer).setBigUint64(477, BigInt((count + 1) * 32), true);
    writeEntry(bytes, rootOffset, root);
    for (let i = 0; i < count; i++) {
      // Each leaf has at least 16 levels with no shared ancestors.
      writeEntry(bytes, rootOffset + (i + 1) * 32, { ...root, depth: 31, x: (i % 512) * 2 ** 15,
        y: Math.floor(i / 512) * 2 ** 15, pointCount: 0 });
    }
    await expect(loadCopc({ kind: 'blob', blob: new Blob([bytes]) })).rejects.toMatchObject({
      code: 'too_large', message: 'COPC root hierarchy exceeds 1,250,000 materialized nodes.',
    });
  });

  it.each([false, true])('upgrades provisional colors from a bright lazy chunk and repacks residents (worker: %s)', async (worker) => {
    const bytes = fixture();
    writeEntry(bytes, rootOffset + 64, b);
    bytes[leaf.offset] = 1;
    const decoded = vi.fn(async (compressed: Uint8Array<ArrayBuffer>) => {
      const raw = new Uint8Array(36);
      const v = new DataView(raw.buffer);
      v.setUint8(16, 42);
      v.setUint16(30, compressed[0] === 1 ? 1000 : 21, true);
      v.setUint16(32, 137, true);
      v.setUint16(34, compressed[0] === 1 ? 65_535 : 255, true);
      return raw;
    });
    const laz = { decode: decoded };
    const channel = worker ? new MessageChannel() : undefined;
    if (channel) processDecodePort(channel.port1, laz);
    const decoder = new DecodePool(channel ? [channel.port2] : [], undefined, laz);
    const { scene, gpuPoints, reserve, recolor } = sceneFor(decoder, worker ? undefined : laz);
    const signal = new AbortController().signal;
    try {
      const dataset = await decoder.decode({ type: 'copc', source: { kind: 'blob', blob: new Blob([bytes]) } }, signal);
      const header = dataset.copcHeader!;
      expect(header).toMatchObject({ colorShift: 0, colorShiftSettled: false });
      const rootChunk = dataset.root.content;
      if (rootChunk?.kind !== 'copc') throw new Error('Missing root COPC chunk.');
      expect(rootChunk.sample?.[2]).toBe(rgba8(21, 137, 255));
      expect(decoded).toHaveBeenCalledTimes(2);
      const { layer } = layerFor(dataset);
      const live = scene['copyRoot'](layer);
      const [lazy, dark] = live.children;
      const upload = async (node: typeof live) => {
        const staged = scene['reserve'](node, await scene['decode'](node, signal))!;
        if (staged.value.kind !== 'point') throw new Error('Expected a point upload.');
        staged.write(0, staged.bytes);
        staged.commit?.(0);
        return { batch: staged.value.batch, release: () => staged.release(0) };
      };
      const prior = [await upload(live), await upload(dark!)];
      expect(prior.map(({ batch }) => gpuPoints.get(batch)?.[2])).toEqual(Array(2).fill(rgba8(21, 137, 255)));
      await scene['expand'](lazy!, signal, scene['manager']);
      expect(lazy?.externalState).toBe('expanded');
      const bright = await upload(lazy!.children[0]!);
      expect(header).toMatchObject({ colorShift: 8, colorShiftSettled: true });
      expect(rootChunk.sample).toBeUndefined();
      scene['refreshPointColors']();
      scene['refreshPointColors']();
      expect(recolor).toHaveBeenCalledExactlyOnceWith(prior.map(({ batch }) => batch));
      expect(prior.map(({ batch }) => gpuPoints.get(batch)?.[2])).toEqual(Array(2).fill(rgba8(0, 0, 0)));
      for (const { batch } of prior) expect((gpuPoints.get(batch)![1]! >>> 16) & 255).toBe(42);
      expect(gpuPoints.get(bright.batch)?.[2]).toBe(rgba8(3, 0, 255));
      expect(reserve).toHaveBeenCalledTimes(3);
      for (const point of [...prior, bright]) point.release();
    } finally {
      scene.clear();
      decoder.dispose();
      channel?.port1.close();
    }
  });

  it('reads and materializes every Rust-generated hierarchy page in the EVLR', async () => {
    // webviewer-opt copc sources/cloud.las --leaf-points 600 --hierarchy-page-limit 8
    const bytes = new Uint8Array(await readFile(new URL('./fixtures/cloud-multipage.copc.laz', import.meta.url)));
    const view = new DataView(bytes.buffer);
    const evlr = Number(view.getBigUint64(235, true));
    const evlrSize = Number(view.getBigUint64(evlr + 20, true));
    const dataset = await loadCopc({ kind: 'blob', blob: new Blob([bytes]) });
    const header = dataset.copcHeader!;
    expect(view.getUint16(evlr + 18, true)).toBe(1000);
    expect(header.rootOffset).toBe(evlr + 60);
    expect(header.rootSize).toBeLessThan(evlrSize);
    const keys = new Set<string>();
    let pageBytes = header.rootSize, childrenRead = 0, points = 0;
    const visit = async (stub: PointNode) => {
      let node = stub;
      if (stub.copcPage) {
        const page = stub.copcPage;
        expect(stub).toMatchObject({ externalState: 'unexpanded', content: null });
        expect(page.offset).toBeGreaterThanOrEqual(header.rootOffset + header.rootSize);
        expect(page.offset + page.size).toBeLessThanOrEqual(header.rootOffset + evlrSize);
        const entries = await readCopcPage(page);
        expect(entries[0]).toMatchObject({ depth: page.depth, x: page.x, y: page.y, z: page.z });
        node = materializeCopcPage(page, entries).root;
        childrenRead++;
        pageBytes += page.size;
      }
      expect(keys.has(node.id)).toBe(false);
      keys.add(node.id);
      if (node.content?.kind === 'copc') {
        expect(node.content.header).toBe(header);
        points += node.content.entry.pointCount;
      }
      for (const child of node.children) await visit(child);
    };
    await visit(dataset.root);
    expect(childrenRead).toBeGreaterThan(0);
    expect(pageBytes).toBe(evlrSize);
    expect(keys.size).toBe(25);
    expect(points).toBe(dataset.count);
  });

  it.each([
    ['a sibling entry', b],
    ['a same-depth stub', stub(a, nestedPage)],
    ['an ancestor stub', stub(root, nestedPage)],
    ['a duplicate key', a],
    ['a stub before point data', stub(leaf, 588)],
    ['a short stub range', stub(leaf, nestedPage, 16)],
    ['a misaligned stub range', stub(leaf, nestedPage, 33)],
    ['a reference to its own page offset', stub(leaf, pageA)],
    ['an entry below a nested stub', { ...leaf, depth: 3, x: 6, y: 2, z: 6 }],
  ] as const)('rejects %s while decoding the child page', async (_case, entry) => {
    const bytes = fixture();
    writeEntry(bytes, pageA + 32, entry);
    const source: CopcSource = { kind: 'blob', blob: new Blob([bytes]) };
    const dataset = await loadCopc(source);
    const decoder = new DecodePool([]);
    try {
      const page = dataset.root.children[0]!.copcPage!;
      await expect(decoder.decode({ type: 'copc-hierarchy-page', page }, new AbortController().signal))
        .rejects.toMatchObject({ code: 'bad_header' });
    } finally {
      decoder.dispose();
    }
  });

  it('expands only the visible octant through the decode port and keeps staging independent through rollback', async () => {
    const reads = serveRanges(fixture());
    const { port1, port2 } = new MessageChannel();
    processDecodePort(port1);
    const decoder = new DecodePool([port2]);
    const laz = { decode: async () => {
      const raw = new Uint8Array(36);
      new DataView(raw.buffer).setUint16(30, 1024, true);
      return raw;
    } };
    const { scene, allocate, errors } = sceneFor(decoder, laz);
    try {
      const dataset = await decoder.decode({ type: 'copc', source: { kind: 'url', url }, custom: true }, new AbortController().signal);
      await resolveCopcColorShift(dataset, laz);
      const { layer, state } = layerFor(dataset);
      const states = new Map([[layer.layerSlot, state]]);
      scene['setLayerRoots']([layer], states);
      const live = scene['copies'].get(layer)!;
      const replacement = { ...layer, dataset: { ...dataset } };
      scene.prepareStage(replacement, state, errors, vi.fn());
      const staged = scene['stage']!.root;
      const [stagedA, stagedB] = staged.children;
      expect(stagedA?.copcPage).toBe(live.children[0]?.copcPage);
      expect(stagedA?.copcPage?.header).toBe(dataset.copcHeader);
      expect(Object.isFrozen(stagedA?.copcPage)).toBe(true);
      const camera = new Camera64();
      camera.reset(worldPosition(state.transform, stagedA!.sphere.center), 1);
      const frame = () => scene.advanceStage(camera, initialSettings({ pointSsePx: 1 }), 100, 400, performance.now(), 1024);
      frame();
      expect(reads).toEqual([[0, 589], [rootOffset, 96], [root.offset, root.byteSize]]);
      await vi.waitFor(() => {
        if (stagedA?.externalState === 'unexpanded') frame();
        expect(stagedA?.externalState).toBe('expanded');
      });
      expect(scene.stageDrawable).toBe(true);
      expect(reads).toEqual([[0, 589], [rootOffset, 96], [root.offset, root.byteSize], [pageA, 96]]);
      expect(stagedB).toMatchObject({ externalState: 'unexpanded', content: null, children: [] });
      expect(stagedA?.content).toMatchObject({ entry: a });
      const [newLeaf, newStub] = stagedA!.children;
      expect(newLeaf?.content).toMatchObject({ entry: leaf, header: { colorShift: 8 } });
      expect(newLeaf!.content?.kind === 'copc' && newLeaf!.content.header).toBe(dataset.copcHeader);
      expect(stagedA!.content?.kind === 'copc' && stagedA!.content.header).toBe(dataset.copcHeader);
      expect(newStub).toMatchObject({ externalState: 'unexpanded', content: null, copcPage: { offset: nestedPage } });
      expect(newStub?.copcPage?.header).toBe(dataset.copcHeader);
      for (const child of stagedA!.children) {
        expect(scene['owners'].get(child)).toBe(replacement);
        const geometry = scene['staging']['backend'].geometry!(child);
        expect(geometry.sphere.center).toEqual(worldPosition(state.transform, child.sphere.center));
        expect(geometry.error).toBe(child.error * state.transform.scale);
      }
      scene['reserve'](newLeaf!, new Uint32Array(3))!.release(0);
      expect(allocate).toHaveBeenLastCalledWith(expect.anything(), layer.layerSlot, layer.id);
      expect(live.children[0]).toMatchObject({ externalState: 'unexpanded', content: null, children: [] });
      const finish = scene.beginCutover({ point: null, mesh: null, layers: [replacement], states });
      expect(scene['copies'].get(replacement)).toBe(staged);
      finish(false);
      expect(scene['copies'].get(layer)).toBe(live);
      expect(live.children[0]).toMatchObject({ externalState: 'unexpanded', content: null, children: [] });
      expect(dataset.root.children[0]).toMatchObject({ externalState: 'unexpanded', content: null, children: [] });
      const liveA = live.children[0]!;
      await vi.waitFor(() => {
        if (liveA.externalState === 'unexpanded') scene['manager'].update({ camera, width: 100, height: 400,
          now: performance.now(), pointThreshold: 1, tileThreshold: 1 }, 100);
        expect(liveA.externalState).toBe('expanded');
      });
      expect(reads).toEqual([[0, 589], [rootOffset, 96], [root.offset, root.byteSize], [pageA, 96], [pageA, 96]]);
      expect(live.children[1]?.externalState).toBe('unexpanded');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      scene.discardStage();
      scene.clear();
      decoder.dispose();
      port1.close();
    }
  });

  it('leaves the stub intact when a decoded page is aborted', async () => {
    const dataset = await loadCopc({ kind: 'blob', blob: new Blob([fixture()]) });
    const { layer } = layerFor(dataset);
    const decoder = new DecodePool([]);
    const { scene } = sceneFor(decoder);
    const copy = scene['copyRoot'](layer);
    const node = copy.children[0]!;
    try {
      const entries = await decoder.decode({ type: 'copc-hierarchy-page', page: node.copcPage! }, new AbortController().signal);
      const decode = vi.spyOn(decoder, 'decode').mockResolvedValue(entries);
      const abort = new AbortController();
      const expand = scene['expand'](node, abort.signal, scene['manager']);
      abort.abort();
      await expect(expand).rejects.toMatchObject({ name: 'AbortError' });
      decode.mockRestore();
      expect(node).toMatchObject({ externalState: 'unexpanded', content: null, children: [] });
      expect(scene['copcMetrics'].get(node)?.nodes).toBe(3);
    } finally {
      decoder.dispose();
    }
  });

  async function openRegions() {
    const reads = serveRanges(regionsFixture());
    const dataset = await loadCopc(url);
    if (dataset.root.content?.kind !== 'copc') throw new Error('Missing the fixture root chunk.');
    dataset.root.content.sample = new Uint32Array(3);
    const decoder = new DecodePool([]);
    const { scene, errors } = sceneFor(decoder, { decode: async (_bytes, header, count) => new Uint8Array(count * header.recordLength) }, 8);
    const { layer, state } = layerFor(dataset);
    scene['setLayerRoots']([layer], new Map([[layer.layerSlot, state]]));
    const live = scene['copies'].get(layer)!;
    const regions = [live.children[0]!, live.children[1]!, live.children[2]!] as const;
    const camera = new Camera64();
    const manager = scene['manager'];
    const frame = (now = performance.now(), width = 100, pointBudget = 2) =>
      manager.update({ camera, width, height: 400, now, pointThreshold: 1, tileThreshold: 1 }, pointBudget);
    const aimAt = (index: 0 | 1 | 2) => {
      const target = worldPosition(state.transform, regions[index].sphere.center);
      target[1] += index === 2 ? 4 : -4;
      camera.reset(target, 1);
    };
    const flyTo = async (index: 0 | 1 | 2, now?: number) => {
      aimAt(index);
      await vi.waitFor(() => {
        if (regions[index].externalState === 'unexpanded') frame(now);
        expect(regions[index].externalState).toBe('expanded');
        expect(manager.loadQueueLength).toBe(0);
      });
    };
    return { scene, manager, decoder, live, layer, state, regions, camera, frame, aimAt, flyTo, reads, errors };
  }

  it('collapses the least recently visited idle page at the cap and re-expands it on return', async () => {
    const { scene, decoder, live, layer, regions: [regionA, regionB, regionC], aimAt, frame, flyTo, reads, errors } = await openRegions();
    const metrics = scene['copcMetrics'].get(live)!;
    try {
      await flyTo(0);
      const oldChildren = [...regionA.children];
      const nested = oldChildren[1]!;
      expect(scene['owners'].get(nested)).toBe(layer);
      expect(scene['copcMetrics'].get(nested)).toBe(metrics);
      await flyTo(1);
      expect(metrics.nodes).toBe(8);
      await flyTo(2);

      expect(regionA).toMatchObject({ externalState: 'unexpanded', children: [], content: null });
      expect(regionB.externalState).toBe('expanded');
      expect(regionC.externalState).toBe('expanded');
      expect(metrics.nodes).toBe(8);
      expect([...metrics.expanded.keys()]).toEqual([regionB, regionC]);
      expect(scene['owners'].get(regionA)).toBe(layer);
      for (const node of oldChildren) {
        expect(scene['owners'].has(node)).toBe(false);
        expect(scene['copcMetrics'].has(node)).toBe(false);
      }

      await flyTo(0);
      expect(regionA.children.map((child) => child.id)).toEqual(oldChildren.map((child) => child.id));
      for (const [i, child] of regionA.children.entries()) {
        expect(child).not.toBe(oldChildren[i]);
        expect(scene['owners'].get(child)).toBe(layer);
      }
      expect(regionB.externalState).toBe('unexpanded');
      expect(metrics.nodes).toBe(8);

      aimAt(2);
      frame();
      await flyTo(1);
      expect(regionA.externalState).toBe('unexpanded');
      expect(regionC.externalState).toBe('expanded');
      expect(reads.slice(2).map(([offset]) => offset)).toEqual([regionA, regionB, regionC, regionA, regionB].map((node) => node.copcPage?.offset));
      expect(errors).not.toHaveBeenCalled();
    } finally {
      scene.clear();
      decoder.dispose();
    }
  });

  it('keeps an offscreen page with resident descendants under hierarchy pressure', async () => {
    const { scene, manager, decoder, regions: [regionA, regionB, regionC], aimAt, frame, flyTo, errors } = await openRegions();
    try {
      await flyTo(0);
      aimAt(0);
      await vi.waitFor(() => {
        frame(performance.now(), 100, 5);
        expect(manager.residentCount('point')).toBe(3);
      });
      const originalLeaf = regionA.children[0];
      expect(originalLeaf?.content).not.toBeNull();
      await flyTo(1);
      await flyTo(2);
      expect(regionA.externalState).toBe('expanded');
      expect(regionA.children[0]).toBe(originalLeaf);
      expect(regionB.externalState).toBe('unexpanded');
      expect(regionC.externalState).toBe('expanded');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      scene.clear();
      decoder.dispose();
    }
  });

  it('silently retries a deferred page after the visible set moves away', async () => {
    const { scene, manager, decoder, regions: [regionA, regionB, regionC], live, state, camera, frame, flyTo, reads, errors } = await openRegions();
    try {
      await flyTo(0);
      await flyTo(1);
      camera.reset(worldPosition(state.transform, live.sphere.center), 80);
      const now = performance.now();
      frame(now, 400);
      await vi.waitFor(() => {
        expect(regionC.externalState).toBe('unexpanded');
        expect(manager.loadQueueLength).toBe(0);
      });
      expect(reads.at(-1)?.[0]).toBe(regionC.copcPage?.offset);
      expect(regionA.externalState).toBe('expanded');
      expect(regionB.externalState).toBe('expanded');
      const pending = manager['entries'].get(regionC)!;
      expect(pending.retryAt).toBeGreaterThan(now);
      expect(Number.isFinite(pending.retryAt)).toBe(true);
      const readCount = reads.length;
      frame(now, 400);
      expect(reads).toHaveLength(readCount);
      await flyTo(2, pending.retryAt + 1);
      expect(regionC.externalState).toBe('expanded');
      expect([regionA, regionB].filter((node) => node.externalState === 'unexpanded')).toHaveLength(1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      scene.clear();
      decoder.dispose();
    }
  });
});
