import { errorMessage } from '../gpu/device';
import { RenderEngine } from './renderEngine';
import type { HostToWorker, WorkerToHost } from './workerProtocol';

interface WorkerEndpoint {
  postMessage(message: WorkerToHost, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<HostToWorker>) => void): void;
  close(): void;
}

const endpoint = globalThis as unknown as WorkerEndpoint;
let engine: RenderEngine | null = null;

async function receive(message: HostToWorker): Promise<void> {
  switch (message.type) {
    case 'boot':
      engine = new RenderEngine(message.options, message.settings, {
        assetLoad: (event) => endpoint.postMessage({ type: 'assetLoad', event }),
        telemetry: (telemetry) => endpoint.postMessage({ type: 'telemetry', telemetry }),
        benchmark: (result) => endpoint.postMessage({ type: 'benchmark', result }),
        pickResult: (result) => endpoint.postMessage({ type: 'pickResult', result }),
        cameraChange: (camera) => endpoint.postMessage({ type: 'cameraChange', camera }),
        snapshotPatch: (patch) => endpoint.postMessage({ type: 'snapshotPatch', patch }),
        overlayProjections: (packet) => endpoint.postMessage({ type: 'overlayProjections', packet },
          [packet.ids.buffer as ArrayBuffer, packet.uvFlags.buffer as ArrayBuffer]),
        commandResult: (event) => endpoint.postMessage({ type: 'commandResult', event }),
        cameraAnimationEnd: (event) => endpoint.postMessage({ type: 'cameraAnimationEnd', event }),
        capabilities: (capabilities) => endpoint.postMessage({ type: 'capabilities', capabilities }),
      }, message.sortPort, message.decodePorts, message.assetBaseUrl, undefined, message.opfsSessionId);
      await engine.initialize(new OffscreenCanvas(1, 1));
      endpoint.postMessage({ type: 'ready', capabilities: engine.capabilities });
      break;
    case 'attach':
      if (!engine?.capabilities.supported) throw new Error('Worker WebGPU renderer is unavailable.');
      engine.attach(message.canvas);
      endpoint.postMessage({ type: 'attached' });
      engine.publishInitialLayers();
      break;
    case 'command':
      try {
        engine?.dispatch(message.command);
      } catch (error) {
        engine?.reportCommandError(error);
      }
      break;
    case 'visibility':
      engine?.setRenderVisible(message.visible);
      break;
    case 'dispose':
      try {
        engine?.dispose();
      } finally {
        endpoint.postMessage({ type: 'disposed' });
        endpoint.close();
      }
      break;
  }
}

endpoint.addEventListener('message', ({ data }) => {
  void receive(data).catch((error) => {
    if (data.type === 'boot' || data.type === 'attach') {
      endpoint.postMessage({ type: 'failed', reason: errorMessage(error) });
    }
  });
});
