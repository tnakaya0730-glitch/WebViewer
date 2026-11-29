import type { BenchmarkResult, CapabilityReport, FrameTelemetry, ViewerCommand } from '../api/types';

export interface RenderHost {
  readonly capabilities: CapabilityReport;
  dispatch(command: ViewerCommand): void;
  dispose(): void;
}

export interface HostEvents {
  telemetry(value: FrameTelemetry): void;
  benchmark(value: BenchmarkResult): void;
  capabilities(value: CapabilityReport): void;
  fatal(reason: string): void;
}
