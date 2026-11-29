import { describe, expect, it } from 'vitest';
import { initialSettings, mergeSettings } from '../src/api/settings';
import type { ViewerSettings } from '../src/api/types';

describe('viewer settings validation', () => {
  it('ignores unrecognized scene, preset, scale and jitter offset values', () => {
    const settings = initialSettings({ scene: 'jitter', jitterOffsetMeters: 100_000, interactingScale: 0.67 });
    const invalid = { scene: 'bad', preset: '__proto__', interactingScale: 0.6, jitterOffsetMeters: 1_000_000 };
    expect(mergeSettings(settings, invalid as unknown as Partial<ViewerSettings>)).toEqual(settings);
    expect(initialSettings({}).jitterOffsetMeters).toBe(10_000_000);
  });

  it('rejects non-finite values and values with the wrong runtime type', () => {
    const settings = initialSettings({});
    const invalid = {
      pointCount: NaN, boxCount: Infinity, settledScale: -Infinity,
      pointSizePx: '8', continuous: 1, useRtc: 'false', dynamicScaleEnabled: null,
    };
    expect(mergeSettings(settings, invalid as unknown as Partial<ViewerSettings>)).toEqual(settings);
  });

  it('clamps numeric ranges and rounds only counts', () => {
    const settings = initialSettings({ boxCount: 1, pointCount: 8_000_000, pointSizePx: 10 });
    expect(settings).toMatchObject({ boxCount: 10_000, pointCount: 5_000_000, pointSizePx: 8 });
    expect(mergeSettings(settings, { boxCount: 80_000, pointCount: 100_001.6, pointSizePx: 0 }))
      .toMatchObject({ boxCount: 50_000, pointCount: 100_002, pointSizePx: 1 });
    expect(mergeSettings(settings, { boxCount: 10_000.4, pointCount: 1, pointSizePx: 3.5 }))
      .toMatchObject({ boxCount: 10_000, pointCount: 100_000, pointSizePx: 3.5 });
  });

  it('accepts valid patches and preserves an explicit scale across preset changes', () => {
    const settings = initialSettings({ preset: 'performance', continuous: true, useRtc: false, jitterOffsetMeters: 100_000 });
    expect(settings).toMatchObject({ interactingScale: 0.5, continuous: true, useRtc: false, jitterOffsetMeters: 100_000 });
    expect(mergeSettings(settings, { preset: 'quality', interactingScale: 0.67, continuous: false, useRtc: true }))
      .toMatchObject({ interactingScale: 0.67, continuous: false, useRtc: true });
  });
});


describe('splat settings', () => {
  it('validates both scenes and defaults, clamps and rounds the synthetic count', () => {
    const defaults = initialSettings({});
    expect(defaults).toMatchObject({
      splatCount: 1_000_000, splatSortBackend: 'gpu', splatSortKeyBits: 16, splatShDegree: 0, splatSortThrottleHz: 0,
    });
    const changed = mergeSettings(defaults, {
      scene: 'splats_occluded', splatCount: 9_999_000, splatSortBackend: 'cpu',
      splatSortKeyBits: 32, splatShDegree: 3, splatSortThrottleHz: 30,
    });
    expect(changed).toMatchObject({
      scene: 'splats_occluded', splatCount: 2_500_000, splatSortBackend: 'cpu',
      splatSortKeyBits: 32, splatShDegree: 3, splatSortThrottleHz: 30,
    });
    expect(mergeSettings(changed, { scene: 'splats', splatCount: 12 }).splatCount).toBe(100_000);
    expect(mergeSettings(changed, { splatCount: 100_000.7 }).splatCount).toBe(100_001);
    expect(mergeSettings(changed, {
      scene: 'other', splatCount: NaN, splatSortBackend: 'worker', splatSortKeyBits: 8, splatShDegree: 2,
      splatSortThrottleHz: 60,
    } as unknown as Parameters<typeof mergeSettings>[1])).toEqual(changed);
  });
});
