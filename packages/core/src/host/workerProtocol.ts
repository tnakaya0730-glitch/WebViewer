import type { SnapshotPatch } from '../api/reducer';
import type { AssetLoadEvent, CameraStateSnapshot, CameraAnimationEndEvent, CommandResultEvent, OverlayProjectionPacket, PickResult, BenchmarkResult, CapabilityReport, FrameTelemetry, ViewerCommand, ViewerSettings } from '../api/types';
import type { DeviceOptions } from '../gpu/device';

export type HostToWorker =
  | { type: 'boot'; options: DeviceOptions; settings: ViewerSettings; sortPort: MessagePort | null; decodePorts: MessagePort[];
    assetBaseUrl: string; opfsSessionId?: string }
  | { type: 'attach'; canvas: OffscreenCanvas }
  | { type: 'command'; command: ViewerCommand }
  | { type: 'visibility'; visible: boolean }
  | { type: 'dispose' };

export type WorkerToHost =
  | { type: 'ready'; capabilities: CapabilityReport }
  | { type: 'attached' }
  | { type: 'capabilities'; capabilities: CapabilityReport }
  | { type: 'telemetry'; telemetry: FrameTelemetry }
  | { type: 'assetLoad'; event: AssetLoadEvent }
  | { type: 'benchmark'; result: BenchmarkResult }
  | { type: 'pickResult'; result: PickResult }
  | { type: 'cameraChange'; camera: CameraStateSnapshot }
  | { type: 'snapshotPatch'; patch: SnapshotPatch }
  | { type: 'overlayProjections'; packet: OverlayProjectionPacket }
  | { type: 'commandResult'; event: CommandResultEvent }
  | { type: 'cameraAnimationEnd'; event: CameraAnimationEndEvent }
  | { type: 'failed'; reason: string }
  | { type: 'disposed' };
