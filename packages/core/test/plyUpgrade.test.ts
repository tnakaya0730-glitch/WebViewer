import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAGE_ELEMENTS } from '../src/gpu/arenaAllocator';
import { fetchAsset } from '../src/scene/assetError';
import { setOpfsSessionId, sweepPlySessions } from '../src/splat/opfsPly';
import { startPlyOptimizerJob } from '../src/splat/plyOptimizerJob';
import { plyUpgradeQualityReady, preflightPlyUpgrade } from '../src/splat/plyUpgradePlan';

const mib = 1024 ** 2;
const limits = { maxStorageBufferBindingSize: 128 * mib, maxBufferSize: 256 * mib };
const active = 'test-session';
const prefix = 'opfs:///webviewer-ply-tmp/' + active + '/test-job/';
afterEach(() => { setOpfsSessionId(undefined); vi.unstubAllGlobals(); });

describe('temporary PLY storage', () => {
  it('resolves one snapshot in the active session through fetchAsset', async () => {
    const name = vi.fn(async () => ({ getFile: async () => new File(['{"version":1}'], 'lod-meta.json') }));
    const handle = { getDirectoryHandle: vi.fn(async () => handle), getFileHandle: name };
    const root = vi.fn(async () => handle);
    vi.stubGlobal('navigator', { storage: { getDirectory: root } });
    setOpfsSessionId(active);
    const response = await fetchAsset(prefix + 'out/lod-meta.json');
    expect(await response.json()).toEqual({ version: 1 });
    expect(root).toHaveBeenCalledOnce();
    expect(handle.getDirectoryHandle.mock.calls).toEqual([['webviewer-ply-tmp', { create: false }],
      [active, { create: false }], ['test-job', { create: false }], ['out']]);
    expect(name).toHaveBeenCalledWith('lod-meta.json');
  });

  it.each([
    'opfs://remote/webviewer-ply-tmp/test-session/test-job/lod-meta.json',
    'opfs:///webviewer-ply-tmp/stale-session/test-job/lod-meta.json',
    prefix + '../test-job/lod-meta.json',
    prefix + '%2e%2e/test-job/lod-meta.json',
    prefix + 'out%2flod-meta.json',
    prefix + 'out/lod-meta.json?test',
    prefix + 'out//lod-meta.json',
    prefix + 'out\\lod-meta.json',
  ])('rejects an invalid OPFS URL without looking up handles (%s)', async (url) => {
    const root = vi.fn();
    vi.stubGlobal('navigator', { storage: { getDirectory: root } });
    setOpfsSessionId(active);
    await expect(fetchAsset(url)).rejects.toMatchObject({ code: 'network' });
    expect(root).not.toHaveBeenCalled();
  });

  it('deletes stale sessions only while holding their own Web Locks', async () => {
    let held: string | undefined;
    const entries = [[active, 'directory'], ['other-live', 'directory'], ['stale', 'directory'], ['junk', 'file']];
    const dir = {
      async *values() { for (const [name, kind] of entries) yield { name, kind }; },
      removeEntry: vi.fn(async (name: string, opts: { recursive?: boolean }) => {
        expect(held).toBe('webviewer-ply-session-' + name);
        expect(opts.recursive).toBe(true);
      }),
    };
    const request = vi.fn(async (name: string, opts: { ifAvailable: boolean }, fn: (lock: object | null) => Promise<void>) => {
      expect(opts.ifAvailable).toBe(true);
      if (name.endsWith('other-live')) return fn(null);
      held = name;
      try { await fn({}); } finally { held = undefined; }
    });
    await sweepPlySessions(dir as unknown as FileSystemDirectoryHandle, active, { request } as unknown as LockManager);
    expect(request).toHaveBeenCalledTimes(2);
    expect(dir.removeEntry).toHaveBeenCalledExactlyOnceWith('stale', { recursive: true });
  });
});

describe('PLY upgrade planning', () => {
  it('gates optimization at the whole streaming static share, including an active smaller arena', () => {
    expect(preflightPlyUpgrade(512, limits, 12 * PAGE_ELEMENTS, 2)).toHaveProperty('bytes');
    expect(preflightPlyUpgrade(512, limits, 12 * PAGE_ELEMENTS + 1, 2)).toHaveProperty('reason');
    expect(preflightPlyUpgrade(2048, limits, 12 * PAGE_ELEMENTS + 1, 2)).toHaveProperty('bytes');
    expect(preflightPlyUpgrade(2048, limits, 4 * PAGE_ELEMENTS, 2, 5)).toHaveProperty('reason');
  });

  it('waits beyond a coarse root while it can refine and accepts the feasible target or exhausted detail', () => {
    const preview = 16 * PAGE_ELEMENTS;
    const quality = { residentSplats: 65_536, plannedResidentSplats: 800_000, remainingDetail: true };
    expect(plyUpgradeQualityReady(preview, quality)).toBe(false);
    expect(plyUpgradeQualityReady(preview, { ...quality, residentSplats: 799_999 })).toBe(false);
    expect(plyUpgradeQualityReady(preview, { ...quality, residentSplats: 800_000 })).toBe(true);
    expect(plyUpgradeQualityReady(preview, { ...quality, remainingDetail: false })).toBe(true);
    expect(plyUpgradeQualityReady(32_768, quality)).toBe(true);
  });
});

it('rejects an active optimizer job aborted with reason 0 and removes its output', async () => {
  const controller = new AbortController();
  const postMessage = vi.fn(() => controller.abort(0));
  const terminate = vi.fn();
  const removeEntry = vi.fn(async () => {});
  const directory = { getDirectoryHandle: async () => directory, removeEntry };
  vi.stubGlobal('Worker', class {
    postMessage = postMessage;
    terminate = terminate;
  });
  vi.stubGlobal('crossOriginIsolated', false);
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => directory,
    estimate: async () => ({ quota: 1024, usage: 0 }) } });
  vi.stubGlobal('fetch', async () => new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)));
  const file = new File(['ply'], 'test.ply');

  await expect(startPlyOptimizerJob({
    sessionId: active, jobId: 'abort-zero', file, inputBytes: file.size, signal: controller.signal,
  })).rejects.toBe(0);
  expect(postMessage).toHaveBeenCalledOnce();
  expect(terminate).toHaveBeenCalledOnce();
  expect(removeEntry).toHaveBeenCalledExactlyOnceWith('abort-zero', { recursive: true });
});
