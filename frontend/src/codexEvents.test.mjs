import test from 'node:test';
import assert from 'node:assert/strict';
import {applyCodexEvent, foldCodexEvents, engineFromMeta, engineLabel, usageLine, tokenCount,
  elapsedLabel, goalProgress} from './codexEvents.mjs';

const seed={text:'',tools:[],state:'running'};
const kinds=turn=>(turn.blocks||[]).map(row=>row.kind);

test('the engine is read only from what the run reported', ()=>{
  assert.equal(engineFromMeta({provider:'codex'}),'codex');
  assert.equal(engineFromMeta({engine:'codex-app-server'}),'codex');
  assert.equal(engineFromMeta({provider:'local'}),'local');
  assert.equal(engineFromMeta({provider:'endpoint:gemini'}),'metered');
  assert.equal(engineFromMeta({provider:'bridge:cliproxy'}),'metered');
  // An absence stays an absence: it is never guessed as Codex because the rail is open.
  assert.equal(engineFromMeta({}),'unknown');
  assert.equal(engineFromMeta(undefined),'unknown');
  assert.match(engineLabel('codex'),/Codex harness/);
});

test('a meta event names the engine on the turn', ()=>{
  const turn=applyCodexEvent(seed,{type:'meta',provider:'codex',model:'gpt-6.2-sol'});
  assert.equal(turn.engine,'codex');
  assert.equal(turn.codexModel,'gpt-6.2-sol');
  // A later meta with no provider must not keep claiming the earlier one.
  assert.equal(applyCodexEvent(turn,{type:'meta'}).engine,'unknown');
});

test('reasoning streams into one collapsed block and closes at the batch end', ()=>{
  let turn=foldCodexEvents(seed,[{type:'reasoning',text:'Look at '},{type:'reasoning',text:'the tests.'}]);
  assert.deepEqual(kinds(turn),['reasoning']);
  assert.equal(turn.blocks[0].text,'Look at the tests.');
  assert.equal(turn.blocks[0].open,false,'a finished batch is not still thinking');
  // Two separate batches of a live stream stay in the same block while they keep arriving.
  const first=applyCodexEvent(seed,{type:'reasoning',text:'Part one. '});
  const second=applyCodexEvent(first,{type:'reasoning',text:'Part two.'});
  assert.equal(second.blocks.length,1);
  assert.equal(second.blocks[0].open,true);
});

test('a plan updates its checklist in place rather than stacking copies', ()=>{
  let turn=applyCodexEvent(seed,{type:'plan',steps:['Read the file','Patch it']});
  turn=applyCodexEvent(turn,{type:'plan',steps:['Read the file','Patch it','Run tests']});
  assert.deepEqual(kinds(turn),['plan']);
  assert.equal(turn.blocks[0].steps.length,3);
});

test('a streamed plan lands line by line and keeps its partial tail out of the list', ()=>{
  let turn=applyCodexEvent(seed,{type:'plan_delta',text:'Read the config\nPatch the conf'});
  assert.deepEqual(turn.blocks[0].steps,['Read the config']);
  turn=applyCodexEvent(turn,{type:'plan_delta',text:'ig\nRun the tests\n'});
  assert.deepEqual(turn.blocks[0].steps,['Read the config','Patch the config','Run the tests']);
  assert.equal(turn.blocks[0].buffer,'');
});

test('live output attaches to the item id that produced it', ()=>{
  let turn=foldCodexEvents(seed,[
    {type:'output',item_id:'item-1',stream:'command',text:'building\n'},
    {type:'output',item_id:'item-2',stream:'patch',text:'--- a\n'},
    {type:'output',item_id:'item-1',stream:'command',text:'done\n'}]);
  assert.deepEqual(kinds(turn),['command','command']);
  const first=turn.blocks.find(row=>row.itemId==='item-1');
  assert.equal(first.text,'building\ndone\n');
  assert.equal(turn.blocks.find(row=>row.itemId==='item-2').stream,'patch');
});

test('appended output is bounded so a runaway command cannot grow the transcript forever', ()=>{
  let turn=applyCodexEvent(seed,{type:'output',item_id:'i',text:'x'.repeat(25000)});
  assert.ok(turn.blocks[0].text.length<=24100);
  turn=applyCodexEvent(turn,{type:'output',item_id:'i',text:'y'.repeat(5000)});
  assert.match(turn.blocks[0].text,/truncated by AIDA/);
  assert.ok(turn.blocks[0].text.length<24050);
});

test('a turn diff replaces itself instead of duplicating', ()=>{
  let turn=applyCodexEvent(seed,{type:'diff',diff:'-old\n+new'});
  turn=applyCodexEvent(turn,{type:'diff',diff:'-old\n+newer'});
  assert.deepEqual(kinds(turn),['diff']);
  assert.match(turn.blocks[0].diff,/\+newer/);
});

