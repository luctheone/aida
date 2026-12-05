import {applyCodexEvent, engineFromMeta} from './codexEvents.mjs';

const TERMINAL=new Set(['completed','failed','stopped','interrupted','unknown']);
const stores=new WeakMap();
const TAIL_ATTEMPTS=4;
/** The count of AIDA's own run notices a turn keeps, matching the durable row's tail. */
const NOTICES_KEPT=6;
const text=value=>typeof value==='string'?value:'';
export const isTerminalRun=state=>TERMINAL.has(state);

/** A run driven by the Codex harness folds its extra event types (reasoning, plan, live command
 *  output, turn diff, goal, rate-limit windows, turn/thread signals) into ordered blocks on the same
 *  turn. A local-model log carries none of those types, so the fold returns it unchanged and every
 *  existing behaviour holds exactly as before. */
const withCodex=(turn,event)=>applyCodexEvent(turn,event);

/** Fold one logged event into the assistant turn it describes. */
function applyRunEvent(turn,event){
  const row={...turn};
  if(event.type==='meta'){
    row.responder=text(event.provider);row.model=text(event.model);
    row.toolsOn=event.agent_tools===true;
    row.memoryOn=event.agent_memory===true;row.protectedOn=event.agent_sensitive===true;
    row.attended=event.attended===true;
    row.reasons=Array.isArray(event.reasons)?event.reasons.map(text):[];
    row.citations=Array.isArray(event.memory?.citations)?event.memory.citations:[];
    row.recall=text(event.memory?.recall);row.contextTokens=Number(event.context_tokens)||0;
    row.protected=event.protected_permission===true;
  }
  else if(event.type==='stage')row.stage=text(event.stage);
  else if(event.type==='delta')row.text+=text(event.text);
  else if(event.type==='notice'){
    // AIDA's own sentences about a run (a rebuilt conversation, an expired approval, a stop you
    // asked for) each stay visible in the order they arrived, and a repeat of the same line reads
    // once. The durable row keeps its last six, so this fold caps at six too and a reopened thread
    // shows exactly what the live one did.
    const line=text(event.notice);
    if(line){
      const seen=[...(row.notices||[]),line].filter((value,index,all)=>all.indexOf(value)===index);
      row.notices=seen.slice(-NOTICES_KEPT);
    }
  }
  else if(event.type==='tool'){
    const tools=[...(row.tools||[])],last=tools.at(-1);
    if(last?.tool===event.tool&&last.status==='running')tools[tools.length-1]=event;else tools.push(event);
    row.tools=tools;
  }
  else if(event.type==='approval'){row.approval=event;row.state='waiting_approval'}
  else if(event.type==='approval_resolved'){
    if(row.approval?.approval_id===event.approval_id)row.approval=null;
    // The run resumes only if this decision was the last thing the log held.
    if(row.state==='waiting_approval')row.state='running';
    row.decisions=[...(row.decisions||[]),{approval_id:event.approval_id,approved:event.approved===true}];
  }
  else if(event.type==='error'){row.error=text(event.error);row.failed=true}
  else if(event.type==='done'){row.usage=event.metrics||row.usage;row.stage=''}
  else if(event.type==='end'){row.state=text(event.state)||row.state;row.stage='';row.ended=true}
  return row;
}

/** Fold one event: the states the run already had, then whatever the Codex harness adds. */
function applyEvent(turn,event){
  return withCodex(applyRunEvent(turn,event),event);
}

function fold(events,seed){
  let turn={text:'',tools:[],citations:[],decisions:[],reasons:[],state:'running',failed:false,...seed};
  for(const event of events||[])turn=applyEvent(turn,event);
  return turn;
}

