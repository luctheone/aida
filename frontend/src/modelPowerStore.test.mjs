import test from 'node:test';
import assert from 'node:assert/strict';
import {createModelPowerStore,modelPowerStore} from './modelPowerStore.mjs';
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};
const reply=enabled=>({enabled,workspace_generation:'private-one',mode:enabled?'enabled':'standby'});

test('preview controls never read or change the real application model preference',async()=>{
  let calls=0;const store=createModelPowerStore({apiClient:async()=>{calls++},workspaceGeneration:'private-one',demo:true});
  await store.refresh();await store.setEnabled(true);assert.equal(calls,0);assert.equal(store.getSnapshot().state.enabled,false);
});
test('model preference reads are passive and writes carry their own workspace generation',async()=>{
  const calls=[];const apiClient=async(path,payload)=>{calls.push({path,payload});return reply(payload?.enabled??true)};
  const store=createModelPowerStore({apiClient,workspaceGeneration:'private-one'});
  await store.refresh();assert.equal(calls[0].payload,undefined);
  await store.setEnabled(false);assert.deepEqual(calls[1],{path:'/settings/models',payload:{enabled:false,workspace_generation:'private-one'}});
  assert.equal(store.getSnapshot().state.enabled,false);
});
test('a stale read cannot re-enable the UI after a completed standby transition',async()=>{
  const old=deferred();const store=createModelPowerStore({workspaceGeneration:'private-one',apiClient:async(_path,payload)=>payload?reply(payload.enabled):old.promise});
  const read=store.refresh();await Promise.resolve();
  await store.setEnabled(false);old.resolve(reply(true));await read;
  assert.equal(store.getSnapshot().state.enabled,false);
});
test('cross-workspace responses never publish a model preference into the current scope',async()=>{
  const store=createModelPowerStore({workspaceGeneration:'private-one',apiClient:async()=>({...reply(true),workspace_generation:'other-workspace'})});
  await store.refresh();assert.equal(store.getSnapshot().state,null);assert.match(store.getSnapshot().error,/workspace changed/i);
  assert.equal(await store.setEnabled(true),false);assert.equal(store.getSnapshot().state,null);
});
test('concurrent switches are serialized and subscribers can release cleanly',async()=>{
  const pending=deferred();let calls=0,changes=0;
  const store=createModelPowerStore({workspaceGeneration:'private-one',apiClient:async()=>{calls++;return pending.promise}});
  const stop=store.subscribe(()=>changes++);const first=store.setEnabled(false);
  assert.equal(await store.setEnabled(true),false);assert.equal(calls,1);assert.equal(store.getSnapshot().pending,true);assert.equal(store.getSnapshot().target,false);
  stop();const oldChanges=changes;pending.resolve(reply(false));await first;
  assert.equal(changes,oldChanges);assert.equal(store.getSnapshot().pending,false);
});
test('controls share status only within the same API and workspace scope',()=>{
  const apiClient=async()=>reply(false),options={apiClient,workspaceGeneration:'private-one'};
  assert.equal(modelPowerStore(options),modelPowerStore(options));
  assert.notEqual(modelPowerStore(options),modelPowerStore({...options,demo:true}));
  assert.notEqual(modelPowerStore(options),modelPowerStore({...options,workspaceGeneration:'private-two'}));
});

test('setup can request a rejected endpoint failure without changing legacy callers',async()=>{
  const store=createModelPowerStore({workspaceGeneration:'private-one',apiClient:async()=>{throw new Error('Address refused.')}});
  assert.equal(await store.changeEndpoint({action:'add',id:'fixture'}),null);
  assert.equal(store.getSnapshot().endpointBusy,false);
  await assert.rejects(store.changeEndpoint({action:'add',id:'fixture'},{throwOnError:true}),/Address refused/);
  assert.equal(store.getSnapshot().endpointBusy,false);
  assert.equal(store.getSnapshot().error,'Address refused.');
});
