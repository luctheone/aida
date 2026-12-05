// ReactFlow view-state reconciliation only. Never changes saved memory records.
const object=value=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const positive=value=>typeof value==='number'&&Number.isFinite(value)&&value>0;
const equalFlat=(a,b)=>a===b||(object(a)&&object(b)&&Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(key=>Object.is(a[key],b[key])));
const memoryOf=node=>node?.data?.memory;
const samePoint=(a,b)=>Boolean(a&&b)&&Object.is(a.x,b.x)&&Object.is(a.y,b.y);
const mapOf=value=>value instanceof Map?value:new Map((Array.isArray(value)?value:[]).map(node=>[node.id,node]));

// Only these record fields affect the current EvidenceNode's measured box.
// A saved position/revision/source citation change must not discard dimensions.
const layoutFields=['type','title','body','display_summary','image_url','image_data','last_evidence_at','due_at','review_at','status'];
function sameLayout(a,b){
  if(a===b)return true;
  if(!object(a)||!object(b))return false;
  return layoutFields.every(key=>Object.is(a[key],b[key]))
    &&equalFlat(a.presentation,b.presentation)
    &&a.figma_provenance?.raw_type===b.figma_provenance?.raw_type
    &&a.figma_provenance?.text_method===b.figma_provenance?.text_method;
}

function sameGeometrySource(snapshot,node){
  return snapshot?.type===node.type&&equalFlat(snapshot.style,node.style)&&sameLayout(snapshot.memory,memoryOf(node));
}

function nativeHandles(node){
  const bounds=node.internals?.handleBounds;
  if(bounds){
    return ['source','target'].flatMap(type=>(bounds[type]||[]).map(handle=>({
      id:handle.id,type,position:handle.position,x:handle.x,y:handle.y,width:handle.width,height:handle.height,
    })));
  }
  return Array.isArray(node.handles)?node.handles:null;
}

function equalHandles(a,b){
  return a===b||(Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((handle,index)=>equalFlat(handle,b[index])));
}

function snapshot(node){
  if(!positive(node?.measured?.width)||!positive(node?.measured?.height))return null;
  const handles=nativeHandles(node);
  // A cache can preserve real handle coordinates, but never invents them from
  // a guessed size. Missing handles are left for ReactFlow's initial DOM pass.
  const validHandles=handles?.every(handle=>['source','target'].includes(handle.type)&&['top','right','bottom','left'].includes(handle.position)
    &&[handle.x,handle.y].every(Number.isFinite)&&positive(handle.width)&&positive(handle.height));
  return {id:node.id,type:node.type,style:node.style,memory:memoryOf(node),measured:node.measured,
    ...(validHandles?{handles}:{} )};
}

/**
 * Cache already measured geometry, including getInternalNode(id)'s real handle
 * bounds when supplied. currentIds should be the complete current memory IDs,
 * rather than just the currently filtered subset; deleted IDs are pruned.
 * Neither the previous Map nor any input node is mutated.
 */
export function retainFlowGeometry(previous=new Map(),measuredNodes=[],currentIds=null){
  const valid=currentIds===null?null:new Set(currentIds),next=new Map();
  for(const [id,entry] of previous)if(!valid||valid.has(id))next.set(id,entry);
  for(const node of mapOf(measuredNodes).values()){
    if(valid&&!valid.has(node.id))continue;
    const entry=snapshot(node);
    if(!entry)continue;
    const old=next.get(node.id);
    // getNodes() omits internals; do not discard an earlier real handle sample
    // just because a later public-node sample contains only dimensions.
    if(old&&sameGeometrySource(old,node)&&equalFlat(old.measured,entry.measured)&&!entry.handles&&old.handles)entry.handles=old.handles;
    if(old&&sameGeometrySource(old,node)&&equalFlat(old.measured,entry.measured)&&equalHandles(old.handles,entry.handles))continue;
    next.set(node.id,entry);
  }
  return next.size===previous.size&&[...next].every(([id,entry])=>previous.get(id)===entry)?previous:next;
}

