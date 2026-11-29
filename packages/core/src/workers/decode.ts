import { loadGlb } from '../mesh/glbLoader';
import type { DecodedMesh } from '../mesh/meshGeometry';
import { generateCityChunk } from '../mesh/syntheticCityHlod';
import { loadTileset, type MeshChunk, type MeshNode } from '../mesh/tilesetLoader';
import { loadCopc } from '../pointcloud/copcLoader';
import type { PointOctree, SyntheticPointChunk } from '../pointcloud/pointOctree';
import { generatePointChunk } from '../pointcloud/syntheticPointOctree';
import { fetchAsset, SceneAssetError } from '../scene/assetError';
import type { Bounds } from '../scene/streamingGeometry';
import { includePoint } from '../mesh/meshGeometry';

export type DecodeRequest =
  | { type: 'point'; chunk: SyntheticPointChunk; bounds: Bounds }
  | { type: 'mesh'; chunk: MeshChunk; bounds: Bounds }
  | { type: 'copc'; url: string }
  | { type: 'tileset'; url: string };

interface DecodeResults {
  point: Uint32Array<ArrayBuffer>;
  mesh: DecodedMesh;
  copc: PointOctree;
  tileset: MeshNode;
}
export type DecodeResult = DecodeResults[keyof DecodeResults];
type Reply = { id: number; result: DecodeResult } | { id: number; code: SceneAssetError['code']; message: string };
export type DecodeMessage = { id: number; request: DecodeRequest } | { id: number; abort: true };

async function execute(request: DecodeRequest, signal: AbortSignal): Promise<DecodeResult> {
  signal.throwIfAborted();
  switch (request.type) {
    case 'point': return generatePointChunk(request.chunk, request.bounds);
    case 'copc': return loadCopc(request.url, signal);
    case 'tileset': return loadTileset(request.url, signal);
    case 'mesh': {
      const { chunk, bounds } = request;
      switch (chunk.kind) {
        case 'decoded': return chunk.mesh;
        case 'synthetic': return generateCityChunk(chunk, bounds);
        case 'file': {
          if (chunk.file.size > 128 * 1024 * 1024) throw new SceneAssetError('too_large', 'GLB exceeds 128 MiB.');
          const bytes = new Uint8Array(await chunk.file.arrayBuffer());
          signal.throwIfAborted();
          return loadGlb(bytes);
        }
        case 'tile': {
          let combined: DecodedMesh | undefined;
          for (const url of chunk.urls) {
            const response = await fetchAsset(url, signal);
            if (Number(response.headers.get('Content-Length')) > 128 * 1024 * 1024) {
              void response.body?.cancel().catch(() => {});
              throw new SceneAssetError('too_large', 'Tile exceeds 128 MiB.');
            }
            let buffer: ArrayBuffer;
            try { buffer = await response.arrayBuffer(); } catch (error) {
              signal.throwIfAborted();
              throw new SceneAssetError('network', url + ': ' + String(error));
            }
            if (buffer.byteLength > 128 * 1024 * 1024) throw new SceneAssetError('too_large', 'Tile exceeds 128 MiB.');
            const mesh = loadGlb(new Uint8Array(buffer), chunk);
            if (!combined) {
              combined = mesh;
            } else {
              combined.primitives.push(...mesh.primitives);
              includePoint(combined.bounds, mesh.bounds.min);
              includePoint(combined.bounds, mesh.bounds.max);
              combined.parts += mesh.parts;
            }
          }
          return combined!;
        }
      }
    }
  }
}

export function processDecodePort(port: MessagePort): void {
  const pending = new Map<number, AbortController>();
  port.onmessage = ({ data }: MessageEvent<DecodeMessage>) => {
    if ('abort' in data) {
      pending.get(data.id)?.abort();
      return;
    }
    const controller = new AbortController();
    pending.set(data.id, controller);
    const send = (reply: Reply, transfer: Transferable[] = []) => port.postMessage(reply, transfer);
    void execute(data.request, controller.signal).then((result) => {
      if (controller.signal.aborted) {
        send({ id: data.id, code: 'network', message: 'Decode cancelled.' });
        return;
      }
      const transfer = result instanceof Uint32Array ? [result.buffer] : 'primitives' in result
        ? result.primitives.flatMap((p) => [p.positions.buffer, p.normals.buffer, p.colors.buffer, p.features.buffer, p.indices.buffer])
        : [];
      send({ id: data.id, result }, transfer);
    }).catch((error: unknown) => {
      send({ id: data.id, code: error instanceof SceneAssetError ? error.code : 'bad_header',
        message: error instanceof Error ? error.message : String(error) });
    }).finally(() => pending.delete(data.id));
  };
}

interface Job {
  request: DecodeRequest;
  signal: AbortSignal;
  resolve(value: DecodeResult): void;
  reject(error: unknown): void;
  cleanup(): void;
}
interface Lane { port: MessagePort; current?: number }

export class DecodePool {
  private readonly lanes: Lane[];
  private readonly jobs = new Map<number, Job>();
  private readonly queue: number[] = [];
  private nextId = 0;
  private disposed = false;

  constructor(ports: MessagePort[]) {
    this.lanes = ports.map((port) => {
      const lane: Lane = { port };
      port.onmessage = ({ data }: MessageEvent<Reply>) => {
        if (lane.current !== data.id) return;
        lane.current = undefined;
        const job = this.jobs.get(data.id);
        if (job) {
          this.jobs.delete(data.id);
          job.cleanup();
          if ('result' in data) job.resolve(data.result);
          else job.reject(new SceneAssetError(data.code, data.message));
        }
        this.pump();
      };
      return lane;
    });
  }

  decode<T extends DecodeRequest>(request: T, signal: AbortSignal): Promise<DecodeResults[T['type']]> {
    if (this.disposed || signal.aborted) return Promise.reject(signal.reason ?? new Error('Decode pool is disposed.'));
    if (!this.lanes.length) return execute(request, signal) as Promise<DecodeResults[T['type']]>;
    const promise = new Promise<DecodeResult>((resolve, reject) => {
      const id = ++this.nextId;
      const onAbort = () => {
        const lane = this.lanes.find((lane) => lane.current === id);
        lane?.port.postMessage({ id, abort: true } satisfies DecodeMessage);
        this.jobs.delete(id);
        reject(signal.reason);
      };
      const job = { request, signal, resolve, reject, cleanup: () => signal.removeEventListener('abort', onAbort) };
      signal.addEventListener('abort', onAbort, { once: true });
      this.jobs.set(id, job);
      this.queue.push(id);
      this.pump();
    });
    return promise as Promise<DecodeResults[T['type']]>;
  }

  private pump(): void {
    for (const lane of this.lanes) {
      if (lane.current !== undefined) continue;
      while (this.queue.length) {
        const id = this.queue.shift()!;
        const job = this.jobs.get(id);
        if (!job) continue;
        lane.current = id;
        try {
          lane.port.postMessage({ id, request: job.request } satisfies DecodeMessage);
          break;
        } catch (error) {
          lane.current = undefined;
          this.jobs.delete(id);
          job.cleanup();
          job.reject(error);
        }
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const { port } of this.lanes) port.close();
    for (const job of this.jobs.values()) {
      job.cleanup();
      job.reject(new Error('Decode pool is disposed.'));
    }
    this.jobs.clear();
    this.queue.length = 0;
  }
}
