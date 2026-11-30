import { expect, it } from 'vitest';
import { createViewerState, reduceViewerCommand } from '../src/api/reducer';
import { initialSettings } from '../src/api/settings';
import { clipNear, OVERLAY_CAPACITY, OverlayFrame, projectOverlay, toView } from '../src/annotations/overlayMath';

it('near-clips meter-space segments after subtracting a million-meter camera origin', () => {
  const origin = [1e7, 1e6, 0], rotation = [0, 0, 0, 1];
  const a = toView([1e7, 1e6 + 0.002, 0.01], origin, rotation);
  const b = toView([1e7 + 0.01, 1e6 + 0.004, -0.03], origin, rotation);
  const result = clipNear(a, b, 0.01)!;
  expect(result[0][0]).toBeCloseTo(0.005, 8);
  expect(result[0][1]).toBeCloseTo(0.003, 8);
  expect(result[0][2]).toBe(-0.01);
  expect(result[1]).toBe(b);
  expect(clipNear(a, a, 0.01)).toBeNull();
  expect(projectOverlay(a, 0.01, Math.PI / 3, 1)).toEqual([0, 0, 2]);
  expect(projectOverlay([1, 0, -0.01], 0.01, Math.PI / 3, 1)[2]).toBe(4);
});

it('only emits projection changes on frames with changed camera, canvas or overlays', () => {
  const original = createViewerState(initialSettings({}));
  const changed = reduceViewerCommand(original, { type: 'addAnnotation',
    pin: { id: 'marker', label: 'Marker', position: [0, 0, -1] } }).state;
  const view = { position: [0, 0, 0], rotation: [0, 0, 0, 1], width: 200, height: 100, dpr: 1, near: 0.01, fov: Math.PI / 3 };
  const overlays = new OverlayFrame();
  expect(overlays.prepare(original.snapshot, view, 1).packet).toBeNull();
  expect(overlays.prepare(changed.snapshot, view, 2).packet).toMatchObject({
    frameId: 2, keys: ['pin:marker'], ids: Uint32Array.of(0), uvFlags: Float32Array.of(0.5, 0.5, 1),
  });
  expect(overlays.prepare(changed.snapshot, view, 3).packet).toBeNull();
  expect(overlays.prepare(changed.snapshot, { ...view, dpr: 2 }, 4).packet?.frameId).toBe(4);
  expect(overlays.prepare(original.snapshot, view, 5).packet?.keys).toEqual([]);
});

it('fits both overlay limits and prioritizes visible labels at the clipped midpoint', () => {
  const { snapshot } = createViewerState(initialSettings({}));
  snapshot.annotations = Array.from({ length: 4096 }, (_, i) => ({
    id: 'pin-' + i, label: '', note: '', color: '#ffffff', position: [3, 0, -1], layerId: null, visible: true,
  }));
  snapshot.measurements = Array.from({ length: 1024 }, (_, i) => ({
    id: 'line-' + i, label: '', start: [0, 0, 1], end: [0.01, 0, -1], startLayerId: null, endLayerId: null,
    distanceM: 2, horizontalM: 0.01, deltaYM: 0, approximate: false, visible: true,
  }));
  const view = { position: [0, 0, 0], rotation: [0, 0, 0, 1], width: 100, height: 100, dpr: 1, near: 0.01, fov: Math.PI / 3 };
  const frame = new OverlayFrame().prepare(snapshot, view, 5);
  expect(frame.count).toBe(OVERLAY_CAPACITY);
  expect(frame.packet!.keys).toHaveLength(200);
  expect(frame.packet!.keys[0]).toBe('measurement:line-0');
  expect(frame.packet!.uvFlags[2]).toBe(1);
  expect(frame.packet!.uvFlags[0]).toBeCloseTo(projectOverlay([0.007525, 0, -0.505], view.near, view.fov, 1)[0], 7);
});
