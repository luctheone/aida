import test from 'node:test';
import assert from 'node:assert/strict';
import {createAgentRunStore, agentRunStore, isTerminalRun} from './agentRuns.mjs';

const settle=async()=>{for(let index=0;index<12;index+=1)await Promise.resolve()};

/** Timers the test advances by hand: a retry must be a scheduled wait, never a spin. */
function clocks(){
  const queued=new Map();
  let next=0;
  return {
    setTimeoutFn:fn=>{const id=++next;queued.set(id,fn);return id},
    clearTimeoutFn:id=>{queued.delete(id)},
    pending:()=>queued.size,
    delays:()=>[...queued.keys()],
    async fire(count=1){
      for(let index=0;index<count;index+=1){
        const [id,fn]=queued.entries().next().value||[];
        if(!id)return false;
        queued.delete(id);fn();await settle();
      }
      return true;
    },
  };
}

function answer(events,overrides={}){
  return {events,cursor:events.length,closed:false,state:'running',
    run:{run_id:'run-aaaa',state:'running',answer:''},...overrides};
}

function harness({pages=[],run='run-aaaa',thread='thread-1',runs=[],threads=[{id:thread,title:'Deploy note',messages:2,runs:[run]}],eventFailures=0}={}){
  const calls=[];
  let index=0,started=0;
  let missed=eventFailures;
  const apiClient=async(path,payload,method)=>{
    calls.push({path,payload,method:method||(payload===undefined?'GET':'POST')});
    if(path.startsWith('/agent/runs'))return {runs,workspace_generation:'ws-1'};
    if(path==='/agent/run'){
      started+=1;
      return {run_id:started===1?run:'run-bbbb',thread_id:thread,session_id:thread,state:'queued',
        memory:{citations:[],recall:'vector'},workspace_generation:'ws-1'};
    }
    if(path==='/agent/stop-all')return {stopped:runs.length};
    if(path.startsWith('/agent/events')){
      if(missed>0){missed-=1;throw new Error('connection reset')}
      return pages[Math.min(index+=1,pages.length)-1];
    }
    if(path.startsWith('/agent/threads?thread_id='))return {thread:{id:thread,title:'Deploy note',workspace_generation:'ws-1',
      messages:[{role:'user',text:'Earlier question',state:'completed'},{role:'assistant',text:'Earlier answer',state:'completed',tools:[],
        tools_on:true,memory_on:true,sensitive_on:true,engine:'codex',account_id:'plan-a'}],runs},workspace_generation:'ws-1'};
    if(path.startsWith('/agent/threads')){
      if(method==='DELETE')return {forgotten:true,workspace_generation:'ws-1'};
      return {threads,workspace_generation:'ws-1'};
    }
    if(path.startsWith('/agent/events'))return pages[Math.min(index+=1,pages.length)-1];
    if(path.startsWith('/agent/status'))return {active:runs.length,attended:true,shared:{browser:'tab-1'},workspace_generation:'ws-1'};
    if(path.startsWith('/agent/approval'))return {decided:true,run:{run_id:run,state:'running'},workspace_generation:'ws-1'};
    if(path.startsWith('/agent/stop'))return {stopped:true,run:{run_id:run,state:'stopped'},workspace_generation:'ws-1'};
    throw new Error(`unrouted ${path}`);
  };
  const clock=clocks();
  const store=createAgentRunStore({apiClient,workspaceGeneration:'ws-1',tailSeconds:5,...clock});
  return {calls,clock,store,apiClient};
}

test('demo and a missing workspace never reach the backend', async ()=>{
  const {calls,store}=harness();
  const demo=createAgentRunStore({apiClient:async()=>{throw new Error('must not be called')},workspaceGeneration:'ws-1',demo:true});
  assert.equal(await demo.start({prompt:'Do a thing'}),null);
  assert.match(demo.getSnapshot().error,/native app/);
  assert.equal(await demo.refreshThreads(),null);
  const noScope=createAgentRunStore({apiClient:async()=>{throw new Error('must not be called')},workspaceGeneration:''});
  assert.equal(await noScope.start({prompt:'Do a thing'}),null);
  assert.equal(await noScope.refreshStatus(),null);
  assert.equal(store.getSnapshot().threads.length,0);
  assert.ok(calls.every(call=>call.payload?.workspace_generation==='ws-1'||call.payload===undefined));
});

