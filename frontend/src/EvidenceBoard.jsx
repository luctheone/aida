import React, {createContext, memo, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import SourceBitmap,{SourceBitmapCacheProvider} from './SourceBitmap';
import {ReactFlow, Background, MiniMap, Handle, NodeResizer, Position, ConnectionMode, useNodesInitialized, useNodesState, useEdgesState, useStore, useStoreApi, MarkerType,BaseEdge,ViewportPortal} from '@xyflow/react';
import {FileText, Pin, ArrowUpRight, Clock, Plus, Maximize2, Focus, LayoutGrid, ChevronDown, ChevronLeft, ChevronRight, BookOpen, Link2, CheckCircle2, Circle, CalendarDays} from 'lucide-react';
import {color, pretty, when, ICONS, contextSpace} from './panels';
import {ANCHOR_TYPES, ANNOTATION_TYPES, boardForm, cardWidth, cardHeight, presentationSize, canvasMinimumZoom, cardSummary, timingCue, connectedIds, spaceThread, matchesLens,vacantPosition} from './boardModel.mjs';
import '@xyflow/react/dist/style.css';
import './board.css';
import './board-objects.css';
import ImageSheet from './ImageSheet';
import {sourceDiagramEdgePresentation} from './sourceDiagramEdges.mjs';
import {reconcileFlowNodes,retainFlowGeometry} from './flowNodeStability.mjs';
import BoardOverview from './BoardOverview';
import BoardAuthoring from './BoardAuthoring';
import BoardSceneEditor from './BoardSceneEditor';
import {hitTestOverviewNode,freshOverviewNodes} from './boardOverviewModel.mjs';
import {initialBoardView} from './boardSceneModel.mjs';
import {isFigmaSourceObject,figmaSourceRecord,figmaSourceFlowGeometry,figmaSourceText,figmaSourceTextStyle,figmaOriginalLineSegments,figmaOriginalDrawingSegments} from './figmaBoardLayout.mjs';

const imageOf = node => node.image_url || node.image_data;
const spaceOf = contextSpace;
const spaceOrder = ['Reflex', 'Mycroft', 'AMICS', 'Robotics', 'Jiwa', 'AIDA', 'DVL', 'Appledore', 'Academics', 'Personal'];
const anchorTypes = ANCHOR_TYPES;
const annotationTypes = ANNOTATION_TYPES;
const BoardClock=createContext(Date.now());
const BoardDiagnostics=createContext(null);
const FLOW_OPTIONS={hideAttribution:true};
const NO_EDGES=[];
const compactView=state=>state.transform[2]<.28;
const farView=state=>state.transform[2]<.14;

// The camera belongs to ReactFlow. Only this small readout subscribes to its
// percentage; the board and its cards do not render for each camera frame.
function ZoomReadout(){
  const percentage=useStore(state=>Math.round(state.transform[2]*100));
  return <span>{percentage}%</span>;
}
function ViewportChrome({surface,overview}){
  const store=useStoreApi();
  useLayoutEffect(()=>{
    let previous=null;
    const apply=state=>{
      const zoom=state.transform[2],element=surface.current;
      if(!element||zoom===previous)return;
      previous=zoom;
      element.classList.toggle('is-distant',zoom<.65);
      element.classList.toggle('is-far',zoom<.45);
      element.dataset.renderDetail=zoom<.28?'compact':'full';
      if(overview)element.style.setProperty('--overview-zoom',Math.max(.3,zoom));
    };
    apply(store.getState());
    return store.subscribe(apply);
  },[store,surface,overview]);
  return null;
}

// Measured geometry is preferred; estimates only cover the first render, before
// ReactFlow has observed the cards. Neither routing nor reading moves a memory.
function cardBounds(node) {
  const memory = node.data?.memory || node;
  const width = node.measured?.width || node.width || node.style?.width || cardWidth(memory);
  const height = node.measured?.height || node.height || cardHeight(memory) || (annotationTypes.has(memory.type) ? 168 : 208);
  const position = node.position || {x:node.x || 0,y:node.y || 0};
  return {x:position.x,y:position.y,width,height,cx:position.x+width/2,cy:position.y+height/2};
}

function relationshipHandles(source, target) {
  const a = cardBounds(source), b = cardBounds(target), dx = b.cx-a.cx, dy = b.cy-a.cy;
  if (Math.abs(dx) >= Math.abs(dy)) return {sourceHandle:dx >= 0 ? 'right' : 'left',targetHandle:dx >= 0 ? 'left' : 'right'};
  return {sourceHandle:dy >= 0 ? 'bottom' : 'top',targetHandle:dy >= 0 ? 'top' : 'bottom'};
}

function compactDate(value) {
  const date = new Date(value);
  return Number.isNaN(+date) ? null : date.toLocaleDateString('en-SG',{timeZone:'Asia/Singapore',day:'numeric',month:'short'});
}

function EvidenceFooter({node}) {
  const now=useContext(BoardClock);
  const timing=timingCue(node,now);
  const state = {waiting:'Waiting',paused:'Paused',completed:'Completed',disputed:'Disputed',draft:'Draft',superseded:'Superseded',archived:'Archived'}[node.status];
  const citedDate = node.last_evidence_at && compactDate(node.last_evidence_at);
  const evidenceNote = citedDate ? `Latest cited conversation: ${when(node.last_evidence_at)}. This is evidence recency, not the date of last contact.` : node.display_summary_note || node.provenance_note || '';
  return <footer><span className="evidence-footer-context">
    {timing ? <time className={timing.overdue?'is-past-due':timing.today?'is-today':''} dateTime={timing.value} title={`${timing.field==='due_at'?'Due':'Review'} ${when(timing.value)}`}><CalendarDays size={11}/>{timing.label}</time>
      : state ? <span title={evidenceNote}>{state}</span>
      : citedDate ? <time dateTime={node.last_evidence_at} title={evidenceNote}><Clock size={10}/>Cited {citedDate}</time>
      : <span title={evidenceNote}>{['hypothesis','strategy'].includes(node.type) ? 'Working view' : node.type === 'question' ? 'Open question' : 'Context'}</span>}
  </span>{node.status === 'proposed' && <span className="evidence-review-cue" title="Proposed working context, open to your review">For review</span>}<ArrowUpRight size={13}/></footer>;
}

const CanvasText=memo(function CanvasText({text='',limit=4200}) {
  const value=String(text),excerpt=Array.from(value).slice(0,limit).join('');
  return <>{excerpt.split(/\n\s*\n/).filter(Boolean).map((part,index)=>{
    const heading=part.match(/^#{1,3}\s+([^\n]+)(?:\n([\s\S]*))?$/);
    return heading ? <React.Fragment key={index}><h4>{heading[1]}</h4>{heading[2]&&<p>{heading[2]}</p>}</React.Fragment> : <p key={index}>{part}</p>;
  })}{Array.from(value).length>limit&&<small className="canvas-excerpt-end">Excerpt · open to read the full record</small>}</>;
});

function EvidenceNode({data, selected}) {
  const node=data.memory,form=boardForm(node),image=imageOf(node),Icon=ICONS[node.type]||FileText;
  useContext(BoardDiagnostics)?.onNodeRender?.(node.id);
  const distant=useStore(compactView);
  // Fixed-height source sheets can omit unreadable text at distant scales
  // without changing measured geometry or truncating the stored record.
  const compact=distant&&!selected&&Boolean(cardHeight(node))&&!image;
  const now=useContext(BoardClock),timing=timingCue(node,now);
  const summary=cardSummary(node,form==='landmark'?250:420);
  const text=form==='annotation' ? node.display_summary||node.body : node.body||node.display_summary;
  const sourceText=String(node.figma_provenance?.raw_type).toLowerCase()==='text'&&['native-text','native-figma-text'].includes(node.figma_provenance?.text_method);
  const fit=node.presentation?.fit||(form==='portrait'?'cover':'contain');
  const minHeight={landmark:150,portrait:190,image:80,annotation:120,paper:220,record:220,commitment:140}[form];
  return <>
    <NodeResizer isVisible={selected&&!node.pinned&&Boolean(data.resize)} minWidth={140} maxWidth={1000} minHeight={minHeight} maxHeight={1600} color="#e2ba78" onResizeEnd={(_,size)=>data.resize?.(node.id,presentationSize(node,size),{x:size.x,y:size.y})}/>
    <article className={`canvas-object form-${form} type-${node.type} ${sourceText?'is-source-text':''} ${compact?'is-simplified':''} ${selected?'is-selected':''} ${data.muted?'is-muted':''} ${cardHeight(node)?'has-height':''}`} style={{'--card-accent':color(node.color),'--image-fit':fit}} role="button" tabIndex={0} aria-label={`Open ${node.title}, ${pretty(node.type)}`} onKeyDown={event=>{if(event.target===event.currentTarget&&['Enter',' '].includes(event.key)){event.preventDefault();event.stopPropagation();data.open(node.id)}}}>
      {[Position.Top,Position.Right,Position.Bottom,Position.Left].map(position=><Handle key={position} id={position} type="source" position={position} aria-label={`Connect from ${position} of ${node.title}`}/>)}
      <div className="object-tools"><span><Icon size={10}/>{pretty(node.type)}</span>{node.pinned&&<Pin size={11} aria-label="Position pinned"/>}{Boolean(node.source_ids?.length)&&<span title={`${node.source_ids.length} linked original records`}><FileText size={10}/>{node.source_ids.length}</span>}{image&&<button className="nodrag nopan" aria-label={`Expand image: ${node.title}`} onClick={event=>{event.stopPropagation();data.inspectImage(node.id)}}><Maximize2 size={12}/></button>}<ArrowUpRight size={12}/></div>
      {form==='landmark'?<>
        <div className="landmark-identity">{image&&<SourceBitmap src={image} alt="" draggable="false"/>}<h3>{node.title}</h3></div>
        {summary&&<p className="landmark-context">{summary}</p>}
      </>:form==='portrait'?<>
        {image&&<figure className="portrait-image"><SourceBitmap src={image} alt="" draggable="false"/></figure>}
        <h3>{node.title}</h3>{summary&&<p className="portrait-context">{summary}</p>}
      </>:form==='image'?<>
        {image?<figure className="fragment-image"><SourceBitmap src={image} alt={`Attached record: ${node.title}`} draggable="false"/></figure>:<div className="fragment-text"><CanvasText text={text}/></div>}
        <div className="fragment-caption"><h3>{node.title}</h3>{node.last_evidence_at&&<time title="Latest cited conversation, not last contact">Cited {compactDate(node.last_evidence_at)}</time>}</div>
      </>:form==='commitment'?<>
        <div className="commitment-heading"><span className="commitment-check">{node.status==='completed'?<CheckCircle2 size={16}/>:<Circle size={16}/>}</span><h3>{node.title}</h3></div>
        {summary&&<p className="commitment-context">{summary}</p>}<EvidenceFooter node={node}/>
      </>:<>
        {form==='paper'&&<div className="paper-label"><span>{pretty(node.type)}</span>{node.last_evidence_at&&<time title="Latest cited conversation, not last contact">Cited {compactDate(node.last_evidence_at)}</time>}</div>}
        <>{(!(sourceText&&form==='annotation')||compact)&&<h3>{node.title}</h3>}{!compact&&<div className={`object-copy nodrag nopan nowheel ${form==='paper'?'paper-copy':''}`}><CanvasText text={text} limit={sourceText?200000:form==='annotation'?1100:4200}/></div>}</>
        {node.status==='proposed'&&<span className="object-review">Working view · for review</span>}
      </>}
      {timing&&form!=='commitment'&&<time className={`object-date ${timing.overdue?'is-past-due':''}`} dateTime={timing.value}><CalendarDays size={11}/>{timing.label}</time>}
    </article>
  </>;
}

function SpaceNode({data}) {
  const now=useContext(BoardClock);
  const {group, open, openRecord} = data, compact = group.compact;
  const positions = [[154,40],[57,79],[263,79]];
  const focal = group.representatives[0];
  return <article className={`space-frame ${compact ? 'is-compact' : 'is-constellation'} ${group.weight > .86 ? 'is-major' : ''}`} style={{height:group.frameHeight}} role="button" tabIndex={0} aria-label={`Open ${group.name}, ${group.nodes.length} ${group.nodes.length === 1 ? 'memory' : 'memories'}`} onKeyDown={event => {if (event.target===event.currentTarget&&['Enter', ' '].includes(event.key)) {event.preventDefault(); open(group.name);}}}>
    {[Position.Top,Position.Right,Position.Bottom,Position.Left].map(position => <Handle key={position} id={position} type="source" position={position} isConnectable={false}/>)}
    {compact ? <>{imageOf(focal)&&<div className="space-compact-mark"><SourceBitmap src={imageOf(focal)} alt=""/></div>}<div className="space-compact-copy"><h3>{group.name}</h3><span>{group.nodes.length} {group.nodes.length === 1 ? 'memory' : 'memories'}<span className="space-frame-dot">·</span>{group.internalEdges.length} links</span></div><ArrowUpRight className="space-compact-arrow" size={15}/></> : <>
    <header><h3>{group.name}</h3><ArrowUpRight size={18}/></header>
    <div className="space-frame-constellation" aria-hidden="true">
      <svg viewBox="0 0 310 168" preserveAspectRatio="none">{group.previewEdges.map(edge => {
        const a = positions[group.representatives.findIndex(node => node.id === edge.from_id)];
        const b = positions[group.representatives.findIndex(node => node.id === edge.to_id)];
        return <path key={edge.id} d={`M${a[0]},${a[1]} C${(a[0] + b[0]) / 2},${a[1]} ${(a[0] + b[0]) / 2},${b[1]} ${b[0]},${b[1]}`}/>;
      })}</svg>
      {group.representatives.map((node, index) => <div key={node.id} className={`space-memory ${node.type === 'person' ? 'is-person' : ''} ${index === 0 ? 'is-focal' : ''}`} style={{left: `${positions[index][0] / 310 * 100}%`, top: `${positions[index][1]}px`}}>
        {imageOf(node)&&<div><SourceBitmap src={imageOf(node)} alt=""/></div>}<span>{node.title}</span>
      </div>)}
    </div>
    {group.thread&&<button className="space-thread nodrag nopan" aria-label={`Open ${group.thread.title}`} onKeyDown={event=>event.stopPropagation()} onClick={event=>{event.stopPropagation();openRecord(group.thread.id);}}><span>{timingCue(group.thread,now)?.label||pretty(group.thread.type)}<ArrowUpRight size={12}/></span><strong>{group.thread.title}</strong></button>}
    <footer><span>{group.nodes.length} records<span className="space-frame-dot">·</span>{group.internalEdges.length} links</span><span>Explore<ChevronRight size={13}/></span></footer></>}
  </article>;
}
function FigmaSourceNode({data,selected}){
  const node=figmaSourceRecord(data.memory),image=imageOf(node),text=figmaSourceText(node),native=figmaSourceTextStyle(node);
  useContext(BoardDiagnostics)?.onNodeRender?.(node.id);
  const {vertical,...style}=native;
  return <article className={`canvas-object figma-source-object ${image?'is-source-image':'is-source-words'} ${selected?'is-selected':''}`} style={image?undefined:{...style,justifyContent:vertical==='top'?'flex-start':vertical==='bottom'?'flex-end':'center'}} role="button" tabIndex={0} aria-label={`Open original Figma object: ${node.title}`} onKeyDown={event=>{if(event.target===event.currentTarget&&['Enter',' '].includes(event.key)){event.preventDefault();event.stopPropagation();data.open(node.id)}}}>
    {[Position.Top,Position.Right,Position.Bottom,Position.Left].map(position=><Handle key={position} id={position} type="source" position={position} isConnectable={false}/>)}
    {image?<SourceBitmap src={image} alt={node.title} draggable="false"/>:<div className="figma-source-words">{text}</div>}
  </article>;
}

function FigmaSourceEdge({id,data,markerStart,markerEnd}){
  const s=data.segment;
  return <BaseEdge id={id} path={`M ${s.sourceX} ${s.sourceY} L ${s.targetX} ${s.targetY}`} markerStart={markerStart} markerEnd={markerEnd} style={{stroke:'#ededeb',strokeWidth:s.strokeWidth,fill:'none'}} interactionWidth={12}/>;
}
const nodeTypes = {evidence:memo(EvidenceNode),space:memo(SpaceNode),figmaSource:memo(FigmaSourceNode)};
const edgeTypes={figmaSource:memo(FigmaSourceEdge)};

const FigmaNativeDrawingLayer=memo(function FigmaNativeDrawingLayer({segments}){
  if(!segments.length)return null;
  const left=Math.min(...segments.flatMap(line=>[line.sourceX,line.targetX]))-4,top=Math.min(...segments.flatMap(line=>[line.sourceY,line.targetY]))-4;
  const width=Math.max(...segments.flatMap(line=>[line.sourceX,line.targetX]))-left+4,height=Math.max(...segments.flatMap(line=>[line.sourceY,line.targetY]))-top+4;
  return <ViewportPortal><svg className="figma-native-drawings" data-source-drawings={segments.length} aria-hidden="true" focusable="false" viewBox={`${left} ${top} ${width} ${height}`} style={{left,top,width,height}}>
    {segments.map(line=><path key={line.id} data-source-line={line.id} d={`M ${line.sourceX} ${line.sourceY} L ${line.targetX} ${line.targetY}`} fill="none" stroke="#ededeb" strokeWidth={line.strokeWidth}/>)}
  </svg></ViewportPortal>;
});

function buildGroups(nodes, edges) {
  const groups = new Map();
  for (const node of nodes) {
    const name = spaceOf(node);
    if (!groups.has(name)) groups.set(name, {name, nodes: [], internalEdges: [], representatives: [], previewEdges: []});
    groups.get(name).nodes.push(node);
  }
  const groupForNode = new Map(nodes.map(node => [node.id, spaceOf(node)])), relations = new Map();
  for (const edge of edges) {
    const first = groupForNode.get(edge.from_id), second = groupForNode.get(edge.to_id);
    if (!first || !second) continue;
    if (first === second) {groups.get(first).internalEdges.push(edge); continue;}
    const pair = [first, second].sort(), key = JSON.stringify(pair);
    if (!relations.has(key)) relations.set(key, {first: pair[0], second: pair[1], edges: []});
    relations.get(key).edges.push(edge);
  }
  for (const group of groups.values()) {
    group.thread=spaceThread(group.nodes);
    const degree = node => group.internalEdges.filter(edge => edge.from_id === node.id || edge.to_id === node.id).length;
    const ranked = [...group.nodes].sort((a, b) => degree(b) - degree(a));
    const focal = ranked.find(node => node.title.toLowerCase() === group.name.toLowerCase()) || ranked.find(node => ['initiative', 'project', 'org', 'organization'].includes(node.type)) || ranked[0];
    const rest = ranked.filter(node => node.id !== focal.id&&(node.type==='person'||anchorTypes.has(node.type))).sort((a, b) => Number(Boolean(imageOf(b))) - Number(Boolean(imageOf(a))) || degree(b) - degree(a));
    group.representatives = [focal, ...rest].slice(0, 3);
    const ids = new Set(group.representatives.map(node => node.id));
    group.previewEdges = group.internalEdges.filter(edge => ids.has(edge.from_id) && ids.has(edge.to_id));
  }
  return {groups: [...groups.values()].sort((a, b) => {
    const ai = spaceOrder.indexOf(a.name), bi = spaceOrder.indexOf(b.name);
    return (ai < 0 ? 100 : ai) - (bi < 0 ? 100 : bi) || a.name.localeCompare(b.name);
  }), relations: [...relations.values()]};
}

function arrangeAtlas(groups, width) {
  const columns = width >= 900 ? 3 : 2;
  const ranked = [...groups].sort((a,b) => b.nodes.length-a.nodes.length), majorIds = new Set(ranked.slice(0, columns*2).map(group => group.name));
  const majors = groups.filter(group => majorIds.has(group.name)), minors = groups.filter(group => !majorIds.has(group.name));
  const maxCount = Math.max(...groups.map(group => group.nodes.length));
  const result = majors.map((group,index) => ({...group, compact:false, weight:group.nodes.length/maxCount, variant:index%3, frameWidth:356 + (group.nodes.length===maxCount ? 18 : 0), frameHeight:group.thread?318:268,
    position:{x:index%columns*414+(index>=columns ? 18 : 0), y:Math.floor(index/columns)*354+[0,18,5][index%columns]}}));
  const minorColumns = columns===3 ? 4 : 3, minorStep = columns===3 ? 283 : 257;
  const minorY = Math.ceil(majors.length/columns)*354+15;
  minors.forEach((group,index) => result.push({...group, compact:true, weight:group.nodes.length/maxCount, frameWidth:minorStep-20, frameHeight:90,
    position:{x:index%minorColumns*minorStep+20,y:minorY+Math.floor(index/minorColumns)*112}}));
  return result;
}

function openingContext(memories, relationships, rendered) {
  if (!memories.length) return [];
  const primary = memories.find(node => node.title.toLowerCase() === spaceOf(node).toLowerCase())
    || memories.find(node => ['initiative','project'].includes(node.type))
    || memories.find(node => ['org','organization'].includes(node.type)) || memories[0];
  const connected = new Set(relationships.flatMap(edge => edge.from_id === primary.id ? [edge.to_id] : edge.to_id === primary.id ? [edge.from_id] : []));
  const distance = node => Math.hypot((node.x||0)-(primary.x||0),(node.y||0)-(primary.y||0));
  const nearby = memories.filter(node => node.id !== primary.id && distance(node)<850)
    .sort((a,b) => Number(connected.has(b.id))-Number(connected.has(a.id)) || distance(a)-distance(b));
  const ids = new Set([primary.id,...nearby.slice(0,2).map(node=>node.id)]);
  return rendered.filter(node => ids.has(node.id));
}

function readingContext(selected, memories, relationships, rendered, viewport) {
  const opening = openingContext(memories,relationships,rendered);
  const focal = rendered.find(node => node.id === selected) || opening[0];
  if (!focal) return [];
  const connected = new Set(relationships.flatMap(edge => edge.from_id === focal.id ? [edge.to_id] : edge.to_id === focal.id ? [edge.from_id] : []));
  const origin = cardBounds(focal);
  const distance = node => {const bounds=cardBounds(node);return Math.hypot(bounds.cx-origin.cx,bounds.cy-origin.cy);};
  const candidates = (selected ? rendered.filter(node => connected.has(node.id)) : opening.filter(node => node.id !== focal.id))
    .sort((a,b) => distance(a)-distance(b));
  const context = [focal];
  for (const candidate of candidates) {
    if (context.length >= 3) break;
    const boxes = [...context,candidate].map(cardBounds);
    const width = Math.max(...boxes.map(box=>box.x+box.width))-Math.min(...boxes.map(box=>box.x));
    const height = Math.max(...boxes.map(box=>box.y+box.height))-Math.min(...boxes.map(box=>box.y));
    // Keep nearby context only when it can be read at 90%; distant neighbours
    // remain on the canvas rather than forcing every card back to a thumbnail.
    if (width*.9 <= viewport.width*.87 && height*.9 <= viewport.height*.87) context.push(candidate);
  }
  return context;
}

function CanvasViewSwitch({value,onChange,hasOriginal=false,showCanvas=false}) {
  return <div className="board-view-switch" role="group" aria-label="Board view">
    {showCanvas&&<button aria-pressed={value==='canvas'} title="Editable canvas — text, drawings, layers and undo live on the board" onClick={()=>onChange('canvas')}>Canvas</button>}
    {hasOriginal&&<button aria-pressed={value==='source'} title="Original Figma object sizes and placement; read only. Working keeps your editable saved arrangement." onClick={()=>onChange('source')}>Figma original</button>}
    <button aria-pressed={value==='full'} title="Show every matching record at its editable saved position" onClick={()=>onChange('full')}>{hasOriginal?'Working':'Full canvas'}</button>
    <button aria-pressed={value==='spaces'} title="Browse grouped spaces; active filters still apply" onClick={()=>onChange('spaces')}>Spaces</button>
  </div>;
}

function BoardSelector({repository,boardId,onChange,disabled}) {
  const folders=new Map(repository.folders.map(folder=>[folder.id,folder]));
  function folderPath(id){
    const names=[],seen=new Set();
    for(let folder=folders.get(id);folder&&!seen.has(folder.id);folder=folders.get(folder.parent_id)){
      names.unshift(folder.name);
      seen.add(folder.id);
    }
    return names.join(' / ');
  }
  const groups=new Map();
  for(const board of repository.boards){
    if(!groups.has(board.folder_id))groups.set(board.folder_id,[]);
    groups.get(board.folder_id).push(board);
  }
  return <label className="board-repository-picker">
    <select aria-label="Choose board" value={boardId} onChange={event=>onChange(event.target.value)} disabled={disabled}>
      {[...groups].map(([id,boards])=><optgroup key={id} label={folderPath(id)||'Repository'}>
        {boards.map(board=><option key={board.id} value={board.id}>{board.name}</option>)}
      </optgroup>)}
    </select>
    <ChevronDown size={12} aria-hidden="true"/>
  </label>;
}

export default function EvidenceBoard({state, selected, onSelect, onMove, onPresentationChange, onConnect, filter, query, focusRef, placementRef, onAdd,diagnostics=null,allNodeIds,repository,boardId,onBoardChange,boardSwitchDisabled=false,onCreateBoardNode,onUpdateBoardNode,onArchiveBoardNode,sceneApi,sceneNodes,sceneEdges,workspaceGeneration,onSceneNodes}) {
  diagnostics?.onBoardRender?.();
  const callbacks=useRef(null);
  callbacks.current={onSelect,onMove,onConnect};
  const selectMemory=useCallback(id=>callbacks.current.onSelect?.(id),[]);
  const moveMemory=useCallback((id,position)=>callbacks.current.onMove?.(id,position),[]);
  const connectMemory=useCallback(connection=>callbacks.current.onConnect?.(connection),[]);
  const presentationCallback=useRef(onPresentationChange);
  presentationCallback.current=onPresentationChange;
  const resizeMemory=useCallback((...args)=>presentationCallback.current?.(...args),[]),canResize=Boolean(onPresentationChange);
  const [nodes, setNodes, onNodesChange] = useNodesState([]), [edges, setEdges, onEdgesChange] = useEdgesState([]);
  const nodesInitialized=useNodesInitialized();
  const far=useStore(farView);
  const measuredFlowWidth=useStore(value=>value.width),measuredFlowHeight=useStore(value=>value.height);
  const minimumZoom=useMemo(()=>canvasMinimumZoom(nodes.map(cardBounds),{width:measuredFlowWidth,height:measuredFlowHeight}),[nodes,measuredFlowWidth,measuredFlowHeight]);
  const [showMap, setShowMap] = useState(false);
  const [imageId,setImageId]=useState(null),closeImage=useCallback(()=>setImageId(null),[]);
  const [flowReady,setFlowReady]=useState(false),[cameraRevision,setCameraRevision]=useState(0);
  const hasOriginal=useMemo(()=>state.nodes.some(isFigmaSourceObject),[state.nodes]);
  const [canvasView,setCanvasView] = useState(()=>initialBoardView({editable:Boolean(sceneApi),hasOriginal:state.nodes.some(isFigmaSourceObject)}));
  const [lens,setLens]=useState('all'),[trace,setTrace]=useState(false);
  const [clock,setClock]=useState(Date.now);
  const [focusedSpaces, setFocusedSpaces] = useState(null), [hoveredSpace, setHoveredSpace] = useState(null), [width, setWidth] = useState(1080);
  const surface = useRef(null), flow = useRef(null), cameraRequest = useRef(null),geometryCache=useRef(new Map()),interaction=useRef(null),scopeRef=useRef(''),authoringRef=useRef(null);
  const queueCamera=useCallback(request=>{cameraRequest.current=request;setCameraRevision(value=>value+1)},[]);
  const liveEdges=useMemo(()=>state.edges.filter(edge=>edge.status!=='archived'),[state.edges]);
  const allGroups = useMemo(() => buildGroups(state.nodes, liveEdges), [state.nodes, liveEdges]);
  const original=canvasView==='source'&&hasOriginal;
  const canvasActive=canvasView==='canvas'&&Boolean(sceneApi);
  const cardsView=useRef('full');
  const imageRecord=state.nodes.find(node=>node.id===imageId);
  const imageProjection=original?figmaSourceRecord(imageRecord):imageRecord;
  const imageNode=imageProjection&&imageOf(imageProjection)?imageProjection:null;
  const fullCanvas=canvasView!=='spaces', canSwitchView=state.nodes.length>24||hasOriginal;
  const overviewAvailable = !original&&state.nodes.length > 24 && allGroups.groups.length > 1 && filter === 'all' && !query;
  const overview = overviewAvailable && !fullCanvas && !focusedSpaces && lens==='all';
  const authoringEnabled=fullCanvas&&!original&&!overview&&!canvasActive&&Boolean(onCreateBoardNode||onUpdateBoardNode||onArchiveBoardNode);
  const authoringScope=JSON.stringify([boardId||null,state.workspace_generation||state.stats?.workspace_generation||null]);
  const batchedOverview=far&&nodesInitialized&&!overview&&nodes.length>24;
  const atlasGroups = useMemo(() => arrangeAtlas(allGroups.groups, width), [allGroups, width]);
  const subset = useMemo(() => (original?state.nodes.map(figmaSourceRecord):state.nodes).filter(node =>
    (!original||isFigmaSourceObject(node))&&
    (fullCanvas || !overviewAvailable || !focusedSpaces || focusedSpaces.includes(spaceOf(node))) &&
    (filter === 'all' || node.type === filter || node.tags?.includes(filter)) &&
    (original||matchesLens(node,lens)) &&
    (!query || `${node.title} ${node.body} ${(node.tags || []).join(' ')}`.toLowerCase().includes(query.toLowerCase()))),
  [state.nodes, filter, query, focusedSpaces, overviewAvailable, fullCanvas,lens,original]);
  const originalDrawings=useMemo(()=>original?figmaOriginalDrawingSegments(subset,{filter,query}):[],[original,subset,filter,query]);
  const scopeKey = overview ? `overview:${width >= 900 ? 3 : 2}` : `${canvasView}:${focusedSpaces?.join('|') || ''}:${filter}:${subset.map(node => node.id).sort().join(',')}`;
  scopeRef.current=scopeKey;
  const detailLabel = original?'Source drawings':(!fullCanvas && focusedSpaces?.join(' & ')) || (allGroups.groups.length === 1 ? allGroups.groups[0].name : query ? 'Search results' : lens!=='all' ? {strategy:'Strategy & questions',dated:'Dated context',waiting:'Waiting'}[lens] : filter !== 'all' ? pretty(filter) : fullCanvas ? 'Full canvas' : 'Your working picture');
  const tracedIds=useMemo(()=>trace&&selected ? connectedIds(selected,liveEdges):null,[trace,selected,liveEdges]);
  const openSpace=useCallback(name=>{cameraRequest.current=null;selectMemory(null);setFocusedSpaces([name]);setHoveredSpace(null);},[selectMemory]);
  const openMemory=useCallback(id=>{selectMemory(id);queueCamera({kind:'read',id,scopeKey:scopeRef.current});},[selectMemory,queueCamera]);
  const switchCanvas=useCallback(value=>{cameraRequest.current=null;selectMemory(null);setFocusedSpaces(null);setHoveredSpace(null);if(value!=='canvas')cardsView.current=value;setCanvasView(value);},[selectMemory]);
  interaction.current={overview,original,liveEdges,batchedOverview,nodes};
  const handleInit=useCallback(instance=>{flow.current=instance;setFlowReady(true)},[]);
  // The canvas unmounts the card tree, so drop its instance handle instead of leaving a destroyed one behind.
  useEffect(()=>{if(canvasActive){flow.current=null;setFlowReady(false);}},[canvasActive]);
  const handleNodeClick=useCallback((_,node)=>interaction.current.overview?openSpace(node.data.group.name):openMemory(node.id),[openSpace,openMemory]);
  const handleNodeDoubleClick=useCallback((_,node)=>{
    if(interaction.current.overview)return;
    if(imageOf(node.data.memory))setImageId(node.id);
    else if(!interaction.current.original)authoringRef.current?.openEdit(node.id);
  },[]);
  const handleNodeEnter=useCallback((_,node)=>{if(interaction.current.overview)setHoveredSpace(node.data.group.name)},[]);
  const handleNodeLeave=useCallback(()=>setHoveredSpace(null),[]);
  const handleEdgeClick=useCallback((_,edge)=>{
    if(interaction.current.overview){cameraRequest.current=null;selectMemory(null);setFocusedSpaces([edge.data.first,edge.data.second])}
    else {const id=edge.data?.recordId||edge.id;connectMemory({id,source:edge.source,target:edge.target,label:interaction.current.liveEdges.find(item=>item.id===id)?.label??edge.label});}
  },[selectMemory,connectMemory]);
  const handlePaneClick=useCallback(event=>{
    if(interaction.current.batchedOverview&&flow.current){
      const point=flow.current.screenToFlowPosition({x:event.clientX,y:event.clientY});
      const hit=hitTestOverviewNode(freshOverviewNodes(interaction.current.nodes,id=>flow.current.getInternalNode(id)),point);
      if(hit){selectMemory(hit.id);queueCamera({kind:'entity',id:hit.id});return;}
    }
    selectMemory(null);
  },[selectMemory,queueCamera]);
  const handleDragStop=useCallback((_,node)=>{if(!interaction.current.overview&&!interaction.current.original)moveMemory(node.id,node.position)},[moveMemory]);
  const handleMoveStart=useCallback(event=>{if(event)cameraRequest.current=null},[]);
  useEffect(()=>{const tick=setInterval(()=>setClock(Date.now()),60000);return()=>clearInterval(tick)},[]);

  useEffect(() => {
    if (!surface.current) return;
    const observer = new ResizeObserver(entries => setWidth(entries[0].contentRect.width));
    observer.observe(surface.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {if (!overviewAvailable) setFocusedSpaces(null);}, [overviewAvailable]);
  useEffect(() => {
    if (selected && overviewAvailable && !fullCanvas && !focusedSpaces) {
      const node = state.nodes.find(item => item.id === selected);
      if (node) {queueCamera({kind:'entity',id:selected});setFocusedSpaces([spaceOf(node)]);}
    }
  }, [selected, overviewAvailable, focusedSpaces, state.nodes, fullCanvas,queueCamera]);

  useEffect(() => {
    const samples=(flow.current?.getNodes()||[]).map(node=>flow.current.getInternalNode(node.id)||node);
    const measured = new Map(samples.map(node=>[node.id,node]));
    // The parent may supply a company-filtered state. Prune only deleted records,
    // keeping real geometry available when returning to another company.
    geometryCache.current=retainFlowGeometry(geometryCache.current,samples,[...(allNodeIds||state.nodes.map(node=>node.id)),...atlasGroups.map(group=>`space:${group.name}`)]);
    if (overview) {
      const spaceGeometry=new Map(atlasGroups.map(group=>[group.name,{position:group.position,measured:{width:group.frameWidth,height:group.frameHeight}}]));
      const desired=atlasGroups.map(group => ({id: `space:${group.name}`, type: 'space', position:group.position,
        data: {group, open: openSpace,openRecord:selectMemory}, draggable: false, connectable: false, focusable:false,
        measured:measured.get(`space:${group.name}`)?.measured,
        style: {width: group.frameWidth}, ariaLabel: `${group.name}, ${group.nodes.length} ${group.nodes.length === 1 ? 'memory' : 'memories'}`} ));
      setNodes(previous=>reconcileFlowNodes(previous,desired,{measuredNodes:measured,geometryCache:geometryCache.current,preserveTransientPositions:false}));
      setEdges(allGroups.relations.map(relation => ({id: `space-link:${relation.first}:${relation.second}`,
        source: `space:${relation.first}`, target: `space:${relation.second}`, ...relationshipHandles(spaceGeometry.get(relation.first),spaceGeometry.get(relation.second)),type: 'default',
        label: hoveredSpace && [relation.first, relation.second].includes(hoveredSpace) ? `${relation.edges.length} ${relation.edges.length === 1 ? 'connection' : 'connections'}` : undefined,
        data: relation,
        style: {stroke: hoveredSpace && [relation.first, relation.second].includes(hoveredSpace) ? '#b8a582' : '#777777', strokeWidth: hoveredSpace && [relation.first, relation.second].includes(hoveredSpace) ? 1.6 : .85, opacity: hoveredSpace ? [relation.first, relation.second].includes(hoveredSpace) ? .82 : .1 : .2},
        labelStyle: {fill: '#c7bca6', fontSize: 12}, labelBgStyle: {fill: '#171717', fillOpacity: 1}, labelBgPadding: [9, 5], labelBgBorderRadius: 5,
      })));
      return;
    }
    if(original){
      const desired=subset.map(node=>({id:node.id,type:'figmaSource',...figmaSourceFlowGeometry(node),data:{memory:node,open:openMemory},selected:node.id===selected,focusable:false,draggable:false,connectable:false,zIndex:node.id===selected?10:1}));
      setNodes(previous=>reconcileFlowNodes(previous,desired,{measuredNodes:measured,geometryCache:geometryCache.current,preserveTransientPositions:false}));
      setEdges((originalDrawings.length?[]:figmaOriginalLineSegments(subset,liveEdges)).map(segment=>({id:`original:${segment.edgeId}:${segment.id}`,source:segment.source,target:segment.target,type:'figmaSource',
        data:{segment,recordId:segment.edgeId},ariaLabel:`Original Figma source line ${segment.id}; meaning untyped`,
        style:{stroke:'#ededeb',strokeWidth:segment.strokeWidth},
        markerStart:segment.markerStart?{type:segment.markerStart,width:8,height:8,color:'#ededeb'}:undefined,
        markerEnd:segment.markerEnd?{type:segment.markerEnd,width:8,height:8,color:'#ededeb'}:undefined})));
      return;
    }
    const matching = new Set(subset.map(node => node.id));
    const geometry = new Map(subset.map(node => [node.id,{...measured.get(node.id),data:{memory:node},position:{x:node.x||0,y:node.y||0}}]));
    const desired=subset.map(node => ({id: node.id, type: 'evidence', position: {x: node.x || 0, y: node.y || 0}, data: {memory: node,open:openMemory,resize:canResize?resizeMemory:undefined,inspectImage:setImageId,muted:Boolean(tracedIds&&!tracedIds.has(node.id))}, selected: node.id === selected,focusable:false,
      draggable: !node.pinned, zIndex: node.id === selected ? 10 : ['org', 'organization', 'initiative', 'project'].includes(node.type) ? 2 : 1,
      style: {width:cardWidth(node),...(cardHeight(node)?{height:cardHeight(node)}:{})}}));
    setNodes(previous=>reconcileFlowNodes(previous,desired,{measuredNodes:measured,geometryCache:geometryCache.current}));
    setEdges(liveEdges.filter(edge => matching.has(edge.from_id) && matching.has(edge.to_id)).map(edge => {
      const linked = selected && (edge.from_id === selected || edge.to_id === selected), proposed=edge.status==='proposed', unknown=!edge.status;
      const stroke = linked ? '#d7b679' : selected ? '#525252' : unknown ? '#737373' : '#99938a';
      const sourceDiagram=sourceDiagramEdgePresentation(edge,{linked:Boolean(linked),selected:Boolean(selected)});
      const diagramLabel=sourceDiagram?.annotationText?<>{sourceDiagram.label&&<tspan>{sourceDiagram.label}{' · '}</tspan>}<tspan aria-label={`Source annotation, uninterpreted: ${sourceDiagram.annotationText}`}>{sourceDiagram.annotationText}</tspan></>:sourceDiagram?.label;
      return {id:edge.id,source:edge.from_id,target:edge.to_id,...relationshipHandles(geometry.get(edge.from_id),geometry.get(edge.to_id)),label:edge.label,type:'straight',
        className:proposed ? 'relationship-proposed' : unknown ? 'relationship-unrecorded' : 'relationship-stated',
        ariaLabel:`${edge.label || 'Relationship'} · ${proposed ? 'Proposed relationship' : unknown ? 'Relationship status not recorded' : `Status: ${pretty(edge.status)}`}`,
        style:{stroke,strokeWidth:linked ? 1.7 : 1,strokeDasharray:proposed ? '5 5' : unknown ? '1 5' : undefined,opacity:selected && !linked ? .38 : unknown ? .58 : .86},
        labelStyle:{fill:linked ? '#d4c3a4' : selected ? '#858585' : '#b5afa3',fontSize:11,fontFamily:'inherit'},labelBgStyle:{fill:'#151515',fillOpacity:.97},labelBgPadding:[8,5],labelBgBorderRadius:5,
        markerEnd:{type:MarkerType.ArrowClosed,width:11,height:11,color:stroke},...(sourceDiagram?{...sourceDiagram,label:diagramLabel,
          ...(sourceDiagram.annotationText?{labelBgStyle:{fill:'#252629',fillOpacity:.97,stroke:'#6f7173',strokeWidth:.6},labelBgPadding:[7,4],labelBgBorderRadius:3}:{})}:{})};
    }));
  }, [subset, liveEdges, selected, overview, original,originalDrawings,allGroups, atlasGroups, hoveredSpace, setNodes, setEdges,tracedIds,canResize,resizeMemory,openSpace,openMemory,selectMemory,allNodeIds]);

  useEffect(() => {
    if (overview||original) return;
    const byId = new Map(nodes.map(node=>[node.id,node]));
    setEdges(current => {
      let changed = false;
      const routed = current.map(edge => {
        const source=byId.get(edge.source),target=byId.get(edge.target);
        if (!source || !target) return edge;
        const handles=relationshipHandles(source,target);
        if (handles.sourceHandle===edge.sourceHandle && handles.targetHandle===edge.targetHandle) return edge;
        changed=true;
        return {...edge,...handles};
      });
      return changed ? routed : current;
    });
  }, [nodes,overview,original,setEdges]);

  // One camera authority. Requests wait for the current records to be measured;
  // there is no timer or implicit ReactFlow fit that can later replace a focus.
  useEffect(() => {
    const pending=cameraRequest.current;
    if(pending?.kind==='entity'&&state.nodes.some(node=>node.id===pending.id))return;
    if(!overview&&subset.some(node=>node.id===selected))queueCamera({kind:'entity',id:selected});
    else queueCamera({kind:overview?'overview':original?'all':'opening',scopeKey});
  }, [scopeKey]);

  useEffect(()=>{
    const request=cameraRequest.current;
    if(!request||!flowReady||!nodesInitialized||!flow.current)return;
    const stage=surface.current?.querySelector('.board-flow-stage');
    // Opening the dossier can shrink the DOM before ReactFlow's resize observer
    // publishes its viewport. Keep the request until fitView sees that same box.
    if(!stage||!measuredFlowWidth||!measuredFlowHeight||Math.abs(measuredFlowWidth-stage.clientWidth)>2||Math.abs(measuredFlowHeight-stage.clientHeight)>2)return;
    const rendered=flow.current.getNodes();
    const expected=new Map(overview?atlasGroups.map(group=>[`space:${group.name}`,group]):subset.map(node=>[node.id,node]));
    if(rendered.length!==expected.size||rendered.some(node=>!node.measured?.width||!node.measured?.height||(overview?node.data.group:node.data.memory)!==expected.get(node.id)))return;
    if(request.kind==='entity'){
      if(overview)return;
      const node=rendered.find(node=>node.id===request.id);
      if(!node)return;
      cameraRequest.current=null;
      flow.current.fitView({nodes:[node],padding:.18,minZoom:minimumZoom,maxZoom:1,duration:450});
      return;
    }
    if(request.scopeKey!==scopeKey)return;
    cameraRequest.current=null;
    if(request.kind==='all'||request.kind==='overview'){
      flow.current.fitView({nodes:rendered,padding:request.kind==='overview' ? .07 : .1,minZoom:minimumZoom,maxZoom:request.kind==='overview' ? .95 : 1,duration:450});
    }else if(request.kind==='read'){
      const context=readingContext(request.id,subset,liveEdges,rendered,{width:stage?.clientWidth||width,height:stage?.clientHeight||500});
      if(context.length)flow.current.fitView({nodes:context,padding:.08,minZoom:minimumZoom,maxZoom:1,duration:450});
    }else{
      const context=allGroups.groups.length===1&&subset.length<=16 ? rendered : openingContext(subset,liveEdges,rendered);
      if(context.length)flow.current.fitView({nodes:context,padding:.1,minZoom:minimumZoom,maxZoom:1,duration:450});
    }
  },[cameraRevision,flowReady,nodesInitialized,nodes,overview,atlasGroups,subset,scopeKey,liveEdges,width,measuredFlowWidth,measuredFlowHeight,minimumZoom]);

  useLayoutEffect(() => {
    // The canvas owns its own framing and placement while it is the board surface.
    if(canvasActive)return;
    focusRef.current = id => {
      const actual = state.nodes.find(node => node.id === id);
      if(!actual)return false;
      if(original&&!isFigmaSourceObject(actual))setCanvasView('full');
      if(!matchesLens(actual,lens))setLens('all');
      queueCamera({kind:'entity',id});
      if (overviewAvailable && !fullCanvas && actual && (!focusedSpaces || !focusedSpaces.includes(spaceOf(actual)))) {
        setFocusedSpaces([spaceOf(actual)]);
      }
      return true;
    };
    return () => {focusRef.current = () => {};};
  }, [focusRef, state.nodes, overviewAvailable, focusedSpaces, fullCanvas,queueCamera,lens,original,canvasActive]);

  useEffect(() => {
    if (!placementRef||canvasActive) return;
    placementRef.current = type => {
      // The grouped overview has its own display coordinates. Only a real card
      // canvas can supply a persisted position from its current camera.
      if (overview || original || !flow.current) return null;
      const stage=surface.current?.querySelector('.board-flow-stage');
      const rect=stage?.getBoundingClientRect();
      if (!rect?.width || !rect.height) return null;
      const center=flow.current.screenToFlowPosition({x:rect.left+rect.width/2,y:rect.top+rect.height/2});
      const bounds=cardBounds({type,x:0,y:0});
      const measured=new Map(flow.current.getNodes().map(node=>[node.id,node]));
      return vacantPosition({x:center.x-bounds.width/2,y:center.y-bounds.height/2},bounds,state.nodes.map(node=>cardBounds(measured.get(node.id)||node)));
    };
    return () => {placementRef.current=null;};
  }, [placementRef,overview,original,state.nodes,canvasActive]);

  const authoringPlacement=useCallback(payload=>{
    if(!flow.current||!surface.current)return null;
    // The authoring region resolves the actual retractable-sheet gaps in CSS.
    // Its camera-space centre stays visible even when the full stage is covered.
    const rect=(surface.current.querySelector('.board-authoring')||surface.current.querySelector('.board-flow-stage'))?.getBoundingClientRect();
    if(!rect?.width||!rect.height)return null;
    const center=flow.current.screenToFlowPosition({x:rect.left+rect.width/2,y:rect.top+rect.height/2});
    const bounds=cardBounds({...payload,x:0,y:0});
    const measured=new Map(flow.current.getNodes().map(node=>[node.id,node]));
    return vacantPosition({x:center.x-bounds.width/2,y:center.y-bounds.height/2},bounds,state.nodes.map(node=>cardBounds(measured.get(node.id)||node)));
  },[state.nodes]);
  const authoredNode=useCallback(id=>{selectMemory(id);queueCamera({kind:'entity',id});},[selectMemory,queueCamera]);
  const archivedNode=useCallback(id=>{if(id===selected)selectMemory(null);},[selected,selectMemory]);
  const focusBoard=event=>{
    if(!authoringEnabled||event.target.closest?.('button,input,textarea,select,[contenteditable]'))return;
    if(event.target.closest?.('.board-flow-stage'))surface.current?.focus({preventScroll:true});
  };
  const reset = () => {setLens('all');switchCanvas('spaces');};
  const read = () => queueCamera({kind:'read',id:selected,scopeKey});
  const viewSwitch=<CanvasViewSwitch value={canvasView} onChange={switchCanvas} hasOriginal={hasOriginal} showCanvas={Boolean(sceneApi)}/>;
  if(canvasActive)return <BoardSceneEditor key={`${boardId}:${workspaceGeneration}`} boardId={boardId} board={repository?.boards.find(board=>board.id===boardId)} nodes={sceneNodes||state.nodes} edges={sceneEdges||state.edges} apiClient={sceneApi} workspaceGeneration={workspaceGeneration} onNodesChange={onSceneNodes} onOpenMemory={selectMemory} onOpenConnection={edge=>connectMemory({id:edge.id,source:edge.from_id,target:edge.to_id,label:edge.label})} onConnect={connectMemory} onArchiveMemory={node=>node&&onArchiveBoardNode?.(node)} focusRef={focusRef} placementRef={placementRef} identity={repository?.boards.length&&onBoardChange?<div className="scene-identity"><BoardSelector repository={repository} boardId={boardId} onChange={onBoardChange} disabled={boardSwitchDisabled}/></div>:undefined} views={viewSwitch} onClose={()=>switchCanvas(cardsView.current)}/>;
  return <BoardDiagnostics.Provider value={diagnostics}><SourceBitmapCacheProvider><BoardClock.Provider value={clock}><div ref={surface} tabIndex={authoringEnabled?0:undefined} onPointerDownCapture={focusBoard} onKeyDown={event=>authoringRef.current?.keyDown(event)} className={`evidence-board ${overview ? 'is-overview' : 'is-detail'} ${original?'is-source-layout':''}`} data-board-mode={overview ? 'overview' : 'detail'} data-overview-active={batchedOverview?'true':'false'} data-canvas-view={canvasView} data-focus-space={!fullCanvas && overviewAvailable && focusedSpaces ? focusedSpaces.join(' / ') : undefined}>
    <div className="board-flow-stage"><ReactFlow nodes={nodes} edges={batchedOverview?NO_EDGES:edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange}
      onInit={handleInit} onlyRenderVisibleElements={nodesInitialized&&!batchedOverview}
      onNodeClick={handleNodeClick} onNodeDoubleClick={handleNodeDoubleClick}
      onNodeMouseEnter={handleNodeEnter} onNodeMouseLeave={handleNodeLeave} onEdgeClick={handleEdgeClick}
      onPaneClick={handlePaneClick} onNodeDragStop={handleDragStop}
      nodesConnectable={!overview&&!original} connectionMode={ConnectionMode.Loose} onConnect={overview||original ? undefined : connectMemory} onMoveStart={handleMoveStart}
      minZoom={minimumZoom} maxZoom={1.8} deleteKeyCode={null}
      proOptions={FLOW_OPTIONS}>
      <ViewportChrome surface={surface} overview={overview}/>
      <FigmaNativeDrawingLayer segments={originalDrawings}/>
      <BoardOverview active={batchedOverview} nodes={nodes} edges={edges} onClick={handlePaneClick}/>
      {!original&&<Background color={overview ? '#404040' : '#3c3c3c'} gap={32} size={.55}/>}
      {showMap && <MiniMap pannable zoomable nodeColor={node => overview ? '#7b766d' : color(node.data.memory.color)} maskColor="rgba(16,16,16,.83)"/>}
    </ReactFlow></div>
    <header className={`board-heading ${overview?'board-overview-heading':'board-focus-heading'}`}>
      <div className="board-heading-identity">
        {!fullCanvas&&overviewAvailable&&focusedSpaces&&<button className="board-back" onClick={reset} aria-label="Return to all context"><ChevronLeft size={13}/></button>}
        <div className={repository?.boards.length&&onBoardChange?'board-heading-copy has-board-picker':'board-heading-copy'}>
          {repository?.boards.length&&onBoardChange?<BoardSelector repository={repository} boardId={boardId} onChange={onBoardChange} disabled={boardSwitchDisabled}/>:<h2>{overview?'All spaces':detailLabel}</h2>}
          <span className="board-record-count">{original?`${subset.length} source objects · original placement`:overview?`${allGroups.groups.length} spaces · ${subset.length} records`:`${subset.length} records`}</span>
        </div>
      </div>
      <div className="board-header-tools">
        {(canSwitchView||sceneApi)&&viewSwitch}
        {!original&&<div className="board-lenses" role="group" aria-label="Context lenses">{[['all','Everything'],['strategy','Strategy'],['dated','Dates'],['waiting','Waiting']].map(([id,label])=><button key={id} aria-pressed={lens===id} onClick={()=>{cameraRequest.current=null;setLens(id);onSelect(null);}} title={id==='dated'?'Only explicit due and review dates; no inferred follow-ups':id==='waiting'?'Records explicitly marked waiting':id==='strategy'?'Strategies, goals, hypotheses, decisions and questions':'All records in the current view'}>{label}</button>)}</div>}
      </div>
    </header>
    <div className="board-canvas-tools">
      {!fullCanvas && overviewAvailable && focusedSpaces && <><button onClick={reset} title="All spaces" aria-label="All spaces"><LayoutGrid size={15}/></button><i/></>}
      {!overview && <button className="read-context-control" onClick={read} disabled={!subset.length} title={selected ? 'Fit this record and nearby connected context; large records scale to the available canvas' : 'Return to a readable opening context'} aria-label="Read context"><BookOpen size={14}/><span>Read</span></button>}
      {!overview&&!original&&<button className={`trace-control ${trace&&selected?'active':''}`} disabled={!selected} aria-pressed={Boolean(trace&&selected)} onClick={()=>setTrace(value=>!value)} title="Emphasise direct saved relationships around the selected record" aria-label="Trace connections"><Link2 size={14}/></button>}
      <button className="fit-all-control" onClick={() => queueCamera({kind:'all',scopeKey})} title="Fit all cards in this view" aria-label="Fit all"><Maximize2 size={14}/><span>Fit all</span></button><ZoomReadout/>
      <button onClick={() => flow.current?.zoomOut({duration: 180})} aria-label="Zoom out">−</button><button onClick={() => flow.current?.zoomIn({duration: 180})} aria-label="Zoom in">+</button><i/><button onClick={() => setShowMap(value => !value)} title="Toggle minimap" aria-label="Toggle minimap"><LayoutGrid size={14}/></button>
    </div>
    <div className="board-legend"><span>{original?originalDrawings.length?'Archived placement · original strokes, untyped':'Archived placement · recovered source lines only':overview?'Open a space to explore':<><i className="legend-line"/>Recorded<i className="legend-line proposed"/>Proposed</>}</span><span>{original?'Read only · switch to Working to arrange and connect':overview?'Connections come from saved context':'Drag to arrange · pull a line from any edge'}</span></div>
    {subset.length === 0 && <div className="board-empty"><Focus size={28}/><h2>{{waiting:'Nothing marked waiting',dated:'No dates recorded here',strategy:'No strategy in this view'}[lens]||(state.nodes.length?'No records in this view':'This board is empty')}</h2><p>{lens==='dated'?'Dates appear when a due date or review date is saved.':lens==='waiting'?'This lens only shows records explicitly marked waiting.':state.nodes.length?'Try another space or return to the wider picture.':'Add a note, goal, question, or another unit to start.'}</p>{lens!=='all'?<button className="button" onClick={()=>setLens('all')}>Show everything</button>:<button className="button" onClick={onAdd}><Plus size={14}/>Add unit</button>}</div>}
    {authoringEnabled&&<BoardAuthoring key={authoringScope} nodes={subset} selected={selected} surface={surface} controlsRef={authoringRef} getPlacement={authoringPlacement} disabled={boardSwitchDisabled}
      onCreateBoardNode={onCreateBoardNode} onUpdateBoardNode={onUpdateBoardNode} onArchiveBoardNode={onArchiveBoardNode} onCreated={authoredNode} onArchived={archivedNode}/>}
    {imageNode&&<ImageSheet key={imageNode.id} node={imageNode} onClose={closeImage}/>}
  </div></BoardClock.Provider></SourceBitmapCacheProvider></BoardDiagnostics.Provider>;
}
