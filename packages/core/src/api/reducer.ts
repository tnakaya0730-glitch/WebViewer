import type {
  AddLayerSource, AnnotationPin, CameraBookmark, CameraStateSnapshot, CommandErrorCode, DistanceMeasurement, LayerState, ViewerCommand, ViewerSettings, ViewerSnapshot,
} from './types';
import { mergeSettings } from './settings';
import { Camera64 } from '../camera/camera64';
import { orbitFromPosition, orbitPosition } from '../camera/cameraAnimator';
import { resetSyntheticCamera } from '../scene/syntheticScenes';
import { identityLayerTransform, localPosition, worldPosition, transformBounds, type Bounds, type Vec3 } from '../scene/layerTransform';

const idPattern = /^[A-Za-z0-9_-]{1,64}$/;
const colorPattern = /^#[0-9a-fA-F]{6}$/;
const presetNames = { points: 'Point octree', mesh: 'City HLOD', splats: 'Splats' };
const syntheticKinds = { point_octree: 'points', city_hlod: 'mesh', splats: 'splats' } as const;
const limits = { layers: 256, annotations: 4096, measurements: 1024, bookmarks: 256 } as const;

export interface ViewerState {
  snapshot: ViewerSnapshot;
  baseBounds: Readonly<Record<string, Bounds>>;
  layerVersions: Readonly<Record<string, number>>;
  nextLayerVersion: number;
  presets: Readonly<Partial<Record<LayerState['kind'], string>>>;
  legacy: Readonly<Partial<Record<LayerState['kind'], string>>>;
}
type Effect = 'structure' | 'properties' | 'overlays' | 'camera' | 'pick';
type Problem = { code: CommandErrorCode; message: string };
export interface Reduction { state: ViewerState; effects: Effect[]; error?: Problem }

function presetLayers(scene: ViewerSettings['scene']): LayerState['kind'][] {
  switch (scene) {
    case 'point_octree': return ['points'];
    case 'city_hlod': return ['mesh'];
    case 'splats': return ['splats'];
    case 'splats_occluded': return ['splats', 'mesh'];
    case 'integrated': return ['points', 'mesh', 'splats'];
    default: return [];
  }
}

function layer(id: string, name: string, kind: LayerState['kind'], source: LayerState['source']): LayerState {
  return { id, name, kind, source, status: 'loading', visible: true, pickable: true, opacity: 1,
    transform: identityLayerTransform(), capabilities: { opacity: true, transform: true, pick: true }, bounds: null };
}

function freeId(layers: LayerState[], prefix: string): string {
  let id = prefix;
  for (let suffix = 1; layers.some((entry) => entry.id === id); suffix++) id = prefix + '-' + suffix;
  return id;
}

function withLayer(state: ViewerState, entry: LayerState): ViewerState {
  const version = state.nextLayerVersion;
  return { ...state, nextLayerVersion: version + 1, layerVersions: { ...state.layerVersions, [entry.id]: version },
    snapshot: { ...state.snapshot, layers: [...state.snapshot.layers, entry] } };
}

function withPresets(state: ViewerState, scene: ViewerSettings['scene']): ViewerState {
  for (const id of Object.values(state.presets)) state = detachLayer(state, id);
  const presets: Partial<Record<LayerState['kind'], string>> = {};
  for (const kind of presetLayers(scene)) {
    if (state.legacy[kind]) continue;
    if (state.snapshot.layers.length >= limits.layers) break;
    const id = freeId(state.snapshot.layers, 'preset-' + kind);
    state = withLayer(state, layer(id, scene === 'splats_occluded' && kind === 'mesh' ? 'Occlusion boxes' : presetNames[kind], kind, 'synthetic'));
    presets[kind] = id;
  }
  return { ...state, presets };
}

