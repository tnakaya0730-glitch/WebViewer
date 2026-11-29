import { describe, expect, it } from 'vitest';
import { createReversedZPerspective, unprojectReversedZ } from '../src/camera/projection';

const near = 0.1;
const aspect = 16 / 9;
const fov = Math.PI / 3;
const matrix = createReversedZPerspective(fov, aspect, near);

function project(x: number, y: number, z: number): [number, number, number] {
  const w = matrix[11]! * z;
  return [matrix[0]! * x / w, matrix[5]! * y / w, matrix[14]! / w];
}

describe('infinite reversed-Z projection', () => {
  it('maps the near plane to one and approaches zero at arbitrary distances', () => {
    expect(project(0, 0, -near)[2]).toBeCloseTo(1, 7);
    const far = project(0, 0, -1e12)[2];
    expect(far).toBeGreaterThan(0);
    expect(far).toBeLessThan(1e-12);
    expect(() => unprojectReversedZ(0, 0, 0, fov, aspect, near)).toThrow(RangeError);
  });

  it('retains one centimeter of separation at a five kilometer distance in float32 depth', () => {
    const front = Math.fround(project(0, 0, -5000)[2]);
    const behind = Math.fround(project(0, 0, -5000.01)[2]);
    expect(front).toBeGreaterThan(behind);
    const frontZ = unprojectReversedZ(0, 0, front, fov, aspect, near)[2]!;
    const backZ = unprojectReversedZ(0, 0, behind, fov, aspect, near)[2]!;
    expect(frontZ).toBeCloseTo(-5000, 3);
    expect(backZ).toBeCloseTo(-5000.01, 3);
    expect(frontZ - backZ).toBeCloseTo(0.01, 3);
  });

  it('round-trips off-axis view points', () => {
    const [ndcX, ndcY, depth] = project(390, -240, -5000);
    const [x, y, z] = unprojectReversedZ(ndcX, ndcY, depth, fov, aspect, near);
    expect(x).toBeCloseTo(390, 3);
    expect(y).toBeCloseTo(-240, 3);
    expect(z).toBeCloseTo(-5000, 3);
  });
});
