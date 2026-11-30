import { decodeGlb, prepareMeshopt } from '../mesh/glbLoader';
import type { DecodedMesh } from '../mesh/meshGeometry';
import { generateCityChunk } from '../mesh/syntheticCityHlod';
import { loadTileset, parseTileset, type MeshChunk, type MeshNode } from '../mesh/tilesetLoader';
import { copcBounds, decodeCopcChunk, loadCopc, resolveCopcColorShift,
  type CopcChunk, type CopcSource, type LazChunkDecoder } from '../pointcloud/copcLoader';
import type { PointOctree, SyntheticPointChunk } from '../pointcloud/pointOctree';
import { generatePointChunk } from '../pointcloud/syntheticPointOctree';
import { boundedResponse, fetchAsset, readAssetJson, SceneAssetError } from '../scene/assetError';
import { sniffAssetJson } from '../scene/assetFormat';
import type { Bounds, ExternalTilesetContext, Vec3 } from '../scene/streamingGeometry';
import { closeMeshBitmaps, includePoint, prepareMeshBitmaps } from '../mesh/meshGeometry';
import type { AssetFormat, DecoderCapabilities, DecoderCapabilityEntry } from '../api/types';
import { loadSplatFile, MAX_FILE_BYTES } from '../splat/loaders';
import { loadSog, type SogSource } from '../splat/sogLoader';
import { loadSogLevel, parseStreamedSog, type StreamedSog } from '../splat/streamedSog';
import type { SplatDataset } from '../splat/syntheticSplats';
import { createLazDecoder } from './lazDecoder';
import { createDracoDecoder } from './dracoDecoder';
import { decoderCapabilities } from './wasm';

export type DecodeRequest =
  | { type: 'point'; chunk: SyntheticPointChunk; bounds: Bounds }
  | { type: 'mesh'; chunk: MeshChunk; bounds: Bounds }
  | { type: 'copc'; source: CopcSource; custom?: boolean }
  | { type: 'copc-chunk'; chunk: CopcChunk; colorShift?: 0 | 8 }
  | { type: 'tileset'; url: string }
  | { type: 'tileset-external'; context: ExternalTilesetContext }
  | { type: 'manifest'; source: { url: string } | { blob: Blob }; name: string; camera: Vec3; focalPixels: number }
  | { type: 'splat'; name: string; format: Extract<AssetFormat, 'ply' | 'spz' | 'sog'>; source: SogSource }
  | { type: 'streamed-splat'; handle: number; camera: Vec3; focalPixels: number; current: number };

type DecodedManifest =
  | { format: '3dtiles'; dataset: MeshNode }
  | { format: 'sog'; dataset: SplatDataset }
  | { format: 'streamed-sog'; dataset: SplatDataset; handle: number; level: number };

interface DecodeResults {
  point: Uint32Array<ArrayBuffer>;
  mesh: DecodedMesh;
  copc: PointOctree;
  'copc-chunk': Uint32Array<ArrayBuffer>;
  tileset: MeshNode;
  'tileset-external': MeshNode;
  manifest: DecodedManifest;
  splat: SplatDataset;
  'streamed-splat': { level: number; dataset?: SplatDataset };
}
export type DecodeResult = DecodeResults[keyof DecodeResults];
type DecoderUpdate = { decoder: keyof DecoderCapabilities; entry: DecoderCapabilityEntry };
type Reply = { id: number; result: DecodeResult } | { id: number; code: SceneAssetError['code']; message: string } | DecoderUpdate;
export type DecodeMessage = { id: number; request: DecodeRequest } | { id: number; abort: true } | { releaseManifest: number };

const usesBulkLane = (type: DecodeRequest['type']) => type === 'manifest' || type === 'splat' || type === 'streamed-splat';
const jsonLimit = 64 * 1024 * 1024;

