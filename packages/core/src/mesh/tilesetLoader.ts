import { boundedResponse, fetchAsset, readAssetJson, SceneAssetError } from '../scene/assetError';
import { boundingSphere, type Bounds, type ExternalTilesetContext, type LodNode, type Sphere, type Vec3 } from '../scene/streamingGeometry';
import { viewerFromZUp } from '../contracts/coordinates';
import { emptyBounds, identityMatrix, includePoint, multiply, transformPoint } from './meshGeometry';
import type { DecodedMesh } from './meshGeometry';

export interface SyntheticMeshChunk {
  kind: 'synthetic';
  tileUri: string;
  first: number;
  count: number;
  lod: number;
}
export interface TileMeshChunk {
  kind: 'tile';
  tileUri: string;
  urls: string[];
  /** Parent transform in viewer space, before RTC translations and the glTF axis conversion. */
  transform: Float64Array<ArrayBuffer>;
  origin: Vec3;
  gltfUpAxis?: 'Y' | 'Z';
}
export interface FileMeshChunk {
  kind: 'file';
  tileUri: string;
  file: Blob;
  url?: string;
}
export interface DecodedMeshChunk {
  kind: 'decoded';
  tileUri: string;
  mesh: DecodedMesh;
}
export type MeshChunk = SyntheticMeshChunk | TileMeshChunk | FileMeshChunk | DecodedMeshChunk;
export type MeshNode = LodNode<MeshChunk>;

interface TileVolume { box?: number[]; sphere?: number[]; region?: number[] }
interface TilesetTile {
  children?: TilesetTile[];
  content?: { uri?: string; url?: string };
  contents?: { uri?: string; url?: string }[];
  transform?: number[];
  boundingVolume: TileVolume;
  geometricError: number;
  refine?: string;
  implicitTiling?: unknown;
  extensions?: Record<string, unknown>;
}
interface Tileset { asset?: { version?: string; gltfUpAxis?: string }; root?: TilesetTile; extensionsRequired?: string[] }

const equatorialRadius = 6_378_137;
const eccentricitySquared = 0.0066943799901413165;

export function geodeticToEcef(lon: number, lat: number, height: number): Vec3 {
  const s = Math.sin(lat), c = Math.cos(lat);
  const n = equatorialRadius / Math.sqrt(1 - eccentricitySquared * s * s);
  return [(n + height) * c * Math.cos(lon), (n + height) * c * Math.sin(lon),
    (n * (1 - eccentricitySquared) + height) * s];
}

export function enuFromEcef(origin: Vec3): Float64Array<ArrayBuffer> {
  const [x, y, z] = origin;
  const longitude = Math.atan2(y, x), p = Math.hypot(x, y);
  let latitude = Math.atan2(z, p * (1 - eccentricitySquared));
  for (let i = 0; i < 6; i++) {
    const s = Math.sin(latitude);
    latitude = Math.atan2(z + equatorialRadius / Math.sqrt(1 - eccentricitySquared * s * s) * eccentricitySquared * s, p);
  }
  const s = Math.sin(latitude), c = Math.cos(latitude), u = Math.sin(longitude), v = Math.cos(longitude);
  const m = new Float64Array([-u, -s * v, c * v, 0, v, -s * u, c * u, 0, 0, c, s, 0, 0, 0, 0, 1]);
  const translation = transformPoint(m, origin);
  m.set(translation.map((entry) => -entry), 12);
  return m;
}

