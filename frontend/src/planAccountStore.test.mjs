import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlanAccountStore} from './planAccountStore.mjs';

const reply=payload=>({'workspace_generation':'private-one',account:{available:true,signed_in:true},local:{rows_total:0},...payload});
const storeListening=(response=()=>reply())=>{const calls=[];return{calls,store:createPlanAccountStore(
  {workspaceGeneration:'private-one',apiClient:async(path,payload)=>{calls.push({path,payload});return response(payload)}})};};

test('a passive account read asks for nothing and claims no scope',async()=>{
  const {calls,store}=storeListening();
  const result=await store.read();
  assert.deepEqual(calls,[{path:'/accounts',payload:undefined}]);
  assert.equal(result.account.signed_in,true);
});

test('the meter is named after the row it is read from',async()=>{
  const {calls,store}=storeListening(payload=>reply(payload));
  await store.read(false,'plan-b');
  assert.equal(calls[0].path,'/accounts?account_id=plan-b','a GET carries the row in the query');
  await store.read(true,'plan-b');
  assert.deepEqual(calls[1],{path:'/accounts?account_id=plan-b',
    payload:{action:'refresh',account_id:'plan-b',workspace_generation:'private-one'}});
  // The route compares the snake_case scope, so a camelCase key is the bug this control catches.
  assert.equal(calls.every(c=>c.payload?.workspaceGeneration===undefined),true);
});

test('an unnamed read sends no empty account for the route to resolve',async()=>{
  const {calls,store}=storeListening(payload=>reply(payload));
  await store.read(true);
  assert.equal(calls[0].path,'/accounts');
  assert.deepEqual(Object.keys(calls[0].payload).sort(),['action','workspace_generation']);
});

test('an account id is escaped rather than spliced into the query',async()=>{
  const {calls,store}=storeListening();
  await store.read(false,'a/b?c=d');
  assert.equal(calls[0].path,'/accounts?account_id=a%2Fb%3Fc%3Dd');
});

test('the store offers no way to sign in, switch or log out',async()=>{
  // Requirement 1, enforced by shape: the frontend cannot even attempt a verb the route refuses,
  // because the only function here is the read.
  const {store}=storeListening();
  assert.deepEqual(Object.keys(store),['read']);
  for(const named of ['startLogin','loginProgress','switchAccount','logout','signOut']){
    assert.equal(store[named],undefined,named);
  }
});

test('a plan belonging to another workspace never publishes into this window',async()=>{
  const {store}=storeListening(()=>reply({workspace_generation:'other-workspace'}));
  await assert.rejects(()=>store.read(),/another AIDA session/i);
});
