import React,{useEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import {ArrowLeft,Box,Check,Monitor,Plus,RotateCcw,Trash2,X} from 'lucide-react';
import {CATALOG,MAX_ACCESSORIES,toggleAccessory,updateAccessory} from './orb/appearanceModel.mjs';
import {appearanceStore} from './orb/appearanceStore.mjs';
import {createCompanionBridge} from './orb/companionBridge.mjs';
import {InstrumentButton,InstrumentSegments} from './DashboardControls';
import AccessoryPreview,{useAccessoryThumbnails,usePreviewVisibility} from './AccessoryPreview';
import './orb-wardrobe.css';

export function useOrbAppearance({demo=false}={}){
  const store=appearanceStore(demo);
  return [useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot),store.set];
}

export function CompanionControl({demo=false}){
  const bridge=useMemo(()=>createCompanionBridge(window.aidaDesktop,{demo}),[demo]);
  const supported=bridge.supported;
  const [enabled,setEnabled]=useState(false),[pending,setPending]=useState(false),[error,setError]=useState('');
  useEffect(()=>{let active=true;const receive=result=>{if(active)setEnabled(!!result.enabled)};let unsubscribe;
    if(supported){bridge.status().then(receive).catch(()=>{});unsubscribe=bridge.subscribe(receive)}
    return()=>{active=false;unsubscribe?.()}
  },[supported,bridge]);
  async function toggle(){
    if(!supported||pending)return;setPending(true);setError('');
    try{const result=await bridge.setEnabled(!enabled);setEnabled(!!result.enabled)}catch{setError('The desktop companion could not be changed.')}finally{setPending(false)}
  }
  return <section className="wardrobe-companion"><div><span className="wardrobe-companion-icon"><Monitor size={14}/></span><span><strong>Desktop companion</strong><small>{supported?'Present when AIDA is tucked away.':demo?'Available in your private workspace.':'Available in the Mac app.'}</small></span>{supported&&<button type="button" className={`wardrobe-switch ${enabled?'is-on':''}`} role="switch" aria-checked={enabled} aria-label="Desktop companion" disabled={pending} onClick={toggle}><i/></button>}</div>{error&&<p role="status">{error}</p>}</section>;
}

const NAMES={fedora:'Fedora','top-hat':'Top hat',crown:'Crown',nightcap:'Nightcap','cat-ears':'Cat ears',headphones:'Headphones',halo:'Halo',bow:'Bow',monocle:'Monocle'};

export default function OrbWardrobe({demo=false,onBack,onClose,selected:controlledSelected,onSelect}){
  const host=useRef(null),visible=usePreviewVisibility(host);
  const [appearance,setAppearance]=useOrbAppearance({demo});
  const [category,setCategory]=useState('All'),[selection,setSelection]=useState(null),[notice,setNotice]=useState('');
  const selected=controlledSelected??selection??appearance.items[0]?.id??CATALOG[0].id;
  const model=CATALOG.find(item=>item.id===selected)||CATALOG[0];
  const chosen=appearance.items.find(item=>item.id===model.id);
  const {images,ready}=useAccessoryThumbnails(visible);
  const collection=CATALOG.filter(item=>category==='All'||item.category===category);
  function select(id){setSelection(id);onSelect?.(id)}
  function equip(id){
    const owned=appearance.items.some(item=>item.id===id);
    if(!owned&&appearance.items.length>=MAX_ACCESSORIES){setNotice('Remove one piece before adding another.');return}
    setNotice('');setAppearance(value=>toggleAccessory(value,id));select(id);
  }
  function patch(value){if(chosen)setAppearance(current=>updateAccessory(current,chosen.id,value))}
  function changeCategory(value){setCategory(value);if(value!=='All'&&model.category!==value)select(CATALOG.find(item=>item.category===value).id)}
  return <div ref={host} className="orb-wardrobe">
    <header className="wardrobe-nav"><div className="wardrobe-title"><h2>Accessories</h2><span title={`${appearance.items.length} of ${MAX_ACCESSORIES} accessory slots used`}>{appearance.items.length}<i/> {MAX_ACCESSORIES}</span></div><div className="wardrobe-nav-actions">{onBack&&<InstrumentButton icon={ArrowLeft} label="Back to settings" onClick={onBack}/>} {onClose&&<InstrumentButton icon={X} label="Close wardrobe" onClick={onClose}/>}</div></header>
    <section className="wardrobe-inspection" aria-label={`Inspect ${NAMES[model.id]}`}>
      <AccessoryPreview id={model.id} label={NAMES[model.id]} enabled={ready&&visible} thumbnail={images[model.id]}/>
      <div className="wardrobe-piece-detail"><div><span className="wardrobe-selected-type">{model.category}</span><h3>{NAMES[model.id]}</h3></div><button type="button" className={`wardrobe-equip ${chosen?'is-equipped':''}`} aria-label={`${chosen?'Remove':'Wear'} ${NAMES[model.id]}`} onClick={()=>equip(model.id)}>{chosen?<X size={12}/>:<Plus size={12}/>}<span>{chosen?'Remove':'Wear'}</span></button></div>
    </section>
    <div className="wardrobe-categories"><InstrumentSegments label="Accessory collection" value={category} onChange={changeCategory} options={['All','Headwear','Details'].map(value=>({value,label:value}))}/></div>
    <div className="wardrobe-catalog" role="group" aria-label="Choose an accessory">{collection.map(item=>{const equipped=appearance.items.some(entry=>entry.id===item.id);return <button type="button" key={item.id} className={`wardrobe-piece ${model.id===item.id?'is-selected':''} ${equipped?'is-equipped':''}`} aria-label={`Inspect ${NAMES[item.id]}${equipped?', equipped':''}`} aria-pressed={model.id===item.id} onClick={()=>{select(item.id);setNotice('')}}><span className="wardrobe-piece-art">{images[item.id]?<img src={images[item.id]} alt="" draggable="false"/>:<Box size={19} strokeWidth={1}/>} {equipped&&<i><Check size={9}/></i>}</span><span className="wardrobe-piece-caption">{NAMES[item.id]}</span></button>})}</div>
    {notice&&<p className="wardrobe-notice" role="status">{notice}</p>}
    {chosen&&<section className="wardrobe-adjustments" aria-label={`${NAMES[model.id]} adjustments`}><header><span><i/>Fitted to AIDA</span><button type="button" className="wardrobe-reset" aria-label="Reset accessory placement" onClick={()=>patch({x:model.x,y:model.y,scale:1,rotation:model.rotation})}><RotateCcw size={11}/></button></header><label><span>Size</span><input type="range" aria-label="Accessory size" min=".55" max="1.7" step=".01" value={chosen.scale} style={{'--range-fill':`${(chosen.scale-.55)/1.15*100}%`}} onChange={event=>patch({scale:Number(event.target.value)})}/><output>{Math.round(chosen.scale*100)}<small>%</small></output></label><label><span>Tilt</span><input type="range" aria-label="Accessory tilt" min="-180" max="180" step="1" value={chosen.rotation} style={{'--range-fill':`${(chosen.rotation+180)/360*100}%`}} onChange={event=>patch({rotation:Number(event.target.value)})}/><output>{Math.round(chosen.rotation)}<small>°</small></output></label><p>Drag it on the orb to adjust its position.</p></section>}
    <CompanionControl demo={demo}/>
    {appearance.items.length>0&&<button type="button" className="wardrobe-remove-all" onClick={()=>{setAppearance({version:1,items:[]});setNotice('')}}><Trash2 size={11}/>Remove all accessories</button>}
  </div>;
}