test('a started run appends its question and keeps its answer in its own turn', async ()=>{
  const {calls,store}=harness();
  await store.start({prompt:'Summarise the deploy notes.',use_tools:true,working_directory:'/tmp/project'});
  assert.equal(store.getSnapshot().focused,'run-aaaa');
  assert.deepEqual(store.getSnapshot().turns.map(row=>row.role),['user','assistant']);
  assert.ok(calls.some(call=>call.path==='/agent/run'&&call.payload.use_tools===true&&call.payload.working_directory==='/tmp/project'));
  await store.start({prompt:'And the follow-up?'});
  const turns=store.getSnapshot().turns;
  // Two runs in one session must not merge into one answer block.
  assert.deepEqual(turns.map(row=>row.role),['user','assistant','user','assistant']);
  assert.notEqual(turns[1].runId,turns[3].runId);
});

test('deltas, tool rows and the end state fold into the live answer', async ()=>{
  const {clock,store}=harness({pages:[
    answer([{type:'meta',provider:'endpoint:gemini',model:'gemini-flash',agent_tools:true,
      agent_memory:true,agent_sensitive:true,attended:true,
      reasons:[],memory:{citations:[{label:'Note 1',record_id:'n-1'}],recall:'vector'},context_tokens:1800}]),
    answer([{type:'stage',stage:'writing'},{type:'delta',text:'Deploy '},{type:'delta',text:'Thursday.'}]),
    answer([{type:'tool',tool:'file_read',title:'Read notes.txt',status:'running'},
      {type:'tool',tool:'file_read',title:'Read notes.txt',status:'done',summary:'1 file'}]),
    answer([{type:'delta',text:' On Friday.'},{type:'done',metrics:{input_tokens:10,output_tokens:4}},
      {type:'end',state:'completed'}],{closed:true,state:'completed',run:{run_id:'run-aaaa',state:'completed',answer:'Deploy Thursday. On Friday.'}}),
  ]});
  await store.start({prompt:'When is the deploy?'});
  for(let index=0;index<4;index+=1)await clock.fire();
  const turn=store.getSnapshot().turns.at(-1);
  assert.equal(turn.text,'Deploy Thursday. On Friday.');
  assert.deepEqual(turn.tools.map(row=>row.status),['done']);
  assert.equal(turn.tools[0].tool,'file_read');
  assert.equal(turn.state,'completed');
  assert.equal(turn.responder,'endpoint:gemini');
  assert.equal(turn.recall,'vector');
  // The fold keeps each switch's own record so a reopened thread restores it.
  assert.equal(turn.memoryOn,true);
  assert.equal(turn.protectedOn,true);
  assert.deepEqual(turn.citations.map(row=>row.label),['Note 1']);
  assert.equal(turn.usage.input_tokens,10);
  assert.equal(store.getSnapshot().tailing,false);
  assert.equal(clock.pending(),0,'a closed log must not keep polling');
});

test('an applied edit keeps its diff on the merged step row', async ()=>{
  const {clock,store}=harness({pages:[
    answer([{type:'tool',tool:'code_edit_propose',title:'Apply code edit',status:'running'},
      {type:'tool',tool:'code_edit_propose',title:'Apply code edit',status:'done',
        diff:'--- notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-keep\n+changed',path:'notes.txt'}]),
    answer([{type:'end',state:'completed'}],{closed:true,state:'completed'}),
  ]});
  await store.start({prompt:'Rename the flag.',use_tools:true});
  await clock.fire();
  const turn=store.getSnapshot().turns.at(-1);
  // One row, not a running row plus a done row: the diff has to survive the merge the list relies on.
  assert.deepEqual(turn.tools.map(row=>row.status),['done']);
  assert.match(turn.tools[0].diff,/\+changed/);
  assert.equal(turn.tools[0].path,'notes.txt');
});

