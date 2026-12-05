import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {responderName} from './responderChip.mjs';

// Exercise the actual component closures with deferred local-only doubles.
// This tests cancellation races, without browser automation or a real microphone.
const source=readFileSync(new URL('./ChatDock.jsx',import.meta.url),'utf8');
const logic=source.slice(source.indexOf('  const current='),source.indexOf('  const activateVoice='));
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject}};
const tick=async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve()};

function fixture({modelsEnabled=true,deployed=false,provider,api=async()=>({}),Recorder=class{},speak=async()=>{},expressive=async()=>{},engine='system',spoken=false,stopSpeech=()=>{},initialMessages=[],selectedModel='',modelLoading=false,boardId=null,tools=false,responder='local'}={}){
  const state={text:'First prompt',messages:initialMessages.map(row=>({...row})),working:false,recording:false,transcribing:false,requestingMic:false,errors:[],activity:[],mutations:[]};
  const refs={generation:{current:0},run:{current:null},alive:{current:true},voiceGeneration:{current:0},voiceRun:{current:null},activity:{current:value=>state.activity.push(value)},spokenPreference:{current:spoken},enginePreference:{current:engine},input:{current:{focus(){}}},end:{current:null}};
  const hooks=[];
  const setters=Object.fromEntries(['Working','Recording','Transcribing','RequestingMic','Level','Open','SpeechPhase','SpeechStatus','SpeechTruncated','ProviderNote'].map(name=>[`set${name}`,value=>{state[name[0].toLowerCase()+name.slice(1)]=value;state.mutations.push(name)}]));
  const env={...refs,...setters,boardId,modelsEnabled,modelPower:{state:{enabled:modelsEnabled,responder:{preferred:responder}}},tools,responder,responderName,hostedResponder:responder!=='local',canAnswer:modelsEnabled||responder!=='local',setTab:value=>{state.tab=value},apiClient:api,LocalVoiceRecorder:Recorder,chatProvider:provider,streamLocalChat:provider,speakLocal:speak,speakExpressive:expressive,stopSpeaking:stopSpeech,demo:false,deployed,memory:false,workspaceGeneration:'fixture-scope',selectedModel,modelLoading,useEffect:fn=>hooks.push(fn)};
  const callbacks=new Function('env','state',`
    const {deployed,modelsEnabled,canAnswer,hostedResponder,responderName,modelPower,setTab,generation,run,alive,voiceGeneration,voiceRun,activity,spokenPreference,enginePreference,input,end,apiClient,LocalVoiceRecorder,chatProvider,streamLocalChat,speakLocal,speakExpressive,stopSpeaking,demo,workspaceGeneration,selectedModel,modelLoading,useEffect,setWorking,setRecording,setTranscribing,setRequestingMic,setLevel,setOpen,setSpeechPhase,setSpeechStatus,setSpeechTruncated,setProviderNote}=env;
    let text=state.text,messages=state.messages,open=false,working=false,contextId=env.boardId,memory=false,boardSensitive=false;
    let visibleMessages=messages.filter(row=>(row.boardId||null)===contextId);
    const permissions=null,workbench=null,selectedFolder='';
    const setMemory=value=>{memory=value},setBoardSensitive=value=>{boardSensitive=value};
    const setText=value=>{text=typeof value==='function'?value(text):value;state.text=text;state.mutations.push('Text')};
    const setMessages=value=>{messages=typeof value==='function'?value(messages):value;state.messages=messages;visibleMessages=messages.filter(row=>(row.boardId||null)===contextId);state.mutations.push('Messages')};
    const setError=value=>{state.errors.push(value);state.mutations.push('Error')};
    ${logic}
    return {send,stop,voice,finishDictation,cancelDictation,previewVoice,input:setText,seed:setMessages,share:()=>{setMemory(true);setBoardSensitive(true)},changeBoard:id=>{contextId=id;visibleMessages=messages.filter(row=>(row.boardId||null)===contextId);env.changeView()}};
  `)(env,state);
  const unmount=hooks[0]();
  env.changeView=()=>hooks[1]();
  // Represent an already-mounted conversation. Mount/scope initialization now
  // clears private text; these records are prior exchanges within this scope.
  callbacks.input('First prompt');callbacks.seed(initialMessages.map(row=>({...row})));
  return {...callbacks,state,refs,unmount};
}

