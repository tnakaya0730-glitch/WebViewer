/** Column-major WebGPU projection for a right-handed view looking along -Z. */
export function createReversedZPerspective(fovYRad: number, aspect: number, near: number): Float32Array<ArrayBuffer> {
  const focal = 1 / Math.tan(fovYRad / 2);
  return new Float32Array([
    focal / aspect, 0, 0, 0,
    0, focal, 0, 0,
    0, 0, 0, -1,
    0, 0, near, 0,
  ]);
}

/** Inverts the projection into right-handed view space; depth must be in (0, 1]. */
export function unprojectReversedZ(
  ndcX: number,
  ndcY: number,
  depth: number,
  fovYRad: number,
  aspect: number,
  near: number,
): Float64Array<ArrayBuffer> {
  if (!(depth > 0 && depth <= 1)) {
    throw new RangeError('Depth must be in (0, 1]. A depth of zero has no finite view-space point.');
  }
  const distance = near / depth;
  const yScale = Math.tan(fovYRad / 2);
  return new Float64Array([ndcX * distance * yScale * aspect, ndcY * distance * yScale, -distance]);
}