test('a finished command keeps its summary and output on the merged step row', async ()=>{
  const {clock,store}=harness({pages:[
    answer([{type:'tool',tool:'command_run',title:'Run command',status:'running'},
      {type:'tool',tool:'command_run',title:'Run command',status:'done',summary:'exit 0',
        output:"$ python3 notebook.py\nparsed 12 records"}]),
    answer([{type:'end',state:'completed'}],{closed:true,state:'completed'}),
  ]});
  await store.start({prompt:'Parse the notebook.',use_tools:true});
  await clock.fire();
  const turn=store.getSnapshot().turns.at(-1);
  assert.deepEqual(turn.tools.map(row=>row.status),['done']);
  assert.equal(turn.tools[0].summary,'exit 0');
  assert.match(turn.tools[0].output,/parsed 12 records/);
});

test('an approval parks the run until one decision answers it', async ()=>{
  const {calls,clock,store}=harness({pages:[
    answer([{type:'approval',run_id:'run-aaaa',approval_id:'ap-1',tool:'command_run',title:'Run npm test',
      detail:'In /tmp/project',diff:''}],{state:'waiting_approval'}),
    answer([{type:'approval_resolved',approval_id:'ap-1',approved:true},{type:'delta',text:'Green.'}]),
    answer([{type:'end',state:'completed'}],{closed:true,state:'completed'}),
  ]});
  await store.start({prompt:'Run the tests.',use_tools:true});
  await clock.fire();
  assert.equal(store.getSnapshot().pendingApproval.approval_id,'ap-1');
  assert.equal(await store.decide(true),true);
  assert.ok(calls.some(call=>call.path==='/agent/approval'&&call.payload.approved===true&&call.payload.approval_id==='ap-1'
    &&call.payload.run_id==='run-aaaa'&&call.payload.workspace_generation==='ws-1'));
  await clock.fire();
  assert.equal(store.getSnapshot().pendingApproval,null);
  assert.equal(store.getSnapshot().turns.at(-1).text,'Green.');
});

test('a trimmed log re-reads from the start instead of showing half a page', async ()=>{
  const {calls,clock,store}=harness({pages:[
    answer([{type:'delta',text:'Tail only.'}],{gap:true,cursor:12,events:[]}),
    answer([{type:'meta',agent_tools:true},{type:'delta',text:'Full replay.'}],{cursor:20}),
    answer([{type:'end',state:'completed'}],{closed:true,state:'completed'}),
  ]});
  await store.start({prompt:'Read the log back.'});
  await clock.fire();
  await clock.fire();
  await clock.fire();
  assert.equal(store.getSnapshot().turns.at(-1).text,'Full replay.');
  // A meta without the memory keys restores every switch off, not undefined.
  assert.equal(store.getSnapshot().turns.at(-1).memoryOn,false);
  assert.equal(store.getSnapshot().turns.at(-1).protectedOn,false);
  assert.equal(calls.filter(call=>call.path.startsWith('/agent/events')).at(-1).path,'/agent/events?run_id=run-aaaa&cursor=20&wait=5');
});

test('a run keeps each notice it reported, capped like the saved row', async ()=>{
  const lines=Array.from({length:8},(_,index)=>({type:'notice',notice:`Notice ${index}.`}));
  const {clock,store}=harness({pages:[answer([...lines,{type:'notice',notice:'Notice 7.'}]),
    answer([{type:'end',state:'completed'}],{closed:true,state:'completed'})]});
  await store.start({prompt:'Report everything.'});
  await clock.fire();
  const turn=store.getSnapshot().turns.at(-1);
  // A live run used to hold one sentence and lose the rest. Six is what the durable row keeps, so a
  // reopened thread now shows the same tail the live one did, and a repeat of the last line reads once.
  assert.deepEqual(turn.notices,['Notice 2.','Notice 3.','Notice 4.','Notice 5.','Notice 6.','Notice 7.']);
  assert.equal(turn.notice,undefined,'one owner, so a notice never renders twice');
});

