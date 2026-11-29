import type { ChunkTransform64 } from '../contracts/coordinates';

/** Packs three aligned vec4 rows for the WGSL storage buffer, subtracting in f64. */
export function computeCameraRelativeMatrix(
  chunk: ChunkTransform64,
  cameraPos64: ArrayLike<number>,
  out = new Float32Array(12),
  offset = 0,
): Float32Array<ArrayBuffer> {
  for (let row = 0; row < 3; row++) {
    const input = row * 3;
    const output = offset + row * 4;
    out[output] = chunk.linear[input]!;
    out[output + 1] = chunk.linear[input + 1]!;
    out[output + 2] = chunk.linear[input + 2]!;
    out[output + 3] = chunk.translation[row]! - cameraPos64[row]!;
  }
  return out;
}
