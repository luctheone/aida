import React,{useCallback,useEffect,useRef,useState} from 'react';
import {Check,ChevronRight,Cpu,LoaderCircle,RefreshCw,Square} from 'lucide-react';
import {InstrumentButton} from './DashboardControls';
import ModelPowerControl from './ModelPowerControl';
import {modelLabel} from './modelLabel.mjs';

const size=value=>Number.isFinite(value)&&value>0?`${(value/1e9).toFixed(1)} GB`:null;

/** Inventory and warming are explicit local operations; never download or start a server. */
export default function ModelManager({active,apiClient,selected,onSelect,onInventory,onLoading,onActivity,disabled=false,demo=false,deployed=false,modelPower,workspaceGeneration}){
  const [inventory,setInventory]=useState(null),[usage,setUsage]=useState(null),[refreshing,setRefreshing]=useState(false),[loading,setLoading]=useState(''),[cancelling,setCancelling]=useState(false),[error,setError]=useState('');
  const wasActive=useRef(false),alive=useRef(false),request=useRef(null),readEpoch=useRef(0),inventoryRef=useRef(onInventory),loadingRef=useRef(onLoading),activityRef=useRef(onActivity);
  const localPreview=demo&&!deployed;
  const modelsEnabled=localPreview||(modelPower?.state?.enabled===true&&!(modelPower?.pending&&modelPower?.target===false));
  const responder=localPreview?'local':(modelPower?.state?.responder?.preferred||null);
  inventoryRef.current=onInventory;loadingRef.current=onLoading;activityRef.current=onActivity;
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;readEpoch.current+=1;const id=request.current;request.current=null;if(id)void apiClient('/inference/cancel',{request_id:id.id}).catch(()=>{});loadingRef.current?.(false);activityRef.current?.(null)}},[apiClient]);
  // Each responder has its own catalog, so a switch must never leave the other one listed.
  useEffect(()=>{readEpoch.current+=1;setInventory(null);setUsage(null);inventoryRef.current?.(null)},[responder]);
  const refresh=useCallback(async()=>{
    const epoch=++readEpoch.current;setRefreshing(true);setError('');
    try{
      const [result,draw]=await Promise.all([apiClient('/inference/models'),apiClient('/inference/usage').catch(()=>null)]);
      if(!alive.current||epoch!==readEpoch.current)return;
      setInventory(result);setUsage(draw);inventoryRef.current?.(result);
    }catch(failure){if(alive.current&&epoch===readEpoch.current)setError(failure.message||'Could not read local models.')}
    finally{if(alive.current&&epoch===readEpoch.current)setRefreshing(false)}
  },[apiClient]);
  useEffect(()=>{if(active)void refresh();wasActive.current=active},[active,refresh,modelsEnabled,responder]);
  function finish(task){
    if(!alive.current||request.current!==task)return;
    request.current=null;setLoading('');setCancelling(false);loadingRef.current?.(false);activityRef.current?.(null);
  }
  async function load(name){
    if(request.current||disabled||!modelsEnabled)return;
    const task={id:crypto.randomUUID(),pending:null,settled:false,cancelPending:false};request.current=task;setLoading(name);setError('');loadingRef.current?.(true);activityRef.current?.('Loading local model');
    try{
      task.pending=apiClient('/inference/load',{model:name,request_id:task.id});
      const result=await task.pending;
      if(!alive.current||request.current!==task||task.cancelPending)return;
      if(result.loaded!==true)throw new Error(result.notice||'The local model did not finish loading.');
      await refresh();
    }catch(failure){if(alive.current&&request.current===task&&!task.cancelPending)setError(failure.message||'The local model could not load.')}
    finally{task.settled=true;if(!task.cancelPending)finish(task)}
  }
  async function cancel(){
    const task=request.current;if(!task||task.cancelPending)return;
    task.cancelPending=true;setCancelling(true);activityRef.current?.('Cancelling model load');
    try{
      const result=await apiClient('/inference/cancel',{request_id:task.id});
      await task.pending?.catch(()=>{});
      if(!alive.current||request.current!==task)return;
      await refresh();
      if(alive.current&&request.current===task)setError(result.cancelled?'Loading cancelled.':'No model load is active.');
      finish(task);
    }catch(failure){
      if(!alive.current||request.current!==task)return;
      setError(failure.message||'Cancellation could not be confirmed. Try again.');
      task.cancelPending=false;setCancelling(false);activityRef.current?.('Loading local model');
      if(task.settled)finish(task);
    }
  }
  const hosted=responder!=='local'||(modelsEnabled&&inventory?.local_only===false);
  const policy=modelPower?.state?.responder?.policy||{};
  const plan=!demo&&policy.group==='plan';
  const metered=!demo&&policy.group==='metered';
  const bridge=!demo&&policy.group==='bridge';
  const rows=(hosted||modelsEnabled)&&Array.isArray(inventory?.models)?inventory.models:[];
  const current=selected||inventory?.default_model;
  const draw=usage?.codex,meteredDraw=usage?.metered,bridgeDraw=usage?.bridge;
  const spend=Number(meteredDraw?.total_cost_credits||0);
  const title=deployed?'This deployment':demo?'Model inventory':plan?'Your Codex plan':bridge?`${policy.name} · local bridge`
    :metered?`${policy.name} · metered`:'On this Mac';
  const blurb=deployed?'AIDA arranges and searches records here. Answering needs a responder in its deployment.':demo?'Fictional model inventory':plan?'Codex answers; the local model is never used as a fallback.'
    :bridge?`Your proxy on this Mac answers; AIDA starts nothing and loads no weights here.`
    :metered?`Billed per token with your own key. Nothing loads on this Mac, and no other responder is substituted.`
    :'Choose an installed model for this conversation.';
  return <section className="chat-models" hidden={!active} aria-label={hosted?`${policy.name||'Hosted'} models`:'Local models'}>
    {active&&!deployed&&<ModelPowerControl apiClient={apiClient} workspaceGeneration={workspaceGeneration} demo={demo}/>}
    <header><div><h2>{title}</h2><p>{blurb}</p></div><InstrumentButton icon={refreshing?LoaderCircle:RefreshCw} className={refreshing?'is-loading':''} label={deployed?'Refresh this deployment\'s responder':hosted?'Refresh responder models':'Refresh local models'} disabled={refreshing||!!loading||disabled} onClick={refresh}/></header>
    {error&&<p className="model-error" role="status">{error}</p>}
    {inventory?.notice&&<p className="model-notice">{inventory.notice}</p>}
    <div className="model-list">{rows.map(model=><article key={model.name} className={`model-option ${current===model.name?'is-selected':''}`}>
      <button className="model-select" aria-label={`Use ${model.name}`} aria-pressed={current===model.name} disabled={!model.selectable||disabled||!!loading} onClick={()=>onSelect(model.name)}><span className="model-radio">{current===model.name&&<Check size={10}/>}</span><span><strong>{modelLabel(model.name)}</strong><small>{hosted?(model.description||model.name):[model.parameter_size,model.quantization_level,size(model.size_bytes)].filter(Boolean).join(' · ')||model.name}</small></span><ChevronRight size={12}/></button>
      <div className="model-option-bottom">{hosted?<span>{model.reasoning_levels?.length?`Reasoning: ${model.reasoning_levels.join(', ')}`:(bridge?'Forwarded by your bridge':metered?'Metered with your key':'Runs on your plan')}</span>:<span>{model.loaded===true?'Loaded':model.loaded===false?'On disk':'Load state unavailable'}</span>}{hosted?model.context_tokens?<span className="model-loaded">{model.context_tokens.toLocaleString('en-US')} token budget</span>:null:loading===model.name?<button onClick={cancel} disabled={cancelling}><Square size={9}/>{cancelling?'Cancelling…':'Cancel load'}</button>:model.loaded===true&&model.selectable?<span className="model-loaded"><Cpu size={10}/>Ready</span>:<button disabled={!model.selectable||disabled||!!loading} onClick={()=>load(model.name)}>Load model</button>}</div>{model.notice&&<p>{model.notice}</p>}
    </article>)}</div>
    {!rows.length&&<div className="model-empty"><Cpu size={24}/><p>{!modelsEnabled&&!hosted?deployed?'This deployment runs no local models. It holds and searches records, and answers only when its deployment provides a responder.':'Local models are in standby. Turn them on above to use this Mac for chat, voice and vector recall, or choose another responder to answer without them.':refreshing?'Reading models…':inventory?.reachable===false?(hosted?`${policy.name||'This responder'} is not reachable. The notice above says why; pick another responder in the roster by hand.`:'The local model service is not running.'):inventory?(deployed?'This deployment ships no responder, so nothing here answers in prose. Board, memory and search still work.':(hosted?'No models were reported. A model id can still be typed in the roster above.':'No installed models found.')):deployed?'Open Models to read this deployment\'s responder.':'Open Models to inspect this Mac.'}</p></div>}
    {draw?.requests>0&&<div className="model-usage" aria-label="Plan usage">
      <h3>Plan draw · last {usage?.window_days||14} days</h3>
      <dl>
        <div><dt>Codex requests</dt><dd>{draw.requests}</dd></div>
        <div><dt>Median input</dt><dd>{draw.median_input_tokens.toLocaleString('en-US')} tokens</dd></div>
        <div><dt>Largest input</dt><dd>{draw.max_input_tokens.toLocaleString('en-US')} tokens</dd></div>
        <div><dt>Uncached input</dt><dd>{draw.total_uncached_input_tokens.toLocaleString('en-US')} tokens</dd></div>
        <div><dt>Median reply time</dt><dd>{(draw.median_elapsed_ms/1000).toFixed(1)} s</dd></div>
        <div><dt>With protected memory</dt><dd>{draw.protected_requests}</dd></div>
      </dl>
      <p>Counts only: AIDA keeps no prompt or answer text here. Every request also carries the Codex harness's own instructions.</p>
    </div>}
    {meteredDraw?.requests>0&&<div className="model-usage is-metered" aria-label="Metered spend">
      <h3>{`Metered spend · last ${usage?.window_days||14} days`}</h3>
      <dl>
        <div><dt>Requests</dt><dd>{meteredDraw.requests}</dd></div>
        <div><dt>Total billed</dt><dd>{spend.toFixed(4)} credits</dd></div>
        <div><dt>Models used</dt><dd>{meteredDraw.models?.length||0}</dd></div>
      </dl>
      <p>A vendor-reported figure from the reply itself. AIDA stores counts and cost only — never the prompt or the answer.</p>
    </div>}
    {bridgeDraw?.requests>0&&<div className="model-usage is-bridge" aria-label="Bridge requests">
      <h3>{`Bridge requests · last ${usage?.window_days||14} days`}</h3>
      <dl>
        <div><dt>Requests</dt><dd>{bridgeDraw.requests}</dd></div>
        <div><dt>Models used</dt><dd>{bridgeDraw.models?.length||0}</dd></div>
        <div><dt>Cost reported back</dt><dd>{Number(bridgeDraw.total_cost_credits||0).toFixed(4)}</dd></div>
      </dl>
      <p>Counts only. A bridge rarely reports what it paid upstream, so this is not a bill.</p>
    </div>}
    <footer>{deployed?'A deployment answers only on the responder it ships with.':plan?'Codex · your ChatGPT plan · no local fallback':bridge?`${policy.name} · your bridge on this Mac · no local fallback`:metered?`${policy.name} · your key · no local fallback`:'Local inference · no cloud fallback'}</footer>
  </section>;
}
