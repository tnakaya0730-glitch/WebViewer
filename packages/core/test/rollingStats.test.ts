import { describe, expect, it } from 'vitest';
import { RollingStats } from '../src/metrics/rollingStats';

describe('RollingStats', () => {
  it('reports empty values before samples arrive', () => {
    expect(new RollingStats().snapshot()).toEqual({
      count: 0, p50: 0, p95: 0, p99: 0, mean: 0, over33msCount: 0, recentMs: [],
    });
  });

  it('uses nearest-rank percentiles and counts values strictly above 33 ms', () => {
    const stats = new RollingStats();
    for (let i = 100; i >= 1; i--) stats.add(i);
    stats.add(NaN);
    stats.add(-1);
    expect(stats.snapshot()).toMatchObject({ count: 100, p50: 50, p95: 95, p99: 99, mean: 50.5, over33msCount: 67 });

    const boundary = new RollingStats();
    boundary.add(33);
    boundary.add(33.01);
    expect(boundary.snapshot()).toMatchObject({ count: 2, p50: 33, p95: 33.01, p99: 33.01, over33msCount: 1 });
  });

  it('retains 300 samples and returns the last 120 in chronological order', () => {
    const stats = new RollingStats();
    for (let ms = 1; ms <= 450; ms++) stats.add(ms);
    expect(stats.snapshot()).toEqual({
      count: 300, p50: 300, p95: 435, p99: 447, mean: 300.5, over33msCount: 300,
      recentMs: Array.from({ length: 120 }, (_, i) => 331 + i),
    });
  });
});
