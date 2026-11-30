import { expect, it } from 'vitest';
import { applyAffine, composeLayerTransform, identityLayerTransform, localPosition, worldPosition,
  type Vec3 } from '../src/scene/layerTransform';
import { screenSpaceError } from '../src/scene/streamingGeometry';
import { Camera64 } from '../src/camera/camera64';
import { toView } from '../src/annotations/overlayMath';

function expectVec(actual: ArrayLike<number>, expected: ArrayLike<number>) {
  for (let i = 0; i < actual.length; i++) expect(actual[i]).toBeCloseTo(expected[i]!, 10);
}

it('preserves the pivot, applies intrinsic Y-X-Z rotations and composes with a Z-up base', () => {
  const transform = { pivot: [10, 20, 30] as Vec3, translation: [2, 3, 4] as Vec3,
    rotationDeg: [90, 90, 90] as Vec3, scale: 2 };
  expectVec(worldPosition(transform, transform.pivot), [12, 23, 34]);
  const zUp = { linear: new Float64Array([1, 0, 0, 0, 0, 1, 0, -1, 0]), translation: new Float64Array(transform.pivot) };
  const combined = composeLayerTransform(transform, zUp);
  // Y-X-Z in this case maps the local viewer Y basis to Z.
  expectVec(applyAffine(combined, [0, 0, 1]), [12, 23, 36]);
  expectVec(localPosition(transform, worldPosition(transform, [11, 23, 32])), [11, 23, 32]);
});

it('scales both the LOD sphere and its geometric error', () => {
  const transform = { ...identityLayerTransform(), translation: [0, 0, -100] as Vec3, scale: 2 };
  const center: Vec3 = [3, 2, 0];
  const original = screenSpaceError(0.3, { center, radius: 1 }, [3, 2, 10], 0.01, 800, Math.PI / 3);
  const moved = worldPosition(transform, center);
  const scaled = screenSpaceError(0.6, { center: moved, radius: 2 }, [moved[0], moved[1], moved[2] + 20], 0.01, 800, Math.PI / 3);
  expect(scaled).toBeCloseTo(original, 12);
});

it('keeps projected covariance and the SH local direction invariant under joint camera and layer rotation', () => {
  const transform = { ...identityLayerTransform(), rotationDeg: [63, 0, 0] as Vec3 };
  const camera = new Camera64(), rotated = new Camera64();
  camera.reset([0, 0, 0], 5);
  rotated.reset([0, 0, 0], 5, 63 * Math.PI / 180);
  const source: Vec3 = [0.4, 0.2, -0.8];
  const project = (point: Vec3, view: Camera64) => {
    const [x, y, z] = toView(point, view.position, view.rotation);
    return [x / -z, y / -z];
  };
  // CPU perspective differential applied to the three scaled covariance axes.
  const footprint = (moved: boolean) => {
    const point = (p: Vec3) => moved ? worldPosition(transform, p) : p;
    const view = moved ? rotated : camera;
    const center = project(point(source), view);
    const cov = [0, 0, 0];
    for (const [axis, scale] of [0.13, 0.41, 0.21].entries()) {
      const shifted: Vec3 = [...source];
      shifted[axis] = shifted[axis]! + scale * 1e-5;
      const [x, y] = project(point(shifted), view).map((value, i) => (value - center[i]!) / 1e-5);
      cov[0] = cov[0]! + x! * x!;
      cov[1] = cov[1]! + x! * y!;
      cov[2] = cov[2]! + y! * y!;
    }
    return cov;
  };
  expectVec(footprint(true), footprint(false));
  const relative = Array.from(rotated.position, (value, i) => worldPosition(transform, source)[i]! - value) as Vec3;
  expectVec(localPosition(transform, relative), Array.from(camera.position, (value, i) => source[i]! - value));
});
