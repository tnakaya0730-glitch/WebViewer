import { SceneAssetError } from '../scene/assetError';
import { decodeSog, openSogUrl, sogUrlFiles } from './sogLoader';
import { addPosition, allocate, finish, MAX_SPLAT_POINTS } from './loaders';
import type { SplatDataset } from './syntheticSplats';
import { readStreamA, type Vec3 } from './splatPacking';
import type { WebpDecoder } from './webp';

interface Range { file: number; offset: number; count: number }
interface Node { bound: { min: Vec3; max: Vec3 }; children?: Node[]; lods?: Record<number, Range> }
interface Level { count: number; error: number; ranges: Range[] }
export interface StreamedSog {
  filenames: string[];
  environment?: string;
  model?: string;
  bounds: Node['bound'];
  levels: Level[];
}

interface Environment {
  count: number;
  meta: unknown;
  base: string;
  dataset?: SplatDataset;
}
const environments = new WeakMap<StreamedSog, Environment>();

const invalid = (message: string): never => { throw new SceneAssetError('bad_header', message); };
const validVec = (value: unknown): value is Vec3 => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const absolute = (name: string, base: string) => new URL(name, base).href;

export function parseStreamedSog(raw: unknown, base: string): StreamedSog {
  if (!raw || typeof raw !== 'object') return invalid('Missing Streamed SOG index.');
  const { version, lodLevels, filenames, tree, environment, model } = raw as {
    version?: number; lodLevels: number; filenames: string[]; environment?: string; model?: string; tree: Node;
  };
  if (version !== 1 || model === '2dgs') throw new SceneAssetError('unsupported_format', 'Only Streamed SOG v1 Gaussian models are supported.');
  if (!Number.isInteger(lodLevels) || lodLevels < 1 || lodLevels > 256 || !Array.isArray(filenames) ||
      !filenames.every((name) => typeof name === 'string' && name.length > 0) ||
      (environment !== undefined && (typeof environment !== 'string' || !environment))) return invalid('Invalid Streamed SOG index.');
  const levels: Level[] = Array.from({ length: lodLevels }, () => ({ count: 0, error: 0, ranges: [] }));
  let seen = 0;
  const visit = (node: Node, depth: number) => {
    if (++seen > 50_000 || depth > 64) throw new SceneAssetError('too_large', 'Streamed SOG tree exceeds its node or depth limit.');
    if (!validVec(node?.bound?.min) || !validVec(node?.bound?.max) ||
        node.bound.min.some((x, i) => x > node.bound.max[i]!)) return invalid('Invalid Streamed SOG node bounds.');
    if (node.children !== undefined && (!Array.isArray(node.children) || node.children.length !== 2)) return invalid('Invalid Streamed SOG binary tree.');
    const diagonal = Math.hypot(...node.bound.max.map((x, i) => x - node.bound.min[i]!));
    for (const [key, range] of Object.entries(node.lods ?? {})) {
      const level = levels[Number(key)];
      if (!level || String(Number(key)) !== key || !range || !Number.isSafeInteger(range.file) ||
          range.file < 0 || range.file >= filenames.length || !Number.isSafeInteger(range.offset) || range.offset < 0 ||
          !Number.isSafeInteger(range.count) || range.count < 0 || !Number.isSafeInteger(range.offset + range.count)) {
        return invalid('Invalid Streamed SOG LOD range.');
      }
      if (!range.count) continue;
      level.count += range.count;
      level.error = Math.max(level.error, diagonal / Math.cbrt(range.count));
      level.ranges.push(range);
    }
    node.children?.forEach((child) => visit(child, depth + 1));
  };
  visit(tree, 0);
  return { filenames: filenames.map((name) => absolute(name, base)), levels, model,
    environment: environment && absolute(environment, base),
    bounds: { min: [tree.bound.min[0], -tree.bound.max[1], -tree.bound.max[2]],
      max: [tree.bound.max[0], -tree.bound.min[1], -tree.bound.min[2]] } };
}