test('usage counters merge and keep both spellings the routes use', ()=>{
  let turn=applyCodexEvent(seed,{type:'usage',metrics:{inputTokens:1200,outputTokens:300}});
  assert.equal(tokenCount(turn.usageMetrics.inputTokens),'1.2k');
  // The local loop's `done` carries snake_case, which Turn already reads.
  turn=applyCodexEvent(turn,{type:'usage',metrics:{input_tokens:9,cachedReadTokens:4}});
  assert.equal(turn.usage.input_tokens,9);
  assert.equal(turn.usageMetrics.outputTokens,300,'an earlier counter is not erased');
  assert.equal(usageLine({inputTokens:1200,outputTokens:300}),'1.2k in · 300 out');
  assert.equal(usageLine({}),'','no counters render nothing rather than zeros');
});

test('a goal row reports tokens against the budget it was set with', ()=>{
  const turn=applyCodexEvent(seed,{type:'goal',state:'updated',goal:{objective:'Ship it',status:'active',
    tokensUsed:2500,timeUsedSeconds:83,tokenBudget:10000}});
  const progress=goalProgress(turn.goal);
  assert.equal(progress.used,'2.5k');
  assert.equal(progress.budget,'10k');
  assert.equal(progress.percent,25);
  assert.equal(progress.elapsed,'1m 23s');
  // No budget reported is unbudgeted, never unlimited.
  assert.equal(goalProgress({...turn.goal,tokenBudget:0}).unbudgeted,true);
  assert.equal(applyCodexEvent(turn,{type:'goal',state:'cleared'}).goal,null);
});

test('limits keep the windows the child actually pushed', ()=>{
  let turn=applyCodexEvent(seed,{type:'limits',limits:{rateLimits:{windows:[{kind:'weekly',remaining:70}]}}});
  assert.equal(turn.limits.windows.length,1);
  turn=applyCodexEvent(turn,{type:'limits',limits:{windows:[{kind:'five_hour',remaining:12}]}});
  assert.equal(turn.limits.windows[0].kind,'five_hour');
  // A notification with nothing in it reports no window rather than an empty bar.
  assert.deepEqual(applyCodexEvent(seed,{type:'limits',limits:{}}).limits.windows,[]);
});

test('turn, thread and signal events record identity without touching prose', ()=>{
  let turn=foldCodexEvents(seed,[{type:'turn',turn_id:'t-1',state:'started'},
    {type:'thread',thread_id:'th-9'},{type:'signal',signal:'thread/queue/changed'},
    {type:'delta',text:'ignored here'}]);
  assert.equal(turn.turnId,'t-1');
  assert.equal(turn.codexThreadId,'th-9');
  assert.equal(turn.queueChanged,true);
  assert.equal(turn.text,'','a Codex fold never invents answer text');
  // A repeated signal counts rather than replacing, so a queue churn is visible.
  const again=applyCodexEvent(turn,{type:'signal',signal:'thread/queue/changed'});
  assert.equal(again.signals['thread/queue/changed'],2);
});

test('hook, mcp and terminal rows show their own detail or nothing', ()=>{
  const turn=foldCodexEvents(seed,[{type:'hook',status:'running',tool:'pre-commit'},
    {type:'mcp',detail:'filesystem · started'},{type:'terminal',item_id:'i',text:'exit 0'}]);
  assert.deepEqual(kinds(turn),['hook','mcp','terminal']);
  assert.equal(turn.blocks[0].detail,'pre-commit · running');
  assert.equal(turn.blocks[2].detail,'exit 0');
  // A later status on the same hook updates that row instead of stacking a card saying "done".
  const settled=applyCodexEvent(turn,{type:'hook',status:'done'});
  assert.deepEqual(kinds(settled),['hook','mcp','terminal']);
  assert.equal(settled.blocks[0].detail,'pre-commit · done');
  // A second distinct hook is still its own row.
  const two=foldCodexEvents(seed,[{type:'hook',status:'running',tool:'a'},{type:'hook',status:'done',tool:'b'}]);
  assert.deepEqual(two.blocks.map(row=>row.detail),['a · running','b · done']);
  // Nothing to say renders nothing at all.
  assert.deepEqual(foldCodexEvents(seed,[{type:'mcp',detail:''}]).blocks,[]);
});

test('an unknown event type leaves the turn untouched', ()=>{
  const turn=applyCodexEvent({...seed,blocks:[{id:'x',kind:'plan',steps:['a']}]},{type:'something_new'});
  assert.deepEqual(turn.blocks,seed.blocks===undefined?turn.blocks:[{id:'x',kind:'plan',steps:['a']}]);
  assert.equal(turn.text,'');
});

test('elapsed time reads like a clock, not a raw count', ()=>{
  assert.equal(elapsedLabel(0),'0s');
  assert.equal(elapsedLabel(59),'59s');
  assert.equal(elapsedLabel(60),'1m 00s');
  assert.equal(elapsedLabel(3725),'1h 02m');
  assert.equal(elapsedLabel('nonsense'),'0s');
});


test('the declared AIDA loop names its Gemini responder without pretending it is local or Codex',()=>{
  assert.equal(engineFromMeta({engine:'aida',provider:'gemini'}),'gemini');
  assert.equal(engineLabel('gemini'),'Gemini plan');
  assert.equal(engineFromMeta({engine:'aida',provider:'local'}),'local');
  assert.equal(engineFromMeta({engine:'aida',provider:'endpoint:fixture'}),'metered');
  assert.equal(engineFromMeta({engine:'unrecognized',provider:'gemini'}),'other');
});
