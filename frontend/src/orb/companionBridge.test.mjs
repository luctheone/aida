import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCompanionBridge,publishCompanionProjection} from './companionBridge.mjs';

function fixture(){
  const calls=[];
  let appearance={version:1,items:[{id:'fedora',x:-.22,y:-.43,scale:1,rotation:-16}]};
  const native={
    companionStatus:async()=>{calls.push('status');return {enabled:true,appearance}},
    updateCompanion:async value=>{calls.push(['publish',value]);appearance=value.appearance;return {appearance}},
    setCompanionEnabled:async enabled=>{calls.push(['enabled',enabled]);return {enabled}},
    onCompanionStatus:callback=>{calls.push(['subscribe',callback]);return()=>calls.push('unsubscribe')},
  };
  return {native,calls,getAppearance:()=>appearance};
}

test('a demo bridge cannot read, publish, toggle or subscribe to the real native companion',async()=>{
  const f=fixture(),before=f.getAppearance(),bridge=createCompanionBridge(f.native,{demo:true});
  assert.equal(bridge.supported,false);
  await bridge.status();
  await bridge.publish({mode:'working',appearance:{version:1,items:[]}});
  await bridge.setEnabled(false);await bridge.setEnabled(true);
  const unsubscribe=bridge.subscribe(()=>assert.fail('Demo received a native event'));
  unsubscribe();
  await publishCompanionProjection(bridge,bridge,{mode:'working',appearance:{version:1,items:[]}});
  assert.deepEqual(f.calls,[]);
  assert.strictEqual(f.getAppearance(),before);
});

test('returning from demo cannot publish preview appearance before the new native scope hydrates',async()=>{
  const f=fixture(),firstPrivate=createCompanionBridge(f.native),demo=createCompanionBridge(f.native,{demo:true});
  const nextPrivate=createCompanionBridge(f.native);
  const preview={mode:'idle',appearance:{version:1,items:[]}};
  await publishCompanionProjection(demo,firstPrivate,preview);
  await publishCompanionProjection(nextPrivate,firstPrivate,preview);
  await publishCompanionProjection(nextPrivate,null,preview);
  assert.deepEqual(f.calls,[]);
  const restored=await nextPrivate.status();
  await publishCompanionProjection(nextPrivate,nextPrivate,{mode:'idle',appearance:restored.appearance});
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.getAppearance(),restored.appearance);
  assert.equal(f.getAppearance().items[0].id,'fedora');
});

test('the private native control retains actual toggles and subscription cleanup',async()=>{
  const f=fixture(),bridge=createCompanionBridge(f.native);
  assert.equal(bridge.supported,true);
  assert.deepEqual(await bridge.setEnabled(false),{enabled:false});
  const listener=()=>{};const unsubscribe=bridge.subscribe(listener);unsubscribe();
  assert.deepEqual(f.calls,[['enabled',false],['subscribe',listener],'unsubscribe']);
});

test('a browser without native capability remains a working read-only companion preview',async()=>{
  const bridge=createCompanionBridge(undefined);
  assert.equal(bridge.supported,false);
  assert.equal((await bridge.status()).enabled,false);
  assert.equal((await bridge.setEnabled(true)).supported,false);
  assert.equal((await bridge.publish({mode:'working'})).supported,false);
  bridge.subscribe(()=>{})();
});
