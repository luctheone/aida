import test from 'node:test';
import assert from 'node:assert/strict';
import {CATALOG,MAX_ACCESSORIES,sanitizeAppearance,toggleAccessory,updateAccessory} from './appearanceModel.mjs';
import {appearanceStore} from './appearanceStore.mjs';

test('cosmetics cannot carry remote assets, arbitrary text or unknown identities',()=>{
  const value=sanitizeAppearance({version:999,secret:'private context',items:[{id:'fedora',asset:'https://untrusted.test/a.svg',text:'not a cosmetic field'},{id:'unknown',x:1}]});
  assert.equal(value.version,1);assert.equal(value.items.length,1);
  assert.deepEqual(Object.keys(value.items[0]).sort(),['id','rotation','scale','x','y']);
  assert.equal(JSON.stringify(value).includes('private'),false);
  assert.ok(CATALOG.every(item=>item.asset===`/orb-accessories/${item.id}.svg`));
});
test('persisted geometry is finite and bounded even with corrupted storage',()=>{
  const item=sanitizeAppearance({items:[{id:'crown',x:1e100,y:-1e100,scale:Infinity,rotation:NaN}]}).items[0];
  assert.equal(item.x,1.2);assert.equal(item.y,-1.2);assert.equal(item.scale,1);assert.equal(item.rotation,0);
  assert.deepEqual(sanitizeAppearance(null).items,[]);
});
test('the collection caps unique equipped items and rejects duplicate entries',()=>{
  const result=sanitizeAppearance({items:[{id:'fedora'},{id:'fedora'},...CATALOG.map(item=>({id:item.id}))]});
  assert.equal(result.items.length,MAX_ACCESSORIES);
  assert.equal(new Set(result.items.map(item=>item.id)).size,MAX_ACCESSORIES);
  assert.deepEqual(toggleAccessory(result,'monocle'),result);
});
test('removing one piece preserves the other placements',()=>{
  let value=toggleAccessory({items:[]},'fedora');value=toggleAccessory(value,'monocle');
  value=updateAccessory(value,'monocle',{x:.41,y:.23,rotation:29,scale:.8});
  const placed=value.items.find(item=>item.id==='monocle');
  assert.deepEqual(toggleAccessory(value,'fedora').items,[placed]);
  assert.equal(updateAccessory(value,'monocle',{id:'unknown',x:3}).items[1].id,'monocle');
});
test('preview and native appearance stores are separate and subscriptions release',()=>{
  const original=globalThis.localStorage,values=new Map();
  globalThis.localStorage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value)};
  try{
    const live=appearanceStore(false),preview=appearanceStore(true);let changes=0;
    const stop=live.subscribe(()=>changes++);
    live.set({items:[{id:'bow',x:.2}]});assert.equal(changes,1);
    assert.equal(preview.getSnapshot().items.length,0);
    stop();live.set({items:[]});assert.equal(changes,1);
    assert.equal(values.size,1);assert.ok([...values.values()].every(value=>!value.includes('secret')));
  }finally{globalThis.localStorage=original}
});
