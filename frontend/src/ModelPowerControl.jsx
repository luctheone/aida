import React,{useEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import {KeyRound,Plus,Power,Radar,Trash2} from 'lucide-react';
import {api} from './panels';
import {modelPowerStore} from './modelPowerStore.mjs';
import {addablePresets,address,homeLine,homeTitle,isPickable,protectedCopy,rosterGroups,rowDetail,stateTone,stateWord} from './responderRoster.mjs';
import './model-power.css';

export function useModelPower({apiClient=api,workspaceGeneration='',demo=false}){
  const store=useMemo(()=>modelPowerStore({apiClient,workspaceGeneration,demo}),[apiClient,workspaceGeneration,demo]);
  const snapshot=useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
  useEffect(()=>{
    void store.refresh();
    const refresh=()=>{if(!document.hidden)void store.refresh();};
    window.addEventListener('focus',refresh);document.addEventListener('visibilitychange',refresh);
    return()=>{window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh);};
  },[store]);
  return {...snapshot,setEnabled:store.setEnabled,setSetting:store.setSetting,refresh:store.refresh,
    loadEndpoints:store.loadEndpoints,probeResponders:store.probeResponders,changeEndpoint:store.changeEndpoint};
}

/** Live responder state, read from the runtime; nothing here is simulated. */
function useResponderStatus({apiClient,demo,active}){
  const [live,setLive]=useState(null);
  const alive=useRef(false);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[]);
  useEffect(()=>{
    if(demo||!active){setLive(null);return undefined}
    let open=true;
    const read=async()=>{
      try{const result=await apiClient('/inference/status');if(open&&alive.current)setLive(result)}
      catch{if(open&&alive.current)setLive(null)}
    };
    void read();
    const timer=setInterval(()=>{if(!document.hidden)void read()},3000);
    return()=>{open=false;clearInterval(timer)};
  },[apiClient,demo,active]);
  return live;
}

export function ResponderStatus({state,live}){
  const responder=state?.responder||{};
  const row=responder.policy||{};
  const hosted=responder.preferred!=='local';
  const localAsleep=state?.enabled===false;
  const waiting=live?.busy?'one request is running':live?.ready===true?'Ready':live===null?'Checking…':live?.notice||'Not ready yet';
  const phase=!hosted?(localAsleep?'Standby · models are off':waiting):row.group==='plan'?waiting:(live===null?'Checking…':waiting);
  const detail=[live?.cli_version?`CLI ${String(live.cli_version).replace(/^codex-cli /,'')}`:null,live?.model]
    .filter(Boolean).join(' · ');
  return <div className={`responder-status ${hosted?'is-hosted':'is-local'}`} role="status">
    <strong>{row.name||'Responder'}</strong>
    <span>{phase}</span>
    {detail&&<small>{detail}</small>}
    {responder.notice&&<p className="responder-warning">{responder.notice}</p>}
    <p className="responder-note">{protectedCopy(row,{includeProtected:responder.include_protected!==false})}</p>
  </div>;
}