const threadTurns=(thread={})=>(thread.messages||[]).map((message,index)=>({
  id:`${thread.id||'thread'}-${index}`,role:message.role,text:text(message.text),
  tools:Array.isArray(message.tools)?message.tools:[],state:message.state||'completed',
  // A saved run keeps its engine claim, normalized the same way the live meta is read, so a reopened
  // thread says exactly what the live one said about who answered it.
  engine:engineFromMeta({engine:message.engine, provider:message.responder}),
  // The saved row names the Codex home that answered, so a reopened thread keeps its rail bound to
  // that row instead of asking the user to pick it again.
  codexAccountId:text(message.account_id),
  blocks:Array.isArray(message.blocks)?message.blocks:[],
  error:text(message.error),notices:Array.isArray(message.notices)?message.notices:[],
  reasons:Array.isArray(message.reasons)?message.reasons:[],usage:message.usage||null,
  recall:text(message.recall),contextTokens:message.context_tokens||0,
  responder:text(message.responder),model:text(message.model),
  // The saved row carries the switches its run answered with, so a reopened thread restores
  // Tools, Memory and Protected without replaying a log it no longer has.
  toolsOn:message.tools_on===true,memoryOn:message.memory_on===true,protectedOn:message.sensitive_on===true,
  runId:message.run_id||null,failed:message.state==='failed'}));

/**
 * The client for agent runs, which belong to the application rather than to the request
 * that started them. It holds no open socket: it reads the numbered log in short long-polls,
 * so closing the pane, losing the read or reloading the window only costs a cursor.
 */
