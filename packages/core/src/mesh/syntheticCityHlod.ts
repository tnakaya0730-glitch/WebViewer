import { rgba8 } from '../pointcloud/pointPacking';
import { boundingSphere, type Bounds, type Vec3 } from '../scene/streamingGeometry';
import { emptyBounds, includePoint, type DecodedMesh } from './meshGeometry';
import { OcclusionBoxes } from '../scene/syntheticScenes';
import type { MeshNode, SyntheticMeshChunk } from './tilesetLoader';

export const syntheticCityParts = 50_000;
const maxDepth = 3;

export function createSyntheticCityHlod(): MeshNode {
  function node(id: string, depth: number, bounds: Bounds, first: number, count: number): MeshNode {
    const sphere = boundingSphere(bounds);
    const children: MeshNode[] = [];
    if (depth < maxDepth) {
      const [x, , z] = sphere.center;
      const { min, max } = bounds;
      for (let i = 0; i < 4; i++) {
        const from = Math.floor(i * count / 4), to = Math.floor((i + 1) * count / 4);
        children.push(node(id + i, depth + 1, {
          min: [i & 1 ? x : min[0], min[1], i & 2 ? z : min[2]],
          max: [i & 1 ? max[0] : x, max[1], i & 2 ? max[2] : z],
        }, first + from, to - from));
      }
    }
    return { id, lodLevel: depth, bounds, sphere, error: depth === maxDepth ? 0 : 2.2 / 2 ** depth, refine: 'replace',
      content: { kind: 'synthetic', tileUri: 'synthetic:city/' + id, first, count, lod: depth }, children };
  }
  return node('root', 0, { min: [-10, -1.6, -10], max: [10, 1.5, 10] }, 0, syntheticCityParts);
}

const faces = [
  { normal: [-1, 0, 0], corners: [0, 4, 2, 6] }, { normal: [1, 0, 0], corners: [1, 3, 5, 7] },
  { normal: [0, -1, 0], corners: [0, 1, 4, 5] }, { normal: [0, 1, 0], corners: [2, 6, 3, 7] },
  { normal: [0, 0, -1], corners: [0, 2, 1, 3] }, { normal: [0, 0, 1], corners: [4, 5, 6, 7] },
];

export function generateCityChunk(chunk: SyntheticMeshChunk, bounds: Bounds): DecodedMesh {
  const count = chunk.lod === maxDepth ? chunk.count : 8 ** (chunk.lod + 1) / 2;
  const { center: origin } = boundingSphere(bounds);
  const positions = new Float32Array(count * 72), normals = new Float32Array(count * 72);
  const colors = new Uint32Array(count * 24), features = new Uint32Array(count * 24), indices = new Uint32Array(count * 36);
  const grid = Math.ceil(Math.sqrt(count));
  const step = (bounds.max[0] - bounds.min[0]) / grid;
  for (let k = 0; k < count; k++) {
    const hash = Math.imul(chunk.first + k + 1387, 0x9e3779b9) >>> 0;
    const x = bounds.min[0] - origin[0] + (k % grid + 0.5) * step;
    const z = bounds.min[2] - origin[2] + (Math.floor(k / grid) + 0.5) * step;
    const width = step * (0.2 + (hash & 15) / 128);
    const height = chunk.lod === maxDepth ? step * (0.8 + ((hash >>> 7) & 31) / 16) : Math.min(1.6, step * 0.8);
    const ground = -1.34 + 0.22 * Math.sin((x + origin[0]) * 0.53) * Math.cos((z + origin[2]) * 0.56);
    const color = rgba8(148 + (hash & 55), 103 + ((hash >>> 6) & 63), 77 + ((hash >>> 12) & 55));
    for (let f = 0; f < faces.length; f++) {
      const face = faces[f]!;
      const firstVertex = k * 24 + f * 4;
      for (let i = 0; i < 4; i++) {
        const vertex = firstVertex + i, corner = face.corners[i]!;
        const p: Vec3 = [x + (corner & 1 ? width : -width), ground + (corner & 2 ? height : 0), z + (corner & 4 ? width : -width)];
        positions.set(p, vertex * 3);
        normals.set(face.normal, vertex * 3);
        colors[vertex] = color;
        features[vertex] = k;
      }
      indices.set([firstVertex, firstVertex + 1, firstVertex + 2, firstVertex + 2, firstVertex + 1, firstVertex + 3], k * 36 + f * 6);
    }
  }
  return { origin, bounds, parts: count, primitives: [{ positions, normals, colors, features, indices }] };
}

export function createOcclusionBoxes(): MeshNode {
  const tileUri = 'synthetic:occlusion-boxes';
  const bounds = emptyBounds();
  const parts = OcclusionBoxes.length / 4;
  const positions = new Float32Array(parts * 72), normals = new Float32Array(parts * 72);
  const colors = new Uint32Array(parts * 24), features = new Uint32Array(parts * 24), indices = new Uint32Array(parts * 36);
  for (let box = 0; box < parts; box++) {
    const offset = box * 4;
    const x = OcclusionBoxes[offset]!, y = OcclusionBoxes[offset + 1]!, z = OcclusionBoxes[offset + 2]!, h = OcclusionBoxes[offset + 3]!;
    const hue = (box * 0.618034) % 1;
    const color = rgba8(Math.round((0.18 + 0.78 * hue) * 255), Math.round((0.62 - 0.08 * hue) * 255),
      Math.round((0.96 - 0.73 * hue) * 255));
    includePoint(bounds, [x - h, y - h, z - h]);
    includePoint(bounds, [x + h, y + h, z + h]);
    for (const [i, face] of faces.entries()) {
      const first = box * 24 + i * 4;
      for (const [j, corner] of face.corners.entries()) {
        const v = first + j;
        positions.set([x + ((corner & 1) ? h : -h), y + ((corner & 2) ? h : -h), z + ((corner & 4) ? h : -h)], v * 3);
        normals.set(face.normal, v * 3);
        colors[v] = color;
        features[v] = box;
      }
      indices.set([first, first + 1, first + 2, first + 2, first + 1, first + 3], box * 36 + i * 6);
    }
  }
  const mesh: DecodedMesh = { origin: [0, 0, 0], bounds, parts, primitives: [{ positions, normals, colors, features, indices }] };
  return { id: tileUri, bounds, sphere: boundingSphere(bounds), lodLevel: 0, error: 0,
    content: { kind: 'decoded', mesh, tileUri }, children: [] };
}