export function createViewerState(settings: ViewerSettings, camera?: CameraStateSnapshot): ViewerState {
  if (!camera) {
    const initial = new Camera64();
    resetSyntheticCamera(initial, settings);
    camera = initial.snapshot();
  }
  return withPresets({ baseBounds: {}, layerVersions: {}, nextLayerVersion: 1, legacy: {}, presets: {}, snapshot: {
    schemaVersion: 1, revision: 0, coordinateSystem: 'viewer-y-up-meters', camera, settings,
    layers: [], annotations: [], measurements: [], bookmarks: [],
  } }, settings.scene);
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const idValid = (value: unknown): value is string => typeof value === 'string' && idPattern.test(value);
const vecValid = (value: unknown): value is Vec3 => Array.isArray(value) && value.length === 3 && [0, 1, 2].every((i) => finite(value[i]));
const textValid = (value: unknown, max = 128): value is string => typeof value === 'string' && [...value].length <= max;
const colorValid = (value: unknown): value is string => typeof value === 'string' && colorPattern.test(value);
const boolValid = (value: unknown): value is boolean => typeof value === 'boolean';
const optional = (value: unknown, check: (x: unknown) => boolean) => value === undefined || check(value);
const nullableId = (value: unknown) => value === null || idValid(value);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value: unknown, keys: string[]): boolean => record(value) && Object.keys(value).every((key) => keys.includes(key));
const inRange = (min: number, max: number) => (value: unknown) => finite(value) && value >= min && value <= max;
const durationValid = inRange(0, 5000);
const positive = (value: unknown): boolean => finite(value) && value > 0;
const normalized = inRange(0, 1);
const moveAxis = inRange(-1, 1);
const moveSpeedMultiplier = (value: unknown): boolean => finite(value) && value > 0 && value <= 20;
const screenValid = (value: unknown): boolean =>
  record(value) && onlyKeys(value, ['u', 'v']) && normalized(value.u) && normalized(value.v);
const fileValid = (value: unknown): value is Blob => typeof Blob !== 'undefined' && value instanceof Blob;
const urlValid = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;
const previewCountValid = (value: unknown): boolean => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const plyJobIdValid = (value: unknown): boolean => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
function sourceValid(source: AddLayerSource, kind?: LayerState['kind']): boolean {
  if (!record(source)) return false;
  if (source.type === 'synthetic') return Object.hasOwn(syntheticKinds, source.preset) && (!kind || syntheticKinds[source.preset] === kind);
  if (!optional(source.maxPreviewSplats, previewCountValid) || !optional(source.plyJobId, plyJobIdValid)) return false;
  if (source.type === 'url') return urlValid(source.url);
  return source.type === 'file' && textValid(source.name, 4096) && fileValid(source.file);
}
const removeAt = <T extends { id: string }>(items: T[], id: string) => items.filter((item) => item.id !== id);
const replaceAt = <T extends { id: string }>(items: T[], next: T) => items.map((item) => item.id === next.id ? next : item);

export function measurementDistances(start: Vec3, end: Vec3) {
  const dx = end[0] - start[0], deltaYM = end[1] - start[1], dz = end[2] - start[2];
  return { distanceM: Math.hypot(dx, deltaYM, dz), horizontalM: Math.hypot(dx, dz), deltaYM };
}

function attached(state: ViewerState, changed: LayerState, preserveWorld = false): ViewerSnapshot {
  const prior = state.snapshot.layers.find((entry) => entry.id === changed.id);
  const layers = replaceAt(state.snapshot.layers, changed);
  if (prior?.transform === changed.transform) return { ...state.snapshot, layers };
  const annotations = state.snapshot.annotations.map((pin) => {
    if (pin.layerId !== changed.id) return pin;
    if (preserveWorld) return { ...pin, localPosition: localPosition(changed.transform, pin.position) };
    return pin.localPosition ? { ...pin, position: worldPosition(changed.transform, pin.localPosition) } : pin;
  });
  const measurements = state.snapshot.measurements.map((item) => {
    if (preserveWorld) {
      const start = item.startLayerId === changed.id;
      const end = item.endLayerId === changed.id;
      if (!start && !end) return item;
      return { ...item, ...(start && { startLocal: localPosition(changed.transform, item.start) }),
        ...(end && { endLocal: localPosition(changed.transform, item.end) }) };
    }
    const start = item.startLayerId === changed.id && item.startLocal ? worldPosition(changed.transform, item.startLocal) : item.start;
    const end = item.endLayerId === changed.id && item.endLocal ? worldPosition(changed.transform, item.endLocal) : item.end;
    return start === item.start && end === item.end ? item : { ...item, start, end, ...measurementDistances(start, end) };
  });
  return { ...state.snapshot, layers,
    annotations: annotations.every((entry, i) => entry === state.snapshot.annotations[i]) ? state.snapshot.annotations : annotations,
    measurements: measurements.every((entry, i) => entry === state.snapshot.measurements[i]) ? state.snapshot.measurements : measurements,
  };
}

