import { memo, useEffect, useRef, useState } from 'react';
import type { AnnotationPin, CameraBookmark, DistanceMeasurement, PickResult, ViewerCommand, ViewerController } from '@webviewer/core';
import { dispatchCommand } from '../commands';

export type ToolMode = 'navigate'|'pick'|'pin'|'measure';
interface InspectPanelProps {viewer:ViewerController;annotations:AnnotationPin[];measurements:DistanceMeasurement[];bookmarks:CameraBookmark[];mode:ToolMode;onModeChange:(mode:ToolMode)=>void;pickResult:PickResult|null}
type UpdateAnnotationPatch=Extract<ViewerCommand,{type:'updateAnnotation'}>['patch'];

export const InspectPanel=memo(function InspectPanel({viewer,annotations,measurements,bookmarks,mode,onModeChange,pickResult}:InspectPanelProps) {
 const [bookmarkName,setBookmarkName]=useState('');
 return <div className="feature-panel"><div className="panel-heading"><span className="eyebrow">TOOLS</span><h2>Inspect</h2></div>
  <label>Interaction mode<select value={mode} onChange={e=>onModeChange(e.target.value as ToolMode)}><option value="navigate">Navigate</option><option value="pick">Pick Info</option><option value="pin">Add Pin</option><option value="measure">Measure 2-Pt</option></select></label>
  <section className="inspect-card"><h3>Latest pick</h3>{pickResult ? <><p>{pickResult.hit ? `${pickResult.approximate?'~':''}${pickResult.kind??'hit'}${pickResult.layerId?` | ${pickResult.layerId}`:''}` : `No hit${pickResult.reason?` | ${pickResult.reason}`:''}`}</p>{pickResult.worldPosition&&<p>X {pickResult.worldPosition[0].toFixed(3)} | Y {pickResult.worldPosition[1].toFixed(3)} | Z {pickResult.worldPosition[2].toFixed(3)}</p>}{pickResult.distanceM!==undefined&&<p>Distance {pickResult.approximate?'~':''}{pickResult.distanceM.toFixed(3)} m</p>}<p>Feature {pickResult.featureId??'—'} | key {pickResult.featureKey?`${pickResult.featureKey.tileUri} / ${pickResult.featureKey.localFeatureId}`:'—'}</p></>:<p className="empty-state">Click the canvas in Pick Info mode.</p>}</section>
  <section className="inspect-card"><h3>Spatial pins</h3>{annotations.map(pin=><PinEditor key={pin.id} viewer={viewer} pin={pin}/>)}</section>
  <section className="inspect-card"><div className="card-title"><h3>Measurements</h3><button onClick={()=>dispatchCommand(viewer,{type:'clearMeasurements'})}>Clear all</button></div>{measurements.map(m=><div className="list-item" key={m.id}><span>{m.label||'2-point'} | {m.approximate?'~':''}{m.distanceM.toFixed(3)} m<br/>Horizontal {m.horizontalM.toFixed(3)} m | dY {m.deltaYM>=0?'+':''}{m.deltaYM.toFixed(3)} m</span><button onClick={()=>dispatchCommand(viewer,{type:'removeMeasurement',id:m.id})}>Delete</button></div>)}</section>
  <section className="inspect-card"><h3>Camera bookmarks</h3><div className="button-row"><TextDraft key={bookmarkName} value={bookmarkName} maxLength={128} placeholder="Bookmark name" onCommit={setBookmarkName}/><button onClick={()=>{dispatchCommand(viewer,{type:'saveBookmark',name:bookmarkName.trim()||'Camera'});setBookmarkName('');}}>Save</button></div>{bookmarks.map(b=><div className="list-item" key={b.id}><span>{b.name}</span><button onClick={()=>dispatchCommand(viewer,{type:'goToBookmark',id:b.id})}>Go</button><button onClick={()=>dispatchCommand(viewer,{type:'removeBookmark',id:b.id})}>Delete</button></div>)}</section>
 </div>;
});

const PinEditor=memo(function PinEditor({pin,viewer}:{pin:AnnotationPin;viewer:ViewerController}) {
 const applyPatch=(patch:UpdateAnnotationPatch)=>dispatchCommand(viewer,{type:'updateAnnotation',id:pin.id,patch});
 return <div className="pin-editor"><div className="card-title"><TextDraft key={pin.label} ariaLabel="Pin label" value={pin.label} maxLength={128} onCommit={label=>applyPatch({label})}/><input aria-label="Pin color" type="color" value={pin.color} onChange={e=>applyPatch({color:e.target.value})}/></div><TextDraft key={pin.note} multiline ariaLabel="Pin note" value={pin.note} maxLength={4096} onCommit={note=>applyPatch({note})}/><label className="toggle-row"><span>Visible</span><input type="checkbox" checked={pin.visible} onChange={e=>applyPatch({visible:e.target.checked})}/></label><div className="button-row"><button onClick={()=>dispatchCommand(viewer,{type:'focusAnnotation',id:pin.id})}>Focus</button><button onClick={()=>dispatchCommand(viewer,{type:'removeAnnotation',id:pin.id})}>Delete</button></div></div>;
});

function TextDraft({value,maxLength,onCommit,multiline=false,placeholder,ariaLabel}:{value:string;maxLength:number;onCommit:(value:string)=>void;multiline?:boolean;placeholder?:string;ariaLabel?:string}) {
 const [draft,setDraft]=useState(value); const composing=useRef(false);
 const lastCommitted=useRef(value);
 const commit=(next=draft)=>{const bounded=next.slice(0,maxLength);setDraft(bounded);if(bounded!==lastCommitted.current){lastCommitted.current=bounded;onCommit(bounded);}};
 const shared={value:draft,maxLength,placeholder,'aria-label':ariaLabel,onChange:(e:{currentTarget:{value:string}})=>setDraft(e.currentTarget.value),onCompositionStart:()=>{composing.current=true;},onCompositionEnd:(e:{currentTarget:{value:string}})=>{composing.current=false;commit(e.currentTarget.value);},onBlur:()=>commit(),onKeyDown:(e:{key:string;shiftKey:boolean;preventDefault:()=>void;currentTarget:{blur:()=>void}})=>{if(e.key==='Enter'&&!composing.current&&(!multiline||!e.shiftKey)){e.preventDefault();commit();e.currentTarget.blur();}}};
 return multiline?<textarea {...shared}/>:<input type="text" {...shared}/>;
}
