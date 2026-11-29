import type { AssetLoadEvent, BenchmarkResult, CapabilityReport, FrameTelemetry, ViewerCommand } from '../api/types';

export interface RenderHost {
  readonly capabilities: CapabilityReport;
  dispatch(command: ViewerCommand): void;
  dispose(): void;
}

export interface HostEvents {
  assetLoad(value: AssetLoadEvent): void;
  telemetry(value: FrameTelemetry): void;
  benchmark(value: BenchmarkResult): void;
  capabilities(value: CapabilityReport): void;
  fatal(reason: string): void;
}
