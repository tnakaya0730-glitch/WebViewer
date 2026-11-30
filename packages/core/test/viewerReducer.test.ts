import { describe, expect, it } from 'vitest';
import { createViewerState, mergeSnapshotPatch, reduceViewerCommand } from '../src/api/reducer';
import { initialSettings } from '../src/api/settings';
import { worldPosition } from '../src/scene/layerTransform';
import { LayerManager } from '../src/scene/layerManager';
import { createSyntheticSplats } from '../src/splat/syntheticSplats';
import type { ViewerCommand } from '../src/api/types';

const mesh: ViewerCommand = { type: 'addLayer', kind: 'mesh', id: 'mesh', source: { type: 'synthetic', preset: 'city_hlod' } };
const initial = () => createViewerState(initialSettings({ scene: 'boxes' }));

describe('viewer reducer', () => {
  it('shares a serializable immutable snapshot and derives world bounds', () => {
    const original = initial();
    const added = reduceViewerCommand(original, mesh).state;
    expect(original.snapshot.layers).toEqual([]);
    const loaded = mergeSnapshotPatch(added, { layer: { id: 'mesh', status: 'ready', bounds: { min: [8, 0, 0], max: [10, 2, 2] } } });
    expect(loaded.snapshot.layers[0]?.transform.pivot).toEqual([9, 1, 1]);
    const transformed = reduceViewerCommand(loaded, { type: 'updateLayer', id: 'mesh',
      patch: { transform: { translation: [2, 3, 4], rotationDeg: [90, 0, 0], scale: 2 } } }).state;
    expect(transformed.snapshot.layers[0]?.bounds).toEqual({ min: [9, 2, 3], max: [13, 6, 7] });
    expect(JSON.parse(JSON.stringify(transformed.snapshot))).toEqual(transformed.snapshot);
    expect(loaded.snapshot.layers[0]?.bounds?.min).toEqual([8, 0, 0]);
  });

  it('rejects invalid arguments without mutating state or requesting effects', () => {
    const state = reduceViewerCommand(initial(), mesh).state;
    for (const value of [NaN, Infinity, -Infinity, -0.1, 1.001, '0.5', null, []]) {
      const out = reduceViewerCommand(state, { type: 'updateLayer', id: 'mesh', patch: { opacity: value } } as ViewerCommand);
      expect(out).toMatchObject({ state, effects: [], error: { code: 'invalid_argument' } });
      expect(out.state).toBe(state);
    }
    for (const command of [
      { ...mesh, id: 'bad id' },
      { ...mesh, id: 'a'.repeat(65) },
      { type: 'updateLayer', id: 'mesh', patch: { transform: { scale: 0.00099 } } },
      { type: 'updateLayer', id: 'mesh', patch: { transform: { scale: 1000.1 } } },
      { type: 'updateLayer', id: 'mesh', patch: { transform: { pivot: [0, 0, 0] } } },
      { type: 'addAnnotation', pin: { id: 'p', label: 'pin', color: '#fff', position: [0, 0, 0] } },
      { type: 'addAnnotation', pin: { id: 'p', label: 'あ'.repeat(129), position: [0, 0, 0] } },
      { type: 'addAnnotation', pin: { id: 'p', label: 'a', note: 'x'.repeat(4097), position: [0, 0, 0] } },
      { type: 'addMeasurement', id: 'm', start: [1, 2, 3], end: [0, 0, 0], distanceM: 1 },
      { type: 'cameraFlyTo', position: [0, 0, 0], target: [0, 0, 0.00001] },
      { type: 'pointerZoom', delta: -Infinity },
    ]) {
      expect(reduceViewerCommand(state, command as ViewerCommand)).toMatchObject({ state, effects: [], error: { code: 'invalid_argument' } });
    }
    expect(reduceViewerCommand(state, { type: 'setSettings', patch: { pointSizePx: 100 } }).state.snapshot.settings.pointSizePx).toBe(8);
  });

  it('reports all collection bounds and preserves legacy replacement semantics', () => {
    const state = reduceViewerCommand(initial(), mesh).state;
    const pin = { id: 'pin', label: '', color: '#ffffff', note: '', position: [0, 0, 0] as [number, number, number], layerId: null, visible: true };
    const measure = { id: 'measure', label: '', start: pin.position, end: pin.position,
      startLayerId: null, endLayerId: null, distanceM: 0, horizontalM: 0, deltaYM: 0, approximate: false, visible: true };
    const snapshot = { ...state.snapshot,
      layers: Array.from({ length: 256 }, (_, i) => ({ ...state.snapshot.layers[0]!, id: 'mesh-' + i })),
      annotations: Array.from({ length: 4096 }, (_, i) => ({ ...pin, id: 'pin-' + i })),
      measurements: Array.from({ length: 1024 }, (_, i) => ({ ...measure, id: 'measure-' + i })),
      bookmarks: Array.from({ length: 256 }, (_, i) => ({ id: 'view-' + i,
        name: '', position: pin.position, target: pin.position, fovYDeg: 60 })),
    };
    for (const command of [mesh, { type: 'addAnnotation', pin }, { type: 'addMeasurement', id: 'measure', start: pin.position, end: pin.position },
      { type: 'saveBookmark', id: 'view', name: 'View' }] as ViewerCommand[]) {
      expect(reduceViewerCommand({ ...state, snapshot }, command).error?.code).toBe('budget_exceeded');
    }
    const legacy = (name: string): ViewerCommand => ({ type: 'loadGlbFile', name, file: new Blob() });
    const loaded = reduceViewerCommand(state, legacy('one.glb')).state;
    const replaced = reduceViewerCommand(loaded, legacy('two.glb')).state;
    expect(replaced.snapshot.layers.map(({ name }) => name)).toEqual(['City HLOD', 'two.glb']);
  });

  it('bakes layer-local pins and measurement endpoints into the current world on removal', () => {
    let viewer = reduceViewerCommand(initial(), mesh).state;
    const send = (command: ViewerCommand) => { viewer = reduceViewerCommand(viewer, command).state; };
    send({ type: 'addAnnotation', pin: { id: 'p', label: '', position: [1, 0, 0], layerId: 'mesh' } });
    send({ type: 'addMeasurement', id: 'm', start: [1, 0, 0], end: [0, -1, 0], startLayerId: 'mesh', approximate: true });
    viewer = mergeSnapshotPatch(viewer, { layer: { id: 'mesh', status: 'ready', bounds: { min: [-1, -1, -1], max: [1, 1, 1] } } });
    send({ type: 'updateLayer', id: 'mesh', patch: { transform: { translation: [1, 2, 3], scale: 2 } } });
    expect(viewer.snapshot.annotations[0]).toMatchObject({ position: [3, 2, 3], localPosition: [1, 0, 0] });
    send({ type: 'removeLayer', id: 'mesh' });
    expect(viewer.snapshot.annotations[0]).toMatchObject({ position: [3, 2, 3], layerId: null });
    expect(viewer.snapshot.annotations[0]).not.toHaveProperty('localPosition');
    expect(viewer.snapshot.measurements[0]).toMatchObject({
      start: [3, 2, 3], startLayerId: null, deltaYM: -3, distanceM: Math.hypot(3, 3, 3), approximate: true,
    });
    expect(viewer.snapshot.measurements[0]).not.toHaveProperty('startLocal');
  });
});