function toSphere(volume: TileVolume, matrix: Float64Array): Sphere {
  const valid = (values: number[] | undefined, length: number) => values?.length === length && values.every(Number.isFinite);
  if (valid(volume.region, 6)) {
    const [west, south, east, north, min, max] = volume.region as [number, number, number, number, number, number];
    const end = east < west ? east + 2 * Math.PI : east;
    if (south > north || min > max || Math.abs(south) > Math.PI / 2 || Math.abs(north) > Math.PI / 2 ||
        Math.abs(west) > Math.PI || Math.abs(east) > Math.PI) throw new SceneAssetError('bad_header', 'Invalid tile region.');
    const bounds = emptyBounds();
    const longitudes = [west, end];
    const latitudes = south < 0 && north > 0 ? [south, 0, north] : [south, north];
    for (let i = Math.ceil(west / (Math.PI / 2)); i * Math.PI / 2 < end; i++) longitudes.push(i * Math.PI / 2);
    for (const lon of longitudes) for (const lat of latitudes) for (const height of [min, max]) {
      includePoint(bounds, geodeticToEcef(lon, lat, height));
    }
    return boundingSphere(bounds);
  }
  if (valid(volume.box, 12)) {
    const b = volume.box!;
    const center = transformPoint(matrix, [b[0]!, b[1]!, b[2]!]);
    let radius = 0;
    for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) {
      const p = transformPoint(matrix, [b[0]! + x * b[3]! + y * b[6]! + z * b[9]!,
        b[1]! + x * b[4]! + y * b[7]! + z * b[10]!, b[2]! + x * b[5]! + y * b[8]! + z * b[11]!]);
      radius = Math.max(radius, Math.hypot(p[0] - center[0], p[1] - center[1], p[2] - center[2]));
    }
    return { center, radius };
  }
  if (valid(volume.sphere, 4) && volume.sphere![3]! >= 0) {
    const [x, y, z, r] = volume.sphere as [number, number, number, number];
    return { center: transformPoint(matrix, [x, y, z]), radius: r * maxScale(matrix) };
  }
  throw new SceneAssetError('bad_header', 'Missing or invalid 3D Tiles bounding volume.');
}

function maxScale(matrix: ArrayLike<number>): number {
  const lengths = [0, 4, 8].map((i) => Math.hypot(matrix[i]!, matrix[i + 1]!, matrix[i + 2]!));
  const dot = (a: number, b: number) => matrix[a]! * matrix[b]! + matrix[a + 1]! * matrix[b + 1]! + matrix[a + 2]! * matrix[b + 2]!;
  const xy = Math.abs(dot(0, 4)), xz = Math.abs(dot(0, 8)), yz = Math.abs(dot(4, 8));
  return Math.sqrt(Math.max(lengths[0]! ** 2 + xy + xz, lengths[1]! ** 2 + xy + yz, lengths[2]! ** 2 + xz + yz));
}

function tileMatrix(tile: TilesetTile, parent: Float64Array<ArrayBuffer>): Float64Array<ArrayBuffer> {
  if (!tile.transform) return parent;
  if (tile.transform.length !== 16 || !tile.transform.every(Number.isFinite)) {
    throw new SceneAssetError('bad_header', 'Invalid 3D Tiles transform.');
  }
  return multiply(parent, tile.transform);
}

const jsonLimit = 64 * 1024 * 1024;
export const MAX_TILE_NODES = 50_000;
const canonicalUrl = (url: string) => url.split('#', 1)[0]!;

