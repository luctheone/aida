import React,{useEffect,useMemo,useState,useSyncExternalStore} from 'react';
import {ChevronLeft,Folder,Monitor,ShieldCheck} from 'lucide-react';
import {api} from './panels';
import {agentPermissionsStore} from './agentPermissionsStore.mjs';
import {windowReadLine} from './windowReadTier.mjs';
import './model-power.css';

export function useAgentPermissions({apiClient=api,workspaceGeneration='',demo=false}){
  const store=useMemo(()=>agentPermissionsStore({apiClient,workspaceGeneration,demo}),[apiClient,workspaceGeneration,demo]);
  const snapshot=useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
  useEffect(()=>{
    void store.refresh();
    const refresh=()=>{if(!document.hidden)void store.refresh();};
    window.addEventListener('focus',refresh);document.addEventListener('visibilitychange',refresh);
    return()=>{window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh);};
  },[store]);
  return {...snapshot,setPermissions:store.setPermissions,setEnabled:store.setEnabled,refresh:store.refresh};
}

const CAPABILITIES=[
  ['file_read','Read files','Open text files in the selected folder.'],
  ['file_list','List folders','Inspect the selected folder’s structure.'],
  ['file_search','Search code','Find text across the selected folder.'],
  ['code_edit_propose','Edit files','Review each diff before AIDA applies it.'],
  ['command_run','Run commands','Review each command and working folder.'],
  ['browser_use','Use browser','Allow requests on an explicitly shared tab.'],
  ['computer_use','Use computer','Allow requests on an explicitly shared Mac window.'],
];

export default function AgentPermissions({apiClient,workspaceGeneration,demo=false,workbench,onBack}){
  const permissions=useAgentPermissions({apiClient,workspaceGeneration,demo});
  const state=permissions.state;
  const on=state?.tools_enabled===true;
  const [targets,setTargets]=useState(null),[windowChoice,setWindowChoice]=useState(''),[error,setError]=useState(''),[pending,setPending]=useState(false);
  const target=workbench?.computer.target;
  async function nativeAction(action){
    if(pending)return;
    setPending(true);setError('');
    try{await action()}catch(error){setError(error.message||'The window selection could not be changed.')}
    finally{setPending(false)}
  }
  function changeSwitch(key,enabled){
    if(!enabled&&key==='computer_use')void workbench?.command('computerRelease').catch(()=>{});
    if(!enabled&&key==='browser_use')void workbench?.command('browserUnshare').catch(()=>{});
    if(!enabled&&key==='tools_enabled'){
      void workbench?.command('browserUnshare').catch(()=>{});
      void workbench?.command('computerRelease').catch(()=>{});
    }
    void permissions.setPermissions({[key]:enabled});
  }
  return <section className="workbench-permissions" aria-label="Agent permissions">
    {onBack&&<button type="button" className="workbench-back" onClick={onBack}><ChevronLeft size={13}/>Settings</button>}
    <h2>Permissions</h2>
    <div className={`model-power ${on?'is-on':'is-off'}`}>
      <div className="model-power-heading"><span className="model-power-icon"><ShieldCheck size={14}/></span><div><strong>Agent tools</strong><small>{permissions.pending?'Saving…':!state?'Checking…':on?'Enabled in Agent mode':'Off'}</small></div><button type="button" role="switch" aria-label="Agent tools" aria-checked={on} disabled={demo||permissions.pending||!state} className="model-power-switch" onClick={()=>changeSwitch('tools_enabled',!on)}><i/></button></div>
    </div>
    <section className="workbench-permission-scope" aria-label="Coding folder">
      <div><Folder size={14}/><strong>Coding folder</strong></div>
      <p title={state?.selected_folder||undefined}>{state?.selected_folder||'No folder selected'}</p>
      <div className="workbench-actions">
        <button type="button" disabled={!state||permissions.pending||!workbench?.available||workbench.folderPending} onClick={()=>void workbench.chooseFolder()}>{state?.selected_folder?'Change folder':'Choose folder'}</button>
        {state?.selected_folder&&<button type="button" disabled={permissions.pending} onClick={()=>void permissions.setPermissions({selected_folder:null})}>Clear</button>}
      </div>
    </section>
    <div className="workbench-permission-list">
      {CAPABILITIES.map(([key,title,description])=>{
        const enabled=state?.[key]===true;
        return <div key={key} className={`model-power workbench-permission-toggle ${enabled?'is-on':'is-off'}`}><div className="model-power-heading"><div><strong>{title}</strong><small>{description}</small></div><button type="button" role="switch" aria-label={title} aria-checked={enabled} disabled={demo||permissions.pending||!state||!on} className="model-power-switch" onClick={()=>changeSwitch(key,!enabled)}><i/></button></div></div>;
      })}
    </div>
    <section className="workbench-permission-scope" aria-label="Shared Mac window">
      <div><Monitor size={14}/><strong>Shared Mac window</strong></div>
      <p>{target?.name||'No window shared'}</p>
      <div className="workbench-actions">
        <button type="button" disabled={!workbench?.available||!on||!state?.computer_use||pending} onClick={()=>void nativeAction(async()=>{
          const result=await workbench.command('computerTargets');
          setTargets(result);setWindowChoice('');
        })}>{target?'Change window':'Choose window'}</button>
        {target&&<button type="button" disabled={pending} onClick={()=>void nativeAction(async()=>{await workbench.command('computerRelease');setTargets(null)})}>Stop sharing</button>}
      </div>
      {targets&&<div className="workbench-window-picker">
        <p className="workbench-window-notice">{windowReadLine(targets)}</p>
        {targets.targets?.length?<><label>Window<select value={windowChoice} onChange={event=>setWindowChoice(event.target.value)}><option value="">Select a window</option>{targets.targets.map(window=> <option key={window.id} value={window.id}>{window.name}</option>)}</select></label><button type="button" disabled={!windowChoice||pending} onClick={()=>void nativeAction(async()=>{await workbench.command('computerSelect',{id:windowChoice});setTargets(null)})}>Share window</button></>
          :targets.permission==='granted'&&<p>No shareable windows found.</p>}
        <button type="button" onClick={()=>setTargets(null)}>Cancel</button>
      </div>}
    </section>
    {(permissions.error||workbench?.folderError||error)&&<p className="model-power-error" role="status">{permissions.error||workbench?.folderError||error}</p>}
  </section>;
}
