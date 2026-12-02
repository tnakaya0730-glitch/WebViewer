import { decodeGlb, prepareMeshopt } from '../mesh/glbLoader';
import type { DecodedMesh } from '../mesh/meshGeometry';
import { generateCityChunk } from '../mesh/syntheticCityHlod';
import { loadTileset, parseTileset, type MeshChunk, type MeshNode } from '../mesh/tilesetLoader';
import { copcBounds, decodeCopcChunkResult, loadCopc, readCopcPage, rememberCopcRoot, resolveCopcColorShift,
  type CopcChunk, type CopcDecodedChunk, type CopcEntry, type CopcLoadOptions, type CopcPage, type CopcSource,
  type LazChunkDecoder } from '../pointcloud/copcLoader';
import type { PointOctree, SyntheticPointChunk } from '../pointcloud/pointOctree';
import { generatePointChunk } from '../pointcloud/syntheticPointOctree';
import { boundedResponse, fetchAsset, readAssetJson, SceneAssetError } from '../scene/assetError';
import { sniffAssetJson } from '../scene/assetFormat';
import type { Bounds, ExternalTilesetContext, Vec3 } from '../scene/streamingGeometry';
import { closeMeshBitmaps, includePoint, prepareMeshBitmaps } from '../mesh/meshGeometry';
import type { AssetFormat, CompressedTextureFormat, DecoderCapabilities, DecoderCapabilityEntry } from '../api/types';
import { loadSplatFile, MAX_FILE_BYTES } from '../splat/loaders';
import { loadSog, type SogSource } from '../splat/sogLoader';
import type { SogRange } from '../splat/streamedSog';
import { SogFileCache, type SogSlice } from '../splat/sogFileCache';
import type { SplatDataset } from '../splat/syntheticSplats';
import { createLazDecoder } from './lazDecoder';
import { createDracoDecoder } from './dracoDecoder';
import { decoderCapabilities } from './wasm';
import { createKtx2Decoder } from './ktx2Decoder';

export type DecodeRequest =
  | { type: 'point'; chunk: SyntheticPointChunk; bounds: Bounds }
  | { type: 'mesh'; chunk: MeshChunk; bounds: Bounds }
  | { type: 'copc'; source: CopcSource; custom?: boolean; options?: CopcLoadOptions }
  | { type: 'copc-hierarchy-page'; page: CopcPage }
  | { type: 'copc-chunk'; chunk: CopcChunk }
  | { type: 'tileset'; url: string }
  | { type: 'tileset-external'; context: ExternalTilesetContext }
  | { type: 'manifest'; source: { url: string } | { blob: Blob }; name: string }
  | { type: 'splat'; name: string; format: Extract<AssetFormat, 'ply' | 'spz' | 'sog'>; source: SogSource }
  | { type: 'sog-file'; url: string; ranges: SogRange[]; model?: string };

type DecodedManifest =
  | { format: '3dtiles'; dataset: MeshNode }
  | { format: 'sog'; dataset: SplatDataset }
  | { format: 'streamed-sog'; raw: unknown; base: string };

interface DecodeResults {
  point: Uint32Array<ArrayBuffer>;
  mesh: DecodedMesh;
  copc: PointOctree;
  'copc-hierarchy-page': CopcEntry[];
  'copc-chunk': CopcDecodedChunk;
  tileset: MeshNode;
  'tileset-external': MeshNode;
  manifest: DecodedManifest;
  splat: SplatDataset;
  'sog-file': { slices: SogSlice[] };
}
export type DecodeResult = DecodeResults[keyof DecodeResults];
type DecoderUpdate = { decoder: keyof DecoderCapabilities; entry: DecoderCapabilityEntry };
type Reply = { id: number; result: DecodeResult } | { id: number; code: SceneAssetError['code']; message: string } | DecoderUpdate;
export type DecodeMessage = { id: number; request: DecodeRequest; ktx2Target: CompressedTextureFormat | null } |
  { id: number; abort: true };

type LaneKind = 'geometry' | 'bulk' | 'splat-stream';
const laneKind = (type: DecodeRequest['type']): LaneKind =>
  type === 'sog-file' ? 'splat-stream' : type === 'manifest' || type === 'splat' ? 'bulk' : 'geometry';
const jsonLimit = 64 * 1024 * 1024;