test('Stop → new Send survives late chunks and finalization of the prior reply',async()=>{
  const calls=[],apiCalls=[];
  const provider=async(payload,options)=>{const done=deferred();calls.push({payload,...options,done});await done.promise};
  const app=fixture({provider,api:async(path,payload)=>{apiCalls.push([path,payload]);return {}}});
  const first=app.send();
  calls[0].onEvent({type:'meta',request_id:'old-job'});calls[0].onEvent({type:'delta',text:'Old'});
  app.stop();app.input('Second prompt');const second=app.send();
  calls[1].onEvent({type:'meta',request_id:'new-job'});
  calls[0].onEvent({type:'delta',text:'LATE'});calls[0].done.resolve();await first;
  assert.equal(app.state.working,true);
  assert.equal(app.refs.run.current.requestId,'new-job');
  assert(!app.state.messages.some(row=>row.text.includes('LATE')));
  calls[1].onEvent({type:'delta',text:'Current answer'});calls[1].done.resolve();await second;
  assert.equal(app.state.working,false);
  assert.equal(app.state.messages.at(-1).text,'Current answer');
  assert(apiCalls.some(([path,payload])=>path==='/inference/cancel'&&payload.request_id==='old-job'));
});

test('sending after many exchanges preserves visible failed and old rows while bounding model context',async()=>{
  const initialMessages=Array.from({length:18},(_,index)=>({id:`row-${index}`,role:index%2?'assistant':'user',text:index===11?'':`Message ${index}`,...([3,15].includes(index)?{failed:true}:{})}));
  let payload;
  const app=fixture({initialMessages,provider:async(request,{onEvent})=>{payload=request;onEvent({type:'delta',text:'Fresh reply'})}});
  app.input('Newest prompt');await app.send();
  assert.equal(app.state.messages.length,20);
  assert.deepEqual(app.state.messages.slice(0,18),initialMessages);
  assert.equal(app.state.messages.find(row=>row.id==='row-3').failed,true);
  assert.equal(app.state.messages.find(row=>row.id==='row-15').failed,true);
  assert.deepEqual(app.state.messages.slice(-2).map(row=>row.text),['Newest prompt','Fresh reply']);
  assert.equal(payload.messages.length,11);
  const expectedPrior=[6,7,8,9,10,12,13,14,16,17].map(index=>({role:index%2?'assistant':'user',content:`Message ${index}`}));
  assert.deepEqual(payload.messages,[...expectedPrior,{role:'user',content:'Newest prompt'}]);
});

test('unmount invalidates the reply and suppresses late state publication',async()=>{
  const done=deferred();let events;
  const app=fixture({provider:async(_payload,options)=>{events=options.onEvent;await done.promise}});
  const pending=app.send();events({type:'meta',request_id:'old-job'});
  app.unmount();const mutations=app.state.mutations.length;
  events({type:'delta',text:'Private late text'});done.resolve();await pending;
  assert.equal(app.state.mutations.length,mutations);
  assert.equal(app.refs.run.current,null);
});

test('a microphone availability response arriving after unmount cannot start capture',async()=>{
  const status=deferred();let starts=0;
  const app=fixture({api:async path=>path==='/voice/status'?status.promise:{},Recorder:class{start(){starts++}}});
  const pending=app.voice();app.unmount();status.resolve({available:true});await pending;
  assert.equal(starts,0);
  assert.equal(app.refs.voiceRun.current,null);
});

