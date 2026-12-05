import React,{useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {ArrowUp,BookOpen,ChevronDown,Folder,Maximize2,MessageCircle,Mic,Minimize2,Play,Plus,Shield,Square,Volume2,VolumeX,X} from 'lucide-react';
import {api,streamLocalChat} from './panels';
import {InstrumentButton,InstrumentSegments} from './DashboardControls';
import ModelManager from './ModelManager';
import MarkdownAnswer from './MarkdownAnswer';
import {responderChip,responderName} from './responderChip.mjs';
import {useModelPower} from './ModelPowerControl';
import {LocalVoiceRecorder,speakExpressive,speakLocal,stopSpeaking} from './localVoice.mjs';
import './chat-dock.css';

export default function ChatDock({controlsHost,panelOpen=true,onOpenPanel,onTogglePanel,onExpand,panelsOpen,onActivity,onCitation,demo=false,deployed=false,workspaceGeneration='',chatProvider,apiClient=api,workbench,permissions,onPermissions,viewContext=null,onModelChange,onOpenAgent}){
  const [open,setOpen]=useState(false),[text,setText]=useState(''),[messages,setMessages]=useState([]),[working,setWorking]=useState(false),[error,setError]=useState('');
  const [tab,setTab]=useState('chat'),[selectedModel,setSelectedModel]=useState(''),[modelInventory,setModelInventory]=useState(null),[modelLoading,setModelLoading]=useState(false);
  const [memory,setMemory]=useState(false),[spoken,setSpoken]=useState(!demo&&!deployed),[recording,setRecording]=useState(false),[transcribing,setTranscribing]=useState(false),[requestingMic,setRequestingMic]=useState(false),[level,setLevel]=useState(0);
  const [speechEngine,setSpeechEngine]=useState('supertonic3'),[speechStatus,setSpeechStatus]=useState(null),[speechPhase,setSpeechPhase]=useState('idle'),[speechTruncated,setSpeechTruncated]=useState(false);
  const [boardSensitive,setBoardSensitive]=useState(false);
  const [providerNote,setProviderNote]=useState('');
  const contextId=viewContext?.id||null;
  // The hosted workspace shows fictional records from a server, so demo is true there without the
  // preview's meaning: no weights, microphone or native app sits behind it.
  const localPreview=demo&&!deployed;
  const visibleMessages=messages.filter(row=>(row.boardId||null)===contextId);
  const selectedFolder=permissions?.selected_folder||'';
  const modelPower=useModelPower({apiClient,workspaceGeneration,demo});
  const responderPreferred=localPreview?'local':(modelPower.state?.responder?.preferred||null);
  const responderKind=responderPreferred||'local';
  // Anything not answered on this Mac is a hosted responder, whichever vendor the roster row
  // names. The local-models power switch only gates weights, so it must never claim to silence
  // a saved responder or reduce the sheet to "Nothing is answering".
  const hostedResponder=responderKind!=='local';
  const hostedProtected=modelPower.state?.responder?.include_protected===true;
  const chip=responderChip({preferred:responderPreferred,selected:selectedModel,inventory:modelInventory,deployed});
  const lastResponder=useRef(responderPreferred);
  useEffect(()=>{
    // A saved model belongs to one responder only; never carry it to the other.
    // The first real read is not a change, so an unread preference clears nothing.
    const previous=lastResponder.current;lastResponder.current=responderPreferred;
    if(!previous||previous===responderPreferred)return;
    setSelectedModel('');setModelInventory(null);
  },[responderPreferred]);
  useEffect(()=>{modelReport.current?.({model:selectedModel,responder:responderPreferred,inventory:modelInventory})},[selectedModel,responderPreferred,modelInventory]);
  const modelsEnabled=localPreview||(modelPower.state?.enabled===true&&!(modelPower.pending&&modelPower.target===false));
  // A hosted responder loads nothing here, so the local switch must not gate it.
  const canAnswer=modelsEnabled||hostedResponder;
  const generation=useRef(0),run=useRef(null),alive=useRef(true),voiceGeneration=useRef(0),voiceRun=useRef(null);
  const end=useRef(null),input=useRef(null),activity=useRef(onActivity),spokenPreference=useRef(spoken),enginePreference=useRef(speechEngine),modelReport=useRef(onModelChange);
  activity.current=onActivity;spokenPreference.current=spoken;enginePreference.current=speechEngine;modelReport.current=onModelChange;
  const current=task=>alive.current&&run.current===task&&task.epoch===generation.current&&!task.controller.signal.aborted;
  const currentVoice=task=>alive.current&&voiceRun.current===task&&task.epoch===voiceGeneration.current;
  const cancelRequest=(path,id)=>{if(id)void apiClient(path,{request_id:id}).catch(()=>{})};

  useEffect(()=>{
    alive.current=true;
    setWorking(false);setRecording(false);setTranscribing(false);setRequestingMic(false);setSpeechPhase('idle');setSpeechTruncated(false);
    setMessages([]);setText('');setError('');setMemory(false);setBoardSensitive(false);
    return()=>{
      alive.current=false;generation.current+=1;voiceGeneration.current+=1;
      const pending=run.current,pendingVoice=voiceRun.current;
      run.current=null;voiceRun.current=null;
      pending?.controller.abort();cancelRequest('/inference/cancel',pending?.requestId);
      pendingVoice?.recorder?.cancel();cancelRequest('/voice/cancel',pendingVoice?.requestId);
      stopSpeaking();activity.current?.(null);
    };
  },[apiClient,workspaceGeneration]);
  useEffect(()=>{stop();cancelDictation();setText('');setMemory(false);setBoardSensitive(false);setError('')},[contextId]);
  useEffect(()=>{if(open)end.current?.scrollIntoView({block:'nearest'})},[messages,working,open]);
  useEffect(()=>{
    if(deployed){setSpeechStatus({available:false,reason:'Spoken replies are not part of this deployment.'});return}
    if(demo){setSpeechStatus({available:false,reason:'Voice playback is available in the native app.'});return}
    let active=true;
    apiClient('/voice/output/status').then(status=>{if(active)setSpeechStatus(status)}).catch(()=>{if(active)setSpeechStatus({available:false,reason:'Expressive voice is unavailable. Choose System voice.'})});
    return()=>{active=false};
  },[apiClient,demo,workspaceGeneration,modelsEnabled]);

  useEffect(()=>{
    // The AI-models switch silences only the local responder; a hosted turn keeps running.
    if(!demo&&!hostedResponder&&(modelPower.state?.enabled===false||(modelPower.pending&&modelPower.target===false))){stop();cancelDictation();}
  },[demo,hostedResponder,modelPower.state?.enabled,modelPower.pending,modelPower.target]);

  async function playReply(reply,task){
    if(!current(task))return;
    task.phase='speaking';
    if(enginePreference.current==='system'){
      setSpeechPhase('speaking');activity.current?.('Speaking');
      try{return await speakLocal(reply)}finally{if(current(task))setSpeechPhase('idle')}
    }
    if(demo)throw new Error('The visual preview never starts the voice model. Use the native app.');
    return speakExpressive(reply,{apiClient,workspaceGeneration,engine:enginePreference.current,onState:(phase,truncated)=>{
      if(!current(task))return;
      setSpeechPhase(phase);setSpeechTruncated(truncated);
      activity.current?.(phase==='preparing'?'Preparing voice on this Mac':phase==='speaking'?'Speaking':null);
    }});
  }

  async function previewVoice(){
    if(run.current||voiceRun.current||modelLoading)return;
    if(!modelsEnabled){setError('Local models are off. Turn them on in Models.');setTab('models');return;}
    setError('');setOpen(true);
    const task={epoch:++generation.current,controller:new AbortController(),requestId:null,phase:'speaking'};
    run.current=task;setWorking(true);
    try{await playReply("Back already? I'll take that as a compliment. Now, tell me what you have in mind, and let's see what we can do with it.",task)}
    catch(failure){if(current(task))setError(failure.message||'The voice preview could not complete.')}
    finally{if(current(task)){run.current=null;setWorking(false);setSpeechPhase('idle');activity.current?.(null)}}
  }

  function stop(){
    const pending=run.current;
    generation.current+=1;run.current=null;
    pending?.controller.abort();cancelRequest('/inference/cancel',pending?.requestId);
    stopSpeaking();setWorking(false);setSpeechPhase('idle');activity.current?.(null);
    if(pending?.phase==='generating')setMessages(rows=>rows.map(row=>row.id===pending.assistantId?{...row,failed:true}:row));
  }

  async function send(event){
    event?.preventDefault();const prompt=text.trim();
    if(!alive.current||!prompt||run.current||voiceRun.current||modelLoading)return;
    if(!canAnswer){setError(deployed?'This deployment answers only when it ships a responder, and none is configured.':'Nothing is answering yet. Open Models to turn on Local models or pick a responder.');setTab('models');return;}
    if(demo&&!chatProvider){setError('This visual preview has no model connection. Use the native app to chat.');setOpen(true);return}
    setError('');setOpen(true);stopSpeaking();setText('');setProviderNote('');
    const history=visibleMessages.filter(row=>row.text?.trim()&&!row.failed).slice(-10),id=crypto.randomUUID();
    const task={epoch:++generation.current,controller:new AbortController(),assistantId:id,requestId:id,phase:'generating'};
    run.current=task;
    setMessages(rows=>[...rows,{id:crypto.randomUUID(),role:'user',text:prompt,boardId:contextId},{id,role:'assistant',text:'',citations:[],boardId:contextId}]);
    setWorking(true);activity.current?.('Preparing a reply');let reply='';
    try{
      const payload={request_id:id,messages:[...history.map(row=>({role:row.role,content:row.text})),{role:'user',content:prompt}],use_memory:memory,include_sensitive:Boolean(contextId&&memory&&boardSensitive),...(contextId?{view_board_id:contextId,workspace_generation:workspaceGeneration}:{}),max_output_tokens:512,...(selectedModel?{model:selectedModel}:{})};
      await (chatProvider||streamLocalChat)(payload,{signal:task.controller.signal,onEvent:chunk=>{
        if(!current(task))return;
        if(chunk.type==='meta'){
          task.requestId=chunk.request_id;
          task.provider=chunk.provider;
          const citations=Array.isArray(chunk.memory?.citations)?chunk.memory.citations:[];
          setMessages(rows=>rows.map(row=>row.id===id?{...row,citations,recall:chunk.memory?.recall||''}:row));activity.current?.('Replying');
        }
        if(chunk.type==='stage'){
          // The provider reports these phases from its own process, and names itself with it.
          const who=task.provider&&task.provider!=='local'?(responderName(task.provider)||'The responder'):'The model';
          activity.current?.({preparing:'Preparing context',starting:`${who} is starting`,thinking:`${who} is thinking`,writing:`${who} is writing`,completed:'Answer received'}[chunk.stage]||'Working');
        }
        if(chunk.type==='notice')setProviderNote(chunk.notice);
        if(chunk.type==='delta'){
          reply+=chunk.text;
          setMessages(rows=>rows.map(row=>row.id===id?{...row,text:reply}:row));
        }
      }});
      // Spoken output needs weights on this Mac; a hosted answer still reads here, so standby
      // stays silent instead of reporting a failure after every reply.
      if(current(task)&&spokenPreference.current&&modelsEnabled&&reply.trim()){
        try{await playReply(reply,task)}catch(failure){if(current(task))setError(failure.message||'Local speech output could not complete.')}
      }
    }catch(failure){
      if(current(task)){
        if(failure.name!=='AbortError')setError(failure.message||'The reply could not complete.');
        setMessages(rows=>rows.map(row=>row.id===id?{...row,failed:true}:row));
      }
    }finally{
      // A stopped request may settle after a newer request has begun.
      if(current(task)){run.current=null;setWorking(false);activity.current?.(null)}
    }
  }

  function cancelDictation(){
    const pending=voiceRun.current;
    voiceGeneration.current+=1;voiceRun.current=null;
    pending?.recorder?.cancel();cancelRequest('/voice/cancel',pending?.requestId);
    setRecording(false);setTranscribing(false);setRequestingMic(false);setLevel(0);activity.current?.(null);
  }

  async function finishDictation(task){
    if(!currentVoice(task)||task.phase!=='recording')return;
    task.phase='transcribing';setRecording(false);setRequestingMic(false);setTranscribing(true);activity.current?.('Transcribing on this Mac');
    try{
      const payload=await task.recorder.stop();
      if(!currentVoice(task))return;
      task.requestId=payload.request_id;
      const result=await apiClient('/voice/transcribe',payload);
      if(!currentVoice(task))return;
      if(typeof result?.text!=='string'||!result.text.trim())throw new Error('No speech was recognized. Try another recording.');
      setText(value=>[value,result.text.trim()].filter(Boolean).join(' '));input.current?.focus();
    }catch(failure){
      if(currentVoice(task))setError(failure.message||'Local dictation could not complete.');
    }finally{
      if(currentVoice(task)){
        task.recorder.cancel();voiceRun.current=null;
        setRecording(false);setTranscribing(false);setRequestingMic(false);setLevel(0);activity.current?.(null);
      }
    }
  }

  async function voice(){
    if(!alive.current||run.current)return;
    if(!modelsEnabled){setError('Local models are off. Turn them on in Models.');setTab('models');return;}
    setError('');setOpen(true);stopSpeaking();
    if(demo){setError('Microphone capture is available in the native app. The preview never records.');return}
    const pending=voiceRun.current;
    if(pending){if(pending.phase==='recording')return finishDictation(pending);cancelDictation();return}
    const task={epoch:++voiceGeneration.current,phase:'requesting',recorder:null,requestId:null};
    voiceRun.current=task;setRequestingMic(true);activity.current?.('Opening microphone');
    try{
      const status=await apiClient('/voice/status');
      if(!currentVoice(task))return;
      if(!status.available)throw new Error(status.reason||'Local dictation is unavailable.');
      task.recorder=new LocalVoiceRecorder({
        onState:state=>{if(currentVoice(task)&&state==='stopped')setRecording(false)},
        onLevel:value=>{if(currentVoice(task))setLevel(value)},
        onLimit:()=>{if(currentVoice(task)&&task.phase==='recording')void finishDictation(task)},
      });
      const starting=task.recorder.start();task.requestId=task.recorder.requestId;
      const requestId=await starting;
      if(!currentVoice(task)){task.recorder.cancel();return}
      // A timer limit can already have handed this task to transcription.
      if(task.phase==='transcribing')return;
      if(!requestId)throw new Error('The microphone did not start.');
      task.requestId=requestId;task.phase='recording';
      setRequestingMic(false);setRecording(true);activity.current?.('Listening');
    }catch(failure){
      if(currentVoice(task)){
        task.recorder?.cancel();voiceRun.current=null;
        setError(failure.message||'The microphone could not start.');
        setRecording(false);setTranscribing(false);setRequestingMic(false);setLevel(0);activity.current?.(null);
      }
    }
  }
  const activateVoice=()=>{onOpenPanel?.();setTab('chat');void voice()};
  const outputVoice=speechStatus?.engines?.find(voice=>voice.id===speechEngine);
  const outputAvailable=outputVoice?.available??(speechEngine==='qwen3'&&speechStatus?.available&&speechStatus?.engine==='qwen3-tts-mlx');
  const controls=<div className="instrument-transport aida-voice-transport" role="group" aria-label="Voice and workspace controls">
    <InstrumentButton icon={MessageCircle} label={panelOpen?'Retract chat panel':'Open chat panel'} active={panelOpen} aria-pressed={panelOpen} onClick={()=>{setTab('chat');onTogglePanel?.()}}/>
    {!deployed&&<InstrumentButton className={`instrument-transport__main ${recording?'is-recording':''}`} icon={recording||transcribing||requestingMic?Square:Mic} label={recording?'Finish dictation':transcribing||requestingMic?'Cancel dictation':'Dictate a message'} active={recording||transcribing||requestingMic} disabled={working||modelLoading||!modelsEnabled} style={{'--voice-level':Math.max(0,Math.min(1,level))}} onClick={activateVoice}/>}
    <InstrumentButton icon={panelsOpen?Maximize2:Minimize2} label={panelsOpen?'Retract side panels':'Restore side panels'} onClick={onExpand}/>
  </div>;
  return <section className="aida-chat-panel" aria-label="Talk to AIDA">
    <InstrumentSegments label="Conversation tools" value={tab} options={[{value:'chat',label:'Chat'},{value:'models',label:'Models'}]} onChange={setTab}/>
    <div className="chat-conversation" hidden={tab!=='chat'}>
      <header><button className="chat-model-link" onClick={()=>setTab('models')}>{chip.name}<span>{chip.badge}</span></button><div>{!deployed&&<InstrumentButton icon={spoken?Volume2:VolumeX} label={spoken?'Mute spoken replies':'Enable spoken replies'} active={spoken} aria-pressed={spoken} onClick={()=>{const next=!spoken;setSpoken(next);spokenPreference.current=next;stopSpeaking();if(next&&!modelsEnabled&&!demo)setError('Local models are in standby. Turn on Local models to hear replies.')}}/>}<InstrumentButton icon={Plus} label="New conversation" disabled={working||recording||transcribing||requestingMic||modelLoading} onClick={()=>{setMessages([]);setError('');setText('');stopSpeaking()}}/></div></header>
      {!deployed&&<div className="chat-voice-choice"><label htmlFor="aida-output-voice">Voice</label><select id="aida-output-voice" aria-label="Spoken reply voice" value={speechEngine} disabled={working||recording||transcribing||requestingMic} onChange={event=>{stopSpeaking();setSpeechEngine(event.target.value);setSpeechTruncated(false)}}><option value="supertonic3">Warm & lively · fast</option><option value="qwen3">Warm & playful · slower</option><option value="system">System voice · lightweight</option></select><InstrumentButton icon={Play} label="Preview selected voice" disabled={demo||working||modelLoading||recording||transcribing||requestingMic||!modelsEnabled||(speechEngine!=='system'&&!outputAvailable)} onClick={()=>void previewVoice()}/></div>}
      {!deployed&&speechEngine!=='system'&&<p className="chat-voice-detail">{speechPhase==='preparing'?'Preparing her voice…':speechPhase==='speaking'?'Speaking · Stop to interrupt':demo?'Voice is off in this preview.':outputAvailable?(speechEngine==='supertonic3'?'Expressive · on-device':'Expressive · loads only while speaking'):speechStatus?(outputVoice?.reason||'This local voice is unavailable.'):'Checking local voices…'}{speechTruncated&&' Long replies are read as a short excerpt.'}</p>}
      {!canAnswer&&<button className="chat-models-off" onClick={()=>setTab('models')}>Nothing is answering.<span>{deployed?'Answering needs a responder in this deployment. Everything else works without one.':`Open Models to turn on Local models or pick a responder.`}</span></button>}
      {viewContext&&<section className="chat-board-context" aria-label="Current board chat context"><div><Folder size={12}/><strong>{viewContext.name}</strong><span>Current board</span></div><p>{viewContext.protected&&!boardSensitive?'Protected area. Its title and notes are not shared with the model.':memory?'Only this board’s eligible notes and conversation are used.':'Board title only. Notes stay private until memory is enabled.'}</p>{viewContext.protected&&<label><input type="checkbox" checked={boardSensitive} disabled={working} onChange={event=>{setBoardSensitive(event.target.checked);if(event.target.checked)setMemory(true)}}/>{responderKind!=='local'&&!hostedProtected?`Protected memory is off for ${chip.badge}, so this conversation cannot send it.`:responderKind!=='local'?`Allow this board’s protected title and notes in ${chip.badge} answers`:'Allow this board’s protected title and notes'}</label>}</section>}
      <div className="chat-messages" role="log" aria-live="polite">{!visibleMessages.length&&<div className="chat-empty"><h2>What’s on your mind?</h2><p>{deployed?'Type here.':'Type here, or use the voice control.'}</p></div>}{visibleMessages.map(row=><article key={row.id} className={`chat-message is-${row.role} ${row.failed?'is-interrupted':''}`}><span>{row.role==='user'?'You':'AIDA'}</span>{row.role==='user'?<p>{row.text}</p>:row.text?<MarkdownAnswer text={row.text}/>:<p>{!row.failed&&working?'Preparing a reply…':'Stopped'}</p>}{row.role==='assistant'&&row.recall&&<p className="chat-recall">{row.recall} recall{row.citations?.length?' · read from memory':''}</p>}{row.role==='assistant'&&row.citations?.length>0&&<div className="chat-citations">{row.citations.map(citation=><button key={citation.label} onClick={()=>onCitation?.(citation)}><BookOpen size={10}/>{citation.label}<span>{citation.title}</span></button>)}</div>}</article>)}<div ref={end}/></div>
      <footer><button className={memory?'is-selected':''} aria-pressed={memory} disabled={working} onClick={()=>{setMemory(value=>!value);setBoardSensitive(false)}}><BookOpen size={12}/>{memory?(contextId?'Board memory on':'Memory on'):'Use memory'}</button>{onOpenAgent&&<button type="button" className="chat-agent-handoff" title="Tool work, saved sessions and approvals live in Agent mode" onClick={onOpenAgent}><Play size={11}/>Run as agent</button>}<span>Session only</span></footer>
    </div>
    <ModelManager deployed={deployed} modelPower={modelPower} workspaceGeneration={workspaceGeneration} active={tab==='models'} apiClient={apiClient} selected={selectedModel} onSelect={setSelectedModel} onInventory={setModelInventory} onLoading={setModelLoading} onActivity={value=>activity.current?.(value)} disabled={working||recording||transcribing||requestingMic} demo={demo}/>
    {(error||recording||transcribing||requestingMic)&&<div className={`chat-notice ${error?'is-error':''}`} role="status"><span>{error||(recording?'Listening — tap the voice control to finish':requestingMic?'Opening microphone…':'Transcribing locally…')}</span>{error&&<button onClick={()=>setError('')} aria-label="Dismiss chat message"><X size={12}/></button>}</div>}
    {!demo&&workbench?.available&&tab==='chat'&&<div className="workbench-composer-tools">
      <button type="button" className="workbench-folder-button" title={selectedFolder||'Choose a coding folder'} aria-label={selectedFolder?`Coding folder: ${selectedFolder}`:'Choose a coding folder'} disabled={working||workbench?.folderPending} onClick={()=>workbench?.available?void workbench.chooseFolder():onPermissions?.()}><Folder size={13}/><span>{selectedFolder.split('/').filter(Boolean).at(-1)||'Choose folder'}</span><ChevronDown size={11}/></button>
      {onPermissions&&<InstrumentButton icon={Shield} label="Agent permissions" onClick={onPermissions}/>}
    </div>}
    {providerNote&&<div className="chat-notice" role="status"><span>{providerNote}</span><button onClick={()=>setProviderNote('')} aria-label="Dismiss provider notice"><X size={12}/></button></div>}
    {workbench?.folderError&&tab==='chat'&&<p className="chat-notice is-error" role="status">{workbench.folderError}</p>}
    <form className="chat-composer" onSubmit={event=>{setTab('chat');void send(event)}}>
      <textarea ref={input} aria-label="Message AIDA" rows={2} maxLength={8000} value={text} onFocus={()=>{setOpen(true);setTab('chat')}} onChange={event=>setText(event.target.value)} onKeyDown={event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();setTab('chat');void send()}}} placeholder="Message AIDA…" disabled={recording||transcribing||requestingMic}/>
      <div><span>↵ Send <i>·</i> ⇧↵ New line</span>{working?<InstrumentButton icon={Square} label="Stop reply" onClick={stop}/>:<InstrumentButton icon={ArrowUp} label="Send message" disabled={!text.trim()||modelLoading||recording||transcribing||requestingMic||!canAnswer} type="submit"/>}</div>
    </form>
    {controlsHost&&createPortal(controls,controlsHost)}
  </section>;
}
