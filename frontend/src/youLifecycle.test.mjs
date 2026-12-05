import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const source=readFileSync(new URL('./YouRepository.jsx',import.meta.url),'utf8');
const methods=source.slice(source.indexOf('  async function work('),source.indexOf('  function openFolder('));
const defer=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject};};
function fixture(){
  const scope={current:'first'},alive={current:true},saving={current:null};
  const pending=[],errors=[];
  const work=new Function('scope','alive','saving','setPending','setError',`${methods};return work;`)(scope,alive,saving,value=>pending.push(value),value=>errors.push(value));
  return {work,scope,alive,saving,pending,errors};
}

test('repository has no avatar rendering, upload controls or settings requests',()=>{
  assert.doesNotMatch(source,/Avatar|image_data|settings\/you|saveProfile|type="file"/);
  assert.doesNotMatch(source,/you-intro|you-total|you-collections|PERSONAL REPOSITORY|CollectionGlyph/);
  assert.match(source,/aria-label="Personal areas"/);
  assert.match(source,/collections\.map\(folder=>renderFolder\(folder\)\)/);
  assert.match(source,/aria-label="Find a personal area"/);
});

test('a repository operation completing after scope change leaves the new lock alone',async()=>{
  const f=fixture(),old=defer(),newer=defer();
  let isCurrent;
  const first=f.work(current=>{isCurrent=current;return old.promise;});
  f.scope.current='second';f.saving.current=null;
  const second=f.work(()=>newer.promise),ticket=f.saving.current;
  assert.equal(isCurrent(),false);old.resolve();await first;
  assert.equal(f.saving.current,ticket);assert.deepEqual(f.pending,[true,true]);
  newer.resolve();await second;assert.equal(f.saving.current,null);assert.deepEqual(f.pending,[true,true,false]);
});

test('repository operations remain single-flight until the current write finishes',async()=>{
  const f=fixture(),request=defer();let writes=0;
  const first=f.work(()=>{writes++;return request.promise});
  await f.work(()=>{writes++});assert.equal(writes,1);
  request.resolve();await first;assert.deepEqual(f.pending,[true,false]);
  await f.work(()=>{writes++});assert.equal(writes,2);
});

test('failed repository operations report errors without publishing after unmount',async()=>{
  const f=fixture(),request=defer();let current;
  const work=f.work(check=>{current=check;return request.promise});
  f.alive.current=false;assert.equal(current(),false);
  request.reject(Error('Old error'));await work;
  assert.deepEqual(f.errors,['']);assert.deepEqual(f.pending,[true]);
});

test('repository conflicts report once and release the save lock without retrying',async()=>{
  const f=fixture();let attempts=0;
  await f.work(()=>{attempts++;throw Object.assign(Error('Changed elsewhere'),{status:409})});
  assert.equal(attempts,1);assert.deepEqual(f.errors,['','Changed elsewhere']);
  assert.equal(f.saving.current,null);assert.deepEqual(f.pending,[true,false]);
});

test('multi-board areas never implicitly choose the first board',()=>{
  const method=source.slice(source.indexOf('  function openFolder('),source.indexOf('  function begin('));
  const selected=[],opened=[],boardsByFolder=new Map([['many',[{id:'a'},{id:'b'}]],['one',[{id:'c'}]]]);
  const open=new Function('setSelectedFolder','setForm','setQuery','setExpanded','boardsByFolder','onOpenBoard',`${method};return openFolder;`)(id=>selected.push(id),()=>{},()=>{},()=>{},boardsByFolder,id=>opened.push(id));
  open({id:'many'});open({id:'empty'});assert.deepEqual(opened,[]);
  open({id:'one'});assert.deepEqual(opened,['c']);assert.deepEqual(selected,['many','empty','one']);
});
