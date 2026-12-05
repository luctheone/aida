import test from 'node:test';
import assert from 'node:assert/strict';
import {adoptUserNodes} from '@xyflow/system';
import {freshOverviewNodes,overviewNodeBounds,overviewWorldPoint,overviewScreenPoint,overviewWorldRect,overviewPaintOrder,cullOverviewNodes,hitTestOverviewNode,overviewEdgeSegment,cullOverviewEdges} from './boardOverviewModel.mjs';

const node=(id,x,y,width=200,height=120,zIndex=0)=>({id,position:{x,y},measured:{width,height},zIndex});
const handles=[{id:'right',type:'source',position:'right',x:196,y:56,width:8,height:8},{id:'left',type:'source',position:'left',x:-4,y:56,width:8,height:8}];
function measuredLookup(nodes){const lookup=new Map();adoptUserNodes(nodes.map(item=>({...item,handles})),lookup,new Map(),{});return lookup;}

test('uses measured absolute geometry, ignoring stale saved positions and hidden objects',()=>{
  const current={...node('synthetic',-900,300),internals:{positionAbsolute:{x:70,y:90}}};
  assert.deepEqual(overviewNodeBounds(current),{x:70,y:90,width:200,height:120});
  assert.equal(overviewNodeBounds({...current,hidden:true}),null);
  assert.equal(overviewNodeBounds({...current,data:{memory:{status:'archived'}}}),null);
  assert.equal(overviewNodeBounds({id:'unmeasured',position:{x:0,y:0},style:{width:300,height:200}}),null);
  assert.equal(overviewNodeBounds({...current,measured:{width:NaN,height:20}}),null);
  assert.equal(overviewNodeBounds({...node('child',20,20),parentId:'synthetic-parent'}),null);
});

test('screen/world transforms round-trip negative worlds and distant fractional zoom',()=>{
  const viewport={x:530.25,y:-90.5,zoom:.075},world={x:-12360,y:6263};
  const screen=overviewScreenPoint(world,viewport),restored=overviewWorldPoint(screen,viewport);
  assert.ok(Math.abs(restored.x-world.x)<1e-8);assert.ok(Math.abs(restored.y-world.y)<1e-8);
  assert.deepEqual(overviewWorldPoint(screen,[viewport.x,viewport.y,viewport.zoom]),restored);
  assert.equal(overviewWorldPoint(screen,{...viewport,zoom:0}),null);
});

test('pixel overscan remains pixel-sized at every zoom',()=>{
  for(const zoom of [.05,.14,1]){
    const rect=overviewWorldRect({x:100,y:40,zoom},{width:741,height:550},24);
    assert.deepEqual(overviewScreenPoint(rect,{x:100,y:40,zoom}),{x:-24,y:-24});
    assert.ok(Math.abs(rect.width*zoom-(741+48))<1e-8);
  }
});

test('screen culling keeps partial cards and overscan, while preserving source objects',()=>{
  const inside=node('inside',20,20),partial=node('partial',380,20),outside=node('outside',900,500),near=node('near',405,60);
  const before=JSON.stringify([inside,partial,outside,near]);
  assert.deepEqual(cullOverviewNodes([inside,partial,outside,near],[0,0,1],{width:400,height:300},0).map(item=>item.id),['inside','partial']);
  assert.deepEqual(cullOverviewNodes([inside,partial,outside,near],[0,0,1],{width:400,height:300},10).map(item=>item.id),['inside','partial','near']);
  assert.equal(JSON.stringify([inside,partial,outside,near]),before);
});

test('hit testing follows actual z-order then DOM sibling order',()=>{
  const first=node('first',0,0,200,120,1),second=node('second',40,0,200,120,1),raised={...node('raised',60,0),internals:{z:9,positionAbsolute:{x:60,y:0}}};
  assert.equal(hitTestOverviewNode([raised,first,second],{x:100,y:50}),raised);
  assert.deepEqual(overviewPaintOrder([raised,first,second]),[first,second,raised]);
  assert.equal(hitTestOverviewNode([first,second],{x:100,y:50}),second);
  assert.equal(hitTestOverviewNode([first,second],{x:10,y:50}),first);
  assert.equal(hitTestOverviewNode([{...raised,hidden:true},first,second],{x:100,y:50}),second);
  assert.equal(hitTestOverviewNode([first],{x:-5,y:30},8),first);
  assert.equal(hitTestOverviewNode([first],{x:500,y:500}),null);
});

test('edge endpoints use actual cached native handle geometry and Loose connections',()=>{
  const source=node('a',-400,30),target=node('b',500,30),lookup=measuredLookup([source,target]);
  const segment=overviewEdgeSegment({id:'synthetic-edge',source:'a',target:'b',sourceHandle:'right',targetHandle:'left'},lookup);
  assert.deepEqual({x:segment.sourceX,y:segment.sourceY},{x:-196,y:90});
  assert.deepEqual({x:segment.targetX,y:segment.targetY},{x:496,y:90});
  const publicNodes=[source,target].map(item=>({...item,handles}));
  assert.deepEqual(overviewEdgeSegment({id:'synthetic-edge',from_id:'a',to_id:'b',sourceHandle:'right',targetHandle:'left'},publicNodes),segment);
});

