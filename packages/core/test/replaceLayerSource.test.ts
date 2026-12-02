import { describe, expect, it, vi } from 'vitest';
import { createViewerState, mergeSnapshotPatch, reduceViewerCommand } from '../src/api/reducer';
import { initialSettings } from '../src/api/settings';
import type { ViewerCommand } from '../src/api/types';
import { Camera64 } from '../src/camera/camera64';
import { Renderer } from '../src/gpu/renderer';
import { RenderEngine } from '../src/host/renderEngine';
import type { HostEvents } from '../src/host/renderHost';
import { LayerManager } from '../src/scene/layerManager';
import { createSyntheticSplats } from '../src/splat/syntheticSplats';

const initial = () => initialSettings({ scene: 'boxes' });
const add = { type: 'addLayer', id: 'model', kind: 'splats', source: { type: 'synthetic', preset: 'splats' } } as const;
const replacement = { type: 'replaceLayerSource', id: 'model', name: 'Optimized',
  source: { type: 'url', url: '/new.sog' } } as const;

describe('replaceLayerSource', () => {
  it('preserves slot, status during loading, pose, attachments and latest properties through cutover', () => {
    const original = createSyntheticSplats(2, 0);
    const optimized = createSyntheticSplats(4, 0);
    const manager = new LayerManager();
    let state = createViewerState(initial());
    const dispatch = (command: ViewerCommand) => { state = reduceViewerCommand(state, command).state; };
    dispatch({ ...add, id: 'first' });
    dispatch(add);
    const version = state.layerVersions.model;
    state = mergeSnapshotPatch(state, { layer: { id: 'model', status: 'ready', bounds: { min: [8, 2, 0], max: [12, 6, 4] } } });
    manager.sync(state);
    dispatch({ type: 'removeLayer', id: 'first' });
    dispatch({ type: 'updateLayer', id: 'model', patch: { opacity: 0.6, visible: false, pickable: false,
      transform: { translation: [1, 2, 3], rotationDeg: [10, 80, -10], scale: 0.6 } } });
    dispatch({ type: 'addAnnotation', pin: { id: 'pin', label: 'Attached', position: [10, 4, 2], layerId: 'model' } });
    dispatch({ type: 'addMeasurement', id: 'measure', start: [10, 4, 2], end: [11, 5, 3],
      startLayerId: 'model', endLayerId: 'model' });
    const originalSnapshot = state.snapshot;
    manager.sync(state);
    manager.setDataset('model', original);
    expect(reduceViewerCommand(state, replacement)).toEqual({ state, effects: [] });
    expect(reduceViewerCommand(state, { ...replacement, id: 'absent' }).error?.code).toBe('not_found');
    dispatch({ type: 'updateLayer', id: 'model', patch: { opacity: 0.37 } });
    manager.sync(state);
    const next = mergeSnapshotPatch(state, { layer: { id: 'model', version, status: 'ready', replacement: true,
      bounds: { min: [-10, -12, -14], max: [30, 3, 8] }, name: replacement.name, source: 'url' } });
    const staged = manager.withReplacement(next, 'model', optimized);

    expect(manager.getDataset('model')).toBe(original);
    expect(staged.getDataset('model')).toBe(optimized);
    expect(manager.splatLayers[0]?.layerSlot).toBe(1);
    expect(staged.splatLayers[0]?.layerSlot).toBe(1);
    expect(next.snapshot.layers[0]).toMatchObject({ id: 'model', status: 'ready', name: 'Optimized', opacity: 0.37,
      visible: false, pickable: false, transform: { pivot: [10, 4, 2] } });
    expect(next.snapshot.layers[0]?.transform).toBe(originalSnapshot.layers[0]?.transform);
    expect(next.snapshot.annotations).toBe(originalSnapshot.annotations);
    expect(next.snapshot.measurements).toBe(originalSnapshot.measurements);
    expect(next.snapshot.camera).toBe(originalSnapshot.camera);
  });

  it('reports errors and leaves the original engine dataset and snapshot untouched', async () => {
    const events = {
      assetLoad: vi.fn<HostEvents['assetLoad']>(), commandResult: vi.fn<HostEvents['commandResult']>(),
      snapshotPatch: vi.fn<HostEvents['snapshotPatch']>(), cameraChange: vi.fn<HostEvents['cameraChange']>(),
      telemetry: vi.fn(), benchmark: vi.fn(), capabilities: vi.fn(), pickResult: vi.fn(),
      overlayProjections: vi.fn(), cameraAnimationEnd: vi.fn(),
    };
    const engine = new RenderEngine({ hostModeRequested: 'main', hostModeActual: 'main', limitsMode: 'default',
      powerPreference: 'low' }, initial(), events, null, [], 'https://example.test/');
    try {
      engine.dispatch({ type: 'addLayer', id: 'model', kind: 'mesh', source: { type: 'synthetic', preset: 'city_hlod' } });
      events.snapshotPatch.mockClear();
      engine.dispatch({ ...replacement, commandId: 'bad', source: { type: 'file', name: 'broken.glb', file: new Blob(['broken']) } });
      await vi.waitFor(() => expect(events.commandResult).toHaveBeenCalledWith(expect.objectContaining({ commandId: 'bad', ok: false })));
      expect(events.assetLoad).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, layerId: 'model', name: 'Optimized' }));
      expect(events.snapshotPatch).not.toHaveBeenCalled();
      expect(events.cameraChange).not.toHaveBeenCalled();
      engine.dispatch({ type: 'updateLayer', commandId: 'old-model', id: 'model', patch: { transform: { scale: 2 } } });
      expect(events.commandResult).toHaveBeenLastCalledWith({ commandId: 'old-model', ok: true });
    } finally {
      engine.dispose();
    }
  });

  it('initializes the pivot when the replaced source never provided bounds', () => {
    const state = reduceViewerCommand(createViewerState(initial()), add).state;
    const failed = mergeSnapshotPatch(state, { layer: { id: 'model', status: 'error', error: 'Missing source' } });
    const recovered = mergeSnapshotPatch(failed, { layer: { id: 'model', status: 'ready', replacement: true,
      bounds: { min: [10, 20, 30], max: [12, 24, 36] }, error: undefined } });
    expect(recovered.snapshot.layers.find((entry) => entry.id === 'model')?.transform.pivot).toEqual([11, 22, 33]);
  });

  it('allows a drawable coarse cut at the preview replacement deadline', () => {
    const viewer = reduceViewerCommand(createViewerState(initial()), add).state;
    const state = viewer.snapshot.layers[0]!;
    const layer = { id: state.id, layerSlot: 0, dataset: createSyntheticSplats(2, 0), legacy: false, preset: false };
    const camera = new Camera64();
    const pipeline = {
      uploadStreamingPages: () => 0, retainReplacementQuality: vi.fn(),
      hasLayerContent: vi.fn(() => true),
      replacementQuality: () => ({ residentSplats: 2, plannedResidentSplats: 10, remainingDetail: true }),
    };
    const renderer = { stagedSplat: { pipeline }, warmSplats: () => {} } as unknown as Renderer;
    const check = (deadlineReached: boolean) => Renderer.prototype.advanceReplacement.call(renderer, layer, state,
      camera, initial(), 100, 100, 0, () => {}, () => {},
      { count: 8, states: new Map([[layer.layerSlot, state]]), deadlineReached });
    expect(check(false)).toBe(false);
    expect(check(true)).toBe(true);
    expect(pipeline.retainReplacementQuality).toHaveBeenCalledExactlyOnceWith(camera);
    pipeline.hasLayerContent.mockReturnValue(false);
    expect(check(true)).toBe(false);
  });
});
