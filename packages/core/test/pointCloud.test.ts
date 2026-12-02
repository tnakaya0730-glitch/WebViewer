import { afterEach, describe, expect, it, vi } from 'vitest';
import { copcBounds, decodeCopcChunk, httpRangeReader, loadCopc, parseCopcHeader, parseCopcHierarchy, resolveCopcColorShift } from '../src/pointcloud/copcLoader';
import { lasColorShift, packPoint, POINT_PAGE_BYTES, POINTS_PER_PAGE, pointTransform, quantizePoint, rgba8 } from '../src/pointcloud/pointPacking';
import { createSyntheticPointOctree, generatePointChunk } from '../src/pointcloud/syntheticPointOctree';
import type { PointNode } from '../src/pointcloud/pointOctree';
import { screenSpaceError } from '../src/scene/streamingGeometry';

function fixture() {
  const bytes = new Uint8Array(768);
  const v = new DataView(bytes.buffer);
  const encoder = new TextEncoder();
  bytes.set(encoder.encode('LASF'));
  bytes.set([1, 4], 24);
  v.setUint16(94, 375, true); v.setUint32(96, 589, true); v.setUint32(100, 1, true);
  bytes[104] = 135; v.setUint16(105, 36, true);
  v.setBigUint64(247, 7n, true);
  [0.01, 0.02, 0.03, 1000, 2000, 3000].forEach((value, i) => v.setFloat64(131 + i * 8, value, true));
  bytes.set(encoder.encode('copc'), 377);
  v.setUint16(393, 1, true); v.setUint16(395, 160, true);
  [1000, 2000, 3000, 16, 2].forEach((value, i) => v.setFloat64(429 + i * 8, value, true));
  v.setBigUint64(469, 640n, true); v.setBigUint64(477, 64n, true);
  for (const [at, d, x, y, z, offset, size, count] of [
    [640, 0, 0, 0, 0, 600, 8, 3], [672, 1, 1, 0, 1, 704, 64, -1],
    [704, 1, 1, 0, 1, 608, 8, 4], [736, 2, 3, 1, 3, 0, 0, 0],
  ] as const) {
    [d, x, y, z].forEach((value, i) => v.setInt32(at + i * 4, value, true));
    v.setBigUint64(at + 16, BigInt(offset), true);
    v.setInt32(at + 24, size, true); v.setInt32(at + 28, count, true);
  }
  return bytes;
}

function singlePageFixture() {
  const bytes = fixture();
  bytes.copyWithin(672, 704);
  new DataView(bytes.buffer).setBigUint64(477, 96n, true);
  return bytes;
}

afterEach(() => vi.unstubAllGlobals());

