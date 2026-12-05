import test from 'node:test';
import assert from 'node:assert/strict';
import {adoptUserNodes,getNodesInside,getEdgePosition,ConnectionMode} from '@xyflow/system';
import {applyNodeChanges} from '@xyflow/react';
import {flowNodesMeasured,reconcileFlowNodes,retainFlowGeometry} from './flowNodeStability.mjs';

const open=()=>{},resize=()=>{};
function memory(id,x=0,y=0){return {id,type:'note',title:`Fictional ${id}`,body:'Synthetic source text.',x,y,revision:1,source_ids:['synthetic-source']};}
function flow(record,selected=false){return {id:record.id,type:'evidence',position:{x:record.x,y:record.y},selected,draggable:true,data:{memory:record,open,resize},style:{width:320,height:200},measured:{width:320,height:200}};}
const handles=[{id:'right',type:'source',position:'right',x:316,y:96,width:8,height:8},{id:'left',type:'source',position:'left',x:-4,y:96,width:8,height:8}];

test('equivalent new wrappers keep every node and the array identity',()=>{
  const records=[memory('a'),memory('b',500)],previous=records.map(record=>flow(record));
  const desired=records.map(record=>flow(record));
  assert.equal(reconcileFlowNodes(previous,desired),previous);
});

test('changing selection replaces only the two affected nodes',()=>{
  const records=[memory('a'),memory('b',500),memory('c',1000)];
  const previous=records.map((record,index)=>flow(record,index===0));
  const next=reconcileFlowNodes(previous,records.map((record,index)=>flow(record,index===1)));
  assert.notEqual(next[0],previous[0]);assert.notEqual(next[1],previous[1]);assert.equal(next[2],previous[2]);
  assert.equal(next[0].selected,false);assert.equal(next[1].selected,true);
});

test('one saved move changes only that node and retains the actual source record',()=>{
  const records=[memory('a'),memory('b',500)],previous=records.map(record=>flow(record));
  const moved={...records[0],x:90,y:140,revision:2,source_ids:['synthetic-source','synthetic-added-source']};
  const next=reconcileFlowNodes(previous,[flow(moved),flow(records[1])]);
  assert.equal(next[1],previous[1]);assert.deepEqual(next[0].position,{x:90,y:140});assert.equal(next[0].data.memory,moved);
  assert.deepEqual(records[0].source_ids,['synthetic-source']);assert.deepEqual(previous[0].position,{x:0,y:0});
});

test('unrelated status publication cannot reset a transient drag to saved coordinates',()=>{
  const record=memory('a'),previous=[{...flow(record),position:{x:88,y:44},dragging:true}];
  const desired=[flow(record)];
  const next=reconcileFlowNodes(previous,desired);
  assert.equal(next,previous);assert.deepEqual(next[0].position,{x:88,y:44});assert.equal(record.x,0);
  const reset=reconcileFlowNodes(previous,desired,{preserveTransientPositions:false});
  assert.deepEqual(reset[0].position,{x:0,y:0});
});

test('switching from source projection restores saved working positions without inheriting transient state',()=>{
  const record=memory('a',420,860),working=flow(record);
  const source={...working,type:'figmaSource',position:{x:-12000,y:34000},style:{width:110,height:6},measured:{width:110,height:6},width:110,height:6,dragging:false,resizing:false};
  const [next]=reconcileFlowNodes([source],[working],{measuredNodes:[source],geometryCache:retainFlowGeometry(new Map(),[source],['a'])});
  assert.deepEqual(next.position,{x:420,y:860});assert.equal(next.type,'evidence');
  assert.equal(next.dragging,undefined);assert.equal(next.resizing,undefined);
  assert.equal(next.width,undefined);assert.equal(next.height,undefined);assert.equal(next.measured,undefined);
  assert.equal(next.data.memory,record);assert.deepEqual(source.position,{x:-12000,y:34000});
  const [restored]=reconcileFlowNodes([next],[source],{preserveTransientPositions:false});
  assert.deepEqual(restored.position,source.position);assert.equal(restored.type,'figmaSource');
});

test('public live samples retain real cached handles when reconciling an off-screen record',()=>{
  const record=memory('a'),saved={...flow(record),handles},cache=retainFlowGeometry(new Map(),[saved],['a']);
  const desired={...flow(record),measured:undefined};
  const [next]=reconcileFlowNodes([saved],[desired],{measuredNodes:[flow(record)],geometryCache:cache});
  assert.equal(next.handles,handles);assert.deepEqual(next.measured,{width:320,height:200});
});

test('current source fields replace old values without mutating snapshots',()=>{
  const first=memory('a'),old=flow(first),edited={...first,body:'A different synthetic document.',revision:2};
  const desired=flow(edited),next=reconcileFlowNodes([old],[desired]);
  assert.equal(next[0].data.memory,edited);assert.equal(next[0].data.memory.body,edited.body);
  assert.equal(next[0].measured,undefined);assert.equal(old.measured.height,200);assert.equal(first.body,'Synthetic source text.');
});

test('render size and source form changes invalidate inherited dimensions and handles',()=>{
  const first=memory('a'),old={...flow(first),handles};
  for(const desired of [{...flow(first),style:{width:520,height:200},handles},flow({...first,presentation:{form:'paper'}})]){
    const [next]=reconcileFlowNodes([old],[desired]);
    assert.equal(next.measured,undefined);assert.equal(next.handles,undefined);
  }
});

