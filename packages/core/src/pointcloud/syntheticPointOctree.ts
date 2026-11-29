import { boundingSphere, type Bounds, type Vec3 } from '../scene/streamingGeometry';
import type { PointNode, PointOctree, SyntheticPointChunk } from './pointOctree';
import { packPoint, POINTS_PER_PAGE, rgba8 } from './pointPacking';

const maxDepth = 7;
const nodeCount = (4 ** (maxDepth + 1) - 1) / 3;
const denseDepths = 4;
const denseNodeCount = (4 ** denseDepths - 1) / 3;
const denseNodePoints = POINTS_PER_PAGE * 1.5;
export const syntheticPointCount = 100_000_000;

export function createSyntheticPointOctree(): PointOctree {
  let ordinal = 0;
  let sparse = 0;
  const sparseAverage = (syntheticPointCount - denseNodePoints * denseNodeCount) / (nodeCount - denseNodeCount);
  function node(depth: number, bounds: Bounds): PointNode {
    const seed = ordinal++;
    const count = depth < denseDepths ? denseNodePoints :
      Math.round((sparse + 1) * sparseAverage) - Math.round(sparse * sparseAverage);
    if (depth >= denseDepths) sparse++;
    const sphere = boundingSphere(bounds);
    const children: PointNode[] = [];
    if (depth < maxDepth) {
      const { min, max } = bounds;
      const [x, y, z] = sphere.center;
      for (let i = 0; i < 4; i++) {
        const cx = (i & 1 ? x + max[0] : min[0] + x) / 2;
        const cz = (i & 2 ? z + max[2] : min[2] + z) / 2;
        const above = terrainHeight(cx, cz) + (isBuilding(cx, cz) ? 0.8 : 0) >= y;
        const lower: Vec3 = [i & 1 ? x : min[0], above ? y : min[1], i & 2 ? z : min[2]];
        const upper: Vec3 = [i & 1 ? max[0] : x, above ? max[1] : y, i & 2 ? max[2] : z];
        children.push(node(depth + 1, { min: lower, max: upper }));
      }
    }
    return { id: String(seed), lodLevel: depth, bounds, sphere, error: 1.5 / 2 ** depth,
      content: { kind: 'synthetic', seed, depth, count }, children };
  }
  return { root: node(0, { min: [-12, -12, -12], max: [12, 12, 12] }), count: syntheticPointCount };
}

const terrainHeight = (x: number, z: number) => -1.1 + 0.46 * Math.sin(x * 0.59) + 0.42 * Math.cos(z * 0.55);
const isBuilding = (x: number, z: number) => Math.floor(x * 0.65) % 3 === 0 && Math.floor(z * 0.75) % 4 === 0;

export function generatePointChunk(chunk: SyntheticPointChunk, bounds: Bounds): Uint32Array<ArrayBuffer> {
  const words = new Uint32Array(chunk.count * 3);
  for (let i = 0; i < chunk.count; i++) {
    const grid = (Math.imul(i, 40503) + Math.imul(chunk.seed, 15313)) & 65535;
    // Odd samples of a dyadic X grid occupy a different lattice at each depth.
    const x = ((grid & 255) * 2 + 1) / 512;
    const z = ((grid >>> 8) + 0.5) / 256;
    const wx = bounds.min[0] + x * (bounds.max[0] - bounds.min[0]);
    const wz = bounds.min[2] + z * (bounds.max[2] - bounds.min[2]);
    const terrain = terrainHeight(wx, wz);
    const building = isBuilding(wx, wz);
    const height = terrain + (building ? ((grid >> 4) & 7) * 0.24 : (grid & 7) * 0.014);
    const y = Math.max(0, Math.min(1, (height - bounds.min[1]) / (bounds.max[1] - bounds.min[1])));
    packPoint(words, i, Math.round(x * 65535), Math.round(y * 65535), Math.round(z * 65535), building ? 6 : 2, 0,
      building ? rgba8(213, 186, 145) : rgba8(60 + (grid & 31), 149 + (grid & 31), 130));
  }
  return words;
}