test('late microphone permission is cancelled instead of starting dictation after unmount',async()=>{
  const permission=deferred(),instances=[],apiCalls=[];
  class Recorder{constructor(options){this.options=options;instances.push(this)}start(){this.requestId='mic-old';return permission.promise}cancel(){this.cancelled=(this.cancelled||0)+1}}
  const app=fixture({Recorder,api:async(path,payload)=>{apiCalls.push([path,payload]);return {available:true}}});
  const pending=app.voice();await tick();assert.equal(instances.length,1);
  app.unmount();permission.resolve('mic-old');await pending;
  assert(instances[0].cancelled>=1);
  assert(!apiCalls.some(([path])=>path==='/voice/transcribe'));
  assert(!app.state.activity.includes('Listening'));
});

test('the recorder limit automatically transcribes once and keeps explicit Send separate',async()=>{
  const transcription=deferred(),instances=[],apiCalls=[];let modelCalls=0;
  class Recorder{constructor(options){this.options=options;instances.push(this)}async start(){this.requestId='limit-job';return this.requestId}async stop(){this.stops=(this.stops||0)+1;return {request_id:this.requestId,audio_base64:'fixture'}}cancel(){}}
  const app=fixture({Recorder,provider:async()=>{modelCalls++},api:async(path,payload)=>{apiCalls.push([path,payload]);return path==='/voice/status'?{available:true}:path==='/voice/transcribe'?transcription.promise:{}}});
  app.input('');await app.voice();assert.equal(app.state.recording,true);
  instances[0].options.onLimit();instances[0].options.onLimit();await tick();
  assert.equal(app.state.transcribing,true);assert.equal(instances[0].stops,1);
  transcription.resolve({text:'A dictated thought'});await tick();
  assert.equal(app.state.text,'A dictated thought');assert.equal(app.state.recording,false);assert.equal(app.state.transcribing,false);
  assert.equal(apiCalls.filter(([path])=>path==='/voice/transcribe').length,1);
  assert.equal(modelCalls,0);
});

test('cancelled transcription cannot append text or clear a newer microphone session',async()=>{
  const transcription=deferred(),instances=[],apiCalls=[];
  class Recorder{constructor(options){this.options=options;instances.push(this)}async start(){this.requestId=`voice-${instances.length}`;return this.requestId}async stop(){return {request_id:this.requestId,audio_base64:'fixture'}}cancel(){}}
  const app=fixture({Recorder,api:async(path,payload)=>{apiCalls.push([path,payload]);return path==='/voice/status'?{available:true}:path==='/voice/transcribe'?transcription.promise:{}}});
  app.input('');await app.voice();const finishing=app.voice();await tick();
  app.cancelDictation();await app.voice();
  transcription.resolve({text:'Late old transcript'});await finishing;
  assert.equal(app.state.text,'');assert.equal(app.state.recording,true);
  assert.equal(app.refs.voiceRun.current.requestId,'voice-2');
  assert(apiCalls.some(([path,payload])=>path==='/voice/cancel'&&payload.request_id==='voice-1'));
  app.cancelDictation();
});

test('spoken replies report Speaking and speech failure preserves the completed text',async()=>{
  const speech=deferred();
  const app=fixture({spoken:true,provider:async(_payload,{onEvent})=>{onEvent({type:'delta',text:'A completed answer'})},speak:()=>speech.promise});
  const pending=app.send();await tick();assert.equal(app.state.activity.at(-1),'Speaking');
  speech.reject(Error('No local voice'));await pending;
  assert.equal(app.state.messages.at(-1).text,'A completed answer');
  assert.equal(app.state.messages.at(-1).failed,undefined);
  assert.equal(app.state.errors.at(-1),'No local voice');assert.equal(app.state.working,false);
});


