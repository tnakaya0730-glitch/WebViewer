import { expect, it } from 'vitest';
import { measurementDistances } from '../src/api/reducer';
import { chooseDepth, pickMatrix, pickPixel, splatPickReference, unprojectPixel } from '../src/picking/pickingMath';

it('uses far-to-near storage in reverse index order and observes the strict 50% boundary', () => {
  expect(splatPickReference([0.9, 0.5], [0.2, 0.3], 0)).toBe(0);
  expect(splatPickReference([0, 0.5], [0.2, 0.3], 0)).toBe(-1);
  expect(splatPickReference([0.65, 0.8, 0.99], [0.3, 0.3, 0.2], 0.2)).toBe(1);
  const alphas = Array.from({ length: 270 }, (_, i) => i === 255 || i === 256 ? 0.3 : 0);
  expect(splatPickReference(alphas, alphas.map(() => 0.02), 0)).toBe(255);
});

it('maps canvas fractions to pixel centers, preserving canvas aspect and flipped Y', () => {
  expect(pickPixel(0.999, 0.999, 5, 3)).toEqual([4, 2]);
  expect(Array.from(pickMatrix(2, 1, 5, 3))).toEqual([5, 3, 0, 0]);
  const frame = { frameId: 7, cameraPos64: Float64Array.of(1e7, 1e6, 0), cameraRot64: Float64Array.of(0, 0, 0, 1),
    fovYRad: Math.PI / 2, near: 0.01, canvasW: 10, canvasH: 7, internalW: 5, internalH: 4,
    activeScale: 0.5, splatGeneration: 1, targetsGeneration: 2 };
  const point = unprojectPixel(frame, 3, 0, 0.01);
  expect(point.worldPosition[0]).toBeCloseTo(1e7 + 0.4 * (10 / 7), 8);
  expect(point.worldPosition[1]).toBeCloseTo(1e6 + 0.75, 8);
  expect(point.worldPosition[2]).toBe(-1);
  expect(chooseDepth([0.9, 0, 0, 0, 0.1, 0, 0.95, 0, 0])).toBe(4);
  expect(chooseDepth([0.9, 0, 0, 0, 0, 0, 0.95, 0, 0])).toBe(6);
  expect(chooseDepth(new Float32Array(9))).toBe(-1);
});

it('retains millimeter distances and signed elevation at million-meter offsets', () => {
  for (const offset of [1e6, 1e7]) {
    const result = measurementDistances([offset, offset, offset], [offset + 0.003, offset - 0.004, offset + 0.004]);
    expect(result.horizontalM).toBeCloseTo(0.005, 8);
    expect(result.distanceM).toBeCloseTo(Math.sqrt(41) / 1000, 8);
    expect(result.deltaYM).toBeCloseTo(-0.004, 8);
  }
});