function equalFlowNode(a,b){
  if(a===b)return true;
  const keys=new Set([...Object.keys(a),...Object.keys(b)]);
  for(const key of keys){
    if(key==='position'||key==='style'||key==='measured'||key==='data'){
      if(!equalFlat(a[key],b[key]))return false;
    }else if(key==='handles'){
      if(!equalHandles(a[key],b[key]))return false;
    }else if(!Object.is(a[key],b[key]))return false;
  }
  return true;
}

/**
 * Reconcile freshly described ReactFlow nodes with their current view state.
 * All semantic fields/data.memory come from desired; only transient position
 * and compatible measured geometry come from previous/measurement snapshots.
 * Call from setNodes(previous => reconcileFlowNodes(previous, desired, ...)).
 */
export function reconcileFlowNodes(previous=[],desired=[],{measuredNodes=[],geometryCache=new Map(),preserveTransientPositions=true}={}){
  const byId=new Map(previous.map(node=>[node.id,node])),measured=mapOf(measuredNodes);
  const next=desired.map(wanted=>{
    const before=byId.get(wanted.id),live=measured.get(wanted.id);
    const oldMemory=memoryOf(before),newMemory=memoryOf(wanted);
    const sourcePositionUnchanged=object(oldMemory)&&object(newMemory)&&Object.is(oldMemory.x,newMemory.x)&&Object.is(oldMemory.y,newMemory.y);
    const keepDrag=before&&before.type===wanted.type&&preserveTransientPositions&&sourcePositionUnchanged&&samePoint(wanted.position,{x:newMemory.x||0,y:newMemory.y||0});
    let node=keepDrag&&!samePoint(before.position,wanted.position)?{...wanted,position:before.position}:wanted;
    if(keepDrag)for(const key of ['dragging','resizing'])if(!Object.hasOwn(wanted,key)&&Object.hasOwn(before,key))node={...node,[key]:before[key]};
    // NodeResizer writes transient width/height attributes before its async
    // memory save is acknowledged. ReactFlow prioritises those attributes over
    // the still-old saved style. Retain them only while that layout is unchanged;
    // a new source presentation must take control of dimensions again.
    const sourceLayoutUnchanged=before&&sameGeometrySource({type:before.type,style:before.style,memory:oldMemory},wanted);
    if(sourceLayoutUnchanged)for(const key of ['width','height'])if(!Object.hasOwn(wanted,key)&&positive(before[key]))node={...node,[key]:before[key]};
    const candidates=[live&&snapshot(live),before&&snapshot(before),geometryCache.get(wanted.id)].filter(Boolean);
    const geometry=candidates.find(entry=>sameGeometrySource(entry,wanted));
    if(geometry){
      const handles=geometry.handles||candidates.find(entry=>entry.handles&&sameGeometrySource(entry,wanted)&&equalFlat(entry.measured,geometry.measured))?.handles;
      node={...node,measured:geometry.measured,...(handles?{handles}:{})};
    }else if(before&&!sameGeometrySource({type:before.type,style:before.style,memory:oldMemory},wanted)){
      // Inherited measurements/handle declarations would hide an off-screen
      // source edit from ReactFlow's measurement gate. Let it warm from the DOM.
      node={...node,measured:undefined};
      if(Object.hasOwn(node,'handles')){node={...node};delete node.handles;}
    }
    return before&&equalFlowNode(before,node)?before:node;
  });
  return next.length===previous.length&&next.every((node,index)=>node===previous[index])?previous:next;
}

/** Warm all desired nodes before switching to visible-only rendering. */
export function flowNodesMeasured(nodes=[]){
  return nodes.length>0&&nodes.every(node=>node.hidden||positive(node.measured?.width)&&positive(node.measured?.height));
}
