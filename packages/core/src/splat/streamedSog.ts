import { SceneAssetError } from '../scene/assetError';
import { openSogUrl } from './sogLoader';
import type { Vec3 } from './splatPacking';
import { boundingSphere, type Bounds, type Sphere } from '../scene/streamingGeometry';
import { SUB_PAGE_ELEMENTS } from './subPageAllocator';

export interface SogRange { offset: number; count: number }
interface Range extends SogRange { file: number }
interface RawNode { bound: Bounds; level?: number; children?: RawNode[]; lods?: Record<number, Range> }
export interface SogNode {
  id: number;
  level: number;
  sphere: Sphere;
  error: number;
  url?: string;
  range?: SogRange;
  pages: number;
  children: SogNode[];
  alwaysVisible?: boolean;
}
export interface StreamedSog {
  filenames: string[];
  environment?: string;
  model?: string;
  bounds: Bounds;
  roots: SogNode[];
  count: number;
}
export interface StreamedSplatSource extends StreamedSog {
  kind: 'streamed-sog';
  name: string;
  formatVersion: 'streamed-sog-v1';
}

export async function createStreamedSplatSource(raw: unknown, base: string, name: string,
  signal: AbortSignal): Promise<StreamedSplatSource> {
  const index = parseStreamedSog(raw, base);
  if (index.environment) {
    const { meta } = await openSogUrl(index.environment, signal);
    const count = (meta as { count?: number } | null)?.count;
    if (count === undefined || !Number.isSafeInteger(count) || count <= 0) return invalid('Invalid Streamed SOG environment count.');
    index.roots.unshift({ id: -1, level: -1, sphere: boundingSphere(index.bounds), error: 0, url: index.environment,
      range: { offset: 0, count }, pages: Math.ceil(count / SUB_PAGE_ELEMENTS), children: [], alwaysVisible: true });
    index.count += count;
  }
  return { ...index, name, kind: 'streamed-sog', formatVersion: 'streamed-sog-v1' };
}

