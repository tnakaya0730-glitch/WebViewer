export interface SplatStreamA {
  pos: readonly [number, number, number];
  colorOpacity: number;
}

export interface SplatStreamB {
  rot: number;
  scaleXY: number;
  scaleZ_shIdx: number;
  flags: number;
}

export const SplatLayoutConstants = {
  streamABytes: 16,
  streamBBytes: 16,
  coreBytes: 32,
  streamCSh3StrideBytes: 48,
  sh0RgbMin: -0.5,
  sh0RgbMax: 1.5,
  projectedBytesMin: 16,
  projectedBytesMax: 24,
  maxSigmaRadius: 3,
  minRadiusPx: 0.5,
} as const;

export interface SplatFillStats {
  visibleSplats: number;
  culledSplats: number;
  quadAreaPx: number;
}