function EndpointDetail({row,power,onRemove}){
  const [key,setKey]=useState('');
  const [model,setModel]=useState(row.model||'');
  const [addressValue,setAddressValue]=useState(row.base_url||'');
  const [open,setOpen]=useState(false);
  const bridge=row.group==='bridge';
  const needsKey=row.key_required!==false;
  const save=async()=>{
    const value=key.trim();
    if(value.length<8)return;
    await power.changeEndpoint({action:'key',id:row.endpoint_id,key:value});
    setKey('');setOpen(false);
    void power.probeResponders();
  };
  const saveModel=async()=>{
    await power.changeEndpoint({action:'add',id:row.endpoint_id,config:{model:model.trim()}});
  };
  const saveAddress=async()=>{
    await power.changeEndpoint({action:'add',id:row.endpoint_id,config:{base_url:addressValue.trim()}});
    void power.probeResponders();
  };
  // Capability is a property of the row, so it saves on the same partial edit the model id uses.
  const setFlag=(field,value)=>power.changeEndpoint({action:'add',id:row.endpoint_id,config:{[field]:value}});
  return <div className="responder-detail">
    <p><span>{address(row)||row.host}</span>{row.models_reported?` · ${row.models_reported} models listed`:''}{row.probed===false?' · not checked yet':''}</p>
    {bridge&&<div className="responder-model">
      <input type="text" autoComplete="off" spellCheck={false} value={addressValue} aria-label={`${row.name} address`}
        placeholder="http://127.0.0.1:8317/v1" onChange={event=>setAddressValue(event.target.value)}/>
      {addressValue.trim()&&addressValue.trim()!==(row.base_url||'')
        &&<button type="button" onClick={()=>void saveAddress()}>Save address</button>}
    </div>}
    {row.warning&&<p className="responder-disclosure">{row.warning}</p>}
    <div className="responder-key">
      <KeyRound size={12}/>
      {row.key_configured
        ?<span>Key stored privately on this Mac</span>
        :<input type="password" autoComplete="off" spellCheck={false} value={key} aria-label={`${row.name} API key`}
          placeholder={needsKey?'Paste your API key':'Paste a key only if your bridge asks for one'}
          onChange={event=>{setKey(event.target.value);setOpen(true);}}
          onKeyDown={event=>{if(event.key==='Enter')void save();}}/>}
      {row.key_configured
        ?<button type="button" onClick={()=>void power.changeEndpoint({action:'unkey',id:row.endpoint_id})}>Remove key</button>
        :key.trim().length>=8&&<button type="button" onClick={()=>void save()}>Store key</button>}
    </div>
    {!needsKey&&!row.key_configured&&<p className="responder-note">A bridge on this Mac answers without a key unless you configured one in it.</p>}
    <div className="responder-model">
      <input type="text" autoComplete="off" spellCheck={false} value={model} aria-label={`${row.name} model id`}
        placeholder={row.model||'vendor default · first listed model'} onChange={event=>setModel(event.target.value)}/>
      {model!==((row.model||''))&&<button type="button" onClick={()=>void saveModel()}>Save model</button>}
    </div>
    <div className="responder-flags">
      <label><input type="checkbox" checked={row.supports_tools===true} disabled={demoFreeze(power)||power.endpointBusy}
        onChange={event=>void setFlag('agent_tools',event.target.checked)}/>
        <span><strong>Agent tools</strong><small>This row may call AIDA's file and command tools. They run on this Mac, and each one waits for your approval.</small></span></label>
      <label><input type="checkbox" checked={row.supports_images===true} disabled={demoFreeze(power)||power.endpointBusy}
        onChange={event=>void setFlag('agent_vision',event.target.checked)}/>
        <span><strong>Image input</strong><small>Turns may carry window captures and pictures to this endpoint.</small></span></label>
    </div>
    <div className="responder-detail-actions">
      <button type="button" onClick={()=>void power.probeResponders()}><Radar size={12}/><span>Check</span></button>
      <button type="button" className="is-danger" onClick={()=>void onRemove()}><Trash2 size={12}/><span>Remove</span></button>
    </div>
  </div>;
}

function ResponderRow({row,selected,power,modelsEnabled,onRemove}){
  const tone=stateTone(row);
  return <div className={`responder-row ${selected?'is-selected':''}`}>
    <button type="button" aria-pressed={selected} disabled={demoFreeze(power)||!isPickable(row)}
      onClick={()=>void power.setSetting({provider:row.id})}>
      <span className="responder-mark" aria-hidden="true"/>
      <span className="responder-name"><strong>{row.name}</strong><small>{rowDetail(row,{modelsEnabled})}</small></span>
      <span className={`responder-state is-${tone}`}>{stateWord(row)}</span>
    </button>
    {selected&&(row.group==='metered'||row.group==='bridge')&&<EndpointDetail row={row} power={power} onRemove={onRemove}/>}
    {selected&&row.group==='plan'&&row.home&&<div className="responder-detail">
      {homeLine(row)&&<p className="responder-disclosure" title={homeTitle(row)}>{homeLine(row)}</p>}
    </div>}
  </div>;
}

const demoFreeze=power=>power.demo||power.pending||!power.state;