test('a replay after a trim rebuilds the turn instead of doubling it', async ()=>{
  const logged=[{type:'tool',tool:'command_run',title:'Run tests',status:'running'},
    {type:'output',item_id:'i-7',stream:'stdout',text:'2 passed\n'},
    {type:'reasoning',text:'Check the fixture.'},
    {type:'notice',notice:'Rebuilt from the vault.'}];
  const {clock,store}=harness({pages:[
    answer(logged,{cursor:4}),
    answer([],{gap:true,cursor:9,events:[]}),
    answer(logged,{closed:true,state:'completed',cursor:13}),
  ]});
  await store.start({prompt:'Rerun the tests.',use_tools:true});
  for(let index=0;index<3;index+=1)await clock.fire();
  const turn=store.getSnapshot().turns.at(-1);
  assert.deepEqual(turn.tools.map(row=>row.status),['running'],'a replay adds no second step row');
  const commands=(turn.blocks||[]).filter(row=>row.kind==='command');
  assert.equal(commands.length,1);
  assert.equal(commands[0].text,'2 passed\n','the same stdout is not appended twice');
  assert.equal((turn.blocks||[]).filter(row=>row.kind==='reasoning').length,1);
  assert.deepEqual(turn.notices,['Rebuilt from the vault.']);
});

test('a dropped read waits between attempts and never spins', async ()=>{
  const {clock,store}=harness({eventFailures:1,pages:[answer([{type:'delta',text:'Survived.'}])]});
  await store.start({prompt:'Will the read survive?'});
  assert.equal(clock.pending(),1);
  await clock.fire();
  assert.equal(clock.pending(),1,'the retry is scheduled, not immediate');
  assert.equal(clock.delays().length,1);
  await clock.fire();
  assert.equal(store.getSnapshot().turns.at(-1).text,'Survived.');
});

test('four failed reads report the loss but keep the run', async ()=>{
  const clock=clocks();
  let hits=0;
  const store=createAgentRunStore({workspaceGeneration:'ws-1',tailSeconds:5,...clock,
    apiClient:async path=>{
      if(path==='/agent/run')return {run_id:'run-bbbb',thread_id:'thread-9',workspace_generation:'ws-1'};
      if(path.startsWith('/agent/events')){hits+=1;throw new Error('connection reset')}
      return {threads:[],workspace_generation:'ws-1'};
    }});
  await store.start({prompt:'Keep going.'});
  for(let index=0;index<10;index+=1)await clock.fire();
  assert.ok(hits<=5,`retries stopped: ${hits}`);
  assert.match(store.getSnapshot().error,/connection reset/);
  assert.equal(store.getSnapshot().focused,'run-bbbb');
});

test('a re-attached window resumes the run the app is still holding', async ()=>{
  const {calls,clock,store}=harness({runs:[{run_id:'run-cccc',session_id:'thread-1',state:'running',prompt:'Earlier question'}],
    pages:[answer([{type:'meta',agent_tools:true},{type:'delta',text:'Resumed.'}]),answer([{type:'end',state:'completed'}],{closed:true,state:'completed'})]});
  await store.openThread('thread-1');
  assert.equal(store.getSnapshot().focused,'run-cccc');
  assert.deepEqual(store.getSnapshot().turns.map(row=>row.role),['user','assistant','user','assistant']);
  await clock.fire();
  assert.equal(store.getSnapshot().turns.at(-1).text,'Resumed.');
  assert.ok(calls.some(call=>call.path.startsWith('/agent/runs')));
});

