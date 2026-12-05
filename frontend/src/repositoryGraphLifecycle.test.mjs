import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildRepositoryGraph} from './repositoryGraphModel.mjs';

// Execute the actual component's hook/effect setup without browser rendering.
// Effect bodies stay deferred: browser QA separately checks real canvas pixels,
// paints and force steps. This catches accidental dependency-driven restarts.
const source=readFileSync(new URL('./RepositoryNetwork.jsx',import.meta.url),'utf8');
const start=source.indexOf('export default function RepositoryNetwork(');
const end=source.indexOf('  return <div ref={host}',start);
assert.ok(start>=0&&end>start);
function harness(){
  const slots=[];let cursor=0,effects=[];
  const changed=(a,b)=>!a||a.length!==b.length||a.some((value,index)=>!Object.is(value,b[index]));
  const hooks={
    useMemo(fn,deps){const index=cursor++,previous=slots[index];if(changed(previous?.deps,deps))slots[index]={deps,value:fn()};return slots[index].value;},
    useRef(value){const index=cursor++;if(!slots[index])slots[index]={current:value};return slots[index];},
    useId(){cursor++;return 'graph-test';},
    useEffect(fn,deps){const index=cursor++,previous=slots[index];effects.push(changed(previous?.deps,deps));slots[index]={deps,fn};},
  };
  const Component=new Function('useMemo','useRef','useId','useEffect','buildRepositoryGraph',`return ${source.slice(start,end).replace('export default ','')}return {graph};}`)(hooks.useMemo,hooks.useRef,hooks.useId,hooks.useEffect,buildRepositoryGraph);
  return props=>{cursor=0;effects=[];const result=Component(props);return {...result,effects};};
}
const nodes=[{id:'a',title:'Fictional A'},{id:'b',title:'Fictional B'}],edges=[{id:'ab',from_id:'a',to_id:'b'}],protectedSourceIds=new Set();
const inputs=(state,scope)=>({records:state.nodes,nodes:state.nodes,edges:state.edges,folder:'memories',onOpen:()=>{},protectedSourceIds,cacheScope:scope,cacheKey:'',active:true});

test('stats-only state replacement preserves the actual graph and schedules no renderer or activation effect',()=>{
  const render=harness(),scope={},state={nodes,edges,stats:{poll:1}};
  const first=render(inputs(state,scope)),next=render(inputs({...state,stats:{poll:2}},scope));
  assert.deepEqual(first.effects,[true,true]);
  assert.equal(next.graph,first.graph);assert.deepEqual(next.effects,[false,false]);
});

test('a new workspace scope restarts the renderer even when record arrays are identical',()=>{
  const render=harness(),state={nodes,edges};render(inputs(state,{}));
  assert.deepEqual(render(inputs(state,{})).effects,[true,false]);
});

test('actual topology updates rebuild the graph, while visibility only activates or pauses the existing engine',()=>{
  const render=harness(),scope={},state={nodes,edges};const first=render(inputs(state,scope));
  const hidden=render({...inputs(state,scope),active:false});
  assert.equal(hidden.graph,first.graph);assert.deepEqual(hidden.effects,[false,true]);
  const updated=render({...inputs({...state,edges:[]},scope),active:false});
  assert.notEqual(updated.graph,first.graph);assert.equal(updated.graph.links.length,0);assert.deepEqual(updated.effects,[true,false]);
});
