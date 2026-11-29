import type { LodNode } from '../scene/streamingGeometry';
import type { CopcChunk, CopcHeader } from './copcLoader';

export interface SyntheticPointChunk {
  kind: 'synthetic';
  count: number;
  seed: number;
  depth: number;
}
export type PointChunk = SyntheticPointChunk | CopcChunk;
export type PointNode = LodNode<PointChunk>;
export interface PointOctree { root: PointNode; count: number; copcHeader?: CopcHeader }