describe('COPC 1.0', () => {
  it('reads the LAS 1.4 header, COPC Info and root hierarchy page', async () => {
    const bytes = fixture();
    const info = parseCopcHeader(bytes);
    const calls: [number, number][] = [];
    const data = await loadCopc('https://fixtures.invalid/test.copc.laz', undefined, async (offset, size) => {
      calls.push([offset, size]);
      return bytes.slice(offset, offset + size);
    });
    expect(info).toMatchObject({ pointFormat: 7, count: 7, scale: [0.01, 0.02, 0.03],
      center: [1000, 2000, 3000], halfSize: 16, spacing: 2, rootOffset: 640, rootSize: 64 });
    expect(calls).toEqual([[0, 589], [640, 64]]);
    expect(data.root.content).toMatchObject({ kind: 'copc', entry: { pointCount: 3 } });
    const child = data.root.children[0]!;
    expect(child).toMatchObject({ error: 1, content: null, externalState: 'unexpanded', copcPage: { offset: 704, size: 64 } });
    expect(copcBounds(info, { depth: 1, x: 1, y: 0, z: 1 })).toEqual({ min: [1000, 1984, 3000], max: [1016, 2000, 3016] });
    expect(child.bounds).toEqual({ min: [1000, 3000, -2000], max: [1016, 3016, -1984] });
    expect(child.sphere.center).toEqual([1008, 3008, -1992]);
    expect(child.children).toEqual([]);
    expect(() => parseCopcHierarchy(bytes.slice(640, 671))).toThrow(expect.objectContaining({ code: 'truncated' }));
    expect(() => parseCopcHeader(bytes.slice(0, 588))).toThrow(expect.objectContaining({ code: 'truncated' }));
  });

  it('requires a 206 range response and accepts a replaceable LAS record decoder', async () => {
    const fetch = vi.fn(async () => new Response(new Uint8Array(8), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    await expect(httpRangeReader('https://fixtures.invalid/cloud')(600, 8)).rejects.toMatchObject({ code: 'network' });
    fetch.mockResolvedValue(new Response(new Uint8Array(8), { status: 206, headers: { 'Content-Range': 'bytes 600-607/768' } }));
    const header = parseCopcHeader(fixture());
    const raw = new Uint8Array(36);
    const v = new DataView(raw.buffer);
    v.setInt32(0, 256, true);
    v.setUint8(15, 4); v.setUint8(16, 8);
    v.setUint16(30, 0xbb00, true); v.setUint16(32, 0x8800, true); v.setUint16(34, 0x2200, true);
    const entry = { depth: 0, x: 0, y: 0, z: 0, offset: 600, byteSize: 8, pointCount: 1 };
    const bounds = copcBounds(header, entry);
    const packed = await decodeCopcChunk({ kind: 'copc', header, entry, source: { kind: 'url', url: 'https://fixtures.invalid/cloud' } },
      bounds, { decode: async () => raw });
    const [x, y, z] = quantizePoint([1002.56, 2000, 3000], bounds);
    expect([...packed]).toEqual([(x | y << 16) >>> 0, z | (8 << 16) | (4 << 24), rgba8(0xbb, 0x88, 0x22)]);
    expect(fetch).toHaveBeenLastCalledWith('https://fixtures.invalid/cloud', expect.objectContaining({ headers: { Range: 'bytes=600-607' } }));
  });

  it('chooses a single RGB shift using the root and depth-one samples', async () => {
    const bytes = singlePageFixture();
    const url = 'https://fixtures.invalid/cloud';
    const tree = await loadCopc(url, undefined, async (offset, size) => bytes.slice(offset, offset + size));
    vi.stubGlobal('fetch', vi.fn(async (_url: string, { headers }: { headers: { Range: string } }) => new Response(
      Uint8Array.of(Number(headers.Range === 'bytes=608-615'), 0, 0, 0, 0, 0, 0, 0), { status: 206 })));
    const laz = { decode: async (data: Uint8Array, _header: unknown, count: number) => {
      const records = new Uint8Array(count * 36);
      new DataView(records.buffer).setUint16(30, data[0] ? 1024 : 255, true);
      return records;
    } };
    await resolveCopcColorShift(tree, laz);
    const root = tree.root.content!;
    if (root.kind !== 'copc') throw new Error('Expected COPC content.');
    expect(root.header.colorShift).toBe(8);
    const words = await decodeCopcChunk(root, copcBounds(root.header, root.entry), laz);
    expect(words[2]).toBe(rgba8(0, 0, 0));
  });

  it('samples at most nine chunks and ignores colors below depth one', async () => {
    const bytes = singlePageFixture();
    const tree = await loadCopc('https://fixtures.invalid/cloud', undefined, async (offset, size) => bytes.slice(offset, offset + size));
    const child = tree.root.children[0]!;
    const source = child.content!;
    if (source.kind !== 'copc') throw new Error('Expected COPC content.');
    child.children[0]!.content = { ...source, entry: { ...source.entry, offset: 616 } };
    for (let i = 0; i < 7; i++) tree.root.children.push({
      ...child, id: String(i), children: [], content: { ...source, entry: { ...source.entry, offset: 624 + i * 8 } },
    });
    const fetch = vi.fn(async () => new Response(new Uint8Array(8), { status: 206 }));
    vi.stubGlobal('fetch', fetch);
    await resolveCopcColorShift(tree, { decode: async (_data, _header, count) => new Uint8Array(count * 36) });
    expect(fetch).toHaveBeenCalledTimes(9);
    expect(fetch).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ headers: { Range: 'bytes=616-623' } }));
    expect(tree.copcHeader?.colorShift).toBe(0);
    expect(tree.copcHeader?.colorShiftSettled).toBe(false);
  });

  it('honors explicit LAS color width and saturates out-of-range eight-bit channels', async () => {
    const bytes = singlePageFixture();
    const source = { kind: 'blob', blob: new Blob([bytes]) } as const;
    const laz = { decode: async (_data: Uint8Array, header: ReturnType<typeof parseCopcHeader>, count: number) => {
      const raw = new Uint8Array(header.recordLength * count);
      const view = new DataView(raw.buffer);
      view.setUint16(30, 1000, true);
      view.setUint16(32, 32, true);
      view.setUint16(34, 65_535, true);
      return raw;
    } };
    for (const [colorWidth, colorShift, color] of [
      ['8', 0, rgba8(255, 32, 255)], ['16', 8, rgba8(3, 0, 255)],
    ] as const) {
      const tree = await loadCopc(source, undefined, undefined, { colorWidth });
      const chunk = tree.root.content;
      if (chunk?.kind !== 'copc') throw new Error('Expected COPC content.');
      expect(chunk.header).toMatchObject({ colorShift, colorShiftSettled: true });
      expect((await decodeCopcChunk(chunk, copcBounds(chunk.header, chunk.entry), laz))[2]).toBe(color);
      expect(chunk.header.colorShift).toBe(colorShift);
    }
  });

  it('maps increasing LAS Z onto viewer Y and increasing LAS Y onto negative viewer Z', () => {
    const header = parseCopcHeader(fixture());
    const bounds = copcBounds(header, { depth: 0, x: 0, y: 0, z: 0 });
    const { linear, translation } = pointTransform(bounds, true);
    expect([...translation]).toEqual([984, 2984, -1984]);
    expect(linear[5]! * 65535 + translation[1]!).toBe(3016);
    expect(linear[7]! * 65535 + translation[2]!).toBe(-2016);
    expect(linear[8]).toBe(0);
  });
});

