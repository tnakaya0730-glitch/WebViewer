import type { SnapshotPatch } from '../api/reducer';
import type { AssetLoadEvent, CameraStateSnapshot, CameraAnimationEndEvent, CommandResultEvent, OverlayProjectionPacket, PickResult, BenchmarkResult, CapabilityReport, FrameTelemetry, ViewerCommand } from '../api/types';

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
  pickResult(value: PickResult): void;
  cameraChange(value: CameraStateSnapshot): void;
  snapshotPatch(value: SnapshotPatch): void;
  overlayProjections(value: OverlayProjectionPacket): void;
  commandResult(value: CommandResultEvent): void;
  cameraAnimationEnd(value: CameraAnimationEndEvent): void;
  fatal(reason: string): void;
}
