import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import SourceBitmap from './SourceBitmap';
import {createPortal} from 'react-dom';
import {X,Minus,Plus,Maximize2} from 'lucide-react';
import './image-sheet.css';

// The stored capture is the document. Zooming changes only the local viewport.
export default function ImageSheet({node,onClose}) {
  const dialog=useRef(null),surface=useRef(null),image=useRef(null),close=useRef(null),drag=useRef(null),anchor=useRef(null);
  const [dimensions,setDimensions]=useState(null),[viewport,setViewport]=useState({width:1,height:1}),[zoom,setZoom]=useState(null);
  const fit=dimensions?Math.min((viewport.width-64)/dimensions.width,(viewport.height-64)/dimensions.height,2):1;
  const scale=Math.max(.05,zoom??fit),width=(dimensions?.width||1)*scale,height=(dimensions?.height||1)*scale;
  useEffect(()=>{
    const previous=document.activeElement;
    close.current?.focus();
    const key=event=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();onClose();return}
      if(event.key!=='Tab')return;
      const items=[...dialog.current.querySelectorAll('button:not(:disabled),[tabindex="0"]')];
      const first=items[0],last=items[items.length-1];
      if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus()}
      else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus()}
    };
    document.addEventListener('keydown',key,true);
    return()=>{document.removeEventListener('keydown',key,true);if(previous?.isConnected)previous.focus()};
  },[onClose]);
  useEffect(()=>{
    const element=surface.current;if(!element)return;
    const observer=new ResizeObserver(([entry])=>setViewport({width:entry.contentRect.width,height:entry.contentRect.height}));
    observer.observe(element);return()=>observer.disconnect();
  },[]);
  useLayoutEffect(()=>{
    const element=surface.current;if(!element||!dimensions)return;
    const point=anchor.current||{x:.5,y:.5};
    element.scrollLeft=Math.max(0,Math.max(viewport.width,width+64)*point.x-viewport.width/2);
    element.scrollTop=Math.max(0,Math.max(viewport.height,height+64)*point.y-viewport.height/2);
    anchor.current=null;
  },[scale,dimensions,viewport,width,height]);
  const change=value=>{
    const element=surface.current;
    if(element)anchor.current={x:(element.scrollLeft+element.clientWidth/2)/element.scrollWidth,y:(element.scrollTop+element.clientHeight/2)/element.scrollHeight};
    setZoom(Math.min(6,Math.max(.05,value)));
  };
  const pointerDown=event=>{
    if(event.button!==0)return;
    const element=surface.current;
    drag.current={x:event.clientX,y:event.clientY,left:element.scrollLeft,top:element.scrollTop};
    element.setPointerCapture(event.pointerId);element.classList.add('is-panning');
  };
  const release=()=>{drag.current=null;surface.current?.classList.remove('is-panning')};
  return createPortal(<div className={`aida-image-backdrop nodrag nopan nowheel ${window.aidaDesktop?.isNative?'is-native':''}`} onClick={event=>{if(event.target===event.currentTarget)onClose()}}><section ref={dialog} className="aida-image-sheet" role="dialog" aria-modal="true" aria-label={`Image: ${node.title}`}>
    <header><h2>{node.title}</h2><div className="image-sheet-controls">
      <button aria-label="Zoom image out" disabled={scale<=.05} onClick={()=>change(scale/1.25)}><Minus size={15}/></button>
      <button aria-label="Show image at 100 percent" onClick={()=>change(1)}>{Math.round(scale*100)}%</button>
      <button aria-label="Zoom image in" disabled={scale>=6} onClick={()=>change(scale*1.25)}><Plus size={15}/></button>
      <button aria-label="Fit image" onClick={()=>{anchor.current=null;setZoom(null)}}><Maximize2 size={15}/></button>
      <button ref={close} aria-label="Close image" onClick={onClose}><X size={18}/></button>
    </div></header>
    <div ref={surface} className="image-sheet-viewport" tabIndex={0} aria-label="Image viewport. Drag or scroll to inspect." onPointerDown={pointerDown} onPointerMove={event=>{
      if(!drag.current)return;
      surface.current.scrollLeft=drag.current.left-(event.clientX-drag.current.x);
      surface.current.scrollTop=drag.current.top-(event.clientY-drag.current.y);
    }} onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}>
      <div className="image-sheet-stage" style={{width:Math.max(viewport.width,width+64),height:Math.max(viewport.height,height+64)}}>
        <SourceBitmap ref={image} src={node.image_url||node.image_data} alt={node.title} draggable="false" style={{width,height}} onLoad={event=>setDimensions({width:event.currentTarget.naturalWidth,height:event.currentTarget.naturalHeight})}/>
      </div>
    </div>
  </section></div>,document.body);
}