export function selectSogLevel(index: StreamedSog, camera: ArrayLike<number>, focalPixels: number,
  current?: number, budget = MAX_SPLAT_POINTS): number {
  const fitting = index.levels.map((level, i) => ({ ...level, i })).filter(({ count }) => count > 0 && count <= budget);
  if (!fitting.length) throw new SceneAssetError('too_large', 'No Streamed SOG level fits the splat budget.');
  const distance = Math.max(1e-6, Math.hypot(...index.bounds.min.map((min, i) =>
    Math.max(min - camera[i]!, 0, camera[i]! - index.bounds.max[i]!))));
  const projected = (level: Level) => level.error * focalPixels / distance;
  const selected = fitting.slice().reverse().find((level) => projected(level) <= 1.5) ?? fitting[0]!;
  const old = current === undefined ? undefined : index.levels[current];
  if (old && old.count <= budget && ((selected.i < current! && projected(old) <= 1.8) ||
      (selected.i > current! && projected(selected) >= 1.2))) return current!;
  return selected.i;
}

export async function loadSogLevel(index: StreamedSog, camera: Vec3, focalPixels: number, current: number | undefined,
  name: string, signal: AbortSignal, decode?: WebpDecoder): Promise<{ level: number; dataset?: SplatDataset }> {
  signal.throwIfAborted();
  let environment = environments.get(index);
  const select = (count: number) => selectSogLevel(index, camera, focalPixels, current, MAX_SPLAT_POINTS - count);
  let level = select(environment?.count ?? 0);
  if (level === current) return { level };

  let active = 0;
  const waiting: (() => void)[] = [];
  async function schedule<T>(task: () => Promise<T>): Promise<T> {
    if (active >= 6) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }
  if (index.environment && !environment) {
    const { meta, base } = await openSogUrl(index.environment, signal, schedule);
    signal.throwIfAborted();
    const count = (meta as { count?: number } | null)?.count;
    if (count === undefined || !Number.isSafeInteger(count) || count <= 0) return invalid('Invalid Streamed SOG environment count.');
    environment = { count, meta, base };
    environments.set(index, environment);
    level = select(count);
    if (level === current) return { level };
  }
  const envCount = environment?.count ?? 0;
  const selection = index.levels[level]!;
  const groups = new Map<string, Range[]>();
  for (const range of selection.ranges) {
    const url = index.filenames[range.file]!;
    let ranges = groups.get(url);
    if (!ranges) groups.set(url, ranges = []);
    ranges.push(range);
  }
  const data = allocate(selection.count + envCount, 0, name, true);
  data.formatVersion = 'streamed-sog-v1';
  const floats = new Float32Array(data.a.buffer);
  const append = (chunk: SplatDataset, ranges: readonly Pick<Range, 'offset' | 'count'>[]) => {
    if (chunk.c && !data.c) {
      data.c = new Uint8Array((selection.count + envCount) * 48);
      for (let i = 0; i < data.count; i++) data.c.fill(128, i * 48, i * 48 + 45);
    }
    for (const { offset, count } of ranges) {
      if (offset + count > chunk.count) return invalid('Streamed SOG range exceeds its chunk.');
      for (let i = offset; i < offset + count; i++) {
        const { pos, colorOpacity } = readStreamA(chunk.a, i);
        const at = addPosition(data, floats, pos, colorOpacity);
        data.b.set(chunk.b.subarray(i * 4, i * 4 + 4), at * 4);
        if (chunk.c) data.c!.set(chunk.c.subarray(i * 48, i * 48 + 48), at * 48);
        else data.c?.fill(128, at * 48, at * 48 + 45);
      }
    }
  };
  if (environment) {
    environment.dataset ??= await decodeSog(environment.meta, sogUrlFiles(environment.base, signal, schedule), name, signal, decode, index.model);
    append(environment.dataset, [{ offset: 0, count: envCount }]);
  }
  const entries = [...groups.entries()];
  for (let i = 0; i < entries.length; i += 6) {
    const batch = await Promise.all(entries.slice(i, i + 6).map(async ([url, ranges]) => {
      const { meta, file } = await openSogUrl(url, signal, schedule);
      return { dataset: await decodeSog(meta, file, name, signal, decode, index.model), ranges };
    }));
    for (const chunk of batch) append(chunk.dataset, chunk.ranges);
  }
  return { level, dataset: finish(data) };
}
