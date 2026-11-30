import { memo, useEffect, useState } from 'react';
import type { AddLayerSource, ViewerCommand, ViewerController, ViewerSnapshot } from '@webviewer/core';
import { dispatchCommand } from '../commands';
import { recommendAsset } from '../assetFormat';

type UpdateLayerPatch = Extract<ViewerCommand, { type: 'updateLayer' }>['patch'];
type LayerKind = Extract<ViewerCommand, { type: 'addLayer' }>['kind'];
type LayerState = ViewerSnapshot['layers'][number];
interface LayersPanelProps { viewer: ViewerController; layers: ViewerSnapshot['layers'] }

export const LayersPanel = memo(function LayersPanel({ viewer, layers }: LayersPanelProps) {
  const [url, setUrl] = useState('');
  const [urlKind, setUrlKind] = useState<'auto' | LayerKind>('auto');
  const update = (id: string, patch: UpdateLayerPatch) => dispatchCommand(viewer, { type: 'updateLayer', id, patch });
  const addSource = (kind: LayerKind, name: string, source: AddLayerSource) => {
    dispatchCommand(viewer, { type: 'addLayer', kind, name, source, focus: true });
  };
  const addFile = (file?: File) => {
    if (!file) return;
    const recommendation = recommendAsset(file.name);
    if (recommendation) addSource(recommendation.kind, file.name, { type: 'file', name: file.name, file, formatHint: recommendation.formatHint });
  };
  const inferred = recommendAsset(url);
  const effectiveKind = urlKind === 'auto' ? inferred?.kind ?? null : urlKind;
  return <div className="feature-panel">
    <div className="panel-heading"><span className="eyebrow">SCENE CONTENT</span><h2>Layers</h2></div>
    <label className="file-picker">Add .ply / .spz / .sog / .glb / .copc.laz<input type="file" accept=".ply,.spz,.sog,.glb,.copc.laz,.las,.laz" onChange={e => { addFile(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }}/></label>
    <p className="submetric">Drop or choose PLY, SPZ, SOG, GLB, LAS, or LAZ files. LAS/LAZ files must use COPC.</p>
    <label>URL<input type="url" value={url} onChange={e => setUrl(e.target.value)} placeholder=".copc.laz, .sog, meta.json, lod-meta.json, tileset.json, .glb, .ply, or .spz URL"/></label>
    <label>URL layer kind<select value={urlKind} onChange={e => setUrlKind(e.target.value as 'auto' | LayerKind)}><option value="auto">Detect from extension</option><option value="points">points</option><option value="mesh">mesh</option><option value="splats">splats</option></select></label>
    <button className="full-button" disabled={!url.trim() || !effectiveKind} onClick={() => { const clean=url.trim(); const kind=effectiveKind; if (!kind) return; const recommendation = recommendAsset(clean); addSource(kind, clean.split('/').pop()||clean, {type:'url',url:clean,formatHint:recommendation?.formatHint});setUrl('');setUrlKind('auto'); }}>Add URL layer{effectiveKind ? ` (${effectiveKind})` : ''}</button>
    {layers.map(layer => <LayerCard key={layer.id} layer={layer} update={update} viewer={viewer}/>) }
    {layers.length===0 && <p className="empty-state">No layers loaded.</p>}
  </div>;
});

const LayerCard = memo(function LayerCard({layer,update,viewer}:{layer:LayerState;update:(id:string,patch:UpdateLayerPatch)=>void;viewer:ViewerController}) {
  const canTransform = layer.capabilities.transform && layer.status === 'ready';
  return <section className="layer-card">
    <div className="card-title"><strong>{layer.name}</strong><span className={`status-badge ${layer.status}`}>{layer.status}</span></div>
    <div className="badge-row"><span className="kind-badge">{layer.kind}</span><small>{layer.id}</small></div>
    {layer.error && <p className="error-text">{layer.error}</p>}
    <label className="toggle-row"><span>Visible</span><input type="checkbox" checked={layer.visible} onChange={e=>update(layer.id,{visible:e.target.checked})}/></label>
    <label className="toggle-row"><span>Pickable</span><input type="checkbox" checked={layer.pickable} onChange={e=>update(layer.id,{pickable:e.target.checked})}/></label>
    <label className="slider-label"><span>Opacity<strong>{layer.opacity.toFixed(2)}</strong></span><input type="range" min="0" max="1" step="0.01" value={layer.opacity} disabled={!layer.capabilities.opacity} onChange={e=>update(layer.id,{opacity:Number(e.target.value)})}/></label>
    <fieldset disabled={!canTransform}><legend>Translation (m)</legend><VectorDraft values={layer.transform.translation} labels={['X','Y','Z']} onCommit={translation=>update(layer.id,{transform:{translation}})}/></fieldset>
    <fieldset disabled={!canTransform}><legend>Rotation (deg)</legend><VectorDraft values={layer.transform.rotationDeg} labels={['Yaw','Pitch','Roll']} onCommit={rotationDeg=>update(layer.id,{transform:{rotationDeg}})}/></fieldset>
    <label>Scale<NumericDraft value={layer.transform.scale} min={1e-3} max={1e3} disabled={!canTransform} onCommit={scale=>update(layer.id,{transform:{scale}})}/></label>
    <div className="button-row"><button onClick={()=>dispatchCommand(viewer,{type:'focusLayer',id:layer.id})}>Focus</button><button onClick={()=>dispatchCommand(viewer,{type:'removeLayer',id:layer.id})}>Remove</button></div>
  </section>;
});

function VectorDraft({values,labels,onCommit}:{values:[number,number,number];labels:string[];onCommit:(value:[number,number,number])=>void}) {
  return <div className="vector-inputs">{values.map((value,index)=><label key={labels[index]}>{labels[index]}<NumericDraft value={value} onCommit={next=>{const tuple=[...values] as [number,number,number];tuple[index]=next;onCommit(tuple);}}/></label>)}</div>;
}
function NumericDraft({value,min,max,disabled,onCommit}:{value:number;min?:number;max?:number;disabled?:boolean;onCommit:(value:number)=>void}) {
  const [draft,setDraft]=useState(String(value));
  useEffect(()=>setDraft(String(value)),[value]);
  const commit=()=>{ const parsed=Number(draft); if (draft.trim() && Number.isFinite(parsed) && (min===undefined||parsed>=min) && (max===undefined||parsed<=max)) onCommit(parsed); else setDraft(String(value)); };
  return <input type="text" inputMode="decimal" value={draft} disabled={disabled} onChange={e=>setDraft(e.target.value)} onBlur={commit} onKeyDown={e=>{if(e.key==='Enter'){commit();e.currentTarget.blur();}}} />;
}
