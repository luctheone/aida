import test from 'node:test';
import assert from 'node:assert/strict';
import {deriveOrbMeaning,plainExcerpt} from './meaning.js';

const now=Date.parse('2026-10-25T02:00:00.000Z');
const ready={state:'ready',indexed:7,total:7,pending:0};
const node=(id,extra={})=>({id,title:`Memory ${id}`,body:`Stored context for ${id}.`,type:'note',status:'active',sensitivity:'private',revision:1,source_ids:[],...extra});

test('reading excerpts mark truncation and preserve long titles without cutting Unicode',()=>{
  const title='Northstar — evidence, permissions and preparation for the next research partnership conversation';
  const meaning=deriveOrbMeaning({nodes:[node('long',{title,body:'A long recorded context 🌐 '.repeat(40)})]});
  assert.equal(meaning.records[0].title,title);
  assert.ok(meaning.records[0].text.endsWith('…'));
  assert.ok(Array.from(meaning.records[0].text).length<=180);
  assert.ok(!/[\uD800-\uDBFF]$/.test(meaning.records[0].text.slice(0,-1)));
  assert.equal(meaning.modules.find(module=>module.id==='context').items[0].title,title);
});
const state=(extra={})=>({nodes:[],edges:[],sources:[],events:[],stats:{semantic_index:ready},...extra});
const moduleById=(meaning,id)=>meaning.modules.find(item=>item.id===id);
function deepFreeze(value){
  if(value&&typeof value==='object'&&!Object.isFrozen(value)){
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

test('a locked snapshot redacts stale context, sources, reports and audit details',()=>{
  const secret='StalePrivateSentinel';
  const base=state({
    nodes:[node('stale',{title:secret,body:secret,display_summary:secret})],
    sources:[{id:'old-source',title:secret,content:secret}],
    edges:[{id:'old-link',from_id:'stale',to_id:'stale',label:secret}],
    events:[{id:'old-event',action:'node.revised',at:new Date(now).toISOString(),entity_id:'stale',details:{old:secret}}],
    stats:{semantic_index:ready,events:999,agent_activity:{mode:'reading',message:secret,focus_ids:['stale'],updated_at:new Date(now-1000).toISOString(),expires_at:new Date(now+1000).toISOString()}},
  });
  // The explicit lock and the reported index lock both override a still-cached
  // populated snapshot and even an outstanding browser operation.
  for(const snapshot of [
    {...base,locked:true},
    {...base,stats:{...base.stats,semantic_index:{...ready,state:'locked'}}},
  ]){
    const result=deriveOrbMeaning(snapshot,now,{busy:true,selectedId:'stale'});
    assert.equal(result.locked,true);
    assert.deepEqual(result.records,[]);
    assert.deepEqual(result.recent,[]);
    assert.equal(result.viewCount,0);
    assert.equal(result.eventCount,0);
    assert.equal(result.operation.key,'locked');
    assert.equal(result.operation.active,false);
    assert.equal(result.operation.agentReported,false);
    assert.deepEqual(result.operation.focusIds,[]);
    assert.equal(result.index.state,'locked');
    assert.ok(result.modules.every(item=>item.count===0));
    assert.ok(!JSON.stringify(result).includes(secret));
  }
});

test('sensitive and restricted memory text requires deliberate selection, not agent focus',()=>{
  const protectedNodes=[
    node('sensitive',{title:'SensitiveTitleSentinel',body:'SensitiveBodySentinel',space:'SensitiveSpaceSentinel',tags:['SensitiveTagSentinel'],sensitivity:'sensitive',type:'task',revision:3}),
    node('restricted',{title:'RestrictedTitleSentinel',display_summary:'RestrictedSummarySentinel',body:'RestrictedBodySentinel',sensitivity:'restricted',type:'question',revision:2}),
  ];
  const snapshot=state({nodes:[node('ordinary'),...protectedNodes],stats:{semantic_index:ready,agent_activity:{mode:'reading',message:'Reviewing the selected context',focus_ids:['sensitive','restricted'],updated_at:new Date(now-1000).toISOString(),expires_at:new Date(now+50000).toISOString()}}});
  const hidden=deriveOrbMeaning(snapshot,now);
  for(const original of protectedNodes){
    const record=hidden.records.find(item=>item.id===original.id);
    assert.equal(record.protected,true);
    assert.equal(record.title,'Protected memory');
    assert.equal(record.text,'Select this memory to reveal its context.');
    assert.equal(record.section,'Protected context');
    assert.equal(record.wordText,'Protected context');
    assert.equal(record.focus,true);
    assert.ok(!JSON.stringify(hidden).includes(original.title));
    assert.ok(!JSON.stringify(hidden).includes(original.body));
    if(original.space)assert.ok(!JSON.stringify(hidden).includes(original.space));
    for(const tag of original.tags||[])assert.ok(!JSON.stringify(hidden).includes(tag));
    if(original.display_summary)assert.ok(!JSON.stringify(hidden).includes(original.display_summary));
  }
  assert.equal(hidden.records.find(item=>item.id==='ordinary').text,'Stored context for ordinary.');
  for(const selected of protectedNodes){
    const revealed=deriveOrbMeaning(snapshot,now,{selectedId:selected.id});
    const record=revealed.records.find(item=>item.id===selected.id);
    assert.equal(record.protected,false);
    assert.equal(record.title,selected.title);
    assert.equal(record.text,selected.display_summary||selected.body);
    const other=protectedNodes.find(item=>item.id!==selected.id);
    assert.ok(!JSON.stringify(revealed).includes(other.title));
    assert.ok(!JSON.stringify(revealed).includes(other.body));
  }
});

test('only an unexpired reported activity drives process state and focus',()=>{
  const report={mode:'reading',message:'Inspecting Northstar pilot requirements',focus_ids:['in-view','outside-view'],updated_at:new Date(now-30000).toISOString(),expires_at:new Date(now+60000).toISOString()};
  const snapshot=state({nodes:[node('in-view')],stats:{semantic_index:ready,agent_activity:report}});
  const live=deriveOrbMeaning(snapshot,now);
  assert.equal(live.operation.source,'paired-agent');
  assert.equal(live.operation.active,true);
  assert.equal(live.records[0].focus,true);
  assert.equal(live.missingFocusCount,1);
  assert.equal(moduleById(live,'activity').reported,true);
  assert.equal(moduleById(live,'activity').value,'LIVE');
  assert.ok(moduleById(live,'activity').lines.includes(report.message));
  assert.ok(moduleById(live,'activity').lines.includes('1 outside this view'));

  // Expiry is a state boundary even if geometry is paused. No obsolete text or
  // focus may continue to imply that a model is working after the deadline.
  for(const at of [now+60000,now+60001]){
    const expired=deriveOrbMeaning(snapshot,at);
    assert.equal(expired.operation.active,false);
    assert.equal(expired.operation.agentReported,false);
    assert.equal(expired.operation.agentMessage,'');
    assert.deepEqual(expired.operation.focusIds,[]);
    assert.equal(expired.records[0].focus,false);
    assert.equal(expired.missingFocusCount,0);
    assert.equal(moduleById(expired,'activity').value,'IDLE');
    assert.ok(!JSON.stringify(expired).includes(report.message));
  }
});

test('local indexing remains distinct from an absent agent report',()=>{
  const result=deriveOrbMeaning(state({stats:{semantic_index:{state:'warming',indexed:3,total:8,pending:5}}}),now);
  assert.equal(result.operation.source,'index');
  assert.equal(result.operation.active,true);
  assert.equal(result.operation.agentReported,false);
  assert.equal(moduleById(result,'index').progress,3/8);
  assert.equal(moduleById(result,'activity').reported,false);
  assert.equal(moduleById(result,'activity').value,'INDEX');
  assert.ok(moduleById(result,'activity').lines.includes('5 records pending recall indexing'));
});

test('the rendering cap keeps selected and reported focus records without depending on input order',()=>{
  const nodes=Array.from({length:100},(_,i)=>node(`memory-${String(i).padStart(3,'0')}`));
  const stats={semantic_index:ready,agent_activity:{mode:'building',message:'Preparing a fictional preview',focus_ids:['memory-098'],updated_at:new Date(now-1000).toISOString(),expires_at:new Date(now+50000).toISOString()}};
  const options={selectedId:'memory-099'};
  const first=deriveOrbMeaning(state({nodes,stats}),now,options);
  const reverse=deriveOrbMeaning(state({nodes:[...nodes].reverse(),stats}),now,options);
  assert.equal(first.viewCount,100);
  assert.equal(first.renderedCount,72);
  assert.equal(moduleById(first,'context').count,100);
  assert.deepEqual(first.records,reverse.records);
  assert.ok(first.records.some(item=>item.id==='memory-099'));
  assert.ok(first.records.some(item=>item.id==='memory-098'&&item.focus));
  assert.equal(new Set(first.records.map(item=>item.id)).size,72);
  assert.deepEqual(first.records.map(item=>item.id),first.records.map(item=>item.id).sort());
});

test('view memory/link counts do not treat whole-vault stats or dangling endpoints as visible',()=>{
  const snapshot=state({
    nodes:[node('one',{revision:3,type:'task',status:'waiting'}),node('two',{revision:2,type:'question',status:'completed'})],
    edges:[
      {id:'visible',from_id:'one',to_id:'two'},
      {id:'outside-target',from_id:'one',to_id:'not-in-view'},
      {id:'outside-source',from_id:'not-in-view',to_id:'two'},
    ],
    sources:[{id:'source-one',title:'One original'},{id:'source-two',title:'Two original'},{id:'source-three',title:'Three original'}],
    stats:{nodes:200,edges:500,sources:3,events:999,semantic_index:ready},
  });
  const result=deriveOrbMeaning(snapshot,now);
  assert.equal(result.viewCount,2);
  assert.equal(moduleById(result,'context').summary,'2 memories in this view · 1 stored links');
  assert.equal(moduleById(result,'sources').count,3);
  assert.equal(moduleById(result,'revisions').count,3);
  assert.equal(moduleById(result,'open_loops').count,1);
  assert.deepEqual(moduleById(result,'open_loops').items.map(item=>item.id),['one']);
  assert.equal(result.eventCount,999);
});

test('source bodies/messages are never copied into orb meaning and inputs remain immutable',()=>{
  const sourceBody='UnrequestedSourceBodySentinel';
  const sourceMessage='UnrequestedSourceMessageSentinel';
  const snapshot=deepFreeze(state({
    nodes:[node('two',{source_ids:['source-public','source-public','source-protected'],display_summary:'A working summary'}),node('one',{revision:2})],
    sources:[
      {id:'source-public',title:'Public original record',content:sourceBody,messages:[{content:sourceMessage}],format:'conversation'},
      {id:'source-protected',title:'ProtectedSourceTitleSentinel',content:sourceBody,sensitivity:'restricted'},
    ],
    events:[{id:'older',action:'node.created',at:'2026-10-24T02:00:00Z'},{id:'newer',action:'node.revised',at:'2026-10-25T02:00:00Z'},{id:'chunk-event',action:'chunk.created',at:'2026-10-25T03:00:00Z'}],
  }));
  const before=JSON.stringify(snapshot);
  const result=deriveOrbMeaning(snapshot,now);
  const serialized=JSON.stringify(result);
  assert.ok(serialized.includes('Public original record'));
  assert.ok(!serialized.includes('ProtectedSourceTitleSentinel'));
  assert.ok(!serialized.includes(sourceBody));
  assert.ok(!serialized.includes(sourceMessage));
  assert.equal(JSON.stringify(snapshot),before);
  assert.deepEqual(result.recent.map(item=>item.id),['newer','older']);
  assert.equal(result.records.find(item=>item.id==='two').sourceCount,2);
  assert.equal(result.records.find(item=>item.id==='two').interpretation,true);
  assert.equal(result.records.find(item=>item.id==='two').provenance,'Working summary');
});

test('text bands remove markdown scaffolding and truncate without splitting Unicode characters',()=>{
  const value='# Context\nA **working** [record](https://example.com) ![image](secret.png)\n```js\nHIDDEN_CODE\n```\n`local` notes';
  assert.equal(plainExcerpt(value),'Context A working record local notes');
  assert.equal(plainExcerpt('🛰️🤖 exploration',3),'🛰️🤖');
  assert.equal(plainExcerpt('x'.repeat(1000),180).length,180);
  assert.equal(plainExcerpt(null),'');
});