test('real resize attributes survive an unrelated rebuild until the saved presentation acknowledges them',()=>{
  const record={...memory('a'),presentation:{form:'paper',width:320,height:200}},original=flow(record);
  const resized=applyNodeChanges([{id:'a',type:'dimensions',dimensions:{width:520,height:360},resizing:true,setAttributes:true}], [original]);
  const ended=applyNodeChanges([{id:'a',type:'dimensions',dimensions:{width:520,height:360},resizing:false}],resized);
  assert.deepEqual(ended[0].style,{width:320,height:200}); // Saved style is still awaiting the API.
  const pending=reconcileFlowNodes(ended,[flow(record)],{measuredNodes:ended});
  assert.equal(pending,ended);assert.equal(pending[0].width,520);assert.equal(pending[0].height,360);
  assert.equal(pending[0].resizing,false);assert.deepEqual(record.presentation,{form:'paper',width:320,height:200});
  const saved={...record,revision:2,presentation:{form:'paper',width:520,height:360}};
  const acknowledged={...flow(saved),style:{width:520,height:360},measured:undefined};
  const [next]=reconcileFlowNodes(pending,[acknowledged],{measuredNodes:ended});
  assert.equal(next.data.memory,saved);assert.deepEqual(next.style,{width:520,height:360});
  assert.equal(next.width,undefined);assert.equal(next.height,undefined);assert.equal(next.measured,undefined);
  // A subsequent intentional size change must not resurrect the pending resize.
  const changed={...saved,revision:3,presentation:{form:'paper',width:410,height:290}};
  const [updated]=reconcileFlowNodes([next],[{...flow(changed),style:{width:410,height:290},measured:undefined}]);
  assert.equal(updated.width,undefined);assert.equal(updated.height,undefined);assert.deepEqual(updated.style,{width:410,height:290});
});

test('real cached geometry survives filtering, while deleted IDs are pruned',()=>{
  const a={...flow(memory('a')),handles},b=flow(memory('b',500));
  const cache=retainFlowGeometry(new Map(),[a,b],['a','b']);
  const retained=retainFlowGeometry(cache,[],['a','b']);assert.equal(retained,cache);
  const desired={...flow(a.data.memory),measured:undefined};
  const [restored]=reconcileFlowNodes([], [desired],{geometryCache:cache});
  assert.equal(restored.measured,a.measured);assert.equal(restored.handles,handles);
  assert.deepEqual([...retainFlowGeometry(cache,[],['b']).keys()],['b']);assert.equal(cache.size,2);
});

test('dimension-only public snapshots do not erase cached native handle bounds',()=>{
  const record=memory('a'),internal={...flow(record),internals:{handleBounds:{source:handles,target:[]}}};
  const first=retainFlowGeometry(new Map(),[internal],['a']);
  const second=retainFlowGeometry(first,[flow(record)],['a']);
  assert.deepEqual(second.get('a').handles,handles);
  assert.equal(retainFlowGeometry(second,[flow(record)],['a']),second);
});

test('a cache from old source text cannot seed a revised off-screen object',()=>{
  const first=memory('a'),cache=retainFlowGeometry(new Map(),[{...flow(first),handles}],['a']);
  const changed={...first,body:'Revised source.'},desired={...flow(changed),measured:undefined};
  const [next]=reconcileFlowNodes([], [desired],{geometryCache:cache});
  assert.equal(next.measured,undefined);assert.equal(next.handles,undefined);assert.equal(next.data.memory,changed);
});

test('warm gate requires every visible record, not only the mounted subset',()=>{
  const a=flow(memory('a')),b={...flow(memory('b',500)),measured:undefined};
  assert.equal(flowNodesMeasured([a,b]),false);assert.equal(flowNodesMeasured([a,{...b,hidden:true}]),true);
  assert.equal(flowNodesMeasured([]),false);assert.equal(flowNodesMeasured([a,{...b,measured:{width:320,height:200}}]),true);
});

test('real XYFlow adoption preserves measured source handles without DOM remounting',()=>{
  const a={...flow(memory('a')),handles},b={...flow(memory('b',800)),handles};
  const cache=retainFlowGeometry(new Map(),[a,b],['a','b']);
  const desired=[a,b].map(node=>({...node,measured:undefined,handles:undefined}));
  const restored=reconcileFlowNodes([],desired,{geometryCache:cache}),lookup=new Map(),parents=new Map();
  adoptUserNodes(restored,lookup,parents,{checkEquality:true});
  const source=lookup.get('a'),target=lookup.get('b');
  assert.ok(source.internals.handleBounds.source.length);assert.ok(target.internals.handleBounds.source.length);
  const edge=getEdgePosition({id:'synthetic-edge',sourceNode:source,targetNode:target,sourceHandle:'right',targetHandle:'left',connectionMode:ConnectionMode.Loose});
  assert.ok(edge);assert.ok(Number.isFinite(edge.sourceX));assert.ok(Number.isFinite(edge.targetX));
  const visible=getNodesInside(lookup,{x:0,y:0,width:400,height:400},[0,0,1],true);
  assert.deepEqual(visible.map(node=>node.id),['a']);
  // Still present in the graph registry after being excluded from render output.
  assert.equal(lookup.size,2);assert.equal(lookup.get('b').measured.width,320);
});

test('XYFlow force-renders a new off-screen node missing real handle geometry',()=>{
  const node={...flow(memory('new',5000,5000)),measured:undefined};
  const lookup=new Map(),parents=new Map();adoptUserNodes([node],lookup,parents,{});
  assert.deepEqual(getNodesInside(lookup,{x:0,y:0,width:400,height:400},[0,0,1],true).map(item=>item.id),['new']);
});
