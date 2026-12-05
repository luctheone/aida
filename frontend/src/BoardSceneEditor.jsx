import React,{useEffect,useMemo,useRef,useState} from 'react';
import {ArrowLeft,MousePointer2,Hand,Type,Image as ImageIcon,Square,Circle,Minus,Pencil,PenTool,Layers,SlidersHorizontal,Undo2,Redo2,Eye,EyeOff,Lock,Unlock,Group,Ungroup,Copy,Trash2,Scan,Plus,X,ChevronDown,ChevronRight,Workflow,Archive} from 'lucide-react';
import {resizeSelection,reparentSelection,reorderSelection,alignSelection,applyCommand,boundsOf,deleteSelection,descendants,distributeSelection,duplicateSelection,fitScene,groupSelection,makeSceneItem,marqueeSelection,projectBoardScene,rotatePoint,sceneContent,sceneEdgeConnections,sceneEdgeGeometry,sceneHierarchy,sceneId,sceneTextRuns,DEFAULT_TEXT_STYLE,selectionBounds,selectionRoots,snapTranslation,transformSelection,ungroupSelection,zoomSceneAt,hitScene,isFarPaint} from './boardSceneModel.mjs';
import {movePathHandle,pathHandles,pointsPath,scalePath,translatePath} from './scenePath.mjs';
import {figmaOriginalLineSegments,isFigmaSourceObject} from './figmaBoardLayout.mjs';
import {boardForm,cardHeight,cardWidth,vacantPosition} from './boardModel.mjs';
import SceneObjects from './SceneObjects';
import SceneTextEditor from './SceneTextEditor';
import SceneInterchangePanel from './SceneInterchangePanel';
import {importSceneJSON} from './boardSceneInterchange.mjs';
import './board-scene.css';

const tools=[['select','Select',MousePointer2],['hand','Pan',Hand],['text','Text',Type],['image','Image',ImageIcon],['rect','Rectangle',Square],['frame','Frame',Square],['ellipse','Ellipse',Circle],['line','Line',Minus],['pencil','Freehand',Pencil],['pen','Pen',PenTool],['connect','Connect',Workflow]];
const round=value=>Math.round(value*100)/100;
const localPoint=(event,element)=>{const box=element.getBoundingClientRect();return {x:event.clientX-box.left,y:event.clientY-box.top};};
const worldPoint=(point,camera)=>({x:(point.x-camera.x)/camera.zoom,y:(point.y-camera.y)/camera.zoom});
const fieldTarget=element=>Boolean(element.closest('input,textarea,select,[contenteditable=true]'));

function Field({label,value,onCommit,min,max,step=1,disabled=false,type='number',maxLength}){
  const displayed=type==='number'&&typeof value==='number'?String(Number(value.toFixed(6))):String(value??'');
  const [draft,setDraft]=useState(displayed),cancelled=useRef(false),dirty=useRef(false);
  useEffect(()=>{setDraft(displayed);dirty.current=false;},[value,type]);
  return <label className="scene-field"><span>{label}</span><input aria-label={label} type={type} value={draft} disabled={disabled} min={min} max={max} step={step} maxLength={maxLength} onChange={event=>{dirty.current=true;setDraft(event.target.value);}} onBlur={()=>{
    const next=type==='number'?Number(draft):draft,valid=type==='number'?draft!==''&&Number.isFinite(next)&&(min===undefined||next>=min)&&(max===undefined||next<=max):!/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(draft);
    if(dirty.current&&!cancelled.current&&valid&&next!==value)onCommit(next);else setDraft(displayed);cancelled.current=false;dirty.current=false;
  }} onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();event.currentTarget.blur();}if(event.key==='Escape'){event.preventDefault();cancelled.current=true;setDraft(displayed);event.currentTarget.blur();}}}/></label>;
}
function Control({label,icon:Icon,onClick,active,disabled,children}){return <button type="button" title={label} aria-label={label} aria-pressed={active===undefined?undefined:active} disabled={disabled} onClick={onClick}>{Icon&&<Icon size={16}/>} {children}</button>;}

