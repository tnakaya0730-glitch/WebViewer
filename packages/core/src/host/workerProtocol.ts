import type { AssetLoadEvent, BenchmarkResult, CapabilityReport, FrameTelemetry, ViewerCommand, ViewerSettings } from '../api/types';
import type { DeviceOptions } from '../gpu/device';

export type HostToWorker =
  | { type: 'boot'; options: DeviceOptions; settings: ViewerSettings; sortPort: MessagePort | null; decodePorts: MessagePort[]; assetBaseUrl: string }
  | { type: 'attach'; canvas: OffscreenCanvas }
  | { type: 'command'; command: ViewerCommand }
  | { type: 'dispose' };

export type WorkerToHost =
  | { type: 'ready'; capabilities: CapabilityReport }
  | { type: 'attached' }
  | { type: 'capabilities'; capabilities: CapabilityReport }
  | { type: 'telemetry'; telemetry: FrameTelemetry }
  | { type: 'assetLoad'; event: AssetLoadEvent }
  | { type: 'benchmark'; result: BenchmarkResult }
  | { type: 'failed'; reason: string }
  | { type: 'disposed' };
