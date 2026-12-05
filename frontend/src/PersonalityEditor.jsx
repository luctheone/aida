import React,{useId,useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {ArrowLeft,Check,Expand,LoaderCircle,RefreshCw,RotateCcw,Save} from 'lucide-react';
import {api,Modal} from './panels';
import {InstrumentButton,InstrumentSegments} from './DashboardControls';
import PersonalityGuide from './PersonalityGuide';
import './personality-editor.css';

export default function PersonalityEditor({onBack,apiClient=api,demo=false,workspaceGeneration}){
  const [data,setData]=useState(null),[draft,setDraft]=useState(''),[loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[expanded,setExpanded]=useState(false),[view,setView]=useState('prompt');
  const alive=useRef(false),epoch=useRef(0),id=useId();
  useLayoutEffect(()=>{
    alive.current=true;clearPrompt();setExpanded(false);setView('prompt');void load();
    return()=>{alive.current=false;epoch.current+=1};
  },[apiClient,workspaceGeneration]);
  function clearPrompt(){setData(null);setDraft('');setError('');setNotice('');setSaving(false)}
  function matchesWorkspace(result){
    return typeof result?.workspace_generation==='string'&&result.workspace_generation.length>0&&
      (workspaceGeneration==null||result.workspace_generation===workspaceGeneration);
  }
  const workspaceChanged=failure=>failure?.workspace_changed===true||failure?.code==='WORKSPACE_CHANGED';
  async function load(){
    const request=++epoch.current;clearPrompt();setLoading(true);
    try{
      const result=await apiClient('/settings/personality');
      if(!alive.current||epoch.current!==request)return;
      if(!matchesWorkspace(result))throw Object.assign(new Error('The workspace changed. Reopen personality settings after the workspace refreshes.'),{code:'WORKSPACE_CHANGED'});
      setData(result);setDraft(result.prompt);
    }catch(failure){if(alive.current&&epoch.current===request){clearPrompt();setError(failure.message||'Could not read personality settings.')}}
    finally{if(alive.current&&epoch.current===request)setLoading(false)}
  }
  async function save(reset=false){
    if(!data||saving||loading)return;
    const request=++epoch.current;setSaving(true);setError('');setNotice('');
    try{
      const body={...(reset?{reset:true}:{prompt:draft}),expected_revision:data.revision,workspace_generation:data.workspace_generation};
      const result=await apiClient('/settings/personality',body);
      if(!alive.current||epoch.current!==request)return;
      if(!matchesWorkspace(result)||result.workspace_generation!==data.workspace_generation)throw Object.assign(new Error('The workspace changed.'),{code:'WORKSPACE_CHANGED'});
      setData(result);setDraft(result.prompt);setNotice(reset?'Default restored.':result.mode==='off'?'Personality turned off.':'Saved for the next reply.');
    }catch(failure){
      if(!alive.current||epoch.current!==request)return;
      if(workspaceChanged(failure)){clearPrompt();setExpanded(false);void load()}
      else if(failure.status===409)setError('This setting changed elsewhere. Your draft is still here. Reload the saved version before saving again.');
      else{if(failure.status===403||failure.status===423)clearPrompt();setError(failure.message||'Could not save personality.')}
    }
    finally{if(alive.current&&epoch.current===request)setSaving(false)}
  }
  const bytes=new TextEncoder().encode(draft).length,max=data?.max_prompt_bytes||6000,dirty=!!data&&draft!==data.prompt,tooLong=bytes>max;
  const form=<div className={`personality-editor-form ${expanded?'is-expanded':''}`}>
    <label htmlFor={id}>System prompt</label>
    <p className="personality-description">How AIDA speaks, thinks through a problem and pushes back. Changes apply to the next reply.</p>
    <textarea id={id} aria-label="AIDA personality system prompt" value={draft} onChange={event=>{setDraft(event.target.value);setNotice('')}} spellCheck={false} disabled={!data||loading||saving} placeholder={loading?'Reading personality…':'Write AIDA’s personality here. An empty prompt turns the personality off.'}/>
    <div className="personality-meter"><span>{dirty?'Unsaved changes':data?.mode==='custom'?'Your prompt':data?.mode==='off'?'Personality off':'Default persona'}</span><span className={tooLong?'is-over-limit':''}>{bytes.toLocaleString()} / {max.toLocaleString()} bytes</span></div>
    {tooLong&&<p className="personality-error" role="alert">Shorten the prompt before saving.</p>}
    {data?.context_advice?.fits_current_context===false&&<p className="personality-error">The saved prompt exceeds the configured model’s input budget. Shorten it or use a model with more context.</p>}
    {error&&<div className="personality-error" role="alert"><p>{error}</p><button onClick={load} disabled={saving||loading}><RefreshCw size={11}/>Reload saved version</button></div>}
    {notice&&<p className="personality-notice" role="status"><Check size={12}/>{notice}</p>}
    <footer><button onClick={()=>save(true)} disabled={!data||loading||saving||data.mode==='default'&&!dirty}><RotateCcw size={12}/>Restore default</button><button className="personality-save" onClick={()=>save()} disabled={!data||loading||saving||tooLong||!dirty}>{saving?<LoaderCircle size={13}/>:<Save size={13}/>} {saving?'Saving…':'Save prompt'}</button></footer>
    <p className="personality-storage">{demo?'Preview only · changes stay in this tab.':'Stored privately in this encrypted vault.'} {draft.trim()?'':'Saving an empty prompt turns the persona off.'}</p>
  </div>;
  const content=<div className={`personality-content ${view==='guide'?'is-guide':''}`}><InstrumentSegments label="Personality view" options={[{value:'prompt',label:'System prompt'},{value:'guide',label:'Personality guide'}]} value={view} onChange={setView}/>{view==='guide'?<PersonalityGuide onOpenPrompt={()=>setView('prompt')}/>:form}</div>;
  return <section className="personality-settings" aria-label="Personality settings">
    <header><button className="personality-back" onClick={onBack}><ArrowLeft size={12}/>Settings</button><InstrumentButton icon={Expand} label={view==='guide'?'Expand personality guide':'Expand personality editor'} onClick={()=>setExpanded(true)}/></header>
    <div className="personality-title"><h2>Personality</h2><p>Set her voice and judgment.</p></div>
    {expanded?createPortal(<div className="aida-shell is-unified personality-modal-scope"><Modal title="AIDA’s personality" subtitle={view==='guide'?'The full personality guide and examples.':'Your system prompt for local conversations.'} wide onClose={()=>setExpanded(false)}>{content}</Modal></div>,document.body):content}
  </section>;
}
