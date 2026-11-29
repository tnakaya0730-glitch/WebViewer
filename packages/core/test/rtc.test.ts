import { describe, expect, it } from 'vitest';
import { Camera64 } from '../src/camera/camera64';
import type { ChunkTransform64 } from '../src/contracts/coordinates';
import { computeCameraRelativeMatrix } from '../src/scene/chunkTransform';
import { resetSyntheticCamera, writeSceneChunks } from '../src/scene/syntheticScenes';

describe('camera-relative chunk transforms', () => {
  it.each([100_000, 10_000_000] as const)('matches the f64 grid at a %s m offset', (jitterOffsetMeters) => {
    const camera = new Camera64();
    const settings = { scene: 'jitter', jitterOffsetMeters, useRtc: true } as const;
    resetSyntheticCamera(camera, settings);
    expect(camera.target[0]).toBe(jitterOffsetMeters);
    expect(camera.position[2]).toBeCloseTo(0.1, 12);
    camera.orbit(18, 28);
    const rtc = new Float32Array(12);
    const naive = new Float32Array(12);
    writeSceneChunks(settings, camera, rtc);
    writeSceneChunks({ ...settings, useRtc: false }, camera, naive);
    const rtcPositions = new Set<number>();
    const naivePositions = new Set<number>();
    let maxNaiveError = 0;
    for (let tick = -10; tick <= 10; tick++) {
      const local = tick * 0.001;
      const expected = (jitterOffsetMeters + local) - camera.position[0]!;
      const relative = Math.fround(rtc[3]! + Math.fround(local));
      const world = Math.fround(naive[3]! + Math.fround(local));
      const imprecise = Math.fround(world - Math.fround(camera.position[0]!));
      expect(Math.abs(relative - expected)).toBeLessThan(1e-7);
      rtcPositions.add(relative);
      naivePositions.add(imprecise);
      maxNaiveError = Math.max(maxNaiveError, Math.abs(imprecise - expected));
    }
    expect(rtcPositions.size).toBe(21);
    expect(naivePositions.size).toBe(jitterOffsetMeters === 100_000 ? 3 : 1);
    expect(maxNaiveError).toBeGreaterThan(0.001);
  });

  it('keeps millimeter translations at a world offset of ten million meters', () => {
    const chunk: ChunkTransform64 = {
      linear: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
      translation: new Float64Array([1e7 + 0.001, 1e7 - 0.002, 0]),
    };
    const camera = new Float64Array([1e7, 1e7, 1]);
    const relative = computeCameraRelativeMatrix(chunk, camera);
    expect(relative.byteLength).toBe(48);
    expect(relative[3]).toBeCloseTo(0.001, 8);
    expect(relative[7]).toBeCloseTo(-0.002, 8);
    expect(relative[11]).toBe(-1);
    expect(Math.fround(chunk.translation[0]!) - Math.fround(camera[0]!)).toBe(0);
    expect(Math.fround(chunk.translation[1]!) - Math.fround(camera[1]!)).toBe(0);
  });

  it('writes the row-major affine at the given offset without touching neighbors', () => {
    const chunk = {
      linear: new Float64Array([0, -2, 0, 2, 0, 0, 0, 0, 3]),
      translation: new Float64Array([20, 30, 40]),
    };
    const table = new Float32Array(24).fill(-1);
    computeCameraRelativeMatrix(chunk, [10, 10, 10], table, 12);
    expect([...table]).toEqual([
      ...Array<number>(12).fill(-1),
      0, -2, 0, 10, 2, 0, 0, 20, 0, 0, 3, 30,
    ]);
  });

  it('keeps the camera translation in f64 and the view matrix rotation-only', () => {
    const camera = new Camera64();
    camera.reset([1e7, 1e7, 0], 1, 0.4, 0.25);
    const zoomNear = camera.near;
    camera.zoom(100);
    expect(camera.near).toBeGreaterThan(zoomNear);
    expect(camera.position).toBeInstanceOf(Float64Array);
    expect(camera.target).toBeInstanceOf(Float64Array);
    expect(Math.hypot(...camera.rotation)).toBeCloseTo(1, 12);
    const view = camera.getViewRotationMatrix();
    expect([...view.slice(12)]).toEqual([0, 0, 0, 1]);
    const [x, y, z] = [0, 1, 2].map((i) => camera.target[i]! - camera.position[i]!);
    expect(view[0]! * x! + view[4]! * y! + view[8]! * z!).toBeCloseTo(0, 7);
    expect(view[1]! * x! + view[5]! * y! + view[9]! * z!).toBeCloseTo(0, 7);
    expect(view[2]! * x! + view[6]! * y! + view[10]! * z!).toBeLessThan(0);
  });

  it('clamps the dynamic near plane between 1 mm and 0.1 m', () => {
    const camera = new Camera64();
    camera.setOrbit(0, 0, 0.1);
    expect(camera.near).toBe(0.001);
    camera.setOrbit(0, 0, 30);
    expect(camera.near).toBe(0.03);
    camera.setOrbit(0, 0, 5_000);
    expect(camera.near).toBe(0.1);
  });
});
