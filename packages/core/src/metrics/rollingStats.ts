export interface SampleStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  mean: number;
  over33msCount: number;
}

export function summarizeSamples(samples: readonly number[]): SampleStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1] ?? 0;
  let sum = 0;
  let over33msCount = 0;
  for (const value of samples) {
    sum += value;
    if (value > 33) over33msCount++;
  }
  return {
    count: samples.length,
    p50: percentile(0.50),
    p95: percentile(0.95),
    p99: percentile(0.99),
    mean: samples.length === 0 ? 0 : sum / samples.length,
    over33msCount,
  };
}

export class RollingStats {
  private readonly values: number[] = [];
  private next = 0;

  constructor(private readonly capacity = 300) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('Capacity must be a positive integer.');
  }

  add(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.values[this.next] = ms;
    this.next = (this.next + 1) % this.capacity;
  }

  snapshot(): SampleStats & { recentMs: number[] } {
    const ordered = this.values.length === this.capacity
      ? this.values.slice(this.next).concat(this.values.slice(0, this.next))
      : this.values;
    return { ...summarizeSamples(this.values), recentMs: ordered.slice(-120) };
  }
}