test('unresolved endpoints and archived edges never become fabricated canvas connections',()=>{
  const nodes=[node('a',0,0),node('b',500,0)];
  assert.equal(overviewEdgeSegment({source:'a',target:'b'},nodes),null);
  const lookup=measuredLookup(nodes);
  assert.equal(overviewEdgeSegment({source:'a',target:'missing'},lookup),null);
  assert.equal(overviewEdgeSegment({source:'a',target:'b',status:'archived'},lookup),null);
  assert.equal(overviewEdgeSegment({source:'a',target:'b',sourceHandle:'missing'},lookup),null);
});

test('a connection crossing the viewport remains visible with both cards off-screen',()=>{
  const lookup=measuredLookup([node('left',-500,80),node('right',700,80),node('below-left',-500,600),node('below-right',700,600)]);
  const edge={id:'crossing',source:'left',target:'right',sourceHandle:'right',targetHandle:'left'};
  const below={id:'outside',source:'below-left',target:'below-right',sourceHandle:'right',targetHandle:'left'};
  assert.deepEqual(cullOverviewNodes([...lookup.values()],[0,0,1],{width:400,height:300},0),[]);
  const visible=cullOverviewEdges([edge,below],lookup,[0,0,1],{width:400,height:300},0);
  assert.deepEqual(visible.map(item=>item.edge.id),['crossing']);assert.equal(visible[0].edge,edge);
});

test('parallel and point segments are clipped consistently without nonfinite math',()=>{
  const lookup=measuredLookup([node('a',-200,-60),node('b',500,-60),node('c',100,100)]);
  const along={id:'border',source:'a',target:'b',sourceHandle:'right',targetHandle:'left'};
  const pointEdge={id:'point',source:'c',target:'c',sourceHandle:'left',targetHandle:'left'};
  assert.deepEqual(cullOverviewEdges([along,pointEdge],lookup,[0,0,1],{width:400,height:300},0).map(item=>item.edge.id),['border','point']);
  assert.deepEqual(cullOverviewEdges([along],lookup,{x:0,y:0,zoom:NaN},{width:400,height:300}),[]);
});

test('fresh controlled move, selection and muted data beat a registry one update behind',()=>{
  const record={id:'a',type:'note',title:'Synthetic original',body:'Synthetic body',x:0,y:0};
  const before={...node('a',0,0),type:'evidence',style:{width:200,height:120},selected:false,data:{memory:record,muted:false}};
  const target={...node('b',700,0),type:'evidence',style:{width:200,height:120},data:{memory:{id:'b',type:'note',title:'Synthetic target',body:'Synthetic body'},muted:false}};
  const registry=measuredLookup([before,target]),registryBefore=JSON.stringify([...registry]);
  const movedRecord={...record,x:300,y:80,revision:2};
  const moved={...before,position:{x:300,y:80},selected:true,zIndex:10,data:{memory:movedRecord,muted:true}};
  const samples=freshOverviewNodes([moved,target],registry),actual=samples[0];
  assert.equal(actual.data,moved.data);assert.equal(actual.data.memory,movedRecord);assert.equal(actual.selected,true);
  assert.equal(actual.data.muted,true);assert.deepEqual(overviewNodeBounds(actual),{x:300,y:80,width:200,height:120});
  assert.equal(hitTestOverviewNode(samples,{x:320,y:100}).id,'a');assert.equal(hitTestOverviewNode(samples,{x:20,y:20}),null);
  const segment=overviewEdgeSegment({id:'route',source:'a',target:'b',sourceHandle:'right',targetHandle:'left'},samples);
  assert.equal(segment.sourceX,504);assert.equal(segment.sourceY,140);assert.equal(segment.targetX,696);
  assert.equal(overviewPaintOrder(samples).at(-1).id,'a');
  assert.equal(JSON.stringify([...registry]),registryBefore);assert.deepEqual(before.position,{x:0,y:0});
});

test('fresh children derive positions from fresh parents, and unresolved/cyclic hierarchies are skipped',()=>{
  const parent={...node('parent',1000,300),type:'evidence'},child={...node('child',30,40),parentId:'parent',type:'evidence'};
  const samples=freshOverviewNodes([child,parent],new Map());
  assert.deepEqual(overviewNodeBounds(samples[0]),{x:1030,y:340,width:200,height:120});
  assert.deepEqual(freshOverviewNodes([{...child,parentId:'missing'}],new Map()),[]);
  assert.deepEqual(freshOverviewNodes([{...child,parentId:'parent'},{...parent,parentId:'child'}],new Map()),[]);
});

test('fresh snapshot never borrows stale size or fabricates new handle positions',()=>{
  const memory={id:'a',type:'note',body:'Synthetic body'};
  const old={...node('a',0,0),type:'evidence',style:{width:200,height:120},data:{memory}};
  const registry=measuredLookup([old]);
  const invalidated={...old,measured:undefined,data:{memory:{...memory,body:'A changed source'}}};
  assert.deepEqual(freshOverviewNodes([invalidated],registry),[]);
  const resized={...old,measured:{width:400,height:240}};
  const [sample]=freshOverviewNodes([resized],registry);
  assert.deepEqual(overviewNodeBounds(sample),{x:0,y:0,width:400,height:240});
  assert.equal(sample.internals.handleBounds,undefined);
  assert.equal(overviewEdgeSegment({source:'a',target:'a'},[sample]),null);
});
