import test from 'node:test';
import assert from 'node:assert/strict';
import {createAgentPermissionsStore, agentPermissionsStore} from './agentPermissionsStore.mjs';

function deferred(){
  let resolve,reject;
  const promise=new Promise((res,rej)=>{resolve=res;reject=rej;});
  return {promise,resolve,reject};
}

function state(overrides={}){
  return {tools_enabled:false,file_read:false,file_list:false,code_edit_propose:false,read_roots:[],edit_roots:[],screen_grant:null,workspace_generation:'ws-1',...overrides};
}

test('demo never touches the real preference', async ()=>{
  const calls=[];
  const store=createAgentPermissionsStore({apiClient:async path=>{calls.push(path);return state();},workspaceGeneration:'ws-1',demo:true});
  assert.equal(store.getSnapshot().state.tools_enabled,false);
  await store.refresh();
  assert.equal(await store.setEnabled(true),false);
  assert.deepEqual(calls,[]);
});

test('reads are passive and writes carry workspace_generation', async ()=>{
  const calls=[];
  const apiClient=async (path,payload)=>{calls.push({path,payload});return state({tools_enabled:payload?.tools_enabled??false,file_read:payload?.file_read??false});};
  const store=createAgentPermissionsStore({apiClient,workspaceGeneration:'ws-1'});
  await store.refresh();
  assert.equal(store.getSnapshot().state.tools_enabled,false);
  assert.equal(await store.setPermissions({tools_enabled:true,file_read:true}),true);
  assert.equal(calls[1].payload.workspace_generation,'ws-1');
  assert.equal(store.getSnapshot().state.file_read,true);
});

test('stale reads cannot overwrite a newer write', async ()=>{
  const read=deferred(),write=deferred();
  let started=false;
  // Reads carry no payload, writes do. Do not count calls: refresh() defers
  // its api call through a microtask, while setPermissions() calls it
  // synchronously, so call order is not read-then-write.
  const apiClient=async (path,payload)=>{if(payload)return write.promise;if(!started){started=true;return state();}return read.promise;};
  const store=createAgentPermissionsStore({apiClient,workspaceGeneration:'ws-1'});
  await store.refresh();
  const pendingRead=store.refresh();
  const pendingWrite=store.setPermissions({tools_enabled:true});
  write.resolve(state({tools_enabled:true}));
  assert.equal(await pendingWrite,true);
  assert.equal(store.getSnapshot().state.tools_enabled,true);
  read.resolve(state({tools_enabled:false}));
  await pendingRead;
  assert.equal(store.getSnapshot().state.tools_enabled,true);
});

test('cross-workspace responses are rejected', async ()=>{
  const store=createAgentPermissionsStore({apiClient:async ()=>state({workspace_generation:'other'}),workspaceGeneration:'ws-1'});
  await store.refresh();
  assert.match(store.getSnapshot().error,/workspace changed/i);
});

test('concurrent switches are serialised', async ()=>{
  const gate=deferred();
  const apiClient=async (path,payload)=>{if(payload)await gate.promise;return state({...payload});};
  const store=createAgentPermissionsStore({apiClient,workspaceGeneration:'ws-1'});
  await store.refresh();
  const first=store.setEnabled(true);
  assert.equal(await store.setEnabled(false),false);
  gate.resolve();
  assert.equal(await first,true);
  assert.equal(store.getSnapshot().state.tools_enabled,true);
});

test('store sharing is scoped by api client and workspace', ()=>{
  const apiClient=async ()=>state();
  assert.equal(agentPermissionsStore({apiClient,workspaceGeneration:'ws-1'}),agentPermissionsStore({apiClient,workspaceGeneration:'ws-1'}));
  assert.notEqual(agentPermissionsStore({apiClient,workspaceGeneration:'ws-1'}),agentPermissionsStore({apiClient,workspaceGeneration:'ws-2'}));
});