class DecodeRuntime {
  readonly laz: LazChunkDecoder & { ready?(): Promise<unknown> };
  readonly draco: ReturnType<typeof createDracoDecoder>;
  readonly meshopt: ReturnType<typeof prepareMeshopt>;
  private sogStatus: DecoderCapabilityEntry['status'] = 'available';
  private nextHandle = 0;
  readonly streamedSogs = new Map<number, { index: StreamedSog; name: string }>();

  constructor(private readonly report: (update: DecoderUpdate) => void, custom?: LazChunkDecoder) {
    this.laz = custom ?? createLazDecoder(undefined, undefined, (entry) => report({ decoder: 'laz', entry }));
    this.draco = createDracoDecoder(undefined, undefined, (entry) => report({ decoder: 'draco', entry }));
    this.meshopt = prepareMeshopt((entry) => report({ decoder: 'meshopt', entry }));
  }

  retainStreamedSog(index: StreamedSog, name: string): number {
    const handle = ++this.nextHandle;
    this.streamedSogs.set(handle, { index, name });
    return handle;
  }

  async sog<T>(task: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      const data = await task();
      if (this.sogStatus === 'available') {
        this.sogStatus = 'ready';
        this.report({ decoder: 'sog', entry: { status: 'ready', initMs: performance.now() - start } });
      }
      return data;
    } catch (error) {
      if (error instanceof SceneAssetError && error.code === 'decoder_unavailable') {
        this.sogStatus = 'error';
        this.report({ decoder: 'sog', entry: { status: 'error', initMs: performance.now() - start, error: error.message } });
      }
      throw error;
    }
  }
}

async function decodeManifest({ source, name, camera, focalPixels }: Extract<DecodeRequest, { type: 'manifest' }>,
  signal: AbortSignal, runtime: DecodeRuntime): Promise<DecodedManifest> {
  const response = 'url' in source ? await fetchAsset(source.url, signal) : undefined;
  const file = 'blob' in source ? source.blob : await boundedResponse(response!, jsonLimit, signal);
  const raw = await readAssetJson(file, jsonLimit);
  signal.throwIfAborted();
  const format = sniffAssetJson(raw);
  if ('blob' in source) {
    const kind = format === '3dtiles' ? '3D Tiles manifests' : 'Unbundled SOG manifests';
    throw new SceneAssetError('unsupported_format', kind + ' require a URL to resolve relative files.');
  }
  const base = response?.url || source.url;
  if (format === '3dtiles') return { format, dataset: parseTileset(raw, base) };
  if (format === 'sog') return { format, dataset: await runtime.sog(() => loadSog({ url: base, meta: raw }, name, signal)) };
  const index = parseStreamedSog(raw, base);
  const { level, dataset } = await runtime.sog(() => loadSogLevel(index, camera, focalPixels, undefined, name, signal));
  signal.throwIfAborted();
  return { format, level, dataset: dataset!, handle: runtime.retainStreamedSog(index, name) };
}