function detachLayer(state: ViewerState, id: string): ViewerState {
  const { [id]: _, ...baseBounds } = state.baseBounds;
  const { [id]: version, ...layerVersions } = state.layerVersions;
  const legacy = { ...state.legacy };
  const presets = { ...state.presets };
  for (const kind of ['points', 'mesh', 'splats'] as const) {
    if (legacy[kind] === id) delete legacy[kind];
    if (presets[kind] === id) delete presets[kind];
  }
  return { ...state, baseBounds, layerVersions, legacy, presets, snapshot: {
    ...state.snapshot, layers: removeAt(state.snapshot.layers, id),
    annotations: state.snapshot.annotations.map((pin) => {
      if (pin.layerId !== id) return pin;
      const { localPosition: _, ...world } = pin;
      return { ...world, layerId: null };
    }),
    measurements: state.snapshot.measurements.map((item) => {
      if (item.startLayerId !== id && item.endLayerId !== id) return item;
      const next = { ...item };
      if (item.startLayerId === id) { next.startLayerId = null; delete next.startLocal; }
      if (item.endLayerId === id) { next.endLayerId = null; delete next.endLocal; }
      return next;
    }),
  } };
}

export type LayerLoadPatch = Pick<LayerState, 'id' | 'status'> & {
  version?: number; bounds?: Bounds; error?: string; verticalDatum?: LayerState['verticalDatum']; kind?: LayerState['kind'];
  source?: LayerState['source']; name?: string; replacement?: true;
};
export type SnapshotPatch = { layer?: LayerLoadPatch; camera?: CameraStateSnapshot; cameraSettled?: true; bookmark?: CameraBookmark };

export function mergeSnapshotPatch(state: ViewerState, patch: SnapshotPatch): ViewerState {
  if (patch.layer) {
    const { id, bounds, version, replacement, ...properties } = patch.layer;
    const previous = state.snapshot.layers.find((entry) => entry.id === id);
    if (previous && (version === undefined || version === state.layerVersions[id])) {
      const transform = bounds && !previous.bounds ? { ...previous.transform,
        pivot: bounds.min.map((value, i) => value / 2 + bounds.max[i]! / 2) as Vec3 } : previous.transform;
      const changed = { ...previous, ...properties, transform,
        bounds: bounds ? transformBounds(transform, bounds) : previous.bounds };
      state = { ...state, baseBounds: bounds ? { ...state.baseBounds, [id]: bounds } : state.baseBounds, snapshot: attached(state, changed, !replacement && !!bounds && previous.bounds === null) };
    }
  }
  if (patch.bookmark && state.snapshot.bookmarks.some((bookmark) => bookmark.id === patch.bookmark!.id)) {
    state = { ...state, snapshot: { ...state.snapshot, bookmarks: replaceAt(state.snapshot.bookmarks, patch.bookmark) } };
  }
  if (patch.camera) state = { ...state, snapshot: { ...state.snapshot, camera: patch.camera } };
  return state;
}

export const legacyLayerId = (kind: LayerState['kind']) => 'legacy-' + kind;

