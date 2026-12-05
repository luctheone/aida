import test from 'node:test';
import assert from 'node:assert/strict';
import {createModelPowerStore} from './modelPowerStore.mjs';

const models=payload=>({enabled:payload?.enabled??true,workspace_generation:'private-one',
  responder:{preferred:'codex',responders:[{id:'codex',group:'plan',state:'available'}]},mode:'standby'});
const endpoints=payload=>({responders:[{id:'endpoint:openrouter',group:'metered',state:'needs-key'}],
  presets:[{id:'gemini'}],workspace_generation:'private-one'});

test('endpoint reads and writes are separate from the answering gate',async()=>{
  const calls=[];
  const apiClient=async(path,payload)=>{calls.push({path,payload});
    return path==='/settings/endpoints'?endpoints(payload):path==='/settings/responders'?{responders:[{id:'codex',group:'plan',state:'ready',notice:'Answering from your plan'}]}:models(payload)};
  const store=createModelPowerStore({apiClient,workspaceGeneration:'private-one'});
  await store.loadEndpoints();
  assert.deepEqual(calls[0],{path:'/settings/endpoints',payload:undefined});
  assert.equal(store.getSnapshot().endpoints.responders.length,1);
  const result=await store.changeEndpoint({action:'key',id:'openrouter',key:'a-fixture-key'});
  assert.equal(result.presets[0].id,'gemini');
  assert.deepEqual(calls[1].payload,{action:'key',id:'openrouter',key:'a-fixture-key',workspace_generation:'private-one'});
  assert.equal(calls[2].path,'/settings/models');
  assert.equal(store.getSnapshot().endpointBusy,false);
});

test('a probe refresh publishes live responder state without inventing it',async()=>{
  const apiClient=async path=>path==='/settings/responders'
    ?{responders:[{id:'codex',group:'plan',state:'ready',probed:true,notice:'Answering from your plan'}],workspace_generation:'private-one'}
    :models({});
  const store=createModelPowerStore({apiClient,workspaceGeneration:'private-one'});
  await store.refresh();
  await store.probeResponders();
  const state=store.getSnapshot().state;
  assert.equal(state.responder.responders[0].notice,'Answering from your plan');
  assert.equal(store.getSnapshot().probing,false);
});

test('demo scope never reads or stores an endpoint key',async()=>{
  let calls=0;
  const store=createModelPowerStore({apiClient:async()=>{calls++;return models({})},workspaceGeneration:'private-one',demo:true});
  await store.loadEndpoints();await store.probeResponders();
  assert.equal(await store.changeEndpoint({action:'key',id:'openrouter',key:'x'}),null);
  assert.equal(calls,0);
});

test('a failed endpoint write reports the failure and clears the busy flag',async()=>{
  const apiClient=async path=>{if(path==='/settings/endpoints')throw new Error('Endpoint id must be a short lowercase name');return models({})};
  const store=createModelPowerStore({apiClient,workspaceGeneration:'private-one'});
  assert.equal(await store.changeEndpoint({action:'add',id:'Bad ID',config:{}}),null);
  assert.equal(store.getSnapshot().endpointBusy,false);
  assert.match(store.getSnapshot().error,/short lowercase name/);
});

test('an endpoint response from another workspace is refused',async()=>{
  const apiClient=async()=>({responders:[],presets:[]});
  const store=createModelPowerStore({apiClient,workspaceGeneration:'private-one'});
  assert.equal(await store.changeEndpoint({action:'remove',id:'openrouter'}),null);
  assert.match(store.getSnapshot().error,/workspace changed/i);
});