async function execute(request: DecodeRequest, signal: AbortSignal, runtime: DecodeRuntime): Promise<DecodeResult> {
  signal.throwIfAborted();
  switch (request.type) {
    case 'point': return generatePointChunk(request.chunk, request.bounds);
    case 'copc': {
      const tree = await loadCopc(request.source, signal);
      if (!request.custom) {
        await runtime.laz.ready?.();
        signal.throwIfAborted();
        await resolveCopcColorShift(tree, runtime.laz, signal);
      }
      return tree;
    }
    case 'copc-chunk': {
      const { chunk, colorShift } = request;
      chunk.header.colorShift = colorShift;
      return decodeCopcChunk(chunk, copcBounds(chunk.header, chunk.entry), runtime.laz, signal);
    }
    case 'tileset': return loadTileset(request.url, signal);
    case 'tileset-external': return loadTileset(request.context.externalUri, signal, request.context);
    case 'manifest': return decodeManifest(request, signal, runtime);
    case 'splat': {
      const { source, format, name } = request;
      if (format === 'sog') return runtime.sog(() => loadSog(source, name, signal));
      const file = 'blob' in source ? source.blob : await boundedResponse(await fetchAsset(source.url, signal), MAX_FILE_BYTES, signal);
      return loadSplatFile(name, file, format);
    }
    case 'streamed-splat': {
      const layer = runtime.streamedSogs.get(request.handle);
      if (!layer) throw new SceneAssetError('bad_header', 'Streamed SOG manifest has been released.');
      return runtime.sog(() => loadSogLevel(layer.index, request.camera, request.focalPixels, request.current, layer.name, signal));
    }
    case 'mesh': {
      const { chunk, bounds } = request;
      switch (chunk.kind) {
        case 'decoded': return chunk.mesh;
        case 'synthetic': return generateCityChunk(chunk, bounds);
        case 'file': {
          if (chunk.file.size > 128 * 1024 * 1024) throw new SceneAssetError('too_large', 'GLB exceeds 128 MiB.');
          const bytes = new Uint8Array(await chunk.file.arrayBuffer());
          signal.throwIfAborted();
          return decodeGlb(bytes, { url: chunk.url, signal, draco: runtime.draco, meshopt: runtime.meshopt });
        }
        case 'tile': {
          let combined: DecodedMesh | undefined;
          for (const url of chunk.urls) {
            const response = await fetchAsset(url, signal);
            const buffer = await (await boundedResponse(response, 128 * 1024 * 1024, signal)).arrayBuffer();
            const mesh = await decodeGlb(new Uint8Array(buffer),
              { tile: chunk, url: response.url || url, signal, draco: runtime.draco, meshopt: runtime.meshopt });
            if (!combined) {
              combined = mesh;
            } else {
              combined.primitives.push(...mesh.primitives);
              includePoint(combined.bounds, mesh.bounds.min);
              includePoint(combined.bounds, mesh.bounds.max);
              combined.parts += mesh.parts;
              if (mesh.warning) combined.warning = mesh.warning;
            }
          }
          if (combined) {
            await prepareMeshBitmaps(combined, signal);
            return combined;
          }
          throw new SceneAssetError('bad_header', 'Tile has no mesh content.');
        }
      }
    }
  }
}

export function processDecodePort(port: MessagePort): void {
  const pending = new Map<number, AbortController>();
  const runtime = new DecodeRuntime((update) => port.postMessage(update));
  port.onmessage = ({ data }: MessageEvent<DecodeMessage>) => {
    if ('releaseManifest' in data) {
      runtime.streamedSogs.delete(data.releaseManifest);
      return;
    }
    if ('abort' in data) {
      pending.get(data.id)?.abort();
      return;
    }
    const controller = new AbortController();
    pending.set(data.id, controller);
    const send = (reply: Reply, transfer: Transferable[] = []) => port.postMessage(reply, transfer);
    void execute(data.request, controller.signal, runtime).then((result) => {
      if (controller.signal.aborted) {
        discardResult(result, (handle) => runtime.streamedSogs.delete(handle));
        send({ id: data.id, code: 'network', message: 'Decode cancelled.' });
        return;
      }
      try { send({ id: data.id, result }, transfers(result)); }
      catch (error) { discardResult(result, (handle) => runtime.streamedSogs.delete(handle)); throw error; }
    }).catch((error: unknown) => {
      send({ id: data.id, code: error instanceof SceneAssetError ? error.code : 'bad_header',
        message: error instanceof Error ? error.message : String(error) });
    }).finally(() => pending.delete(data.id));
  };
}

function discardResult(result: DecodeResult, releaseManifest: (handle: number) => void): void {
  if ('primitives' in result) closeMeshBitmaps(result);
  else if ('handle' in result) releaseManifest(result.handle);
}

