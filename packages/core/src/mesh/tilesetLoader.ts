import { fetchAsset, SceneAssetError } from '../scene/assetError';
import { boundingSphere, type Bounds, type LodNode, type Sphere, type Vec3 } from '../scene/streamingGeometry';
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
  /** Parent transform in viewer space, before RTC_CENTER and the glTF axis conversion. */
  transform: Float64Array<ArrayBuffer>;
  origin: Vec3;
}
export interface FileMeshChunk {
  kind: 'file';
  tileUri: string;
  file: Blob;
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
interface Tileset { asset?: { version?: string }; root?: TilesetTile; extensionsRequired?: string[] }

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

export function parseTileset(model: Tileset, url: string): MeshNode {
  if (model.asset?.version !== '1.0' && model.asset?.version !== '1.1') {
    throw new SceneAssetError('unsupported_format', 'Supported 3D Tiles versions are 1.0 and 1.1.');
  }
  const root = model.root;
  if (!root?.boundingVolume) throw new SceneAssetError('bad_header', 'Missing 3D Tiles root or its volume.');
  const rootWorld = tileMatrix(root, identityMatrix());
  const rootSphere = toSphere(root.boundingVolume, rootWorld);
  const ecef = !!root.boundingVolume.region || Math.hypot(...rootSphere.center) > 5_000_000;
  const anchor = ecef ? enuFromEcef(rootSphere.center) : identityMatrix();
  const viewerFromWorld = multiply(viewerFromZUp, anchor);

  function visit(tile: TilesetTile, parent: Float64Array<ArrayBuffer>, id: string, lodLevel: number, inherited: 'add' | 'replace'): MeshNode {
    if (tile.implicitTiling || tile.extensions?.['3DTILES_implicit_tiling']) {
      throw new SceneAssetError('unsupported_format', 'Implicit 3D Tiles are unsupported.');
    }
    if (!tile.boundingVolume || !Number.isFinite(tile.geometricError) || tile.geometricError < 0 || lodLevel > 64) {
      throw new SceneAssetError('bad_header', 'Invalid 3D Tiles node.');
    }
    const world = tileMatrix(tile, parent);
    const worldSphere = toSphere(tile.boundingVolume, world);
    const sphere = { center: transformPoint(viewerFromWorld, worldSphere.center), radius: worldSphere.radius };
    const { center: [x, y, z], radius: r } = sphere;
    const bounds: Bounds = { min: [x - r, y - r, z - r], max: [x + r, y + r, z + r] };
    const urls = (tile.contents ?? (tile.content ? [tile.content] : [])).map((entry) => {
      const raw = entry.uri ?? entry.url;
      if (!raw) throw new SceneAssetError('bad_header', 'Missing 3D Tiles content URI.');
      const uri = new URL(raw, url);
      if (!/\.(glb|b3dm)$/i.test(uri.pathname)) throw new SceneAssetError('unsupported_format', 'Unsupported tile content: ' + uri.pathname);
      return uri.href;
    });
    const refine = tile.refine?.toLowerCase() ?? inherited;
    if (refine !== 'replace' && refine !== 'add') throw new SceneAssetError('bad_header', 'Invalid 3D Tiles refinement mode.');
    return { id, lodLevel, bounds, sphere, error: tile.geometricError * maxScale(world), refine,
      content: urls.length ? { kind: 'tile', urls, tileUri: urls.length === 1 ? urls[0]! : url + '#' + id,
        transform: multiply(viewerFromWorld, world), origin: sphere.center } : null,
      children: (tile.children ?? []).map((child, i) => visit(child, world, id + '/' + i, lodLevel + 1, refine)) };
  }
  return visit(root, identityMatrix(), 'root', 0, 'replace');
}

export async function loadTileset(url: string, signal?: AbortSignal): Promise<MeshNode> {
  const response = await fetchAsset(url, signal);
  let model: Tileset;
  try {
    model = await response.json() as Tileset;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new SceneAssetError('bad_header', 'Invalid tileset JSON: ' + String(error));
  }
  return parseTileset(model, response.url || url);
}