class DecodeRuntime {
  readonly laz: LazChunkDecoder & { ready?(): Promise<unknown> };
  readonly draco: ReturnType<typeof createDracoDecoder>;
  readonly meshopt: ReturnType<typeof prepareMeshopt>;
  readonly ktx2: ReturnType<typeof createKtx2Decoder>;
  private sogStatus: DecoderCapabilityEntry['status'] = 'available';
  readonly sogFiles = new SogFileCache();

  constructor(private readonly report: (update: DecoderUpdate) => void, custom?: LazChunkDecoder) {
    this.laz = custom ?? createLazDecoder(undefined, undefined, (entry) => report({ decoder: 'laz', entry }));
    this.draco = createDracoDecoder(undefined, undefined, (entry) => report({ decoder: 'draco', entry }));
    this.meshopt = prepareMeshopt((entry) => report({ decoder: 'meshopt', entry }));
    this.ktx2 = createKtx2Decoder(undefined, undefined, (entry) => report({ decoder: 'ktx2', entry }));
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

async function decodeManifest({ source, name }: Extract<DecodeRequest, { type: 'manifest' }>,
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
  return { format, raw, base };
}

async function execute(request: DecodeRequest, signal: AbortSignal, runtime: DecodeRuntime,
  ktx2Target: CompressedTextureFormat | null): Promise<DecodeResult> {
  signal.throwIfAborted();
  switch (request.type) {
    case 'point': return generatePointChunk(request.chunk, request.bounds);
    case 'copc': {
      const tree = await loadCopc(request.source, signal, undefined, request.options);
      if (!request.custom) {
        await runtime.laz.ready?.();
        signal.throwIfAborted();
        await resolveCopcColorShift(tree, runtime.laz, signal);
      }
      return tree;
    }
    case 'copc-chunk': {
      const { chunk } = request;
      return decodeCopcChunkResult(chunk, copcBounds(chunk.header, chunk.entry), runtime.laz, signal);
    }
    case 'copc-hierarchy-page': return readCopcPage(request.page, signal);
    case 'tileset': return loadTileset(request.url, signal);
    case 'tileset-external': return loadTileset(request.context.externalUri, signal, request.context);
    case 'manifest': return decodeManifest(request, signal, runtime);
    case 'splat': {
      const { source, format, name } = request;
      if (format === 'sog') return runtime.sog(() => loadSog(source, name, signal));
      const file = 'blob' in source ? source.blob : await boundedResponse(await fetchAsset(source.url, signal), MAX_FILE_BYTES, signal);
      return loadSplatFile(name, file, format);
    }
    case 'sog-file': return { slices: await runtime.sog(() => runtime.sogFiles.slices(request.url, request.ranges, signal, request.model)) };
    case 'mesh': {
      const { chunk, bounds } = request;
      const options = { signal, draco: runtime.draco, meshopt: runtime.meshopt, ktx2: runtime.ktx2, ktx2Target };
      switch (chunk.kind) {
        case 'decoded': return chunk.mesh;
        case 'synthetic': return generateCityChunk(chunk, bounds);
        case 'file': {
          if (chunk.file.size > 128 * 1024 * 1024) throw new SceneAssetError('too_large', 'GLB exceeds 128 MiB.');
          const bytes = new Uint8Array(await chunk.file.arrayBuffer());
          signal.throwIfAborted();
          return decodeGlb(bytes, { ...options, url: chunk.url });
        }
        case 'tile': {
          let combined: DecodedMesh | undefined;
          for (const url of chunk.urls) {
            const response = await fetchAsset(url, signal);
            const buffer = await (await boundedResponse(response, 128 * 1024 * 1024, signal)).arrayBuffer();
            const mesh = await decodeGlb(new Uint8Array(buffer),
              { ...options, tile: chunk, url: response.url || url });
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

export function processDecodePort(port: MessagePort, custom?: LazChunkDecoder): void {
  const pending = new Map<number, AbortController>();
  const runtime = new DecodeRuntime((update) => port.postMessage(update), custom);
  port.onmessage = ({ data }: MessageEvent<DecodeMessage>) => {
    if ('abort' in data) {
      pending.get(data.id)?.abort();
      return;
    }
    const controller = new AbortController();
    pending.set(data.id, controller);
    const send = (reply: Reply, transfer: Transferable[] = []) => port.postMessage(reply, transfer);
    void execute(data.request, controller.signal, runtime, data.ktx2Target).then((result) => {
      if (controller.signal.aborted) {
        discardResult(result);
        send({ id: data.id, code: 'network', message: 'Decode cancelled.' });
        return;
      }
      try { send({ id: data.id, result }, transfers(result)); }
      catch (error) { discardResult(result); throw error; }
    }).catch((error: unknown) => {
      send({ id: data.id, code: error instanceof SceneAssetError ? error.code : 'bad_header',
        message: error instanceof Error ? error.message : String(error) });
    }).finally(() => pending.delete(data.id));
  };
}

function discardResult(result: DecodeResult): void {
  if ('primitives' in result) closeMeshBitmaps(result);
}

function transfers(result: DecodeResult): Transferable[] {
  const list = new Set<Transferable>();
  if (result instanceof Uint32Array) list.add(result.buffer);
  else if ('points' in result) list.add(result.points.buffer);
  else if ('primitives' in result) {
    for (const p of result.primitives) {
      for (const data of [p.positions, p.normals, p.colors, p.features, p.indices, p.uvs]) {
        if (data) list.add(data.buffer);
      }
      const image = p.material?.image;
      if (image?.kind === 'compressed') for (const mip of image.mipLevels) list.add(mip.buffer);
      else if (image) {
        list.add(image.bytes.buffer);
        if (image.bitmap) list.add(image.bitmap);
      }
    }
  } else if ('root' in result) {
    const root = result.root.content;
    if (root?.kind === 'copc' && root.sample) list.add(root.sample.buffer);
  } else if ('slices' in result) {
    for (const slice of result.slices) for (const data of [slice.a, slice.b, slice.c]) if (data) list.add(data.buffer);
  } else {
    const dataset = 'pageChunks' in result ? result :
      'format' in result && result.format === 'sog' ? result.dataset : undefined;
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
interface Lane { port: MessagePort; kind: LaneKind; current: Set<number>; maxJobs: number }

export class DecodePool {
  private readonly lanes: Lane[];
  private readonly jobs = new Map<number, Job>();
  private readonly queue: number[] = [];
  private nextId = 0;
  private disposed = false;
  readonly capabilities = decoderCapabilities();
  ktx2Target: CompressedTextureFormat | null = null;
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
      const lane: Lane = { port, kind: i === 3 ? 'splat-stream' : i === 2 ? 'bulk' : 'geometry',
        current: new Set(), maxJobs: i === 3 ? 8 : 1 };
      port.onmessage = ({ data }: MessageEvent<Reply>) => {
        if ('decoder' in data) { update(data); return; }
        if (!lane.current.delete(data.id)) {
          if ('result' in data) discardResult(data.result);
          return;
        }
        const job = this.jobs.get(data.id);
        if (job) {
          this.jobs.delete(data.id);
          job.cleanup();
          if ('result' in data) {
            if ('root' in data.result) rememberCopcRoot(data.result);
            job.resolve(data.result);
          }
          else job.reject(new SceneAssetError(data.code, data.message));
        } else if ('result' in data) discardResult(data.result);
        this.pump();
      };
      return lane;
    });
  }

  decode<T extends DecodeRequest>(request: T, signal: AbortSignal): Promise<DecodeResults[T['type']]> {
    if (this.disposed || signal.aborted) return Promise.reject(signal.reason ?? new Error('Decode pool is disposed.'));
    const kind = laneKind(request.type);
    if (!this.lanes.some((lane) => lane.kind === kind)) {
      return execute(request, signal, this.runtime, this.ktx2Target) as Promise<DecodeResults[T['type']]>;
    }
    const promise = new Promise<DecodeResult>((resolve, reject) => {
      const id = ++this.nextId;
      const onAbort = () => {
        const lane = this.lanes.find((lane) => lane.current.has(id));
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
      for (let i = 0; i < this.queue.length && lane.current.size < lane.maxJobs;) {
        const id = this.queue[i]!, job = this.jobs.get(id);
        if (job && laneKind(job.request.type) !== lane.kind) { i++; continue; }
        this.queue.splice(i, 1);
        if (!job) continue;
        lane.current.add(id);
        try {
          lane.port.postMessage({ id, request: job.request, ktx2Target: this.ktx2Target } satisfies DecodeMessage);
        } catch (error) {
          lane.current.delete(id);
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
      for (const id of current) port.postMessage({ id, abort: true } satisfies DecodeMessage);
      port.close();
    }
    for (const job of this.jobs.values()) {
      job.cleanup();
      job.reject(new Error('Decode pool is disposed.'));
    }
    this.jobs.clear();
    this.queue.length = 0;
  }
}
