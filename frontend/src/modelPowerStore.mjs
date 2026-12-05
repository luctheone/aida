const stores=new WeakMap();

/** Only public runtime preferences live here; private and demo scopes never share a store. */
export function createModelPowerStore({apiClient,workspaceGeneration,demo=false}){
  let snapshot={state:demo?{enabled:false,mode:'standby'}:null,pending:false,target:null,error:'',demo,
    endpoints:null,probes:null,probing:false,endpointBusy:false},reading=null,readEpoch=0;
  const listeners=new Set();
  const emit=patch=>{snapshot={...snapshot,...patch};listeners.forEach(listener=>listener());};
  const valid=result=>result&&typeof result.enabled==='boolean'&&result.workspace_generation===workspaceGeneration;
  async function refresh(){
    if(demo||!workspaceGeneration||snapshot.pending)return snapshot.state;
    if(reading)return reading;
    const epoch=++readEpoch;
    reading=Promise.resolve().then(()=>apiClient('/settings/models')).then(result=>{
      if(epoch!==readEpoch)return null;
      if(!valid(result))throw new Error('The workspace changed. Reopen AIDA to change its models.');
      emit({state:result,error:''});return result;
    }).catch(error=>{if(epoch===readEpoch)emit({error:error.message||'Could not read model settings.'});return null;}).finally(()=>{reading=null;});
    return reading;
  }
  async function setEnabled(enabled){
    if(demo||!workspaceGeneration||snapshot.pending||typeof enabled!=='boolean')return false;
    ++readEpoch;emit({pending:true,target:enabled,error:''});
    try{
      const result=await apiClient('/settings/models',{enabled,workspace_generation:workspaceGeneration});
      if(!valid(result))throw new Error('The workspace changed. Reopen AIDA to change its models.');
      emit({state:result});return true;
    }catch(error){emit({error:error.message||'Could not change model settings.'});return false;}
    finally{emit({pending:false,target:null});}
  }
  async function setSetting(patch){
    if(demo||!workspaceGeneration||snapshot.pending||!patch||typeof patch!=='object')return false;
    ++readEpoch;emit({pending:true,target:snapshot.state?.enabled??null,error:''});
    try{
      const result=await apiClient('/settings/models',{...patch,workspace_generation:workspaceGeneration});
      if(!valid(result))throw new Error('The workspace changed. Reopen AIDA to change its models.');
      emit({state:result});return true;
    }catch(error){emit({error:error.message||'Could not change model settings.'});return false;}
    finally{emit({pending:false,target:null});}
  }
  // Endpoint work is separate from the answering gate: adding a metered host, storing a
  // key or probing reachability must never look like a model change.
  const endpointValid=result=>Boolean(result)&&Array.isArray(result.responders)&&result.workspace_generation===workspaceGeneration;
  async function loadEndpoints(){
    if(demo||!workspaceGeneration)return null;
    try{
      const result=await apiClient('/settings/endpoints');
      if(endpointValid(result))emit({endpoints:result,error:''});
      return result;
    }catch(error){emit({error:error.message||'Could not read the endpoint roster.'});return null;}
  }
  async function probeResponders(){
    if(demo||!workspaceGeneration)return null;
    emit({probing:true});
    try{
      const result=await apiClient('/settings/responders');
      if(endpointValid(result)){
        emit({probes:result});
        // The chosen responder's live state belongs to the answering gate too.
        const responder=snapshot.state?.responder;
        if(responder)emit({state:{...snapshot.state,responder:{...responder,responders:result.responders}}});
      }
      return result;
    }catch(error){emit({error:error.message||'Could not check the responders.'});return null;}
    finally{emit({probing:false});}
  }
  async function changeEndpoint(body,{throwOnError=false}={}){
    if(demo||!workspaceGeneration||snapshot.endpointBusy||!body||typeof body!=='object')return null;
    emit({endpointBusy:true,error:''});
    try{
      const result=await apiClient('/settings/endpoints',{...body,workspace_generation:workspaceGeneration});
      if(!endpointValid(result))throw new Error('The workspace changed. Reopen Models.');
      emit({endpoints:result});
      const state=await apiClient('/settings/models',{workspace_generation:workspaceGeneration});
      if(valid(state))emit({state});
      return result;
    }catch(error){emit({error:error.message||'The endpoint change could not be applied.'});if(throwOnError)throw error;return null;}
    finally{emit({endpointBusy:false});}
  }
  return {getSnapshot:()=>snapshot,subscribe:listener=>{listeners.add(listener);return()=>listeners.delete(listener);},
    refresh,setEnabled,setSetting,loadEndpoints,probeResponders,changeEndpoint};
}

export function modelPowerStore(options){
  let scopes=stores.get(options.apiClient);if(!scopes){scopes=new Map();stores.set(options.apiClient,scopes);}
  const key=`${options.demo?'demo':'private'}:${options.workspaceGeneration||''}`;
  if(!scopes.has(key))scopes.set(key,createModelPowerStore(options));
  return scopes.get(key);
}