export default function BoardSceneEditor({boardId,board,nodes,edges,apiClient,workspaceGeneration,onNodesChange,onClose,onOpenMemory,identity,views,onOpenConnection,onConnect,onArchiveMemory,focusRef,placementRef}){
  const [scene,setScene]=useState(null),[items,setItems]=useState([]),[localNodes,setLocalNodes]=useState([]),[assets,setAssets]=useState(new Map()),[selected,setSelected]=useState([]);
  const [camera,setCamera]=useState({x:0,y:0,zoom:1}),[size,setSize]=useState({width:900,height:600}),[tool,setTool]=useState('select'),[panel,setPanel]=useState(null),[collapsed,setCollapsed]=useState(new Set());
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[failed,setFailed]=useState(null),[marquee,setMarquee]=useState(null),[guides,setGuides]=useState([]),[editing,setEditing]=useState(null),[vectorEditing,setVectorEditing]=useState(null),[penPoints,setPenPoints]=useState([]),[grid,setGrid]=useState(false);
  const [edgeHover,setEdgeHover]=useState(null),[proposed,setProposed]=useState(null),[pendingFocus,setPendingFocus]=useState(null);
  const [basis,setBasis]=useState(nodes.some(isFigmaSourceObject)?'source':'working'),[recordQuery,setRecordQuery]=useState('');
  const surface=useRef(null),svg=useRef(null),upload=useRef(null),imageTarget=useRef(null),gesture=useRef(null),lastHit=useRef(null),spaceHeld=useRef(false),alive=useRef(false),request=useRef(0),latest=useRef(null),clipboard=useRef(null),aborters=useRef(new Set()),inFlight=useRef(false);
  const path=`/boards/${encodeURIComponent(boardId)}/scene`;
  const nodeMap=useMemo(()=>{const result=new Map();for(const node of [...nodes,...localNodes])if(!result.has(node.id)||result.get(node.id).revision<node.revision)result.set(node.id,node);return result;},[nodes,localNodes]);
  const hierarchy=useMemo(()=>sceneHierarchy(items),[items]),box=useMemo(()=>selectionBounds(items,selected),[items,selected]),selectedTree=useMemo(()=>descendants(items,selected),[items,selected]);
  // The original artwork already carries the Figma connector strokes; pass them through so a
  // saved relationship is drawn once, not twice.
  const connectorStrokes=useMemo(()=>new Map(figmaOriginalLineSegments(nodes,edges).map(row=>[row.edgeId,row])),[nodes,edges]);
  const relationships=useMemo(()=>sceneEdgeConnections(edges,items,{connectors:connectorStrokes}),[edges,items,connectorStrokes]);
  const selectedItems=selected.map(id=>hierarchy.byId.get(id)).filter(Boolean),single=selectedItems.length===1?selectedItems[0]:null;
  // Words cannot be read below the overview zoom, so the canvas paints object geometry instead of
  // laying out every run; the objects a person is working on keep their words.
  const farPaint=isFarPaint(camera.zoom),readingIds=useMemo(()=>new Set(selected),[selected]);
  const blocked=busy||Boolean(failed)||!scene||Boolean(editing),locked=selectedItems.some(item=>hierarchy.effective.get(item.id)?.locked);
  const selectionFrame=single&&single.kind!=='group'?single:box;
  const seenRecords=useRef(null),commitRef=useRef(null);
  latest.current={scene,items,camera,selected,blocked,nodeMap,assets,tool,editing,penPoints,vectorEditing,size};
  // Imperative desk handlers must reach the current commit, not the one from their first render.
  commitRef.current=commit;
  function fit(target=items){setCamera(fitScene(target,size,{padding:70}));}
  async function resolveAssets(next,known,signal){
    const images=new Map(known);
    await Promise.all([...new Set(next.map(item=>item.asset_id).filter(id=>id&&!images.has(id)))].map(async id=>{
      const value=await apiClient(`${path}/assets/${encodeURIComponent(id)}`,undefined,undefined,{signal});
      if(value.workspace_generation!==workspaceGeneration)throw Error('The workspace changed.');
      images.set(id,value.asset||value);
    }));
    return images;
  }
  async function load(){
    if(inFlight.current)return;
    inFlight.current=true;
    const ticket=++request.current,controller=new AbortController();aborters.current.add(controller);setBusy(true);setError('');
    try{
      const result=await apiClient(path,undefined,undefined,{signal:controller.signal});
      if(!alive.current||ticket!==request.current)return;
      if(result.workspace_generation!==workspaceGeneration)throw Error('The workspace changed. Reopen this board.');
      const next=result.revision===0?projectBoardScene(nodes,edges,{basis}).items:result.items;
      const images=await resolveAssets(next,[],controller.signal);
      if(!alive.current||ticket!==request.current)return;
      setScene(result);setItems(next);setAssets(images);setSelected([]);setFailed(null);setLocalNodes([]);setCamera(fitScene(next,{width:surface.current?.clientWidth||900,height:surface.current?.clientHeight||600},{padding:70}));
    }catch(failure){if(alive.current&&ticket===request.current&&failure.name!=='AbortError')setError(failure.message);}
    finally{aborters.current.delete(controller);if(ticket===request.current){inFlight.current=false;if(alive.current)setBusy(false);}}
  }
  useEffect(()=>{alive.current=true;seenRecords.current=null;load();return()=>{alive.current=false;request.current++;inFlight.current=false;for(const controller of aborters.current)controller.abort();aborters.current.clear();clipboard.current=null;};},[boardId,workspaceGeneration]);
  useEffect(()=>{const observer=new ResizeObserver(([entry])=>setSize({width:entry.contentRect.width,height:entry.contentRect.height}));if(surface.current)observer.observe(surface.current);return()=>observer.disconnect();},[]);

  // The desk reaches the board from elsewhere: a focused record must be found and framed,
  // and a record created outside the canvas needs a clear spot inside the current view.
  function recordPlacement(node,current){
    const width=cardWidth(node),height=cardHeight(node)||220,image=node.image_url||node.image_data;
    const occupied=current.items.filter(item=>!item.deleted).map(item=>({x:item.x,y:item.y,width:item.width,height:item.height}));
    const center=worldPoint({x:current.size.width/2,y:current.size.height/2},current.camera);
    const spot=vacantPosition({x:center.x-width/2,y:center.y-height/2},{width,height},occupied);
    return makeSceneItem(image?'image':'text',{x:spot.x,y:spot.y,width,height,node_id:node.id,content_revision:image?null:node.revision||null,order:Math.max(-1,...current.items.map(item=>item.order))+1,sensitivity:node.sensitivity||'private',style:image?{fit:node.presentation?.fit||'contain'}:{...DEFAULT_TEXT_STYLE,fontSize:boardForm(node)==='annotation'?24:18}});
  }
  function frameItem(item){setSelected([item.id]);setCamera(fitScene([item],latest.current.size,{padding:120}));}
  useEffect(()=>{
    if(!focusRef)return;
    focusRef.current=id=>{
      const current=latest.current,row=current.items.find(item=>item.node_id===id&&!item.deleted);
      setPendingFocus(row?null:id);
      if(row){frameItem(row);return true;}
      if(!current.nodeMap.get(id))return false;
      // A record the desk asked to see belongs on the board. Placing it is a canvas write, so
      // it starts as soon as one can run rather than being lost behind an edit already in flight.
      return Boolean(current.scene);
    };
    return ()=>{focusRef.current=()=>{};};
  },[focusRef]);
  useEffect(()=>{
    if(!pendingFocus||!scene||busy||failed||editing||inFlight.current)return;
    const row=items.find(item=>item.node_id===pendingFocus&&!item.deleted);
    if(row){setPendingFocus(null);frameItem(row);return;}
    const node=nodeMap.get(pendingFocus);
    if(!node){setPendingFocus(null);return;}
    const addition=recordPlacement(node,latest.current);
    commitRef.current([...latest.current.items,addition],'Place memory').then(placed=>{
      if(!placed)return;
      setPendingFocus(null);frameItem(addition);
    });
  },[pendingFocus,items,scene,busy,failed,editing,nodeMap]);
  useEffect(()=>{
    if(!placementRef)return;
    placementRef.current=type=>{
      const current=latest.current;
      if(!current.scene||current.size.width<2)return null;
      const center=worldPoint({x:current.size.width/2,y:current.size.height/2},current.camera),bounds={width:cardWidth({type}),height:cardHeight({type})||220};
      return vacantPosition({x:center.x-bounds.width/2,y:center.y-bounds.height/2},bounds,current.items.filter(item=>!item.deleted).map(item=>({x:item.x,y:item.y,width:item.width,height:item.height})));
    };
    return ()=>{placementRef.current=null;};
  },[placementRef]);
  useEffect(()=>{
    if(!scene||busy||failed||editing||inFlight.current)return;
    const ids=nodes.filter(node=>node.status!=='archived').map(node=>node.id);
    if(seenRecords.current===null){
      // A canvas that has never been written gets this board's records laid out once. Afterwards the
      // scene itself decides what is already placed, so reopening a board never re-adds anything and a
      // deliberately emptied canvas stays empty.
      const materialised=scene.revision>0||items.some(item=>!item.deleted&&item.node_id);
      seenRecords.current=new Set(materialised?ids:[]);
      if(materialised)return;
    }
    const fresh=ids.filter(id=>!seenRecords.current.has(id));
    if(!fresh.length)return;
    seenRecords.current=new Set(ids);
    const current=latest.current;
    const placed=new Set(current.items.filter(item=>!item.deleted&&item.node_id).map(item=>item.node_id));
    const additions=[];
    let cursor=current;
    for(const id of fresh){
      const node=cursor.nodeMap.get(id);if(!node||placed.has(id))continue;
      const addition=recordPlacement(node,cursor);
      // Each new object is measured against the ones just added, so none lands on top of another.
      cursor={...cursor,items:[...cursor.items,addition]};
      placed.add(id);
      additions.push(addition);
    }
    if(additions.length)commit([...latest.current.items,...additions],'Place new memories');
  },[nodes,scene,busy,failed,editing]);
  useEffect(()=>{
    const element=surface.current;
    const wheel=event=>{
      if(event.target.closest('.scene-panel,.scene-text-editing'))return;
      event.preventDefault();if(gesture.current)return;
      const current=latest.current.camera,point=localPoint(event,element);
      if(event.ctrlKey||event.metaKey)setCamera(zoomSceneAt(current,point,current.zoom*Math.exp(-event.deltaY*.006)));
      else setCamera({...current,x:current.x-event.deltaX,y:current.y-event.deltaY});
    };
    element.addEventListener('wheel',wheel,{passive:false});return()=>element.removeEventListener('wheel',wheel);
  },[]);
  async function send(command,next,newAssets=[]){
    if(inFlight.current||!alive.current)return false;
    inFlight.current=true;
    const ticket=++request.current,controller=new AbortController();aborters.current.add(controller);setBusy(true);setError('');
    try{
      const result=await apiClient(path,{...command,workspace_generation:workspaceGeneration},undefined,{signal:controller.signal});
      if(!alive.current||ticket!==request.current)return false;
      if(result.workspace_generation!==workspaceGeneration)throw Error('The workspace changed. Reopen this board.');
      const images=await resolveAssets(result.scene.items,[...latest.current.assets,...newAssets.map(asset=>[asset.id,asset])],controller.signal);
      if(!alive.current||ticket!==request.current)return false;
      setScene(result.scene);setItems(result.scene.items);setAssets(images);setFailed(null);setLocalNodes(previous=>[...previous,...result.nodes]);onNodesChange?.(result.nodes);
      setSelected(previous=>previous.filter(id=>result.scene.items.some(item=>item.id===id)));return true;
    }catch(failure){
      if(alive.current&&ticket===request.current&&failure.name!=='AbortError'){setError(failure.message);setFailed({command,next,newAssets});}return false;
    }finally{aborters.current.delete(controller);if(ticket===request.current){inFlight.current=false;if(alive.current)setBusy(false);}}
  }
  async function commit(next,label,options={}){
    if(inFlight.current||gesture.current||busy||failed||!scene||editing&&!options.fromText)return false;
    try{
      const command=applyCommand(latest.current.scene,latest.current.items,next,label,options);
      if(!command.items.length&&!command.nodes.length&&!command.assets.length&&!command.initial_items?.length)return true;
      if(new TextEncoder().encode(JSON.stringify(command)).length>8*1024*1024-1024)throw Error('This edit exceeds the 8 MB transaction limit. Import or edit a smaller selection.');
      setItems(next);return await send(command,next,options.assets);
    }catch(failure){setError(failure.message);return false;}
  }
  function operate(label,change){if(blocked||inFlight.current||gesture.current)return;try{const next=change(items);commit(next,label);}catch(failure){setError(failure.message);}}
  function history(action){if(blocked||inFlight.current||gesture.current)return;send({action,expected_revision:scene.revision,command_id:sceneId()},items);}
  function pick(id,event){
    let item=hierarchy.byId.get(id);if(!item||hierarchy.effective.get(id).locked)return null;
    if(!event.metaKey&&!event.ctrlKey)while(item.parent_id){const parent=hierarchy.byId.get(item.parent_id);if(parent.kind!=='group')break;item=parent;}
    return item.id;
  }
  function pointerDown(event){
    if(event.button!==0&&event.button!==1)return;
    surface.current.focus({preventScroll:true});if(editing)return;
    const point=localPoint(event,surface.current),world=worldPoint(point,camera);
    if(event.button===1||spaceHeld.current||tool==='hand')gesture.current={kind:'pan',point,camera};
    else if(blocked||inFlight.current)return;
    else if(tool==='pen'){setPenPoints(previous=>[...previous,world]);return;}
    else if(tool==='connect'){
      const raw=event.target.closest('[data-scene-id]')?.dataset.sceneId,item=raw?hierarchy.byId.get(raw):hitScene(items,world);
      if(!item?.node_id){setError('Connect starts from an object that places a record.');return;}
      gesture.current={kind:'connect',from:item,world};setProposed({from:item,world});
    }
    else{
      const handle=tool==='select'?event.target.closest('[data-scene-handle]')?.dataset.sceneHandle:null;
      const vector=tool==='select'?event.target.closest('[data-vector-handle]')?.dataset.vectorHandle:null;
      if(vector&&single?.kind==='path')gesture.current={kind:'vector',before:items,item:single,handle:JSON.parse(vector)};
      else if(handle&&box)gesture.current={kind:handle==='rotate'?'rotate':'resize',handle,point,world,before:items,ids:selected,box:selectionFrame};
      else if(tool==='select'){
        const hitEdge=event.target.closest('[data-scene-edge]')?.getAttribute('data-scene-edge'),row=hitEdge&&relationships.find(entry=>entry.edge.id===hitEdge);
        if(row){onOpenConnection?.(row.edge);return;}
        const raw=event.target.closest('[data-scene-id]')?.dataset.sceneId,id=pick(raw,event);lastHit.current=raw||null;
        if(id){
          const chosen=event.shiftKey?(selected.includes(id)?selected.filter(key=>key!==id):[...selected,id]):selected.includes(id)?selected:[id];
          setSelected(chosen);gesture.current={kind:'move',point,world,before:items,ids:chosen};
        }else{if(!event.shiftKey)setSelected([]);gesture.current={kind:'marquee',point,world,before:items,ids:event.shiftKey?selected:[]};setMarquee({x:world.x,y:world.y,width:0,height:0});}
      }else if(tool==='text'){
        createText(world);setTool('select');return;
      }else if(tool!=='image'){
        const kind=['line','pencil'].includes(tool)?'path':tool,item=makeSceneItem(kind,{x:world.x,y:world.y,width:1,height:1,order:Math.max(0,...items.map(item=>item.order))+1,sensitivity:board?.sensitivity||'private'});
        gesture.current={kind:'draw',point,world,before:items,item,tool,points:[world]};setItems([...items,item]);setSelected([item.id]);
      }
    }
    if(gesture.current){event.preventDefault();svg.current.setPointerCapture(event.pointerId);}
  }
  function pointerMove(event){
    const active=gesture.current;if(!active)return;
    const point=localPoint(event,surface.current),world=worldPoint(point,latest.current.camera),dx=world.x-(active.world?.x||0),dy=world.y-(active.world?.y||0);
    if(active.kind==='pan'){setCamera({...active.camera,x:active.camera.x+point.x-active.point.x,y:active.camera.y+point.y-active.point.y});return;}
    try{
      if(active.kind==='move'){
        if(Math.hypot(point.x-active.point.x,point.y-active.point.y)<3&&!active.moved)return;
        active.moved=true;const snapped=event.altKey?{dx,dy,guides:[]}:snapTranslation(active.before,active.ids,{dx,dy},{zoom:camera.zoom,grid:grid?10:0});
        active.after=transformSelection(active.before,active.ids,snapped);setItems(active.after);setGuides(snapped.guides);
      }else if(active.kind==='connect')setProposed({from:active.from,world});
      else if(active.kind==='marquee')setMarquee({x:Math.min(active.world.x,world.x),y:Math.min(active.world.y,world.y),width:Math.abs(dx),height:Math.abs(dy)});
      else if(active.kind==='rotate'){
        const pivot={x:active.box.x+active.box.width/2,y:active.box.y+active.box.height/2};
        let rotation=(Math.atan2(world.y-pivot.y,world.x-pivot.x)-Math.atan2(active.world.y-pivot.y,active.world.x-pivot.x))*180/Math.PI;
        if(event.shiftKey)rotation=Math.round(rotation/15)*15;
        active.after=transformSelection(active.before,active.ids,{rotation,pivot});setItems(active.after);
      }else if(active.kind==='resize'){
        active.after=resizeSelection(active.before,active.ids,{handle:active.handle,dx,dy,uniform:event.shiftKey});setItems(active.after);
      }else if(active.kind==='vector'){
        const item=active.item,local=rotatePoint(world,{x:item.x+item.width/2,y:item.y+item.height/2},-item.rotation);
        active.after=active.before.map(row=>row.id===item.id?{...row,path:movePathHandle(item.path,active.handle,{x:local.x-item.x,y:local.y-item.y})}:row);setItems(active.after);
      }else if(active.kind==='draw'){
        if(active.tool==='pencil'&&Math.hypot(world.x-active.points.at(-1).x,world.y-active.points.at(-1).y)*camera.zoom>2)active.points.push(world);
        const points=active.tool==='pencil'?active.points:[active.world,world],x=Math.min(...points.map(point=>point.x)),y=Math.min(...points.map(point=>point.y)),width=Math.max(.01,Math.max(...points.map(point=>point.x))-x),height=Math.max(.01,Math.max(...points.map(point=>point.y))-y);
        const item={...active.item,x,y,width,height,...(active.item.kind==='path'?{path:pointsPath(points.map(point=>({x:point.x-x,y:point.y-y})),{curve:active.tool==='pencil'})}:{})};
        active.after=[...active.before,item];setItems(active.after);
      }
    }catch(failure){setError(failure.message);}
  }
  function pointerUp(event){
    const active=gesture.current;if(!active)return;gesture.current=null;setGuides([]);
    if(svg.current.hasPointerCapture(event.pointerId))svg.current.releasePointerCapture(event.pointerId);
    if(active.kind==='marquee'){if(marquee)setSelected([...new Set([...active.ids,...marqueeSelection(items,marquee,{contain:event.altKey})])]);setMarquee(null);return;}
    if(active.kind==='connect'){
      setProposed(null);
      const world=worldPoint(localPoint(event,surface.current),latest.current.camera),target=hitScene(items,world);
      if(!target?.node_id)setError('Release on another object to connect them.');
      else if(target.node_id===active.from.node_id)setError('An object cannot connect to itself.');
      else onConnect?.({source:active.from.node_id,target:target.node_id});
      return;
    }
    if(active.after){
      try{
        if(active.kind==='vector'||active.kind==='draw'&&active.item.kind==='path'){
          const item=active.after.find(row=>row.id===active.item.id),measure=document.createElementNS('http://www.w3.org/2000/svg','path');
          measure.setAttribute('d',item.path);measure.setAttribute('visibility','hidden');svg.current.appendChild(measure);
          let bounds;try{bounds=measure.getBBox();}finally{measure.remove();}
          const width=Math.max(.01,bounds.width),height=Math.max(.01,bounds.height),center=rotatePoint({x:item.x+bounds.x+width/2,y:item.y+bounds.y+height/2},{x:item.x+item.width/2,y:item.y+item.height/2},item.rotation);
          active.after=active.after.map(row=>row.id===item.id?{...row,x:center.x-width/2,y:center.y-height/2,width,height,path:translatePath(row.path,-bounds.x,-bounds.y)}:row);setItems(active.after);
        }
        const command=applyCommand(scene,active.before,active.after,{move:'Move objects',resize:'Resize objects',rotate:'Rotate objects',vector:'Edit drawing point',draw:'Draw object'}[active.kind]);
        if(command.items.length||command.initial_items?.length)send(command,active.after);if(active.kind==='draw')setTool('select');
      }catch(failure){setItems(active.before);setError(failure.message);}
    }else if(active.before)setItems(active.before);
  }
  function cancelGesture(){const active=gesture.current;if(active?.before)setItems(active.before);gesture.current=null;setMarquee(null);setGuides([]);setProposed(null);}
  async function createText(point){
    const id=sceneId(),item=makeSceneItem('text',{...point,node_id:id,text:'',content_revision:1,order:Math.max(0,...items.map(item=>item.order))+1,sensitivity:board?.sensitivity||'private'});
    setSelected([item.id]);if(await commit([...items,item],'Create text',{nodes:[{id,expected_revision:0,title:'Text',body:''}]})){setSelected([item.id]);setEditing(item.id);}
  }
  function beginText(id){const item=hierarchy.byId.get(id);if(blocked||item?.kind!=='text'||hierarchy.effective.get(id).locked)return;setEditing(id);setSelected([id]);fit([item]);}
  async function saveText(value){
    const item=hierarchy.byId.get(editing),node=nodeMap.get(item?.node_id);if(!item)return;
    const nextRevision=node?node.revision+(value.text!==node.body?1:0):null;
    const next=items.map(row=>row.id===item.id?{...row,text:node?'':value.text,runs:value.runs,content_revision:nextRevision}:row);
    const patches=node&&value.text!==node.body?[{id:node.id,expected_revision:node.revision,body:value.text}]:[];
    if(await commit(next,'Edit text',{nodes:patches,fromText:true}))setEditing(null);
  }
  async function imageFile(event){
    const file=event.target.files?.[0],target=imageTarget.current;imageTarget.current=null;event.target.value='';if(!file||blocked||inFlight.current)return;
    try{
      if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>2*1024*1024)throw Error('Choose a PNG, JPEG or WebP image no larger than 2 MB.');
      const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(Error('The image could not be read.'));reader.readAsDataURL(file);});
      const image=await createImageBitmap(file),width=Math.min(600,image.width),height=width*image.height/image.width;image.close();
      if(!alive.current||latest.current.blocked||inFlight.current||gesture.current)return;
      const current=latest.current;
      if(target){
        const item=current.items.find(item=>item.id===target);
        if(item?.kind!=='image'||sceneHierarchy(current.items).effective.get(target).locked)throw Error('Select an unlocked image to replace.');
        const node=current.nodeMap.get(item.node_id);
        if(item.node_id&&!node)throw Error('The linked image record is unavailable.');
        if(node)await commit(current.items,'Replace linked image',{nodes:[{id:node.id,expected_revision:node.revision,image_data:data,image_url:''}]});
        else{const asset={id:sceneId(),data};await commit(current.items.map(row=>row.id===target?{...row,asset_id:asset.id}:row),'Replace image',{assets:[asset]});}
        return;
      }
      const id=sceneId(),point=worldPoint({x:current.size.width/2,y:current.size.height/2},current.camera),item=makeSceneItem('image',{x:point.x-width/2,y:point.y-height/2,width,height,node_id:id,content_revision:null,style:{fit:'contain'},sensitivity:board?.sensitivity||'private',order:Math.max(0,...current.items.map(row=>row.order))+1});
      setSelected([item.id]);await commit([...current.items,item],'Add image',{nodes:[{id,expected_revision:0,title:file.name,body:'',image_data:data}]});
    }catch(failure){if(alive.current)setError(failure.message);}
  }
  async function importDocument(document){
    if(inFlight.current||latest.current.blocked||gesture.current)return false;
    const current=latest.current;
    const imported=importSceneJSON(document,{existingIds:[...current.items.map(item=>item.id),...current.nodeMap.keys()],existingAssetIds:[...current.assets.keys()],existingItemCount:current.scene.item_count??current.items.length,pendingItemOperations:current.scene.revision===0?current.items.length:0});
    const top=Math.max(0,...current.items.filter(item=>!item.parent_id).map(item=>item.order))+1;
    const added=imported.items.map(item=>item.parent_id?item:{...item,order:top+item.order});
    if(await commit([...current.items,...added],'Import visual scene',{assets:imported.assets})){
      setSelected(added.filter(item=>!item.parent_id).map(item=>item.id));fit(added);setPanel(null);return true;
    }
    return false;
  }
  async function saveExport(kind,content){
    const controller=new AbortController();
    aborters.current.add(controller);
    try{
      const value=await apiClient(`${path}/export`,{workspace_generation:workspaceGeneration,consent:'save-outside-encrypted-vault',format:kind,name:`aida-board.${kind==='svg'?'svg':'scene.json'}`,document:content},undefined,{signal:controller.signal});
      if(value.workspace_generation!==workspaceGeneration)throw Error('The workspace changed. Reopen the board before exporting.');
      return value;
    }finally{aborters.current.delete(controller);}
  }
  function finishPen(closed=false){
    if(blocked||inFlight.current||gesture.current)return;
    if(penPoints.length<2){setPenPoints([]);return;}
    const x=Math.min(...penPoints.map(point=>point.x)),y=Math.min(...penPoints.map(point=>point.y));
    const item=makeSceneItem('path',{x,y,width:Math.max(.01,Math.max(...penPoints.map(point=>point.x))-x),height:Math.max(.01,Math.max(...penPoints.map(point=>point.y))-y),path:pointsPath(penPoints.map(point=>({x:point.x-x,y:point.y-y})),{closed}),sensitivity:board?.sensitivity||'private',order:Math.max(0,...items.map(row=>row.order))+1});
    setPenPoints([]);setSelected([item.id]);commit([...items,item],'Draw path');setTool('select');
  }
  function chooseBasis(value){
    if(blocked||inFlight.current||gesture.current||scene.revision!==0)return;
    const next=projectBoardScene(nodes,edges,{basis:value}).items;
    setBasis(value);setItems(next);setSelected([]);setVectorEditing(null);setPenPoints([]);fit(next);
  }
  async function placeMemory(node){
    if(blocked||inFlight.current||gesture.current)return;
    const item=projectBoardScene([node],[],{basis:'working'}).items[0];
    const center=worldPoint({x:size.width/2,y:size.height/2},camera);
    Object.assign(item,{x:center.x-item.width/2,y:center.y-item.height/2,order:Math.max(0,...items.map(row=>row.order))+1});
    if(await commit([...items,item],'Place existing memory')){setSelected([item.id]);setPanel(null);setTool('select');}
  }
  function duplicate(){if(blocked||inFlight.current||gesture.current)return;const result=duplicateSelection(items,selected);setSelected(result.ids);commit(result.items,'Duplicate placements');}
  function patchSelected(patch,label='Change properties'){operate(label,rows=>rows.map(item=>selected.includes(item.id)?{...item,...patch}:item));}
  function styleSelected(patch){operate('Style objects',rows=>rows.map(item=>selected.includes(item.id)?{...item,style:{...item.style,...patch},...(item.kind==='text'?{runs:sceneTextRuns(item,nodeMap.get(item.node_id)).map(run=>({...run,style:Object.fromEntries(Object.entries(run.style).filter(([key])=>!(key in patch)))})),content_revision:item.node_id?nodeMap.get(item.node_id)?.revision??null:null}:{})}:item));}
  function dimensions(field,value){
    if(!single)return;
    const current=single.kind==='group'?box:single;
    if(['x','y'].includes(field)){operate('Move objects',rows=>transformSelection(rows,selected,{[field==='x'?'dx':'dy']:value-current[field]}));return;}
    if(field==='rotation'){operate('Rotate objects',rows=>transformSelection(rows,selected,{rotation:value-single.rotation,...(single.kind==='frame'?{pivot:{x:single.x+single.width/2,y:single.y+single.height/2}}:{})}));return;}
    if(single.kind==='group'){operate('Scale group',rows=>transformSelection(rows,selected,{scale:value/current[field],pivot:{x:current.x,y:current.y}}));return;}
    const delta=rotatePoint({x:field==='width'?value-single.width:0,y:field==='height'?value-single.height:0},{x:0,y:0},selectedTree.size===1||single.kind==='frame'?single.rotation:0);
    operate('Resize object',rows=>resizeSelection(rows,selected,{handle:field==='width'?'e':'s',dx:delta.x,dy:delta.y}));
  }
  function keyboard(event){
    if(fieldTarget(event.target))return;
    const command=event.metaKey||event.ctrlKey,key=event.key.toLowerCase();
    if(event.key===' '){event.preventDefault();spaceHeld.current=true;return;}
    if(event.key==='Escape'){cancelGesture();setPenPoints([]);setVectorEditing(null);setSelected([]);return;}
    if(blocked||inFlight.current||gesture.current)return;
    if(command&&key==='z'){event.preventDefault();history(event.shiftKey?'redo':'undo');}
    else if(command&&key==='a'){event.preventDefault();setSelected(hierarchy.ordered.filter(item=>hierarchy.effective.get(item.id).visible&&!hierarchy.effective.get(item.id).locked).map(item=>item.id));}
    else if(command&&key==='d'){event.preventDefault();duplicate();}
    else if(command&&key==='g'){event.preventDefault();if(event.shiftKey)operate('Ungroup objects',rows=>ungroupSelection(rows,selected));else try{const result=groupSelection(items,selected);setSelected([result.group.id]);commit(result.items,'Group objects');}catch(failure){setError(failure.message);}}
    else if(command&&key==='c'){event.preventDefault();const ids=descendants(items,selected);clipboard.current=structuredClone(items.filter(item=>ids.has(item.id)));}
    else if(command&&key==='v'&&clipboard.current){event.preventDefault();const source=clipboard.current.map(item=>({...item,parent_id:clipboard.current.some(row=>row.id===item.parent_id)?item.parent_id:null})),copy=duplicateSelection(source,source.map(item=>item.id));const added=copy.items.filter(item=>!source.some(row=>row.id===item.id));setSelected(copy.ids);commit([...items,...added],'Paste placements');}
    else if(event.key==='Delete'||event.key==='Backspace'){event.preventDefault();operate('Remove placements',rows=>deleteSelection(rows,selected));}
    else if(event.key.startsWith('Arrow')){event.preventDefault();const distance=event.shiftKey?10:1;operate('Nudge objects',rows=>transformSelection(rows,selected,{dx:event.key==='ArrowLeft'?-distance:event.key==='ArrowRight'?distance:0,dy:event.key==='ArrowUp'?-distance:event.key==='ArrowDown'?distance:0}));}
    else if(event.key==='Enter'&&penPoints.length)finishPen(event.shiftKey);
    else if(event.key==='Enter'&&single?.kind==='text')beginText(single.id);
    else if(!command&&({v:'select',h:'hand',t:'text',r:'rect',o:'ellipse',l:'line',p:'pen'}[key]))setTool({v:'select',h:'hand',t:'text',r:'rect',o:'ellipse',l:'line',p:'pen'}[key]);
  }
  const editItem=hierarchy.byId.get(editing),editContent=editItem?sceneContent(editItem,nodeMap,assets):null;
  const placed=new Set(items.map(item=>item.node_id)),availableRecords=panel==='records'?[...nodeMap.values()].filter(node=>node.status!=='archived'&&!placed.has(node.id)&&`${node.title}\n${node.body||''}`.toLocaleLowerCase().includes(recordQuery.toLocaleLowerCase())):[];
  const renderLayers=parent=>(hierarchy.children.get(parent)||[]).slice().reverse().map(item=>{
    const children=hierarchy.children.get(item.id)||[],content=sceneContent(item,nodeMap,assets);
    return <li key={item.id} data-scene-layer-id={item.id}><div className={selected.includes(item.id)?'is-selected':''}>
      <button aria-label={`${collapsed.has(item.id)?'Expand':'Collapse'} ${content.title}`} disabled={!children.length} onClick={()=>setCollapsed(previous=>{const next=new Set(previous);if(next.has(item.id))next.delete(item.id);else next.add(item.id);return next;})}>{children.length?(collapsed.has(item.id)?<ChevronRight size={12}/>:<ChevronDown size={12}/>):<span/>}</button>
      <button className="scene-layer-title" onClick={event=>{setSelected(event.shiftKey?[...new Set([...selected,item.id])]:[item.id]);}} onDoubleClick={()=>{setSelected([item.id]);fit(items.filter(row=>descendants(items,[item.id]).has(row.id)));}} title={content.title}>{content.title}</button>
      <Control label={item.visible?'Hide layer':'Show layer'} icon={item.visible?Eye:EyeOff} disabled={blocked} onClick={()=>operate('Change layer visibility',rows=>rows.map(row=>row.id===item.id?{...row,visible:!row.visible}:row))}/>
      <Control label={item.locked?'Unlock layer':'Lock layer'} icon={item.locked?Lock:Unlock} disabled={blocked} onClick={()=>operate('Change layer lock',rows=>rows.map(row=>row.id===item.id?{...row,locked:!row.locked}:row))}/>
    </div>{children.length&&!collapsed.has(item.id)?<ul>{renderLayers(item.id)}</ul>:null}</li>;
  });
  return <section className="evidence-board board-scene-editor" aria-label="Editable board canvas" data-canvas-view="editor" onKeyDown={event=>event.stopPropagation()}>
    <div className="scene-work-area" ref={surface} tabIndex={0} onKeyDown={keyboard} onKeyUp={event=>{if(event.key===' ')spaceHeld.current=false;}} onBlur={()=>{spaceHeld.current=false;}}>
      <svg ref={svg} className={`scene-canvas tool-${tool}`} aria-label="Canvas objects" onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={cancelGesture} onDoubleClick={event=>{if(tool==='pen'){finishPen();return;}if(tool!=='select')return;const id=event.target.closest('[data-scene-id]')?.dataset.sceneId||lastHit.current;if(hierarchy.byId.get(id)?.kind==='text')beginText(id);else if(hierarchy.byId.get(id)?.kind==='path'&&!blocked&&!hierarchy.effective.get(id).locked){setSelected([id]);setVectorEditing(id);}}}>
        <defs><pattern id="scene-grid" width={20*camera.zoom} height={20*camera.zoom} patternUnits="userSpaceOnUse" x={camera.x} y={camera.y}><circle cx={0} cy={0} r={.6} fill="#777267"/></pattern></defs>
        {grid&&camera.zoom>.25&&<rect width="100%" height="100%" fill="url(#scene-grid)"/>}
        <g className="scene-world" transform={`translate(${camera.x} ${camera.y}) scale(${camera.zoom})`}>
          {(relationships.length||proposed)&&<g className="scene-edges" strokeWidth={1.5/camera.zoom}>{relationships.map(({edge,from,to,geometry})=>{const related=edgeHover===edge.id||selected.includes(from.id)||selected.includes(to.id);return <path key={edge.id} data-scene-edge={edge.id} className={`scene-edge${related?' is-active':''}`} d={geometry.d} onPointerEnter={()=>setEdgeHover(edge.id)} onPointerLeave={()=>setEdgeHover(value=>value===edge.id?null:value)} />;})}
          {proposed&&<path className="scene-edge is-proposed" d={sceneEdgeGeometry(proposed.from,{x:proposed.world.x,y:proposed.world.y,width:0,height:0}).d}/>}
          {relationships.filter(row=>row.edge.label&&(edgeHover===row.edge.id||selected.includes(row.from.id)||selected.includes(row.to.id))).map(({edge,geometry})=><text key={`label:${edge.id}`} data-scene-edge={edge.id} className="scene-edge-label" x={geometry.mid.x} y={geometry.mid.y} style={{fontSize:12/camera.zoom,strokeWidth:3/camera.zoom}} textAnchor="middle">{edge.label}</text>)}</g>}
          <SceneObjects items={items} nodes={nodeMap} assets={assets} editingId={editing} far={farPaint} reading={readingIds}/>
          {selectionFrame&&!editing&&<g className="scene-selection" strokeWidth={1/camera.zoom} transform={`rotate(${selectionFrame.rotation||0} ${selectionFrame.x+selectionFrame.width/2} ${selectionFrame.y+selectionFrame.height/2})`}><rect x={selectionFrame.x} y={selectionFrame.y} width={selectionFrame.width} height={selectionFrame.height}/>{tool==='select'&&!locked&&!blocked&&<><line x1={selectionFrame.x+selectionFrame.width/2} y1={selectionFrame.y} x2={selectionFrame.x+selectionFrame.width/2} y2={selectionFrame.y-24/camera.zoom}/><circle data-scene-handle="rotate" cx={selectionFrame.x+selectionFrame.width/2} cy={selectionFrame.y-24/camera.zoom} r={4/camera.zoom}/>{[['nw',0,0],['n',.5,0],['ne',1,0],['e',1,.5],['se',1,1],['s',.5,1],['sw',0,1],['w',0,.5]].map(([handle,x,y])=><rect key={handle} data-scene-handle={handle} x={selectionFrame.x+selectionFrame.width*x-4/camera.zoom} y={selectionFrame.y+selectionFrame.height*y-4/camera.zoom} width={8/camera.zoom} height={8/camera.zoom}/>)}</>}</g>}
          {marquee&&<rect {...marquee} className="scene-marquee" strokeWidth={1/camera.zoom}/>}
          {guides.map((guide,index)=><line key={index} className="scene-guide" x1={guide.axis==='x'?guide.value:-camera.x/camera.zoom} x2={guide.axis==='x'?guide.value:(size.width-camera.x)/camera.zoom} y1={guide.axis==='y'?guide.value:-camera.y/camera.zoom} y2={guide.axis==='y'?guide.value:(size.height-camera.y)/camera.zoom} strokeWidth={1/camera.zoom}/>)}
          {penPoints.length>0&&<path d={pointsPath(penPoints)} fill="none" stroke="#e6bc78" strokeWidth={2/camera.zoom}/>}
          {vectorEditing&&single?.id===vectorEditing&&!locked&&!blocked&&<g transform={`translate(${single.x} ${single.y}) rotate(${single.rotation} ${single.width/2} ${single.height/2})`} className="scene-vector-handles">{pathHandles(single.path).map((handle,index)=><g key={index}>{handle.anchor&&<line x1={handle.anchor.x} y1={handle.anchor.y} x2={handle.x} y2={handle.y} strokeWidth={1/camera.zoom}/>}<circle data-vector-handle={JSON.stringify({segment:handle.segment,offset:handle.offset})} cx={handle.x} cy={handle.y} r={(handle.type==='anchor'?4:3)/camera.zoom} strokeWidth={1/camera.zoom}/></g>)}</g>}
        </g>
      </svg>
      {editItem&&<div className="scene-text-overlay"><SceneTextEditor key={editItem.id} text={editContent.text} runs={sceneTextRuns(editItem,editContent.node)} style={editItem.style} onSave={saveText} onCancel={()=>setEditing(null)} busy={busy||Boolean(failed)}/></div>}
      <header className="scene-header"><Control label="Leave canvas" icon={ArrowLeft} disabled={busy||Boolean(failed)||Boolean(editing)} onClick={onClose}/><div className="scene-title">{identity||<strong>{board?.name||'Board'}</strong>}<small>{busy?'Saving / loading…':failed?'Unsaved changes':scene?.revision?`Saved locally · revision ${scene.revision}`:`${basis==='source'?'Figma':'Working'} layout · saved on first edit`}</small></div>{views}<Control label="Layers" icon={Layers} active={panel==='layers'} onClick={()=>setPanel(panel==='layers'?null:'layers')}/><Control label="Properties" icon={SlidersHorizontal} active={panel==='properties'} onClick={()=>setPanel(panel==='properties'?null:'properties')}/></header>
      <div className="scene-tools" role="toolbar" aria-label="Canvas tools">{tools.map(([id,label,Icon])=><Control key={id} label={label} icon={Icon} active={tool===id} disabled={blocked&&id!=='hand'} onClick={()=>{if(id==='image'){imageTarget.current=null;upload.current.click();}else{setTool(id);setVectorEditing(null);}}}/>)}<i/><Control label="Undo" icon={Undo2} disabled={blocked||!scene?.can_undo} onClick={()=>history('undo')}/><Control label="Redo" icon={Redo2} disabled={blocked||!scene?.can_redo} onClick={()=>history('redo')}/></div>
      <input ref={upload} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={imageFile}/>
      {panel==='interchange'&&<SceneInterchangePanel items={items} nodes={nodeMap} assets={assets} selected={selected} sensitivity={board?.sensitivity||'private'} busy={blocked} onImport={importDocument} onSaveFile={saveExport} onClose={()=>setPanel(null)}/>}
      {panel&&panel!=='interchange'&&<aside className="scene-panel" aria-label={panel==='layers'?'Canvas layers':panel==='records'?'Place board memory':'Canvas properties'}><header><strong>{panel==='layers'?'Layers':panel==='records'?'Place memory':selected.length?`${selected.length} selected`:'Properties'}</strong><Control label="Close canvas panel" icon={X} onClick={()=>setPanel(null)}/></header><div className="scene-panel-scroll">
        {panel==='records'?<><p className="scene-muted">Place a linked record from this board without copying its memory. Its saved Working position stays unchanged.</p><label className="scene-field"><input aria-label="Find board memory" placeholder="Find a record…" value={recordQuery} onChange={event=>setRecordQuery(event.target.value)}/></label><ul className="scene-memory-list">{availableRecords.slice(0,100).map(node=><li key={node.id}><button disabled={blocked} onClick={()=>placeMemory(node)}>{node.title||'Untitled record'}</button></li>)}</ul><p className="scene-muted">{availableRecords.length>100?'Showing 100 matches. Refine your search.':availableRecords.length?'Only records not already placed are shown.':'No unplaced records match.'}</p></>:panel==='layers'?<>{scene?.revision===0&&nodes.some(isFigmaSourceObject)&&<><label className="scene-field"><span>Start from</span><select aria-label="Starting layout" value={basis} disabled={blocked} onChange={event=>chooseBasis(event.target.value)}><option value="source">Figma layout</option><option value="working">Working layout · all records</option></select></label><p className="scene-muted">Choose before your first edit. Neither source layout is changed.</p></>}<p className="scene-muted">Top is front. Double-click a layer to locate it.</p><ul className="scene-layers">{renderLayers(null)}</ul></>:selected.length?<>
          <div className="scene-action-grid"><Control label="Duplicate placements" icon={Copy} onClick={duplicate} disabled={blocked||locked}/><Control label="Group selection" icon={Group} disabled={blocked||locked||selected.length<2} onClick={()=>{try{const result=groupSelection(items,selected);setSelected([result.group.id]);commit(result.items,'Group objects');}catch(failure){setError(failure.message);}}}/><Control label="Ungroup selection" icon={Ungroup} disabled={blocked||locked||!selectedItems.some(item=>item.kind==='group')} onClick={()=>operate('Ungroup objects',rows=>ungroupSelection(rows,selected))}/><Control label="Remove placements" icon={Trash2} disabled={blocked||locked} onClick={()=>operate('Remove placements',rows=>deleteSelection(rows,selected))}/>{single?.node_id&&onArchiveMemory&&<Control label="Archive record" icon={Archive} disabled={blocked} onClick={()=>onArchiveMemory(nodeMap.get(single.node_id))}/>}</div>
          {single&&<><Field label="Layer name" type="text" maxLength={120} value={single.name||''} disabled={blocked||locked} onCommit={name=>patchSelected({name},'Rename layer')}/><div className="scene-field-grid">{['x','y','width','height','rotation'].map(field=><Field key={field} label={{x:'X',y:'Y',width:'Width',height:'Height',rotation:'Rotation'}[field]} value={round(single.kind==='group'&&field!=='rotation'?box?.[field]:single[field])} min={['width','height'].includes(field)?.01:undefined} disabled={blocked||locked} onCommit={value=>dimensions(field,value)}/>) }<Field label="Opacity" value={round(single.opacity*100)} min={0} max={100} disabled={blocked||locked} onCommit={value=>patchSelected({opacity:value/100})}/><Field label="Layer order" value={single.order} disabled={blocked||locked} onCommit={value=>patchSelected({order:value})}/></div>{single.node_id&&<button className="scene-link" onClick={()=>onOpenMemory?.(single.node_id)}>Open linked memory</button>}</>}
          <h4>Layers</h4><label className="scene-field"><span>Parent</span><select aria-label="Parent layer" value={single?.parent_id||''} disabled={blocked||locked} onChange={event=>operate('Move to layer',rows=>reparentSelection(rows,selected,event.target.value||null))}><option value="">Canvas root</option>{items.filter(item=>['group','frame'].includes(item.kind)&&!selectedTree.has(item.id)).map(item=><option key={item.id} value={item.id}>{sceneContent(item,nodeMap,assets).title}</option>)}</select></label><div className="scene-layout-grid">{['front','back','forward','backward'].map(direction=><button key={direction} disabled={blocked||locked} onClick={()=>operate(`Order ${direction}`,rows=>reorderSelection(rows,selected,direction))}>{direction}</button>)}</div>
          <h4>Arrange</h4><div className="scene-layout-grid">{['left','center','right','top','middle','bottom'].map(alignment=><button key={alignment} disabled={blocked||locked||selected.length<2} onClick={()=>operate(`Align ${alignment}`,rows=>alignSelection(rows,selected,alignment))}>{alignment}</button>)}{['x','y'].map(axis=><button key={axis} disabled={blocked||locked||selected.length<3} onClick={()=>operate('Distribute objects',rows=>distributeSelection(rows,selected,axis))}>{axis==='x'?'Horizontal':'Vertical'} gaps</button>)}</div>
          {single?.kind==='text'&&<><h4>Typography</h4><label className="scene-field"><span>Font</span><select aria-label="Font family" value={single.style.fontFamily||'Instrument Sans'} disabled={blocked||locked} onChange={event=>styleSelected({fontFamily:event.target.value})}>{['Instrument Sans','Instrument Serif','Inter','Arial','Georgia','Courier New'].map(font=><option key={font}>{font}</option>)}</select></label><div className="scene-field-grid"><Field label="Font size" value={single.style.fontSize||24} min={1} max={1000} disabled={blocked||locked} onCommit={fontSize=>styleSelected({fontSize})}/><Field label="Line height" value={single.style.lineHeight||1.35} min={.5} max={5} step={.05} disabled={blocked||locked} onCommit={lineHeight=>styleSelected({lineHeight})}/><Field label="Tracking" value={single.style.letterSpacing||0} min={-100} max={100} step={.1} disabled={blocked||locked} onCommit={letterSpacing=>styleSelected({letterSpacing})}/></div><div className="scene-layout-grid">{['left','center','right','justify'].map(textAlign=><button key={textAlign} disabled={blocked||locked} onClick={()=>styleSelected({textAlign})}>{textAlign}</button>)}</div><button disabled={blocked||locked} onClick={()=>beginText(single.id)}>Edit text and selected words</button>{single.runs.length>0&&single.node_id&&single.content_revision!==nodeMap.get(single.node_id)?.revision&&<p className="scene-muted">Linked text changed elsewhere. Review its formatting before saving.</p>}</>}
          {single&&single.kind!=='group'&&<><h4>Appearance</h4>{single.kind==='image'?<label className="scene-field"><span>Image fit</span><select aria-label="Image fit" value={single.style.fit||'contain'} disabled={blocked||locked} onChange={event=>styleSelected({fit:event.target.value})}>{['contain','cover','stretch'].map(fit=><option key={fit}>{fit}</option>)}</select></label>:<>{['fill','stroke'].filter(key=>single.kind!=='text'||key==='fill').map(key=><label className="scene-field" key={key}><span>{key}</span><input aria-label={`${key} colour`} type="color" value={/^#[0-9a-f]{6}$/i.test(single.style[key])?single.style[key]:'#ffffff'} disabled={blocked||locked} onChange={event=>styleSelected({[key]:event.target.value})}/><button disabled={blocked||locked} onClick={()=>styleSelected({[key]:'none'})}>None</button></label>)}{single.kind!=='text'&&<Field label="Stroke width" value={single.style.strokeWidth||0} min={0} max={1000} step={.5} disabled={blocked||locked} onCommit={strokeWidth=>styleSelected({strokeWidth})}/>}</>}{['rect','frame','image'].includes(single.kind)&&<Field label="Corner radius" value={single.style.cornerRadius||0} min={0} max={10000} disabled={blocked||locked} onCommit={cornerRadius=>styleSelected({cornerRadius})}/>}</>}
          {single?.kind==='frame'&&<label className="scene-consent"><input type="checkbox" aria-label="Clip frame contents" checked={Boolean(single.style.clipContent)} disabled={blocked||locked} onChange={event=>styleSelected({clipContent:event.target.checked})}/>Clip contents to this frame</label>}
          {single?.kind==='image'&&<><button disabled={blocked||locked} onClick={()=>{imageTarget.current=single.id;upload.current.click();}}>Replace image</button><h4>Crop source image</h4><p className="scene-muted">Percentages of the original image. Cropping does not alter its pixels.</p><div className="scene-field-grid">{[['cropX','Crop X',0],['cropY','Crop Y',0],['cropWidth','Crop width',1],['cropHeight','Crop height',1]].map(([key,label,fallback])=>{
            const position=key==='cropX'||key==='cropY',other={cropX:'cropWidth',cropY:'cropHeight',cropWidth:'cropX',cropHeight:'cropY'}[key],remaining=1-(single.style[other]??(position?1:0));
            return <Field key={key} label={label} value={round((single.style[key]??fallback)*100)} min={position?0:.01} max={round(remaining*100)} step={.1} disabled={blocked||locked} onCommit={value=>styleSelected({cropX:0,cropY:0,cropWidth:1,cropHeight:1,...single.style,[key]:Math.min(remaining,value/100)})}/>;
          })}</div><button disabled={blocked||locked} onClick={()=>operate('Reset image crop',rows=>rows.map(item=>{if(item.id!==single.id)return item;const style={...item.style};for(const key of ['cropX','cropY','cropWidth','cropHeight'])delete style[key];return {...item,style};}))}>Reset crop</button></>}
          <p className="scene-muted">Removing or duplicating a placement does not delete or duplicate its memory. Linked text edits revise the existing record; Original stays untouched.</p>
        </>:<p className="scene-muted">Select objects on the canvas. Shift selects more; Command/Ctrl selects inside groups. Drag empty space to select an area.</p>}
      </div></aside>}
      <footer className="scene-status"><button aria-label="Place existing memory" disabled={blocked} aria-pressed={panel==='records'} onClick={()=>setPanel(panel==='records'?null:'records')}>Place memory</button><button aria-label="Import and export" disabled={blocked} aria-pressed={panel==='interchange'} onClick={()=>setPanel(panel==='interchange'?null:'interchange')}>Files</button><span>{selected.length?`${selected.length} selected`:`${items.length} objects`}{vectorEditing?' · Editing vector points':''}</span><div><button onClick={()=>setGrid(!grid)} aria-pressed={grid}>Grid</button><Control label="Zoom out" icon={Minus} onClick={()=>setCamera(zoomSceneAt(camera,{x:size.width/2,y:size.height/2},camera.zoom/1.25))}/><span>{round(camera.zoom*100)}%</span><Control label="Zoom in" icon={Plus} onClick={()=>setCamera(zoomSceneAt(camera,{x:size.width/2,y:size.height/2},camera.zoom*1.25))}/><Control label="Fit canvas" icon={Scan} onClick={()=>fit()}/></div></footer>
      {penPoints.length>0&&<div className="scene-pen-actions"><button onClick={()=>finishPen(false)}>Finish path</button><button onClick={()=>finishPen(true)}>Close path</button><button onClick={()=>setPenPoints([])}>Cancel</button></div>}
      {error&&<div className="scene-error" role="alert"><span>{error}</span>{failed?<><button disabled={busy} onClick={async()=>{if(await send(failed.command,failed.next,failed.newAssets))setEditing(null);}}>Retry exact save</button><button disabled={busy} onClick={()=>{setEditing(null);load();}}>Discard draft and reload</button></>:<button onClick={()=>setError('')} aria-label="Dismiss canvas error"><X size={14}/></button>}</div>}
    </div>
  </section>;
}