export function parseTileset(data: unknown, url: string, context?: ExternalTilesetContext): MeshNode {
  const model = data as Tileset | null;
  if (model?.asset?.version !== '1.0' && model?.asset?.version !== '1.1') {
    throw new SceneAssetError('unsupported_format', 'Supported 3D Tiles versions are 1.0 and 1.1.');
  }
  const unsupported = model.extensionsRequired?.find((name) => name !== '3DTILES_content_gltf');
  if (unsupported) throw new SceneAssetError('unsupported_format', 'Unsupported required 3D Tiles extension: ' + unsupported);
  const gltfUpAxis = model.asset.gltfUpAxis === 'Z' ? 'Z' : 'Y';
  const root = model.root;
  if (!root?.boundingVolume) throw new SceneAssetError('bad_header', 'Missing 3D Tiles root or its volume.');
  const ancestors = context?.ancestorUrls ?? [];
  const base = canonicalUrl(url);
  if (ancestors.includes(base) || (context && ancestors.includes(canonicalUrl(context.externalUri)))) {
    throw new SceneAssetError('bad_header', 'Cyclic external tileset reference: ' + url);
  }
  const ancestorUrls = [...new Set([...ancestors, ...(context ? [canonicalUrl(context.externalUri)] : []), base])];
  const depth = context?.externalDepth ?? 0;
  if (depth > 16) throw new SceneAssetError('too_large', 'External tileset depth exceeds 16.');
  const rootTransform = context?.transform ?? identityMatrix();
  const viewerFromWorld = context?.viewerFromWorld ?? (() => {
    const rootSphere = toSphere(root.boundingVolume, tileMatrix(root, rootTransform));
    const ecef = !!root.boundingVolume.region || Math.hypot(...rootSphere.center) > 5_000_000;
    return multiply(viewerFromZUp, ecef ? enuFromEcef(rootSphere.center) : identityMatrix());
  })();
  let nodes = 0;

  function visit(tile: TilesetTile, parent: Float64Array<ArrayBuffer>, id: string, lodLevel: number,
    inherited: 'add' | 'replace', tileDepth: number): MeshNode {
    if (++nodes > MAX_TILE_NODES || tileDepth > 64) throw new SceneAssetError('too_large', '3D Tiles hierarchy exceeds its node or depth limit.');
    if (tile.implicitTiling || tile.extensions?.['3DTILES_implicit_tiling']) {
      throw new SceneAssetError('unsupported_format', 'Implicit 3D Tiles are unsupported.');
    }
    if (!tile.boundingVolume || !Number.isFinite(tile.geometricError) || tile.geometricError < 0) {
      throw new SceneAssetError('bad_header', 'Invalid 3D Tiles node.');
    }
    const world = tileMatrix(tile, parent);
    const worldSphere = toSphere(tile.boundingVolume, world);
    const sphere = { center: transformPoint(viewerFromWorld, worldSphere.center), radius: worldSphere.radius };
    const { center: [x, y, z], radius: r } = sphere;
    const bounds: Bounds = { min: [x - r, y - r, z - r], max: [x + r, y + r, z + r] };
    const urls = (tile.contents ?? (tile.content ? [tile.content] : [])).flatMap((entry) => {
      const raw = entry.uri ?? entry.url;
      if (!raw) throw new SceneAssetError('bad_header', 'Missing 3D Tiles content URI.');
      const uri = new URL(raw, url);
      if (!/\.(glb|b3dm|json)$/i.test(uri.pathname)) {
        if (tile.contents) return [];
        throw new SceneAssetError('unsupported_format', 'Unsupported tile content: ' + uri.pathname);
      }
      return [uri];
    });
    const externalUri = urls.find((uri) => /\.json$/i.test(uri.pathname))?.href;
    const meshUrls = urls.filter((uri) => /\.(glb|b3dm)$/i.test(uri.pathname)).map((uri) => uri.href);
    const refine = tile.refine?.toLowerCase() ?? inherited;
    if (refine !== 'replace' && refine !== 'add') throw new SceneAssetError('bad_header', 'Invalid 3D Tiles refinement mode.');
    const node: MeshNode = { id, lodLevel, bounds, sphere, error: tile.geometricError * maxScale(world), refine,
      content: meshUrls.length ? { kind: 'tile', urls: meshUrls, tileUri: meshUrls.length === 1 ? meshUrls[0]! : url + '#' + id,
        transform: multiply(viewerFromWorld, world), origin: sphere.center, gltfUpAxis } : null,
      children: (tile.children ?? []).map((child, i) => visit(child, world, id + '/' + i, lodLevel + 1, refine, tileDepth + 1)) };
    if (externalUri) {
      const externalDepth = depth + 1;
      node.externalState = 'unexpanded';
      node.externalUri = externalUri;
      node.externalDepth = externalDepth;
      node.ancestorUrls = ancestorUrls;
      node.externalContext = { externalUri, externalDepth, ancestorUrls, viewerFromWorld, transform: world, refine,
        id: id + '/' + node.children.length, lodLevel: lodLevel + 1 };
    }
    return node;
  }
  const node = visit(root, rootTransform, context?.id ?? 'root', context?.lodLevel ?? 0, context?.refine ?? 'replace', 0);
  node.formatVersion = 'tileset-' + model.asset.version;
  return node;
}

export async function loadTileset(url: string, signal?: AbortSignal, context?: ExternalTilesetContext): Promise<MeshNode> {
  if (context && (context.externalDepth > 16 || context.ancestorUrls.includes(canonicalUrl(url)))) {
    if (context.externalDepth > 16) throw new SceneAssetError('too_large', 'External tileset depth exceeds 16.');
    throw new SceneAssetError('bad_header', 'Cyclic external tileset reference: ' + url);
  }
  const response = await fetchAsset(url, signal);
  const model = await readAssetJson(await boundedResponse(response, jsonLimit, signal), jsonLimit);
  signal?.throwIfAborted();
  return parseTileset(model, response.url || url, context);
}