export function createAgentRunStore({apiClient,workspaceGeneration,demo=false,deployed=false,tailSeconds=12,
  setTimeoutFn=setTimeout,clearTimeoutFn=clearTimeout,onActivity}={}){
  let snapshot={threads:[],threadsError:'',thread:null,focused:null,run:null,turns:[],cursor:0,
    tailing:false,loading:false,error:'',status:null,pendingApproval:null,decisionPending:false};
  let epoch=0,applied=0,timer=null,attempts=0;
  const listeners=new Set();
  const emit=patch=>{snapshot={...snapshot,...patch};listeners.forEach(listener=>listener())};
  const queue=(token,delay=0)=>{clearTimeoutFn(timer);timer=setTimeoutFn(()=>void pump(token),delay)};
  const idle=()=>{clearTimeoutFn(timer);timer=null;emit({tailing:false})};

  function applyBatch(result){
    const runId=snapshot.focused,events=result.events||[];
    // The next read starts after this batch. A batch with no number of its own still
    // advances by the events folded, so a replay never loops on the same page.
    applied=Number.isFinite(result.cursor)?result.cursor:applied+events.length;
    const index=snapshot.turns.findIndex(turn=>turn.role==='assistant'&&turn.runId===runId);
    let turns=snapshot.turns;
    if(index<0)turns=[...turns,{id:`${runId}-answer`,role:'assistant',runId}];
    const target=index<0?turns.length-1:index;
    turns=turns.map((turn,position)=>position===target
      ?fold(events,{...turn,text:index<0?'':text(turn.text),runId}):turn);
    const answer=turns[target];
    emit({turns,cursor:applied,run:result.run||snapshot.run,
      pendingApproval:answer.approval&&!TERMINAL.has(answer.state)?answer.approval:null});
    onActivity?.(answer);
  }

  async function pump(token){
    if(token!==epoch||!snapshot.focused)return;
    const runId=snapshot.focused;
    emit({tailing:true});
    try{
      const result=await apiClient(`/agent/events?run_id=${encodeURIComponent(runId)}&cursor=${applied}&wait=${tailSeconds}`);
      if(token!==epoch)return;
      attempts=0;
      if(result.unknown){idle();emit({error:'That run is no longer in this AIDA session.'});return}
      if(result.gap){
        // The log trimmed events this window never read, so the transcript is rebuilt from what the
        // run still holds rather than shown as a partial page. The turn is cleared first on purpose:
        // replaying onto the rows already there would double every step and append command output a
        // second time, which reads as work the run never repeated.
        applied=0;
        emit({cursor:0,turns:snapshot.turns.map(turn=>turn.role==='assistant'&&turn.runId===runId
          ?{id:turn.id,role:'assistant',runId}:turn)});
        queue(token);return;
      }
      applyBatch(result);
      emit({run:result.run||snapshot.run,tailing:false});
      if(result.closed||TERMINAL.has(result.state||'')){void refreshThreads();return}
      queue(token);
    }catch(error){
      if(token!==epoch)return;
      attempts+=1;
      if(error.workspace_changed||error.status===409){idle();emit({error:'This window belongs to another AIDA session. The run was stopped there.'});return}
      if(error.status===404){idle();emit({error:'That run is no longer in this AIDA session.'});return}
      if(attempts>=TAIL_ATTEMPTS){idle();emit({error:error.message||'The event log could not be read. The run keeps going.'});return}
      // A dropped read is retried with a wait: the run is unaffected, so spinning helps nothing.
      queue(token,Math.min(4000,400*(2**attempts)));
    }
  }

  /** Read a run from the start of its log. Works for a run started before this window opened. */
  function attach(runId,turns=snapshot.turns){
    if(!runId)return null;
    epoch+=1;attempts=0;applied=0;
    emit({focused:runId,turns,cursor:0,error:'',pendingApproval:null,run:null});
    queue(epoch);
    return runId;
  }

  function detach(){epoch+=1;idle();emit({focused:null,run:null,pendingApproval:null})}

  async function refreshThreads(){
    if(demo||!workspaceGeneration)return null;
    try{
      const result=await apiClient('/agent/threads');
      if(result.workspace_generation!==workspaceGeneration)return null;
      emit({threads:result.threads||[],threadsError:''});
      return result.threads||[];
    }catch(error){emit({threadsError:error.message||'Could not read your agent sessions.'});return null}
  }

  async function refreshStatus(){
    if(demo||!workspaceGeneration)return null;
    try{
      const result=await apiClient('/agent/status');
      emit({status:result.workspace_generation===workspaceGeneration?result:null});
      return result;
    }catch{return null}
  }

  /** A finished thread plus the run still going on it, if this app is holding one. */
  async function resume(thread){
    try{
      const runs=(await apiClient('/agent/runs')).runs||[];
      const liveRun=runs.filter(run=>run.session_id===thread?.id&&!TERMINAL.has(run.state)).at(-1);
      if(!liveRun)return null;
      const turns=[...threadTurns(thread),{id:`${liveRun.run_id}-ask`,role:'user',text:liveRun.prompt||''},
        {id:`${liveRun.run_id}-answer`,role:'assistant',runId:liveRun.runId||liveRun.run_id}];
      return attach(liveRun.run_id,turns);
    }catch{return null}
  }

  async function openThread(threadId){
    if(demo||!threadId)return null;
    try{
      const result=await apiClient(`/agent/threads?thread_id=${encodeURIComponent(threadId)}`);
      const thread=result.thread;
      epoch+=1;idle();
      emit({thread,turns:threadTurns(thread),focused:null,pendingApproval:null,error:''});
      await resume(thread);
      return thread;
    }catch(error){emit({error:error.message||'That session could not be opened.'});return null}
  }

  function newSession(){
    epoch+=1;idle();
    emit({thread:null,turns:[],focused:null,run:null,pendingApproval:null,error:'',cursor:0});
  }

  async function deleteThread(threadId){
    if(demo||!threadId)return false;
    try{
      await apiClient(`/agent/threads?thread_id=${encodeURIComponent(threadId)}`,undefined,'DELETE');
      if(snapshot.thread?.id===threadId)newSession();
      await refreshThreads();
      return true;
    }catch(error){emit({threadsError:error.message||'That session could not be deleted.'});return false}
  }

  async function start(input={}){
    if(demo||!workspaceGeneration){emit({error:deployed?'Agent runs need a responder in this deployment, and none is configured.':'Agent runs are available in the native app.'});return null}
    const prompt=text(input.prompt).trim();
    if(!prompt||snapshot.loading)return null;
    const threadId=input.thread_id||snapshot.thread?.id||null;
    // The selected plan login must reach the server. Dropping it here silently asks the server
    // for the first configured account, even though the composer shows a different one.
    const codex=input.codex&&typeof input.codex==='object'&&!Array.isArray(input.codex)?{
      ...(text(input.codex.account_id)?{account_id:text(input.codex.account_id)}:{}),
      ...(text(input.codex.model)?{model:text(input.codex.model)}:{})}:null;
    const payload={prompt,workspace_generation:workspaceGeneration,use_tools:input.use_tools===true,
      ...(threadId?{thread_id:threadId}:{}),...(input.model?{model:input.model}:{}),
      ...(input.request_id?{request_id:input.request_id}:{}),...(input.use_memory?{use_memory:true}:{}),
      ...(input.include_sensitive?{include_sensitive:true}:{}),
      ...(input.working_directory?{working_directory:input.working_directory}:{}),
      ...(Object.keys(input.native_targets||{}).length?{native_targets:input.native_targets}:{}),
      ...(input.max_output_tokens?{max_output_tokens:input.max_output_tokens}:{}),
      ...(codex?{codex}:{})};
    emit({loading:true,error:''});
    try{
      const ack=await apiClient('/agent/run',payload);
      const turns=[...snapshot.turns,{id:`${ack.run_id}-ask`,role:'user',text:prompt},
        {id:`${ack.run_id}-answer`,role:'assistant',runId:ack.run_id,state:ack.state}];
      emit({loading:false,thread:{...(snapshot.thread||{}),id:ack.thread_id},run:ack});
      await refreshThreads();
      attach(ack.run_id,turns);
      return ack;
    }catch(error){
      emit({loading:false,error:error.workspace_changed
        ?'This window belongs to another AIDA session.'
        :(error.message||'The agent run could not start.')});
      return null;
    }
  }

  /**
   * Answer a parked request. A Codex card names the exact decisions it accepts, so `decision` and
   * `answers` ride along only when this card actually carried them — a plain approve/deny from the
   * local-model path sends exactly the body it always sent.
   */
  async function decide(approved,{decision='',answers=null}={}){
    const approval=snapshot.pendingApproval;
    if(!approval||snapshot.decisionPending)return false;
    emit({decisionPending:true,error:''});
    try{
      await apiClient('/agent/approval',{run_id:approval.run_id||snapshot.focused,
        approval_id:approval.approval_id,approved,workspace_generation:workspaceGeneration,
        ...(decision?{decision}:{}),...(answers&&Object.keys(answers).length?{answers}:{})});
      emit({pendingApproval:null});
      return true;
    }catch(error){emit({error:error.message||'Your choice could not be sent.'});return false}
    finally{emit({decisionPending:false})}
  }

  async function stop(runId){
    const target=runId||snapshot.focused;
    if(!target)return false;
    try{await apiClient('/agent/stop',{run_id:target,workspace_generation:workspaceGeneration});return true}
    catch(error){emit({error:error.message||'That run could not be stopped.'});return false}
  }

  async function stopAll(){
    try{
      const result=await apiClient('/agent/stop-all',{workspace_generation:workspaceGeneration});
      emit({stopped:result.stopped||0});
      await refreshThreads();
      return result.stopped||0;
    }catch(error){emit({error:error.message||'The running agent work could not be stopped.'});return 0}
  }

  async function runs(){
    if(demo||!workspaceGeneration)return [];
    try{const result=await apiClient('/agent/runs');return result.runs||[]}catch{return []}
  }

  return {getSnapshot:()=>snapshot,
    subscribe:listener=>{listeners.add(listener);return()=>listeners.delete(listener)},
    refreshThreads,refreshStatus,openThread,newSession,deleteThread,start,attach,detach,decide,stop,stopAll,runs,
    close:()=>{epoch+=1;clearTimeoutFn(timer);listeners.clear()}};
}

/** Runs belong to one AIDA workspace, so a store is never carried across a reload or a new vault. */
export function agentRunStore(options){
  const scopes=stores.get(options.apiClient)||new Map();
  stores.set(options.apiClient,scopes);
  const key=`${options.demo?'demo':'private'}:${options.workspaceGeneration||''}`;
  if(!scopes.has(key))scopes.set(key,createAgentRunStore(options));
  return scopes.get(key);
}
