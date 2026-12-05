// Geometry for the far-view painting layer. Saved records and ReactFlow's
// measurement registry remain authoritative; no content or relations are inferred.
import {adoptUserNodes,ConnectionMode,getEdgePosition} from '@xyflow/system';

const finite=Number.isFinite;
const positive=value=>finite(value)&&value>0;
const point=value=>Boolean(value)&&finite(value.x)&&finite(value.y);
const lookupOf=value=>value instanceof Map?value:new Map((Array.isArray(value)?value:[]).map(node=>[node.id,node]));
const equalFlat=(a,b)=>a===b||(Boolean(a&&b)&&Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(key=>Object.is(a[key],b[key])));

function compatibleLayout(wanted,existing){
  if(!existing||wanted.type!==existing.type||!equalFlat(wanted.style,existing.style))return false;
  const a=wanted.data?.memory,b=existing.data?.memory;
  if(a===b)return true;
  return Boolean(a&&b)&&['type','title','body','display_summary','image_url','image_data','status','last_evidence_at','due_at','review_at'].every(key=>Object.is(a[key],b[key]))
    &&equalFlat(a.presentation,b.presentation)&&a.figma_provenance?.raw_type===b.figma_provenance?.raw_type&&a.figma_provenance?.text_method===b.figma_provenance?.text_method;
}

function realHandleDeclarations(existing){
  const native=existing?.internals?.handleBounds;
  return native?['source','target'].flatMap(type=>(native[type]||[]).map(handle=>({id:handle.id,type,position:handle.position,x:handle.x,y:handle.y,width:handle.width,height:handle.height}))):existing?.handles;
}

/**
 * Controlled props can be one render ahead of XYFlow's passive StoreUpdater.
 * Keep their actual data/position/selection and inherit only compatible, already
 * measured geometry. An isolated adoption derives fresh absolute positions/z;
 * it does not mutate the real registry or invent handles for unmeasured objects.
 */
export function freshOverviewNodes(nodes,internalLookup){
  const existingNodes=typeof internalLookup==='function'?null:lookupOf(internalLookup);
  const lookup=typeof internalLookup==='function'?internalLookup:id=>existingNodes.get(id);
  const seeds=new Map();
  for(const wanted of nodes){
    if(!wanted?.id||!point(wanted.position))continue;
    const existing=lookup(wanted.id),compatible=compatibleLayout(wanted,existing);
    const validMeasurement=positive(wanted.measured?.width)&&positive(wanted.measured?.height);
    const explicitInvalidation=Object.hasOwn(wanted,'measured')&&!validMeasurement;
    const measured=validMeasurement?wanted.measured
      :!explicitInvalidation&&compatible&&positive(existing?.measured?.width)&&positive(existing?.measured?.height)?existing.measured:null;
    if(!measured)continue;
    const sameSize=existing?.measured?.width===measured.width&&existing?.measured?.height===measured.height;
    const handles=Array.isArray(wanted.handles)?wanted.handles:compatible&&sameSize?realHandleDeclarations(existing):undefined;
    const {internals:discarded,...fresh}=wanted;
    seeds.set(wanted.id,{...fresh,measured,...(handles?{handles}:{})});
  }
  const ordered=[],resolved=new Set(),invalid=new Set();
  function visit(id,visiting=new Set()){
    if(resolved.has(id))return true;
    const node=seeds.get(id);
    if(!node||invalid.has(id)||visiting.has(id)){invalid.add(id);return false;}
    const path=new Set(visiting);path.add(id);
    if(node.parentId&&!visit(node.parentId,path)){invalid.add(id);return false;}
    resolved.add(id);ordered.push(node);return true;
  }
  for(const node of nodes)visit(node.id);
  const adopted=new Map();
  adoptUserNodes(ordered,adopted,new Map(),{checkEquality:false});
  return nodes.map(node=>adopted.get(node.id)).filter(Boolean);
}

function camera(value){
  const viewport=Array.isArray(value)?{x:value[0],y:value[1],zoom:value[2]}:value;
  return viewport&&point(viewport)&&positive(viewport.zoom)?viewport:null;
}

/** Positive, already measured geometry only; never guess a missing source size. */
export function overviewNodeBounds(node){
  if(!node||node.hidden||node.status==='archived'||node.data?.memory?.status==='archived')return null;
  if(node.parentId&&!point(node.internals?.positionAbsolute))return null;
  const position=node.internals?.positionAbsolute||node.position||(point(node)?node:null);
  const width=node.measured?.width??node.width??node.initialWidth;
  const height=node.measured?.height??node.height??node.initialHeight;
  return point(position)&&positive(width)&&positive(height)?{x:position.x,y:position.y,width,height}:null;
}

/** Screen points are local to the board viewport, excluding page/panel offsets. */
export function overviewWorldPoint(screen,viewport){
  const transform=camera(viewport);
  return transform&&point(screen)?{x:(screen.x-transform.x)/transform.zoom,y:(screen.y-transform.y)/transform.zoom}:null;
}

