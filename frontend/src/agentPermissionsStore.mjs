const stores=new WeakMap();
const switches=new Set(['tools_enabled','file_read','file_list','file_search','code_edit_propose','command_run','browser_use','computer_use']);
const initialPermissions={...Object.fromEntries([...switches].map(key=>[key,false])),selected_folder:null,read_roots:[],edit_roots:[],screen_grant:null};

/** Only public runtime preferences live here; private and demo scopes never share a store. */
export function createAgentPermissionsStore({apiClient,workspaceGeneration,demo=false}){
  let snapshot={state:demo?initialPermissions:null,pending:false,target:null,error:'',demo},reading=null,readEpoch=0;
  const listeners=new Set();
  const emit=patch=>{snapshot={...snapshot,...patch};listeners.forEach(listener=>listener());};
  const valid=result=>result&&typeof result.tools_enabled==='boolean'&&typeof result.file_read==='boolean'&&typeof result.file_list==='boolean'&&typeof result.code_edit_propose==='boolean'&&Array.isArray(result.read_roots)&&Array.isArray(result.edit_roots)&&result.workspace_generation===workspaceGeneration;
  async function refresh(){
    if(demo||!workspaceGeneration||snapshot.pending)return snapshot.state;
    if(reading)return reading;
    const epoch=++readEpoch;
    reading=Promise.resolve().then(()=>apiClient('/tools/permissions')).then(result=>{
      if(epoch!==readEpoch)return null;
      if(!valid(result))throw new Error('The workspace changed. Reopen AIDA to change agent tools.');
      emit({state:result,error:''});return result;
    }).catch(error=>{if(epoch===readEpoch)emit({error:error.message||'Could not read agent tool settings.'});return null;}).finally(()=>{reading=null;});
    return reading;
  }
  async function setPermissions(patch){
    if(demo||!workspaceGeneration||snapshot.pending||!snapshot.state)return false;
    if(Object.entries(patch).some(([key,value])=>switches.has(key)?typeof value!=='boolean':key!=='selected_folder'||(value!==null&&(typeof value!=='string'||!value.startsWith('/')))))return false;
    ++readEpoch;emit({pending:true,target:patch,error:''});
    try{
      const result=await apiClient('/tools/permissions',{...patch,workspace_generation:workspaceGeneration});
      if(!valid(result))throw new Error('The workspace changed. Reopen AIDA to change agent tools.');
      emit({state:result});return true;
    }catch(error){emit({error:error.message||'Could not change agent tool settings.'});return false;}
    finally{emit({pending:false,target:null});}
  }
  return {getSnapshot:()=>snapshot,subscribe:listener=>{listeners.add(listener);return()=>listeners.delete(listener);},refresh,setPermissions,setEnabled:enabled=>setPermissions({tools_enabled:enabled})};
}

export function agentPermissionsStore(options){
  let scopes=stores.get(options.apiClient);if(!scopes){scopes=new Map();stores.set(options.apiClient,scopes);}
  const key=`${options.demo?'demo':'private'}:${options.workspaceGeneration||''}`;
  if(!scopes.has(key))scopes.set(key,createAgentPermissionsStore(options));
  return scopes.get(key);
}
