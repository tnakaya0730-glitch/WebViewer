export interface ChunkTransform64 {
  /** Row-major linear part: layer ∘ CRS-to-ENU at the chunk origin ∘ chunk local. */
  linear: Float64Array;
  translation: Float64Array;
}

export interface VerticalDatumMeta {
  datum: string;
  geoidOffsetMeters?: number;
}

/** Column-major X rotation from Z-up coordinates into the viewer's Y-up world. */
export const viewerFromZUp = new Float64Array([1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1]);

export const DepthContractConstants = {
  format: 'depth32float',
  clearValue: 0,
  compare: 'greater',
  far: Infinity,
  ndcMin: 0,
  ndcMax: 1,
  sampleCount: 1,
  chunkMatrixBytes: 48,
  chunkLocalMaxMeters: 4_096,
  affineApproximationMaxMeters: 100,
  meshMask: 0,
  pointMask: 1,
} as const;