function transfers(result: DecodeResult): Transferable[] {
  const list = new Set<Transferable>();
  if (result instanceof Uint32Array) list.add(result.buffer);
  else if ('primitives' in result) {
    for (const p of result.primitives) {
      for (const data of [p.positions, p.normals, p.colors, p.features, p.indices, p.uvs, p.material?.image?.bytes]) {
        if (data) list.add(data.buffer);
      }
      const bitmap = p.material?.image?.bitmap;
      if (bitmap) list.add(bitmap);
    }
  } else if ('root' in result) {
    const root = result.root.content;
    if (root?.kind === 'copc' && root.sample) list.add(root.sample.buffer);
  } else {
    const dataset = 'pageChunks' in result ? result :
      'format' in result ? result.format === '3dtiles' ? undefined : result.dataset :
        'level' in result ? result.dataset : undefined;
    if (dataset) for (const data of [dataset.a, dataset.b, dataset.c]) if (data) list.add(data.buffer);
  }
  return [...list];
}

interface Job {
  request: DecodeRequest;
  signal: AbortSignal;
  resolve(value: DecodeResult): void;
  reject(error: unknown): void;
  cleanup(): void;
}
interface Lane { port: MessagePort; bulk: boolean; current?: number }

export class DecodePool {
  private readonly lanes: Lane[];
  private readonly jobs = new Map<number, Job>();
  private readonly queue: number[] = [];
  private nextId = 0;
  private disposed = false;
  readonly capabilities = decoderCapabilities();
  private readonly runtime: DecodeRuntime;

  constructor(ports: MessagePort[], changed?: () => void, custom?: LazChunkDecoder) {
    const update = ({ decoder, entry }: DecoderUpdate) => {
      const previous = this.capabilities[decoder];
      if (previous.status === entry.status || previous.status === 'ready') return;
      this.capabilities[decoder] = entry;
      changed?.();
    };
    this.runtime = new DecodeRuntime(update, custom);
    if (custom) this.capabilities.laz = { status: 'ready' };
    this.lanes = ports.map((port, i) => {
      const lane: Lane = { port, bulk: i >= 2 };
      port.onmessage = ({ data }: MessageEvent<Reply>) => {
        if ('decoder' in data) { update(data); return; }
        if (lane.current !== data.id) {
          if ('result' in data) discardResult(data.result, (handle) => this.releaseManifest(handle));
          return;
        }
        lane.current = undefined;
        const job = this.jobs.get(data.id);
        if (job) {
          this.jobs.delete(data.id);
          job.cleanup();
          if ('result' in data) job.resolve(data.result);
          else job.reject(new SceneAssetError(data.code, data.message));
        } else if ('result' in data) discardResult(data.result, (handle) => this.releaseManifest(handle));
        this.pump();
      };
      return lane;
    });
  }

  decode<T extends DecodeRequest>(request: T, signal: AbortSignal): Promise<DecodeResults[T['type']]> {
    if (this.disposed || signal.aborted) return Promise.reject(signal.reason ?? new Error('Decode pool is disposed.'));
    const bulk = usesBulkLane(request.type);
    if (!this.lanes.some((lane) => lane.bulk === bulk)) return execute(request, signal, this.runtime) as Promise<DecodeResults[T['type']]>;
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

  releaseManifest(handle: number): void {
    if (this.disposed) return;
    this.runtime.streamedSogs.delete(handle);
    for (const lane of this.lanes) {
      if (lane.bulk) lane.port.postMessage({ releaseManifest: handle } satisfies DecodeMessage);
    }
  }

  private pump(): void {
    for (const lane of this.lanes) {
      if (lane.current !== undefined) continue;
      for (let i = 0; i < this.queue.length;) {
        const id = this.queue[i]!, job = this.jobs.get(id);
        if (job && usesBulkLane(job.request.type) !== lane.bulk) { i++; continue; }
        this.queue.splice(i, 1);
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
    for (const { port, current } of this.lanes) {
      if (current !== undefined) port.postMessage({ id: current, abort: true } satisfies DecodeMessage);
      port.close();
    }
    for (const job of this.jobs.values()) {
      job.cleanup();
      job.reject(new Error('Decode pool is disposed.'));
    }
    this.jobs.clear();
    this.runtime.streamedSogs.clear();
    this.queue.length = 0;
  }
}
