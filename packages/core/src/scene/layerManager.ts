import type { LayerState } from '../api/types';
import type { ViewerState } from '../api/reducer';
import type { MeshNode } from '../mesh/tilesetLoader';
import type { PointOctree } from '../pointcloud/pointOctree';
import type { SplatDataset } from '../splat/syntheticSplats';
import type { StreamedSplatSource } from '../splat/streamedSog';

export type LayerData = PointOctree | MeshNode | SplatDataset | StreamedSplatSource;
export interface RenderLayer<T = LayerData> {
  layerSlot: number;
  id: string;
  dataset: T;
  legacy: boolean;
  preset: boolean;
}
export type SplatLayer = RenderLayer<SplatDataset>;
export type StreamedSplatLayer = RenderLayer<StreamedSplatSource>;
export type SplatRenderLayer = SplatLayer | StreamedSplatLayer;
export function isStreamedSplat(data: LayerData): data is StreamedSplatSource {
  return 'kind' in data && data.kind === 'streamed-sog';
}
export function isStreamedSplatLayer(layer: SplatRenderLayer): layer is StreamedSplatLayer {
  return isStreamedSplat(layer.dataset);
}
export type StreamLayer = RenderLayer<PointOctree | MeshNode>;

export class LayerManager {
  private readonly slots = new Map<string, number>();
  private readonly versions = new Map<string, number>();
  private readonly datasets = new Map<string, LayerData>();
  private readonly entries = new Map<number, LayerState>();
  private legacy: ViewerState['legacy'] = {};
  private presets: ViewerState['presets'] = {};
  private splats: readonly SplatRenderLayer[] = [];
  private streams: readonly StreamLayer[] = [];
  structureRevision = 0;
  propertyRevision = 0;
  sortRevision = 0;

  get splatLayers(): readonly SplatRenderLayer[] { return this.splats; }
  get streamLayers(): readonly StreamLayer[] { return this.streams; }
  get states(): ReadonlyMap<number, LayerState> { return this.entries; }

  sync(state: ViewerState): void {
    this.legacy = state.legacy;
    this.presets = state.presets;
    const next = new Set(state.snapshot.layers.map(({ id }) => id));
    let structural = false;
    let properties = false;
    for (const [id, slot] of this.slots) {
      if (next.has(id)) continue;
      this.slots.delete(id);
      this.versions.delete(id);
      this.entries.delete(slot);
      this.datasets.delete(id);
      structural = true;
    }
    const occupied = new Set(this.slots.values());
    for (const entry of state.snapshot.layers) {
      let slot = this.slots.get(entry.id);
      if (slot === undefined) {
        slot = 0;
        while (occupied.has(slot)) slot++;
        occupied.add(slot);
        this.slots.set(entry.id, slot);
        structural = true;
      }
      const version = state.layerVersions[entry.id]!;
      if (this.versions.get(entry.id) !== version) {
        this.versions.set(entry.id, version);
        this.datasets.delete(entry.id);
        structural = true;
      }
      const prior = this.entries.get(slot);
      if (prior !== entry) {
        properties = true;
        if (prior && entry.kind === 'splats' && (prior.visible !== entry.visible || prior.transform !== entry.transform)) this.sortRevision++;
        this.entries.set(slot, entry);
      }
    }
    if (structural) this.rebuild();
    if (properties) this.propertyRevision++;
  }

  withReplacement(state: ViewerState, id: string, dataset: LayerData): LayerManager {
    const next = new LayerManager();
    for (const [key, slot] of this.slots) next.slots.set(key, slot);
    for (const [key, version] of this.versions) next.versions.set(key, version);
    for (const [key, value] of this.datasets) next.datasets.set(key, value);
    next.splats = this.splats;
    next.streams = this.streams;
    next.structureRevision = this.structureRevision;
    next.propertyRevision = this.propertyRevision;
    next.sortRevision = this.sortRevision;
    next.sync(state);
    next.setDataset(id, dataset);
    return next;
  }

  replacementLayer(state: ViewerState, id: string, dataset: LayerData): SplatRenderLayer | StreamLayer {
    const entry = state.snapshot.layers.find((layer) => layer.id === id)!;
    return { id, layerSlot: this.slots.get(id)!, dataset, legacy: state.legacy[entry.kind] === id,
      preset: state.presets[entry.kind] === id } as SplatRenderLayer | StreamLayer;
  }

  getDataset(id: string): LayerData | undefined { return this.datasets.get(id); }

  setDataset(id: string, dataset: LayerData): void {
    if (!this.slots.has(id)) return;
    if (this.datasets.get(id) === dataset) return;
    this.datasets.set(id, dataset);
    this.rebuild();
  }

  private rebuild() {
    this.structureRevision++;
    const splats: SplatRenderLayer[] = [];
    const streams: StreamLayer[] = [];
    for (const [id, dataset] of this.datasets) {
      const layerSlot = this.slots.get(id)!;
      const entry = this.entries.get(layerSlot)!;
      const legacy = this.legacy[entry.kind] === id;
      const preset = this.presets[entry.kind] === id;
      if (isStreamedSplat(dataset)) splats.push({ id, layerSlot, dataset, legacy, preset });
      else if ('pageChunks' in dataset) splats.push({ id, layerSlot, dataset, legacy, preset });
      else streams.push({ id, layerSlot, dataset, legacy, preset });
    }
    const same = <T>(a: readonly RenderLayer<T>[], b: readonly RenderLayer<T>[]) => a.length === b.length &&
      a.every((entry, i) => entry.id === b[i]?.id && entry.layerSlot === b[i]?.layerSlot && entry.dataset === b[i]?.dataset);
    if (!same<SplatDataset | StreamedSplatSource>(this.splats, splats)) this.splats = splats;
    if (!same(this.streams, streams)) this.streams = streams;
  }
}