test('Stop before stream metadata cancels the caller ID and selected model remains explicit',async()=>{
  const pending=deferred(),calls=[],apiCalls=[];
  const app=fixture({selectedModel:'installed/local:4b',provider:async(payload,options)=>{calls.push({payload,...options});await pending.promise},api:async(path,payload)=>{apiCalls.push([path,payload]);return {cancelled:true}}});
  const send=app.send();
  const id=calls[0].payload.request_id;
  assert.match(id,/^[0-9a-f-]{36}$/);
  assert.equal(calls[0].payload.model,'installed/local:4b');
  app.stop();
  assert(calls[0].signal.aborted);
  assert(apiCalls.some(([path,payload])=>path==='/inference/cancel'&&payload.request_id===id));
  pending.resolve();await send;
  assert.equal(app.state.working,false);
});

test('chat does not compete with an explicitly loading model',async()=>{
  let calls=0;
  const app=fixture({modelLoading:true,provider:async()=>{calls++}});
  await app.send();
  assert.equal(calls,0);
  assert.equal(app.state.messages.length,0);
});

test('the chosen fast voice reaches speech without changing the completed answer',async()=>{
  let speech;
  const app=fixture({engine:'supertonic3',spoken:true,provider:async(_payload,{onEvent})=>onEvent({type:'delta',text:'A completed reply.'}),expressive:async(text,options)=>{speech={text,options}}});
  await app.send();
  assert.equal(speech.options.engine,'supertonic3');assert.equal(speech.options.workspaceGeneration,'fixture-scope');
  assert.equal(speech.text,'A completed reply.');assert.equal(app.state.messages.at(-1).text,'A completed reply.');
  assert.equal(app.state.working,false);
});

test('standby blocks chat, dictation and voice preview before any model call',async()=>{
  let calls=0;
  const app=fixture({modelsEnabled:false,provider:async()=>{calls++},api:async()=>{calls++}});
  await app.send();await app.voice();await app.previewVoice();
  assert.equal(calls,0);assert.equal(app.state.tab,'models');assert.equal(app.state.messages.length,0);
  assert.match(app.state.errors.at(-1),/models are off/);
});

test('Codex answers with the local switch off while dictation still waits',async()=>{
  let sent=0,calls=0;
  const app=fixture({modelsEnabled:false,responder:'codex',provider:async()=>{sent++;return{}},api:async()=>{calls++}});
  await app.send();
  assert.equal(sent,1);assert.equal(app.state.messages.at(-1).role,'assistant');
  await app.voice();
  assert.equal(calls,0);assert.match(app.state.errors.at(-1),/models are off/);
});

test('board conversations exclude other areas and send only explicit protected scope',async()=>{
  const calls=[];
  const app=fixture({boardId:'eyes',initialMessages:[{id:'a',role:'user',text:'Private other area',boardId:'other'},{id:'b',role:'assistant',text:'This area',boardId:'eyes'}],provider:async payload=>calls.push(payload)});
  await app.send();
  assert.equal(calls[0].view_board_id,'eyes');assert.equal(calls[0].workspace_generation,'fixture-scope');
  assert.equal(calls[0].include_sensitive,false);assert.equal(calls[0].use_memory,false);
  assert(!JSON.stringify(calls[0]).includes('Private other area'));
  app.share();app.input('Use the protected board');await app.send();
  assert.equal(calls[1].include_sensitive,true);assert.equal(calls[1].use_memory,true);
  app.changeBoard('other');app.input('New area');await app.send();
  assert.equal(calls[2].view_board_id,'other');assert.equal(calls[2].include_sensitive,false);assert.equal(calls[2].use_memory,false);
  assert(!JSON.stringify(calls[2]).includes('This area'));
});