export function reduceViewerCommand(state: ViewerState, command: ViewerCommand): Reduction {
  const snapshot = state.snapshot;
  const result = (next: Partial<ViewerSnapshot>, ...effects: Effect[]): Reduction =>
    ({ state: { ...state, snapshot: { ...snapshot, ...next } }, effects });
  const fail = (code: CommandErrorCode, message: string): Reduction => ({ state, effects: [], error: { code, message } });
  const invalid = () => fail('invalid_argument', 'Invalid ' + command.type + ' arguments.');
  const missing = () => fail('not_found', 'The requested item does not exist.');
  const limit = () => fail('budget_exceeded', 'The collection limit has been reached.');
  const unchanged = (...effects: Effect[]): Reduction => ({ state, effects });
  const getLayer = (id: string | null | undefined) => snapshot.layers.find((entry) => entry.id === id);
  if (!optional(command.commandId, idValid)) return invalid();
  if ('id' in command && !optional(command.id, idValid)) return invalid();
  if ('durationMs' in command && !optional(command.durationMs, durationValid)) return invalid();
  if ('requestId' in command && !optional(command.requestId, idValid)) return invalid();
  switch (command.type) {
    case 'setSettings': {
      if (!record(command.patch)) return invalid();
      const settings = mergeSettings(snapshot.settings, command.patch);
      const next = result({ settings });
      if (settings.scene !== snapshot.settings.scene) return { state: withPresets(next.state, settings.scene), effects: ['structure', 'camera'] };
      return next;
    }
    case 'addLayer': {
      const { id, kind, name, source, focus } = command;
      if (!idValid(id) || !Object.hasOwn(presetNames, kind) || !optional(name, textValid) ||
          !optional(focus, boolValid) || !sourceValid(source, kind)) return invalid();
      if (getLayer(id)) return invalid();
      if (snapshot.layers.length >= limits.layers) return limit();
      return { state: withLayer(state, layer(id, name ?? (source.type === 'file' ? source.name.slice(0, 128) : presetNames[kind]), kind, source.type)),
        effects: ['structure'] };
    }
    case 'replaceLayerSource':
      if (!idValid(command.id) || !optional(command.name, textValid) || !sourceValid(command.source)) return invalid();
      return getLayer(command.id) ? unchanged() : missing();
    case 'updateLayer': {
      const { id, patch } = command;
      const t = patch?.transform;
      if (!idValid(id) || !onlyKeys(patch, ['visible', 'pickable', 'opacity', 'name', 'transform']) ||
        !optional(patch.visible, boolValid) || !optional(patch.pickable, boolValid) ||
        !optional(patch.opacity, inRange(0, 1)) || !optional(patch.name, textValid) ||
        (t !== undefined && (!onlyKeys(t, ['translation', 'rotationDeg', 'scale']) ||
        !optional(t.translation, vecValid) || !optional(t.rotationDeg, vecValid) || !optional(t.scale, inRange(1e-3, 1e3))))) return invalid();
      const old = getLayer(id);
      if (!old) return missing();
      if (t && old.bounds === null) return fail('busy', 'The layer bounds are still unavailable.');
      const moved = t && ((t.scale !== undefined && t.scale !== old.transform.scale) ||
        t.translation?.some((value, i) => value !== old.transform.translation[i]) ||
        t.rotationDeg?.some((value, i) => value !== old.transform.rotationDeg[i]));
      const transform = moved ? { pivot: old.transform.pivot, translation: t.translation ? [...t.translation] as Vec3 : old.transform.translation,
        rotationDeg: t.rotationDeg ? [...t.rotationDeg] as Vec3 : old.transform.rotationDeg, scale: t.scale ?? old.transform.scale } : old.transform;
      const base = state.baseBounds[id];
      const changed = { ...old, visible: patch.visible ?? old.visible, pickable: patch.pickable ?? old.pickable,
        opacity: patch.opacity ?? old.opacity, name: patch.name ?? old.name, transform,
        bounds: moved && Object.hasOwn(state.baseBounds, id) && base ? transformBounds(transform, base) : old.bounds };
      if (changed.visible === old.visible && changed.pickable === old.pickable && changed.name === old.name &&
          changed.opacity === old.opacity && !moved) return unchanged();
      const next = attached(state, changed);
      if ((changed.bounds && (!vecValid(changed.bounds.min) || !vecValid(changed.bounds.max))) ||
        next.annotations.some((pin) => !vecValid(pin.position)) ||
        next.measurements.some((m) => !finite(m.distanceM))) return invalid();
      return { state: { ...state, snapshot: next }, effects: ['properties'] };
    }
    case 'cancelLayerReplacement':
      if (!idValid(command.id) || !textValid(command.replacementCommandId)) return invalid();
      return snapshot.layers.some(({ id }) => id === command.id) ? unchanged() : missing();
    case 'removeLayer':
      if (!idValid(command.id)) return invalid();
      return getLayer(command.id) ? { state: detachLayer(state, command.id), effects: ['structure', 'overlays'] } : missing();
    case 'focusLayer': {
      if (!idValid(command.id)) return invalid();
      const entry = getLayer(command.id);
      return !entry ? missing() : entry.bounds ? unchanged('camera') : fail('busy', 'The layer bounds are still unavailable.');
    }
    case 'pick':
      return idValid(command.requestId) && finite(command.u) && finite(command.v) ? unchanged('pick') : invalid();
    case 'addAnnotation': {
      const p = command.pin;
      if (!onlyKeys(p, ['id', 'label', 'note', 'color', 'position', 'layerId', 'visible']) || !idValid(p.id) ||
        !textValid(p.label) || !optional(p.note, (x) => textValid(x, 4096)) || !optional(p.color, colorValid) ||
        !vecValid(p.position) || !optional(p.layerId, nullableId) || !optional(p.visible, boolValid) ||
        snapshot.annotations.some((item) => item.id === p.id)) return invalid();
      if (snapshot.annotations.length >= limits.annotations) return limit();
      const owner = getLayer(p.layerId);
      if (p.layerId && !owner) return missing();
      const position: Vec3 = [...p.position];
      const pin: AnnotationPin = { id: p.id, label: p.label, note: p.note ?? '', color: p.color ?? '#ffffff',
        position, layerId: p.layerId ?? null, visible: p.visible ?? true };
      if (owner) {
        pin.localPosition = localPosition(owner.transform, position);
        if (!vecValid(pin.localPosition)) return invalid();
      }
      return result({ annotations: [...snapshot.annotations, pin] }, 'overlays');
    }
    case 'updateAnnotation': {
      const { id, patch } = command;
      if (!idValid(id) || !onlyKeys(patch, ['label', 'note', 'color', 'position', 'visible']) || !optional(patch.label, textValid) ||
        !optional(patch.note, (x) => textValid(x, 4096)) || !optional(patch.color, colorValid) ||
        !optional(patch.position, vecValid) || !optional(patch.visible, boolValid)) return invalid();
      const pin = snapshot.annotations.find((item) => item.id === id);
      if (!pin) return missing();
      const position: Vec3 = patch.position ? [...patch.position] : pin.position;
      const next = { ...pin, label: patch.label ?? pin.label, note: patch.note ?? pin.note, color: patch.color ?? pin.color,
        visible: patch.visible ?? pin.visible, position };
      const owner = getLayer(pin.layerId);
      if (owner && patch.position) {
        next.localPosition = localPosition(owner.transform, position);
        if (!vecValid(next.localPosition)) return invalid();
      }
      return result({ annotations: replaceAt(snapshot.annotations, next) }, 'overlays');
    }
    case 'removeAnnotation':
    case 'focusAnnotation':
      if (!idValid(command.id)) return invalid();
      if (!snapshot.annotations.some((item) => item.id === command.id)) return missing();
      return command.type === 'focusAnnotation' ? unchanged('camera')
        : result({ annotations: removeAt(snapshot.annotations, command.id) }, 'overlays');
    case 'addMeasurement': {
      if (!onlyKeys(command, ['type', 'commandId', 'id', 'label', 'start', 'end', 'startLayerId', 'endLayerId', 'approximate']) ||
        !idValid(command.id) || !optional(command.label, textValid) || !vecValid(command.start) || !vecValid(command.end) ||
        !optional(command.startLayerId, nullableId) || !optional(command.endLayerId, nullableId) || !optional(command.approximate, boolValid) ||
        snapshot.measurements.some((item) => item.id === command.id)) return invalid();
      if (snapshot.measurements.length >= limits.measurements) return limit();
      const startLayer = getLayer(command.startLayerId), endLayer = getLayer(command.endLayerId);
      if ((command.startLayerId && !startLayer) || (command.endLayerId && !endLayer)) return missing();
      const start: Vec3 = [...command.start], end: Vec3 = [...command.end];
      const measurement: DistanceMeasurement = { id: command.id, label: command.label ?? '',
        start, end, startLayerId: command.startLayerId ?? null, endLayerId: command.endLayerId ?? null,
        ...measurementDistances(start, end), visible: true,
        approximate: command.approximate === true || startLayer?.kind === 'splats' || endLayer?.kind === 'splats' };
      if (startLayer) measurement.startLocal = localPosition(startLayer.transform, start);
      if (endLayer) measurement.endLocal = localPosition(endLayer.transform, end);
      if (!finite(measurement.distanceM) || !optional(measurement.startLocal, vecValid) || !optional(measurement.endLocal, vecValid)) return invalid();
      return result({ measurements: [...snapshot.measurements, measurement] }, 'overlays');
    }
    case 'removeMeasurement':
      if (!idValid(command.id)) return invalid();
      return snapshot.measurements.some((item) => item.id === command.id)
        ? result({ measurements: removeAt(snapshot.measurements, command.id) }, 'overlays') : missing();
    case 'clearMeasurements':
      return snapshot.measurements.length ? result({ measurements: [] }, 'overlays') : unchanged();
    case 'saveBookmark': {
      const { id, name } = command;
      if (!onlyKeys(command, ['type', 'commandId', 'id', 'name']) || !idValid(id) || !textValid(name) || snapshot.bookmarks.some((item) => item.id === id)) return invalid();
      if (snapshot.bookmarks.length >= limits.bookmarks) return limit();
      return result({ bookmarks: [...snapshot.bookmarks, { id, name, position: orbitPosition(snapshot.camera),
        target: [...snapshot.camera.target], fovYDeg: 60 }] });
    }
    case 'goToBookmark':
    case 'removeBookmark':
      if (!idValid(command.id)) return invalid();
      if (!snapshot.bookmarks.some((item) => item.id === command.id)) return missing();
      return command.type === 'goToBookmark' ? unchanged('camera') : result({ bookmarks: removeAt(snapshot.bookmarks, command.id) });
    case 'cameraFlyTo':
      return onlyKeys(command, ['type', 'commandId', 'requestId', 'position', 'target', 'durationMs']) &&
        vecValid(command.position) && vecValid(command.target) && orbitFromPosition(command.position, command.target) ? unchanged('camera') : invalid();
    case 'cameraFocusPoint':
      return onlyKeys(command, ['type', 'commandId', 'requestId', 'point', 'distance', 'durationMs']) &&
        vecValid(command.point) && optional(command.distance, positive) ? unchanged('camera') : invalid();
    case 'loadSplatFile':
    case 'loadGlbFile':
    case 'loadCopcUrl':
    case 'loadTilesetUrl': {
      const file = 'file' in command;
      if (file ? !textValid(command.name, 4096) || !fileValid(command.file) : !urlValid(command.url)) return invalid();
      if (command.type === 'loadSplatFile' && (!optional(command.maxPreviewSplats, previewCountValid) ||
          !optional(command.plyJobId, plyJobIdValid))) return invalid();
      const kind = command.type === 'loadSplatFile' ? 'splats' : command.type === 'loadCopcUrl' ? 'points' : 'mesh';
      const previous = state.legacy[kind] ?? state.presets[kind];
      if (previous) state = detachLayer(state, previous);
      else if (snapshot.layers.length >= limits.layers) return limit();
      const id = freeId(state.snapshot.layers, legacyLayerId(kind));
      const entry = layer(id, (file ? command.name : command.url).slice(0, 128), kind, file ? 'file' : 'url');
      return { state: { ...withLayer(state, entry), legacy: { ...state.legacy, [kind]: id } }, effects: ['structure'] };
    }
    case 'clearLoadedSplat':
    case 'clearLoadedSceneAssets': {
      const kinds: LayerState['kind'][] = command.type === 'clearLoadedSplat' ? ['splats'] : ['points', 'mesh'];
      for (const kind of kinds) {
        const id = state.legacy[kind];
        if (!id) continue;
        state = detachLayer(state, id);
        if (presetLayers(state.snapshot.settings.scene).includes(kind)) {
          const preset = freeId(state.snapshot.layers, 'preset-' + kind);
          state = { ...withLayer(state, layer(preset, presetNames[kind], kind, 'synthetic')), presets: { ...state.presets, [kind]: preset } };
        }
      }
      return { state, effects: state.snapshot === snapshot ? [] : ['structure'] };
    }
    case 'pointerOrbit':
      return finite(command.dx) && finite(command.dy) && optional(command.pivot, vecValid) &&
        optional(command.rebase, boolValid) ? unchanged('camera') : invalid();
    case 'pointerPan':
      return finite(command.dx) && finite(command.dy) ? unchanged('camera') : invalid();
    case 'pointerZoom':
      return finite(command.delta) && optional(command.pivot, vecValid) && optional(command.screen, screenValid) ? unchanged('camera') : invalid();
    case 'cameraLook':
      return finite(command.dx) && finite(command.dy) && optional(command.viewportHeightCss, finite) ? unchanged('camera') : invalid();
    case 'setCameraMoveInput':
      return moveAxis(command.forward) && moveAxis(command.right) && moveAxis(command.up) &&
        optional(command.speedMultiplier, moveSpeedMultiplier) ? unchanged('camera') : invalid();
    case 'cameraFocusAabb':
      return vecValid(command.min) && vecValid(command.max) && command.min.every((n, i) => n <= command.max[i]!) ? unchanged('camera') : invalid();
    case 'resize':
      return finite(command.width) && finite(command.height) && finite(command.dpr) ? unchanged() : invalid();
    case 'setFeatureHighlight':
      return command.featureId === null || (Number.isSafeInteger(command.featureId) && inRange(0, 0xffffffff)(command.featureId)) ? unchanged() : invalid();
    case 'startBenchmark':
      return record(command.config) && optional(command.config.path, (path) => path === 'legacy' || path === 'layers') &&
        Object.values(command.config).every((value) => typeof value !== 'number' || finite(value)) ? unchanged() : invalid();
    case 'cancelBenchmark':
    case 'destroyDeviceForTest':
    case 'cameraReset':
      return unchanged();
    default:
      return fail('unsupported', 'Unknown viewer command.');
  }
}
