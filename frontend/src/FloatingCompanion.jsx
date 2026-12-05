import React,{useEffect,useMemo,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import AidaOrb from './AidaOrb';
import {sanitizeAppearance} from './orb/appearanceModel.mjs';
import './floating-companion.css';

const noop=()=>{};
const LABELS={idle:'AIDA',working:'Working',speaking:'Speaking',listening:'Listening',locked:'Not open',error:'Needs your attention'};
const EMPTY={mode:'idle',paused:false,visible:true,appearance:{version:1,items:[]}};
const sanitize=value=>({
  mode:Object.hasOwn(LABELS,value?.mode)?value.mode:'idle',
  paused:value?.paused===true,visible:value?.visible===true,
  appearance:sanitizeAppearance(value?.appearance)
});

export function FloatingCompanion(){
  const bridge=window.aidaCompanion;
  const [current,setCurrent]=useState(EMPTY);
  const [documentVisible,setDocumentVisible]=useState(!document.hidden);
  const gesture=useRef(null),frame=useRef(null);
  useEffect(()=>{
    if(!bridge)return;
    let alive=true;
    const receive=value=>{if(alive)setCurrent(sanitize(value));};
    const unsubscribe=bridge.onState(receive);
    bridge.state().then(receive).catch(noop);
    return()=>{alive=false;unsubscribe();};
  },[bridge]);
  useEffect(()=>{
    const change=()=>setDocumentVisible(!document.hidden);
    document.addEventListener('visibilitychange',change);
    return()=>document.removeEventListener('visibilitychange',change);
  },[]);
  useEffect(()=>()=>{
    if(frame.current)cancelAnimationFrame(frame.current);
    gesture.current=null;bridge?.endDrag().catch(noop);
  },[bridge]);
  const locked=current.mode==='locked';
  const busy=['working','speaking','listening'].includes(current.mode);
  const state=useMemo(()=>({nodes:[],edges:[],sources:[],events:[],locked,
    stats:{semantic_index:{state:locked?'locked':'unknown'}}}),[locked]);
  const active=current.visible&&documentVisible;
  function start(event){
    if(event.button!==0)return;
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current={screenX:event.screenX,screenY:event.screenY,moved:false,started:false};
  }
  function move(event){
    const next=gesture.current;
    if(!next||!bridge)return;
    if(!next.moved&&Math.hypot(event.screenX-next.screenX,event.screenY-next.screenY)>4){
      next.moved=true;
      bridge.beginDrag().then(()=>{
        if(gesture.current===next){next.started=true;bridge.drag();}
        else bridge.endDrag().catch(noop);
      }).catch(noop);
    }
    if(next.started&&!frame.current)frame.current=requestAnimationFrame(()=>{
      frame.current=null;if(gesture.current===next)bridge.drag();
    });
  }
  function finish(event,cancelled=false){
    const next=gesture.current;gesture.current=null;
    if(frame.current){cancelAnimationFrame(frame.current);frame.current=null;}
    if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);
    if(next?.started)bridge?.endDrag().catch(noop);
    if(next&&!next.moved&&!cancelled)bridge?.openMain().catch(noop);
  }
  return <main className={`floating-companion mode-${current.mode}`} aria-label="AIDA desktop companion">
    <div className="floating-companion-orb" aria-hidden="true">
      <AidaOrb state={state} selected={null} onSelect={noop} filter="all" setFilter={noop}
        busy={busy} onSources={noop} onAudit={noop} presentation="companion"
        appearance={current.appearance} motionPaused={current.paused||!active} active={active}/>
    </div>
    <button className="floating-companion-hit" aria-label={`Open AIDA. ${current.mode==='idle'?'':LABELS[current.mode]+'. '}${current.paused?'Paused. ':''}Drag to move the desktop orb.`}
      title="Click to open AIDA · drag to move · right-click for options"
      onPointerDown={start} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={event=>finish(event,true)}
      onContextMenu={event=>{event.preventDefault();bridge?.menu().catch(noop);}}
      onKeyDown={event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();bridge?.openMain().catch(noop);}}}/>
  </main>;
}

createRoot(document.getElementById('root')).render(<FloatingCompanion/>);