test('a hosted reply only shows the phases and notices the responder actually reported',async()=>{
  const app=fixture({provider:async(_payload,options)=>{
    options.onEvent({type:'meta',provider:'codex',model:'gpt-6.2',local_only:false,protected_permission:false,context:{evidence:0},memory:{citations:[],recall:'keyword + graph'}});
    options.onEvent({type:'stage',stage:'thinking'});
    options.onEvent({type:'notice',notice:'Codex asked to run a shell command; AIDA does not execute tool output.'});
    options.onEvent({type:'stage',stage:'writing'});
    options.onEvent({type:'delta',text:'An answer'});
    options.onEvent({type:'done'});
  }});
  await app.send();
  assert.equal(app.state.providerNote,'Codex asked to run a shell command; AIDA does not execute tool output.');
  assert(app.state.activity.includes('Codex is thinking'),JSON.stringify(app.state.activity));
  assert(app.state.activity.includes('Codex is writing'));
  assert(!app.state.activity.some(row=>/streaming|token/i.test(row)),JSON.stringify(app.state.activity));
  assert(app.state.messages.at(-1).text.includes('An answer'));
  // The line names the retrieval that ranked the citations; the runtime supplies it.
  assert.equal(app.state.messages.at(-1).recall,'keyword + graph');
});

test('a reply with no recall reported invents none',async()=>{
  const app=fixture({provider:async(_payload,options)=>{
    options.onEvent({type:'meta',provider:'local',memory:{citations:[{label:'E1'}]}});
    options.onEvent({type:'delta',text:'An answer'});
  }});
  await app.send();
  assert.equal(app.state.messages.at(-1).recall,'');
  assert.equal(app.state.messages.at(-1).citations.length,1);
});

test('the chat sheet never asks for tools; that work belongs to Agent mode',async()=>{
  const calls=[];
  const local=fixture({tools:true,provider:async payload=>calls.push(payload)});
  local.input('Change the file');await local.send();
  const metered=fixture({responder:'endpoint:openrouter',provider:async payload=>calls.push(payload)});
  metered.input('Change the file');await metered.send();
  assert.equal(calls[0].use_tools,undefined,'a local chat turn carries no tool options');
  assert.equal(calls[1].use_tools,undefined,'a metered chat turn carries no tool options');
  assert(!('working_directory' in calls[0])&&!('native_targets' in calls[0]));
  assert(!('working_directory' in calls[1])&&!('native_targets' in calls[1]));
});

test('a metered responder answers with the local switch off',async()=>{
  let sent=0;
  const app=fixture({modelsEnabled:false,responder:'endpoint:openrouter',provider:async()=>{sent++;return{}}});
  await app.send();
  assert.equal(sent,1,'the local-models switch never claims to silence a saved responder');
});

test('a hosted turn names the responder that reported the phase',async()=>{
  const app=fixture({responder:'endpoint:gemini',provider:async(_payload,options)=>{
    options.onEvent({type:'meta',provider:'endpoint:gemini',local_only:false,memory:{citations:[]}});
    options.onEvent({type:'stage',stage:'thinking'});
    options.onEvent({type:'delta',text:'An answer'});
  }});
  await app.send();
  assert(app.state.activity.includes('Gemini is thinking'),JSON.stringify(app.state.activity));
  assert(!app.state.activity.some(row=>/Codex/.test(row)));
});

test('changing board cancels an in-flight reply and discards its late chunks',async()=>{  const done=deferred();let event;
  const app=fixture({boardId:'eyes',provider:async(_payload,options)=>{event=options.onEvent;await done.promise}});
  const request=app.send();app.changeBoard('movement');
  event({type:'delta',text:'Late private reply'});done.resolve();await request;
  assert(!app.state.messages.some(row=>row.text.includes('Late private reply')));
  assert.equal(app.state.working,false);assert.equal(app.state.text,'');
});

test('a deployment without a responder says that instead of naming local models',async()=>{
  let calls=0;
  const app=fixture({modelsEnabled:false,deployed:true,provider:async()=>{calls++},api:async()=>{calls++}});
  await app.send();
  assert.equal(calls,0);
  assert.equal(app.state.messages.length,0);
  assert.equal(app.state.tab,'models');
  assert.match(app.state.errors.at(-1),/deployment answers only when it ships a responder/);
  assert.doesNotMatch(app.state.errors.at(-1),/Local models/,
    'a browser visitor has no local models switch to turn on');
});