test('a finished thread opens as a transcript with no tail', async ()=>{
  const {clock,store}=harness();
  await store.openThread('thread-1');
  assert.deepEqual(store.getSnapshot().turns.map(row=>row.text),['Earlier question','Earlier answer']);
  // The saved assistant row is the reopened thread's record of its own switches.
  const answer=store.getSnapshot().turns.at(-1);
  assert.equal(answer.toolsOn,true);
  assert.equal(answer.memoryOn,true);
  assert.equal(answer.protectedOn,true);
  // A saved Codex turn keeps who answered and which home it belonged to, or the rail would vanish on
  // reopen while its child is still alive and the meter would lose the row it reads.
  assert.equal(answer.engine,'codex');
  assert.equal(answer.codexAccountId,'plan-a');
  assert.equal(store.getSnapshot().focused,null);
  assert.equal(clock.pending(),0);
});

test('stop, stop-all and delete each carry their own argument', async ()=>{
  const {calls,store}=harness({runs:[{run_id:'run-aaaa',session_id:'thread-1',state:'running'}]});
  await store.start({prompt:'Start.'});
  assert.equal(await store.stop(),true);
  assert.equal(await store.stopAll(),1);
  assert.equal(await store.deleteThread('thread-1'),true);
  const stop=calls.find(call=>call.path==='/agent/stop');
  assert.deepEqual(stop.payload,{run_id:'run-aaaa',workspace_generation:'ws-1'});
  assert.deepEqual(calls.find(call=>call.path==='/agent/stop-all').payload,{workspace_generation:'ws-1'});
  const removed=calls.find(call=>call.path.startsWith('/agent/threads?thread_id=')&&call.method==='DELETE');
  assert.ok(removed,'a session is deleted by id');
});

test('detaching stops the reading without stopping the run', async ()=>{
  const {calls,store}=harness({pages:[answer([{type:'delta',text:'Still working.'}])]});
  await store.start({prompt:'Work in the background.'});
  store.detach();
  assert.equal(store.getSnapshot().focused,null);
  assert.equal(store.getSnapshot().tailing,false);
  assert.ok(!calls.some(call=>call.path==='/agent/stop'),'closing the pane is not a stop');
});

test('status and threads refresh against the current workspace', async ()=>{
  const {calls,store}=harness();
  const status=await store.refreshStatus();
  assert.equal(status.attended,true);
  assert.deepEqual(status.shared,{browser:'tab-1'});
  assert.deepEqual(await store.refreshThreads(),[{id:'thread-1',title:'Deploy note',messages:2,runs:['run-aaaa']}]);
  assert.ok(calls.every(call=>!call.payload||call.payload.workspace_generation===undefined||call.payload.workspace_generation==='ws-1'));
});

test('one store per api client and workspace generation', ()=>{
  const apiClient=async()=>({threads:[],workspace_generation:'ws-1'});
  const first=agentRunStore({apiClient,workspaceGeneration:'ws-1'});
  assert.equal(agentRunStore({apiClient,workspaceGeneration:'ws-1'}),first);
  assert.notEqual(agentRunStore({apiClient,workspaceGeneration:'ws-2'}),first);
  assert.notEqual(agentRunStore({apiClient,workspaceGeneration:'ws-1',demo:true}),first);
});

test('the terminal states are exactly the ones the backend can end on', ()=>{
  for(const state of ['completed','failed','stopped','interrupted'])assert.equal(isTerminalRun(state),true,state);
  for(const state of ['queued','running','waiting_approval'])assert.equal(isTerminalRun(state),false,state);
});


test('a selected Codex account and model reach the run request without unrelated options',async()=>{
  const {calls,store}=harness();
  await store.start({prompt:'Use the selected account.',codex:{account_id:'plan-b',model:'fixture-model',unrelated:'discard'}});
  const request=calls.find(row=>row.path==='/agent/run').payload;
  assert.deepEqual(request.codex,{account_id:'plan-b',model:'fixture-model'});
  await store.start({prompt:'An ordinary request.'});
  const ordinary=calls.filter(row=>row.path==='/agent/run').at(-1).payload;
  assert.equal(Object.hasOwn(ordinary,'codex'),false);
});
