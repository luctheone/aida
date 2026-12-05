import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyQueue, enqueue, remove, edit, move, moveUp, moveDown, nextPending, markSent, settle,
  refuse, clearError, replace, queueReducer, queueCountLabel} from './codexQueue.mjs';

const q=(...texts)=>texts.reduce((state,text,index)=>enqueue(state,{text,id:`q${index}`,at:index}),emptyQueue());

test('a queued prompt is trimmed and keeps its switches', ()=>{
  const state=enqueue(emptyQueue(),{text:'  patch the config \n',options:{tools:true},id:'a',at:1});
  assert.deepEqual(state.items,[{id:'a',text:'patch the config',options:{tools:true},at:1}]);
  assert.equal(state.error,'');
});

test('nothing to queue and a duplicate both say why instead of silently dropping', ()=>{
  const blank=enqueue(emptyQueue(),{text:'   '});
  assert.equal(blank.items.length,0);
  assert.match(blank.error,/nothing to queue/i);
  const once=q('run the tests');
  const twice=enqueue(once,{text:'run the tests',id:'z'});
  assert.deepEqual(twice.items,once.items);
  assert.match(twice.error,/already queued/i);
});

test('reorder moves one row and an off-the-end move changes nothing', ()=>{
  const state=q('a','b','c');
  assert.deepEqual(moveDown(state,state.items[0].id).items.map(row=>row.text),['b','a','c']);
  assert.deepEqual(moveUp(state,'q1').items.map(row=>row.text),['b','a','c']);
  // The last row cannot travel past the end, and an unknown id is not a crash.
  assert.equal(move(state,'q2',5),state);
  assert.equal(move(state,'nope',1),state);
  assert.equal(move(state,'q0',0),state);
});

test('remove and edit only touch the named row', ()=>{
  const state=q('a','b');
  assert.deepEqual(remove(state,'q0').items.map(row=>row.text),['b']);
  assert.deepEqual(edit(state,'q1','B').items.map(row=>row.text),['a','B']);
  // Editing to blank text is still what was typed: the reducer does not invent prose, and it only
  // touches the named row.
  const blanked=edit(state,'q1','');
  assert.deepEqual(blanked.items.map(row=>row.text),['a','']);
  assert.equal(blanked.items[1].text,'');
});

test('a steer takes the first unsent row and a failure keeps the prompt', ()=>{
  const state=q('first','second');
  assert.equal(nextPending(state).id,'q0');
  const sent=markSent(state,'q0');
  assert.equal(sent.sending,'q0');
  assert.equal(nextPending(sent).id,'q1');
  // Refusing returns it to pending with the notice verbatim — never dropped.
  const refused=refuse(sent,'q0','The turn already ended.');
  assert.equal(refused.items[0].status,'pending');
  assert.equal(refused.error,'The turn already ended.');
  assert.equal(refused.sending,'');
  assert.equal(refuse(sent,'q0','').error,'The steer was not accepted.');
  assert.equal(clearError(refused).error,'');
  assert.deepEqual(settle(sent,'q0').items.map(row=>row.text),['second']);
  // Settling one row leaves the rest of the queue ahead of nothing: the next row is still pending.
  assert.equal(nextPending(settle(state,'q0')).id,'q1');
});

test('restore keeps only rows that are actually prompts', ()=>{
  const state=replace(emptyQueue(),[{id:'a',text:'keep'},{id:'',text:'drop'},{id:'c',text:''},null]);
  assert.deepEqual(state.items,[{id:'a',text:'keep'}]);
});

test('the reducer folds the same helpers into one state machine', ()=>{
  let state=queueReducer(undefined,{type:'enqueue',text:'a',id:'q0'});
  state=queueReducer(state,{type:'enqueue',text:'b',id:'q1'});
  state=queueReducer(state,{type:'down',id:'q0'});
  assert.deepEqual(state.items.map(row=>row.text),['b','a']);
  state=queueReducer(state,{type:'sent',id:'q1'});
  state=queueReducer(state,{type:'settle',id:'q1'});
  assert.deepEqual(state.items.map(row=>row.text),['a']);
  state=queueReducer(state,{type:'refuse',id:'q0',notice:'no route'});
  assert.equal(state.error,'no route');
  assert.equal(queueReducer(state,{type:'dismiss'}).error,'');
  assert.equal(queueReducer(state,{type:'unknown_action'}),state);
  assert.deepEqual(queueReducer(state,{type:'clear'}),emptyQueue());
});

test('the count line reads like the rail says it', ()=>{
  assert.equal(queueCountLabel(0),'Nothing queued');
  assert.equal(queueCountLabel(1),'1 prompt waiting');
  assert.equal(queueCountLabel(3),'3 prompts waiting');
});
