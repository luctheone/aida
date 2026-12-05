import React,{useEffect,useId,useMemo,useRef} from 'react';
import {Maximize2,Minus,Plus,RotateCcw} from 'lucide-react';
import {InstrumentButton} from './DashboardControls';
import {buildRepositoryGraph,seedGraphPositions,graphFitCamera,graphWorldPoint,graphScreenPoint,graphZoomAt,hitRepositoryNode,repositoryForceStep} from './repositoryGraphModel.mjs';
import './repository-network.css';

// No corpus/text cache or browser persistence. The weak scope dies with its
// workspace; entries contain coordinates/camera only and are bounded to eight.
const viewCaches=new WeakMap();
function viewCache(scope,key){
  if(!scope||typeof scope!=='object')return {positions:new Map(),camera:null};
  let views=viewCaches.get(scope);if(!views){views=new Map();viewCaches.set(scope,views);}
  let entry=views.get(key);if(!entry){entry={positions:new Map(),camera:null};views.set(key,entry);}
  else{views.delete(key);views.set(key,entry);}
  while(views.size>8)views.delete(views.keys().next().value);
  return entry;
}

export default function RepositoryNetwork({records,nodes,edges,folder,onOpen,protectedSourceIds,cacheScope,cacheKey='',active=true}){
  const graph=useMemo(()=>buildRepositoryGraph({records,nodes,edges,folder,protectedSourceIds}),[records,nodes,edges,folder,protectedSourceIds]);
  const canvas=useRef(null),host=useRef(null),hoverText=useRef(null),status=useRef(null),engine=useRef(null),open=useRef(onOpen),enabled=useRef(active),id=useId();
  open.current=onOpen;enabled.current=active;
  useEffect(()=>{
    const element=canvas.current,container=host.current,context=element.getContext('2d');
    if(!context)return;
    const cache=viewCache(cacheScope,`${folder}:${cacheKey}`),points=seedGraphPositions(graph.nodes,cache.positions),lookup=new Map(points.map(point=>[point.id,point]));
    if(hoverText.current)hoverText.current.textContent='';if(status.current)status.current.textContent='';
    let camera={x:0,y:0,zoom:1},size={width:0,height:0},frame=null,visible=true,disposed=false,hover=null,keyboard=null,gesture=null,interacted=false;
    let alpha=cache.positions.size?0:1,steps=0,paints=0,automaticFit=!cache.camera;
    const labels=[...points].sort((a,b)=>(graph.neighbors.get(b.id)?.size||0)-(graph.neighbors.get(a.id)?.size||0));
    const links=graph.links.map(link=>({...link,a:lookup.get(link.source),b:lookup.get(link.target)}));
    function remember(){
      cache.positions=new Map(points.map(point=>[point.id,{x:point.x,y:point.y}]));
      if(size.width&&size.height)cache.camera={...camera,width:size.width,height:size.height};
      // Small read-only diagnostics for local QA: no titles, bodies, IDs or
      // individual coordinates are exposed by the position fingerprint.
      const coordinates=points.map(point=>`${point.x.toFixed(6)},${point.y.toFixed(6)}`).join(';');let fingerprint=2166136261;
      for(let index=0;index<coordinates.length;index++){fingerprint^=coordinates.charCodeAt(index);fingerprint=Math.imul(fingerprint,16777619);}
      container.dataset.positionFingerprint=(fingerprint>>>0).toString(16);container.dataset.camera=JSON.stringify(camera);
    }
    function canDraw(){return !disposed&&enabled.current&&visible&&!document.hidden&&size.width>0&&size.height>0;}
    function request(){if(frame===null&&canDraw())frame=requestAnimationFrame(paint);}
    function focusText(point,announce=false){
      if(hoverText.current)hoverText.current.textContent=point?point.title:'';
      if(announce&&status.current)status.current.textContent=point?`${point.title}. Enter to open.`:'No record selected.';
      element.style.cursor=gesture?'grabbing':point?'pointer':'grab';
    }
    function paint(){
      frame=null;if(!canDraw())return;
      const start=performance.now();
      if(alpha>.003&&steps<140){
        do{repositoryForceStep(points,graph.links,alpha);alpha*=.945;steps++;}while(alpha>.003&&steps<140&&performance.now()-start<3&&steps%3!==0);
        if(automaticFit&&!interacted)camera=graphFitCamera(points,size,30);
      }
      container.dataset.layoutMs=(performance.now()-start).toFixed(2);container.dataset.layoutSteps=String(steps);
      const dpr=Math.min(2,window.devicePixelRatio||1);
      context.setTransform(dpr,0,0,dpr,0,0);context.clearRect(0,0,size.width,size.height);
      const focal=keyboard||hover,neighbors=focal?graph.neighbors.get(focal.id):null;
      context.lineWidth=.65;context.strokeStyle=focal?'#65697025':'#777c8445';context.beginPath();
      for(const link of links){if(!link.a||!link.b)continue;const a=graphScreenPoint(link.a,camera),b=graphScreenPoint(link.b,camera);context.moveTo(a.x,a.y);context.lineTo(b.x,b.y);}context.stroke();
      if(focal){context.strokeStyle='#cbb18a99';context.lineWidth=1;context.beginPath();for(const link of links){if(link.source!==focal.id&&link.target!==focal.id)continue;const a=graphScreenPoint(link.a,camera),b=graphScreenPoint(link.b,camera);context.moveTo(a.x,a.y);context.lineTo(b.x,b.y);}context.stroke();}
      const radius=Math.max(1.65,Math.min(4,2.8*Math.sqrt(camera.zoom)));
      for(const point of points){const screen=graphScreenPoint(point,camera);if(screen.x<-15||screen.y<-15||screen.x>size.width+15||screen.y>size.height+15)continue;
        const related=!focal||point===focal||neighbors?.has(point.id);context.globalAlpha=related?1:.25;
        context.fillStyle=point===focal?'#e3bc80':point.protected?'#676b72':point.kind==='source'?'#b79c76':'#acb1ba';
        context.beginPath();context.arc(screen.x,screen.y,point===focal?radius+1.6:radius,0,Math.PI*2);context.fill();
        if(point===focal){context.strokeStyle='#e3bc8040';context.lineWidth=1;context.beginPath();context.arc(screen.x,screen.y,radius+6,0,Math.PI*2);context.stroke();}
      }
      context.globalAlpha=1;context.font='10px "Instrument Sans", sans-serif';context.textBaseline='middle';context.textAlign='left';
      const occupied=[],maximum=camera.zoom>.95?95:camera.zoom>.45?50:22;
      let labelCount=0;
      const order=focal?[focal,...labels.filter(point=>point!==focal&&neighbors?.has(point.id)),...labels.filter(point=>point!==focal&&!neighbors?.has(point.id))]:labels;
      for(const point of order){
        if(labelCount>=maximum&&point!==focal)break;
        if(focal&&point!==focal&&!neighbors?.has(point.id))continue;
        if(!focal&&camera.zoom<.45&&!(graph.neighbors.get(point.id)?.size>=2))continue;
        const screen=graphScreenPoint(point,camera),text=point.title.length>46?`${point.title.slice(0,45)}…`:point.title;
        const box={x:screen.x+radius+5,y:screen.y-6,w:context.measureText(text).width+3,h:12};
        if(box.x<0||box.y<0||box.x+box.w>size.width-8||box.y+box.h>size.height-8)continue;
        if(point!==focal&&occupied.some(other=>box.x<other.x+other.w&&box.x+box.w>other.x&&box.y<other.y+other.h&&box.y+box.h>other.y))continue;
        occupied.push(box);context.fillStyle=point===focal?'#e3c594':focal?'#b8bbc0':'#81868f';context.fillText(text,box.x,screen.y);labelCount++;
      }
      container.dataset.paints=String(++paints);container.dataset.visibleLabels=String(labelCount);
      if(alpha>.003&&steps<140)request();else remember();
    }
    function resize(){
      const next={width:container.clientWidth,height:container.clientHeight};if(!next.width||!next.height)return;
      const previous=size;size=next;const dpr=Math.min(2,window.devicePixelRatio||1);element.width=Math.round(next.width*dpr);element.height=Math.round(next.height*dpr);
      if(!previous.width){
        const saved=cache.camera;
        if(saved){const center=graphWorldPoint({x:saved.width/2,y:saved.height/2},saved),zoom=saved.zoom*Math.min(next.width/saved.width,next.height/saved.height);camera={zoom,x:next.width/2-center.x*zoom,y:next.height/2-center.y*zoom};}
        else camera=graphFitCamera(points,next,30);
      }else{const center=graphWorldPoint({x:previous.width/2,y:previous.height/2},camera);camera={...camera,x:next.width/2-center.x*camera.zoom,y:next.height/2-center.y*camera.zoom};}
      request();
    }
    const observer=new ResizeObserver(resize);observer.observe(container);
    const intersection=new IntersectionObserver(entries=>{visible=entries[0]?.isIntersecting!==false;if(visible)request();else if(frame!==null){cancelAnimationFrame(frame);frame=null;remember();}});intersection.observe(container);
    const local=event=>{const rect=element.getBoundingClientRect();return {x:event.clientX-rect.left,y:event.clientY-rect.top};};
    function down(event){if(event.button!==0)return;event.preventDefault();element.focus({preventScroll:true});const point=local(event),node=hitRepositoryNode(points,point,camera);interacted=true;automaticFit=false;keyboard=null;
      gesture={pointer:event.pointerId,node,start:point,last:point,moved:false,origin:node?{x:node.x,y:node.y}:null};if(node)node.fixed=true;element.setPointerCapture(event.pointerId);focusText(node);request();}
    function move(event){const point=local(event);if(gesture&&gesture.pointer===event.pointerId){const dx=point.x-gesture.start.x,dy=point.y-gesture.start.y;if(Math.hypot(dx,dy)>4)gesture.moved=true;
        if(gesture.node){gesture.node.x=gesture.origin.x+dx/camera.zoom;gesture.node.y=gesture.origin.y+dy/camera.zoom;}
        else{camera={...camera,x:camera.x+point.x-gesture.last.x,y:camera.y+point.y-gesture.last.y};}gesture.last=point;request();return;}
      const next=hitRepositoryNode(points,point,camera);if(next!==hover){hover=next;keyboard=null;focusText(next);request();}}
    function finish(event){if(!gesture||gesture.pointer!==event.pointerId)return;const old=gesture;gesture=null;if(old.node)old.node.fixed=false;if(element.hasPointerCapture(event.pointerId))element.releasePointerCapture(event.pointerId);
      if(old.node&&!old.moved&&event.type==='pointerup'){remember();open.current?.(old.node.recordId,old.node.kind);return;}
      if(old.node&&old.moved){alpha=.22;steps=0;}focusText(hover);remember();request();}
    function leave(){if(gesture)return;hover=null;focusText(keyboard);request();}
    function wheel(event){event.preventDefault();interacted=true;automaticFit=false;const delta=event.deltaY*(event.deltaMode===1?16:1);camera=graphZoomAt(camera,local(event),camera.zoom*Math.exp(-Math.max(-240,Math.min(240,delta))*.003));request();}
    function fit(){interacted=false;automaticFit=true;camera=graphFitCamera(points,size,30);request();}
    function reset(){cache.positions.clear();const fresh=seedGraphPositions(graph.nodes);fresh.forEach((point,index)=>Object.assign(points[index],point));alpha=1;steps=0;keyboard=null;hover=null;fit();}
    function zoom(factor){interacted=true;automaticFit=false;camera=graphZoomAt(camera,{x:size.width/2,y:size.height/2},camera.zoom*factor);request();}
    function key(event){
      if(['Enter',' '].includes(event.key)&&keyboard){event.preventDefault();remember();open.current?.(keyboard.recordId,keyboard.kind);return;}
      if(event.key==='['||event.key===']'){event.preventDefault();if(!points.length)return;const index=points.indexOf(keyboard),next=(index+(event.key===']'?1:-1)+points.length)%points.length;keyboard=points[next];hover=null;focusText(keyboard,true);camera={...camera,x:size.width/2-keyboard.x*camera.zoom,y:size.height/2-keyboard.y*camera.zoom};interacted=true;automaticFit=false;request();return;}
      if(event.key==='Escape'){keyboard=null;hover=null;focusText(null,true);request();return;}
      if(event.key==='f'||event.key==='Home'){event.preventDefault();fit();return;}
      if(['+','=','-','_'].includes(event.key)){event.preventDefault();zoom(['-','_'].includes(event.key)?.8:1.25);return;}
      const delta={ArrowLeft:[30,0],ArrowRight:[-30,0],ArrowUp:[0,30],ArrowDown:[0,-30]}[event.key];
      if(delta){event.preventDefault();interacted=true;automaticFit=false;camera={...camera,x:camera.x+delta[0],y:camera.y+delta[1]};request();}
    }
    function visibility(){if(document.hidden&&frame!==null){cancelAnimationFrame(frame);frame=null;remember();}else request();}
    const listeners=[['pointerdown',down],['pointermove',move],['pointerup',finish],['pointercancel',finish],['lostpointercapture',finish],['pointerleave',leave],['wheel',wheel],['keydown',key]];
    for(const [type,fn] of listeners)element.addEventListener(type,fn,type==='wheel'?{passive:false}:undefined);
    document.addEventListener('visibilitychange',visibility);
    engine.current={fit,reset,zoom,activate(){if(!enabled.current){if(frame!==null){cancelAnimationFrame(frame);frame=null;}remember();}else request();}};
    resize();request();
    return()=>{remember();disposed=true;if(frame!==null)cancelAnimationFrame(frame);observer.disconnect();intersection.disconnect();document.removeEventListener('visibilitychange',visibility);for(const [type,fn] of listeners)element.removeEventListener(type,fn);engine.current=null;element.width=1;element.height=1;points.length=0;lookup.clear();};
  },[graph,cacheScope,cacheKey,folder]);
  useEffect(()=>engine.current?.activate(),[active]);
  return <div ref={host} className="repository-network" data-graph-nodes={graph.nodes.length} data-graph-links={graph.links.length} data-active={active?'true':'false'}>
    <canvas ref={canvas} tabIndex={0} role="img" aria-label={`Memory network: ${graph.nodes.length} records, ${graph.links.length} stored links`} aria-describedby={id}/>
    <div className="repository-network-controls"><InstrumentButton icon={Maximize2} label="Fit memory network" onClick={()=>engine.current?.fit()}/><InstrumentButton icon={Minus} label="Zoom memory network out" onClick={()=>engine.current?.zoom(.8)}/><InstrumentButton icon={Plus} label="Zoom memory network in" onClick={()=>engine.current?.zoom(1.25)}/><InstrumentButton icon={RotateCcw} label="Reset memory network layout" onClick={()=>engine.current?.reset()}/></div>
    <span ref={hoverText} className="repository-network-hover"/>
    <span className="repository-network-key">{graph.nodes.length} records · {graph.links.length} stored links</span>
    <p id={id} className="repository-network-sr">Drag the background to pan. Scroll to zoom. Drag a dot to move it; click to open. Use search, then Enter to open the first result. On the graph, square brackets select records, Enter opens, arrows pan, F fits.</p>
    <span ref={status} className="repository-network-sr" role="status" aria-live="polite"/>
    {!graph.nodes.length&&<p className="repository-empty">No records match this view.</p>}
  </div>;
}