it('isolates structural preparation, property updates and stale asynchronous load results', () => {
  const command: ViewerCommand = { type: 'addLayer', kind: 'splats', id: 'splat',
    source: { type: 'synthetic', preset: 'splats' } };
  const dataset = createSyntheticSplats(1, 0);
  const added = mergeSnapshotPatch(reduceViewerCommand(initial(), command).state, {
    layer: { id: 'splat', status: 'ready', bounds: dataset.bounds },
  });
  const manager = new LayerManager();
  manager.sync(added);
  manager.setDataset('splat', dataset);
  const list = manager.splatLayers, structure = manager.structureRevision, sort = manager.sortRevision;
  const opacity = reduceViewerCommand(added, { type: 'updateLayer', id: 'splat', patch: { opacity: 0.2 } }).state;
  manager.sync(opacity);
  expect(manager.splatLayers).toBe(list);
  expect(manager.structureRevision).toBe(structure);
  expect(manager.sortRevision).toBe(sort);
  const moved = reduceViewerCommand(opacity, { type: 'updateLayer', id: 'splat',
    patch: { transform: { translation: [0, 1, 0] } } }).state;
  manager.sync(moved);
  expect(manager.structureRevision).toBe(structure);
  expect(manager.sortRevision).toBe(sort + 1);
  const removed = reduceViewerCommand(moved, { type: 'removeLayer', id: 'splat' }).state;
  const readded = reduceViewerCommand(removed, command).state;
  manager.sync(readded);
  const stale = mergeSnapshotPatch(readded, { layer: { id: 'splat', status: 'ready', version: added.layerVersions.splat } });
  expect(stale).toBe(readded);
  expect(manager.splatLayers).toEqual([]);
});

it('rejects transforms before bounds exist and preserves attached world positions when initializing the pivot', () => {
  const added = reduceViewerCommand(initial(), mesh).state;
  const command: ViewerCommand = { type: 'updateLayer', id: 'mesh', patch: { transform: { scale: 2 } } };
  expect(reduceViewerCommand(added, command)).toMatchObject({ state: added, error: { code: 'busy' } });
  // Simulate a saved layer carrying a transform before its source metadata is restored.
  const saved = structuredClone(added);
  saved.snapshot.layers[0]!.transform.scale = 2;
  const pin: [number, number, number] = [21, 2, 3];
  const pinned = reduceViewerCommand(saved, { type: 'addAnnotation',
    pin: { id: 'pin', label: '', layerId: 'mesh', position: pin } }).state;
  const measured = reduceViewerCommand(pinned, { type: 'addMeasurement', id: 'line',
    label: '', start: pin, startLayerId: 'mesh', end: [0, 2, 3] }).state;
  const loaded = mergeSnapshotPatch(measured, { layer: { id: 'mesh', status: 'ready',
    bounds: { min: [10, 0, 0], max: [30, 2, 2] } } });
  const mark = loaded.snapshot.annotations[0]!;
  const line = loaded.snapshot.measurements[0]!;
  expect(loaded.snapshot.layers[0]!.transform.pivot).toEqual([20, 1, 1]);
  expect(mark.position).toEqual(pin);
  expect(mark.localPosition).not.toEqual(pinned.snapshot.annotations[0]!.localPosition);
  expect(worldPosition(loaded.snapshot.layers[0]!.transform, mark.localPosition!)).toEqual(pin);
  expect(line.start).toEqual(pin);
  expect(line.startLocal).toEqual(mark.localPosition);
  expect(line.distanceM).toBe(21);
  expect(reduceViewerCommand(loaded, command).error).toBeUndefined();
});
