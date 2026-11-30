import { memo, useEffect, useState } from 'react';
import type { ViewerCommand, ViewerController, ViewerSnapshot } from '@webviewer/core';
import { dispatchCommand } from '../commands';

type UpdateLayerPatch = Extract<ViewerCommand, { type: 'updateLayer' }>['patch'];
type LayerKind = Extract<ViewerCommand, { type: 'addLayer' }>['kind'];
type LayerState = ViewerSnapshot['layers'][number];
interface LayersPanelProps { viewer: ViewerController; layers: ViewerSnapshot['layers'] }

export const LayersPanel = memo(function LayersPanel({ viewer, layers }: LayersPanelProps) {
  const [url, setUrl] = useState('');
  const [urlKind, setUrlKind] = useState<'auto' | LayerKind>('auto');
  const update = (id: string, patch: UpdateLayerPatch) => dispatchCommand(viewer, { type: 'updateLayer', id, patch });
  const addFile = (file?: File) => {
    if (!file) return;
    const ext = file.name.split('.').pop()?.toLowerCase();
    const kind: LayerKind | null = ext === 'glb' ? 'mesh' : ext === 'ply' || ext === 'spz' ? 'splats' : null;
    if (kind) dispatchCommand(viewer, { type: 'addLayer', kind, name: file.name, source: { type: 'file', name: file.name, file }, focus: true });
  };
  const inferUrlKind = (raw: string): LayerKind | null => {
    let pathname = raw;
    try { pathname = new URL(raw).pathname; } catch { /* incomplete URL draft */ }
    if (/\.(?:glb|json)$/i.test(pathname)) return 'mesh';
    if (/\.(?:ply|spz)$/i.test(pathname)) return 'splats';
    if (/\.(?:laz|copc)$/i.test(pathname)) return 'points';
    return null;
  };
  const inferred = inferUrlKind(url);
  const effectiveKind = urlKind === 'auto' ? inferred : urlKind;
  return <div className="feature-panel">
    <div className="panel-heading"><span className="eyebrow">SCENE CONTENT</span><h2>Layers</h2></div>
    <label className="file-picker">Add .ply / .spz / .glb<input type="file" accept=".ply,.spz,.glb" onChange={e => { addFile(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }}/></label>
    <label>URL<input type="url" value={url} onChange={e => setUrl(e.target.value)} placeholder="COPC or tileset.json URL"/></label>
    <label>URL layer kind<select value={urlKind} onChange={e => setUrlKind(e.target.value as 'auto' | LayerKind)}><option value="auto">Detect from extension</option><option value="points">points</option><option value="mesh">mesh</option><option value="splats">splats</option></select></label>
    <button className="full-button" disabled={!url.trim() || !effectiveKind} onClick={() => { const clean=url.trim(); const kind=effectiveKind; if (!kind) return; dispatchCommand(viewer,{type:'addLayer',kind,name:clean.split('/').pop()||clean,source:{type:'url',url:clean},focus:true});setUrl('');setUrlKind('auto'); }}>Add URL layer{effectiveKind ? ` (${effectiveKind})` : ''}</button>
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