const invalid = (message: string): never => { throw new SceneAssetError('bad_header', message); };
const validVec = (value: unknown): value is Vec3 => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const absolute = (name: string, base: string) => {
  if (base.startsWith('opfs:') && name.split('/').some((part) => !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..')) {
    return invalid('Invalid relative OPFS Streamed SOG path.');
  }
  return new URL(name, base).href;
};
const maxMergedSplats = 32_768;

export function parseStreamedSog(raw: unknown, base: string): StreamedSog {
  if (!raw || typeof raw !== 'object') return invalid('Missing Streamed SOG index.');
  const { version, lodLevels, filenames, tree, environment, model, hierarchical } = raw as {
    version?: number; lodLevels: number; filenames: string[]; environment?: string | null; model?: string; tree: RawNode; hierarchical?: boolean;
  };
  if ((version !== undefined && version !== 1) || model === '2dgs') {
    throw new SceneAssetError('unsupported_format', 'Only Streamed SOG v1 Gaussian models are supported.');
  }
  if (!Number.isInteger(lodLevels) || lodLevels < 1 || lodLevels > 256 || !Array.isArray(filenames) ||
      !filenames.every((name) => typeof name === 'string' && name.length > 0) ||
      (environment != null && (typeof environment !== 'string' || !environment))) return invalid('Invalid Streamed SOG index.');
  const urls = filenames.map((name) => absolute(name, base));
  const orient = ({ min, max }: Bounds): Bounds => ({ min: [min[0], -max[1], -max[2]], max: [max[0], -min[1], -min[2]] });
  let seen = 0, nextId = 0, total = 0;
  const make = (bounds: Bounds, level: number, range: Range | undefined, children: SogNode[]): SogNode => {
    if (nextId >= 200_000) throw new SceneAssetError('too_large', 'Normalized Streamed SOG tree exceeds 200,000 nodes.');
    const sphere = boundingSphere(orient(bounds));
    const count = range?.count ?? 0;
    // Volume spacing gives a conservative error for tiles that also contain surface detail.
    return { id: nextId++, level, sphere, error: sphere.radius * 2 / Math.cbrt(Math.max(1, count)),
      url: range && urls[range.file], range, pages: Math.ceil(count / SUB_PAGE_ELEMENTS), children };
  };
  interface Entry {
    bound: Bounds;
    level?: number;
    children: Entry[];
    ranges: Map<number, Range>;
    merged: Map<number, Range>;
  }
  const visit = (node: RawNode, depth: number): Entry => {
    if (++seen > 50_000 || depth > 64) throw new SceneAssetError('too_large', 'Streamed SOG tree exceeds its node or depth limit.');
    if (!validVec(node?.bound?.min) || !validVec(node?.bound?.max) ||
        node.bound.min.some((x, i) => x > node.bound.max[i]!)) return invalid('Invalid Streamed SOG node bounds.');
    if (node.children !== undefined && !Array.isArray(node.children)) return invalid('Invalid Streamed SOG children.');
    if (node.lods !== undefined && (!node.lods || typeof node.lods !== 'object' || Array.isArray(node.lods))) {
      return invalid('Invalid Streamed SOG LODs.');
    }
    if (node.level !== undefined && (!Number.isInteger(node.level) || node.level < 0 || node.level >= lodLevels)) {
      return invalid('Invalid Streamed SOG node level.');
    }
    const ranges = new Map<number, Range>();
    for (const [key, value] of Object.entries(node.lods ?? {})) {
      const index = Number(key);
      if (!value || !Number.isSafeInteger(value.count) || value.count < 0) return invalid('Invalid Streamed SOG LOD count.');
      if (!value.count) continue;
      const range = { ...value, offset: value.offset ?? 0 };
      if (!Number.isInteger(index) || index < 0 || index >= lodLevels || String(index) !== key || !Number.isSafeInteger(range.file) ||
          range.file < 0 || range.file >= filenames.length || !Number.isSafeInteger(range.offset) || range.offset < 0 ||
          !Number.isSafeInteger(range.count) || range.count < 0 || !Number.isSafeInteger(range.offset + range.count)) {
        return invalid('Invalid Streamed SOG LOD range.');
      }
      total += range.count;
      ranges.set(index, range);
    }
    const children = (node.children ?? []).map((child) => visit(child, depth + 1));
    if (hierarchical) {
      if (ranges.size > 1 || (ranges.size && node.level !== undefined && !ranges.has(node.level))) {
        return invalid('A hierarchical Streamed SOG node must have one matching LOD.');
      }
      return { bound: node.bound, level: node.level, children, ranges, merged: ranges };
    }
    if (!children.length) return { bound: node.bound, children, ranges, merged: ranges };
    if (ranges.size) return invalid('Flat Streamed SOG LODs must belong to leaves.');
    const merged = new Map<number, Range>();
    for (let level = 0; level < lodLevels; level++) {
      const parts = children.flatMap((child) => child.merged.get(level) ?? []).sort((a, b) => a.offset - b.offset);
      const first = parts[0];
      if (!first) continue;
      let end = first.offset;
      const contiguous = parts.every(({ file, offset, count }) => {
        const matches = file === first.file && offset === end;
        end += count;
        return matches;
      });
      merged.set(level, { file: contiguous && first.file >= 0 ? first.file : -1, offset: first.offset,
        count: parts.reduce((sum, range) => sum + range.count, 0) });
    }
    const bound: Bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    for (const child of children) for (const axis of [0, 1, 2] as const) {
      bound.min[axis] = Math.min(child.bound.min[axis], bound.min[axis]);
      bound.max[axis] = Math.max(child.bound.max[axis], bound.max[axis]);
    }
    return { bound, children, ranges, merged };
  };
  const entry = visit(tree, 0);
  const direct = (node: Entry): SogNode => {
    const [level = -1, range] = node.ranges.entries().next().value ?? [];
    return make(node.bound, node.level ?? level, range, node.children.map(direct));
  };
  // Promote only contiguous coarse ranges small enough to cover a single region.
  const emit = (node: Entry, coarsest: number): SogNode[] => {
    if (coarsest < 0) return [];
    let finest = coarsest + 1;
    while (finest > 0) {
      const range = node.merged.get(finest - 1);
      if (node.children.length && range && (range.file < 0 || range.count > maxMergedSplats)) break;
      finest--;
    }
    let children = node.children.flatMap((child) => emit(child, finest - 1));
    for (let level = finest; level <= coarsest; level++) {
      const range = node.merged.get(level);
      children = [make(node.bound, level, range, children)];
    }
    return children;
  };
  const roots = hierarchical ? [direct(entry)] : emit(entry, lodLevels - 1);
  if (!Number.isSafeInteger(total)) return invalid('Invalid total Streamed SOG splat count.');
  return { filenames: urls, model, roots, count: total,
    environment: environment == null ? undefined : absolute(environment, base),
    bounds: orient(entry.bound) };
}