export function overviewScreenPoint(world,viewport){
  const transform=camera(viewport);
  return transform&&point(world)?{x:world.x*transform.zoom+transform.x,y:world.y*transform.zoom+transform.y}:null;
}

export function overviewWorldRect(viewport,size,overscanPx=48){
  const transform=camera(viewport);
  if(!transform||!positive(size?.width)||!positive(size?.height))return null;
  const margin=finite(overscanPx)&&overscanPx>=0?overscanPx:48;
  return {x:(-transform.x-margin)/transform.zoom,y:(-transform.y-margin)/transform.zoom,
    width:(size.width+margin*2)/transform.zoom,height:(size.height+margin*2)/transform.zoom};
}

function intersects(a,b){
  return a.x<=b.x+b.width&&a.x+a.width>=b.x&&a.y<=b.y+b.height&&a.y+a.height>=b.y;
}

function paintOrder(nodes){
  return [...nodes].map((node,index)=>({node,index,z:finite(node.internals?.z)?node.internals.z:finite(node.zIndex)?node.zIndex:0}))
    .sort((a,b)=>a.z-b.z||a.index-b.index);
}

export function overviewPaintOrder(nodes){return paintOrder(nodes).map(({node})=>node);}

/** Returns original node references in the same z-order used by hit testing. */
export function cullOverviewNodes(nodes,viewport,size,overscanPx=48){
  const visible=overviewWorldRect(viewport,size,overscanPx);
  return visible?paintOrder(nodes).filter(({node})=>{const box=overviewNodeBounds(node);return box&&intersects(box,visible)}).map(({node})=>node):[];
}

/** Input order breaks equal-z ties, matching DOM siblings painted later on top. */
export function hitTestOverviewNode(nodes,world,paddingWorld=0){
  if(!point(world))return null;
  const padding=finite(paddingWorld)&&paddingWorld>=0?paddingWorld:0;
  const ordered=paintOrder(nodes);
  for(let index=ordered.length-1;index>=0;index--){
    const node=ordered[index].node,box=overviewNodeBounds(node);
    if(box&&world.x>=box.x-padding&&world.x<=box.x+box.width+padding&&world.y>=box.y-padding&&world.y<=box.y+box.height+padding)return node;
  }
  return null;
}

function internalForEdge(node){
  const box=overviewNodeBounds(node);
  if(!box||(!node.internals?.handleBounds&&!node.handles?.length))return null;
  if(node.internals?.positionAbsolute&&node.measured)return node;
  // Public nodes restored from the real geometry cache carry measured sizes and
  // actual handle declarations. Adapt their shape without guessing handle data.
  return {...node,measured:{width:box.width,height:box.height},internals:{...node.internals,positionAbsolute:{x:box.x,y:box.y}}};
}

/** Actual handles, including Loose-mode all-source handles; missing means no line. */
export function overviewEdgeSegment(edge,nodes){
  if(!edge||edge.hidden||edge.status==='archived')return null;
  const lookup=lookupOf(nodes);
  const original=edge.type==='figmaSource'?edge.data?.segment:null;
  if(original){
    if(!overviewNodeBounds(lookup.get(edge.source))||!overviewNodeBounds(lookup.get(edge.target))||![original.sourceX,original.sourceY,original.targetX,original.targetY].every(finite))return null;
    return {sourceX:original.sourceX,sourceY:original.sourceY,targetX:original.targetX,targetY:original.targetY};
  }
  const source=internalForEdge(lookup.get(edge.source??edge.from_id)),target=internalForEdge(lookup.get(edge.target??edge.to_id));
  if(!source||!target)return null;
  const segment=getEdgePosition({id:edge.id,sourceNode:source,targetNode:target,sourceHandle:edge.sourceHandle??null,targetHandle:edge.targetHandle??null,connectionMode:ConnectionMode.Loose,onError:()=>{}});
  return segment&&[segment.sourceX,segment.sourceY,segment.targetX,segment.targetY].every(finite)?segment:null;
}

function crosses(segment,rect){
  const dx=segment.targetX-segment.sourceX,dy=segment.targetY-segment.sourceY;
  const p=[-dx,dx,-dy,dy],q=[segment.sourceX-rect.x,rect.x+rect.width-segment.sourceX,segment.sourceY-rect.y,rect.y+rect.height-segment.sourceY];
  let first=0,last=1;
  for(let index=0;index<4;index++){
    if(p[index]===0){if(q[index]<0)return false;continue;}
    const ratio=q[index]/p[index];
    if(p[index]<0)first=Math.max(first,ratio);else last=Math.min(last,ratio);
    if(first>last)return false;
  }
  return true;
}

/** Keeps crossing connections even when both endpoint objects are off-screen. */
export function cullOverviewEdges(edges,nodes,viewport,size,overscanPx=48){
  const visible=overviewWorldRect(viewport,size,overscanPx),lookup=lookupOf(nodes);
  if(!visible)return [];
  return edges.flatMap(edge=>{const segment=overviewEdgeSegment(edge,lookup);return segment&&crosses(segment,visible)?[{edge,...segment}]:[]});
}
