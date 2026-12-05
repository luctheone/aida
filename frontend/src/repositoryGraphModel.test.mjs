import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRepositoryGraph,seedGraphPositions,graphFitCamera,graphWorldPoint,graphScreenPoint,graphZoomAt,hitRepositoryNode,repositoryForceStep} from './repositoryGraphModel.mjs';

test('memory graph preserves only actual eligible links and never leaks protected titles or supporting context',()=>{
  const nodes=[{id:'a',title:'Ada',body:'Private body never needed',x:8000,y:6000},{id:'b',title:'Bridge'},
    {id:'secret',title:'SENTINEL TITLE',type:'SENTINEL TYPE',body:'SENTINEL BODY',sensitivity:'restricted'}];
  const edges=[{id:'real',from_id:'a',to_id:'b',label:'Actual relation'},
    {id:'secret-endpoint',from_id:'a',to_id:'secret'},{id:'secret-edge',from_id:'a',to_id:'b',sensitivity:'sensitive'},
    {id:'secret-evidence',from_id:'a',to_id:'b',source_ids:['secret-source']},
    {id:'gone',from_id:'a',to_id:'b',status:'archived'},{id:'missing',from_id:'a',to_id:'absent'}];
  const before=structuredClone({nodes,edges});
  const graph=buildRepositoryGraph({records:nodes,nodes,edges,protectedSourceIds:new Set(['secret-source'])});
  assert.deepEqual(graph.links,[{id:'edge:real',source:'memory:a',target:'memory:b'}]);
  assert.equal(graph.nodes.find(node=>node.recordId==='secret').title,'Protected memory');
  assert.ok(!JSON.stringify(graph).includes('SENTINEL'));assert.ok(!JSON.stringify(graph).includes('Private body'));
  assert.deepEqual([...graph.neighbors.get('memory:a')],['memory:b']);
  assert.deepEqual([...graph.neighbors.get('memory:secret')],[]);
  assert.deepEqual({nodes,edges},before);
});

test('source network uses explicit citations, distinct source IDs and safe protected originals',()=>{
  const sources=[{id:'same',title:'Original'},{id:'secret',title:'SECRET ORIGINAL',sensitivity:'sensitive'}];
  const memories=[{id:'same',title:'A memory',source_ids:['same','secret','missing']},
    {id:'protected-memory',title:'SECRET PERSON',sensitivity:'restricted',source_ids:['same']}];
  const graph=buildRepositoryGraph({records:sources,nodes:memories,folder:'sources'});
  assert.equal(graph.nodes.length,4);assert.equal(new Set(graph.nodes.map(node=>node.id)).size,4);
  assert.deepEqual(graph.links,[{id:'citation:same:same',source:'memory:same',target:'source:same'}]);
  assert.equal(graph.nodes.find(node=>node.id==='source:secret').title,'Protected original');
  assert.ok(!JSON.stringify(graph).includes('SECRET'));
});

test('ephemeral layout is deterministic, restores coordinates by ID, and never uses saved board positions',()=>{
  const nodes=[{id:'a',x:99999,y:99999},{id:'b',x:-99999,y:-99999}],before=structuredClone(nodes);
  const first=seedGraphPositions(nodes),second=seedGraphPositions(nodes);
  assert.deepEqual(first,second);assert.ok(Math.abs(first[0].x)<30);assert.ok(Math.abs(first[1].y)<30);
  assert.deepEqual(seedGraphPositions(nodes,new Map([['b',{x:12.25,y:-20.5}]]))[1],{id:'b',x:12.25,y:-20.5,vx:0,vy:0});
  assert.deepEqual(nodes,before);
});

test('camera fitting contains negative and distant worlds in a narrow repository pane',()=>{
  const nodes=[{x:-1200,y:-600},{x:900,y:750},{x:100,y:-150}],size={width:310,height:440};
  const camera=graphFitCamera(nodes,size,25);
  for(const node of nodes){const screen=graphScreenPoint(node,camera);assert.ok(screen.x>=24&&screen.x<=286);assert.ok(screen.y>=24&&screen.y<=416);}
  assert.deepEqual(graphFitCamera([],size),{x:0,y:0,zoom:1});
});

test('cursor-anchored zoom and hit testing agree before and after pan and zoom',()=>{
  const camera={x:50,y:-20,zoom:.4},cursor={x:190,y:85},point=graphWorldPoint(cursor,camera);
  const zoomed=graphZoomAt(camera,cursor,2.5);
  assert.deepEqual(graphScreenPoint(point,zoomed),cursor);
  const node={id:'pick',...point},other={id:'far',x:-900,y:900};
  assert.equal(hitRepositoryNode([node,other],cursor,zoomed),node);
  assert.equal(hitRepositoryNode([node,other],{x:cursor.x+11,y:cursor.y},zoomed),null);
  assert.equal(graphZoomAt(camera,cursor,999).zoom,5);assert.equal(graphZoomAt(camera,cursor,0).zoom,.035);
});

test('bounded Barnes–Hut settling keeps 431 nodes finite, respects dragged nodes and does not touch source topology',()=>{
  const records=Array.from({length:431},(_,index)=>({id:`n${index}`,title:`Fictional ${index}`}));
  const links=Array.from({length:187},(_,index)=>({id:`e${index}`,source:`n${index}`,target:`n${(index*13+7)%431}`}));
  const before=structuredClone({records,links}),points=seedGraphPositions(records),anchor=points[0];
  anchor.fixed=true;const fixed={x:anchor.x,y:anchor.y};
  for(let step=0;step<100;step++)repositoryForceStep(points,links,.945**step);
  assert.deepEqual({x:anchor.x,y:anchor.y},fixed);
  assert.ok(points.every(point=>[point.x,point.y,point.vx,point.vy].every(Number.isFinite)));
  assert.ok(points.slice(1).some((point,index)=>Math.hypot(point.x-seedGraphPositions(records)[index+1].x,point.y-seedGraphPositions(records)[index+1].y)>5));
  assert.deepEqual({records,links},before);
});

test('coincident positions and dangling/self links cannot recurse forever or produce invalid motion',()=>{
  const points=Array.from({length:25},(_,index)=>({id:String(index),x:0,y:0,vx:0,vy:0}));
  repositoryForceStep(points,[{source:'0',target:'0'},{source:'0',target:'absent'}]);
  assert.ok(points.every(point=>[point.x,point.y,point.vx,point.vy].every(Number.isFinite)));
});