describe('packed ADD octree', () => {
  it('packs exactly 12 bytes and uses node bounds for f64 affine dequantization', () => {
    const point = new Uint32Array(3);
    const bounds = { min: [100_000_000, -1, 2] as const, max: [100_000_064, 1, 2] as const };
    const mutable = { min: [...bounds.min] as [number, number, number], max: [...bounds.max] as [number, number, number] };
    const [x, y, z] = quantizePoint([100_000_027, 0, 2], mutable);
    packPoint(point, 0, x, y, z, 13, 240, rgba8(10, 20, 30));
    expect(point.byteLength).toBe(12);
    expect(point[0]! & 65535).toBe(x);
    expect(point[0]! >>> 16).toBe(y);
    expect(point[1]! >>> 16).toBe(240 * 256 + 13);
    const transform = pointTransform(mutable);
    expect(transform.linear[0]! * x + transform.translation[0]!).toBeCloseTo(100_000_027, 3);
    expect(lasColorShift([1, 255, 120])).toBe(0);
    expect(lasColorShift([1, 256, 120])).toBe(8);
  });

  it('keeps the 100-million-point tree deterministic and subdivides each octant', () => {
    expect(POINTS_PER_PAGE).toBe(8_192);
    expect(POINT_PAGE_BYTES).toBe(98_304);
    const { root, count } = createSyntheticPointOctree();
    let sum = 0, maxDepth = 0;
    const countNodes = (node: PointNode) => {
      const chunk = node.content!;
      if (chunk.kind !== 'synthetic') throw new Error('Expected a synthetic node.');
      sum += chunk.count;
      if (chunk.count / (Math.ceil(chunk.count / POINTS_PER_PAGE) * POINTS_PER_PAGE) < 0.5) {
        throw new Error('Node is below the 50% fill threshold: ' + node.id);
      }
      maxDepth = Math.max(maxDepth, node.lodLevel);
      for (const child of node.children) {
        for (const i of [0, 1, 2] as const) {
          expect(child.bounds.max[i] - child.bounds.min[i]).toBe((node.bounds.max[i] - node.bounds.min[i]) / 2);
        }
        countNodes(child);
      }
    };
    countNodes(root);
    expect(sum).toBe(count);
    expect(count).toBe(100_000_000);
    expect(maxDepth).toBe(7);
    const chunk = root.content!;
    if (chunk.kind !== 'synthetic') throw new Error('Expected root data.');
    const first = generatePointChunk(chunk, root.bounds);
    expect(first.length).toBe(chunk.count * 3);
    expect(first).toEqual(generatePointChunk(chunk, root.bounds));
  });

  it('uses canvas height and sphere surface distance for both LOD thresholds', () => {
    const sphere = { center: [0, 0, 0] as [number, number, number], radius: 5 };
    expect(screenSpaceError(1, sphere, [0, 0, 15], 0.1, 1000, Math.PI / 2)).toBeCloseTo(50);
    expect(screenSpaceError(4, sphere, [0, 0, 15], 0.1, 500, Math.PI / 2)).toBeCloseTo(100);
    expect(screenSpaceError(1, sphere, [0, 0, 0], 0.1, 100, Math.PI / 2)).toBeCloseTo(500);
  });
});