export default function ModelPowerControl({apiClient=api,workspaceGeneration,demo=false}){
  const power=useModelPower({apiClient,workspaceGeneration,demo});
  const on=power.state?.enabled===true;
  const responder=power.state?.responder||{};
  const rows=responder.responders||[];
  const presets=power.endpoints?.presets||[];
  const addable=addablePresets(presets,rows);
  const groups=rosterGroups(rows,addable);
  // A hosted responder loads nothing here, so its live state must be polled in local standby too.
  const live=useResponderStatus({apiClient,demo,active:on||responder.preferred!=='local'});
  const ordinaryNotice=['AI models can load when needed.','AI models are off. The orb, board and keyword search remain available.'].includes(power.state?.notice);
  const notice=power.state?.mode==='pausing'?'Releasing model memory…':ordinaryNotice?'':power.state?.notice;
  const vectorRecall=power.state?.vector_recall===true;
  useEffect(()=>{if(!demo)void power.loadEndpoints();},[demo,power.loadEndpoints]);
  useEffect(()=>{if(!demo)void power.probeResponders();},[demo,power.probeResponders,rows.length]);
  return <section className={`model-power ${on?'is-on':'is-off'}`} aria-label="AI models">
    <div className="model-power-heading"><span className="model-power-icon"><Power size={14}/></span><div><strong>Local models</strong><small>{power.pending?'Changing model state…':!power.state?'Checking…':on?'On · chat models load from this Mac when asked':responder.preferred!=='local'?'Off · your other responder still answers; nothing loads here':'Off · lightweight standby'}</small></div><button type="button" role="switch" aria-label="Local models" aria-checked={on} className="model-power-switch" disabled={demoFreeze(power)} onClick={()=>void power.setEnabled(!on)}><i/></button></div>
    <p>This switch only loads weights on this Mac: dictation, spoken replies and the local chat model. Turning it off does not silence any responder below.</p>
    <h3 className="responder-heading">Answering</h3>
    <div className="responder-roster" role="group" aria-label="Which responder answers">
      {groups.map(group=><section key={group.id} className={`responder-group is-${group.id}`}>
        <h4><span>{group.label}</span><i aria-hidden="true"/></h4>
        {group.rows.map(row=><ResponderRow key={row.id} row={row} selected={responder.preferred===row.id}
          power={power} modelsEnabled={on}
          onRemove={()=>void power.changeEndpoint({action:'remove',id:row.endpoint_id})}/>)}
        {group.presets.map(preset=><button key={preset.id} type="button" className="responder-add"
          disabled={demoFreeze(power)||power.endpointBusy}
          onClick={()=>void power.changeEndpoint({action:'add',id:preset.id,config:{preset:preset.id}})}>
          <Plus size={12}/><span>{preset.label}</span><small>{preset.detail}</small></button>)}
        {!group.rows.length&&<p className="responder-empty">{group.presets.length?group.note:group.empty}</p>}
      </section>)}
      {!rows.length&&<p className="responder-empty">{power.state?'Reading responders…':'Checking…'}</p>}
    </div>
    <label className={`responder-protected ${responder.preferred!=='local'?'is-hosted':''}`}><input type="checkbox" checked={responder.include_protected===true} disabled={demoFreeze(power)} onChange={event=>void power.setSetting({include_protected:event.target.checked})}/><span><strong>Allow protected memory in hosted answers</strong><small>Sensitive and restricted records are only ever sent when this is on.</small></span></label>
    <label className="responder-protected responder-recall"><input type="checkbox" checked={vectorRecall} disabled={demoFreeze(power)} onChange={event=>void power.setSetting({vector_recall:event.target.checked})}/><span><strong>Vector recall</strong><small>Rank memory search with on-device embeddings. Runs without loading a chat model.</small><em>{power.state?.recall_mode||(vectorRecall?'Warming on this Mac':'Keyword, tags and graph adjacency')}</em></span></label>
    {!demo&&power.state&&<ResponderStatus state={power.state} live={live}/>}
    {power.endpoints?.read_error&&<p className="responder-warning">The endpoint settings could not be read; no metered responder is offered.</p>}
    {notice&&<p className="model-power-notice" role="status">{notice}</p>}
    {power.error&&<p className="model-power-error" role="status">{power.error}</p>}
  </section>;
}
