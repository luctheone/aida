import {useCallback,useEffect,useRef,useState} from 'react';

const EMPTY_BROWSER={tabs:[],activeId:null,sharedTabId:null,sharedUntil:null};
const EMPTY_COMPUTER={target:null};

export function useWorkbench({demo=false,workspaceGeneration,permissions}){
  const desktop=window.aidaDesktop;
  const available=Boolean(!demo&&desktop?.workbench);
  const [browser,setBrowser]=useState(EMPTY_BROWSER),[computer,setComputer]=useState(EMPTY_COMPUTER);
  const [folderPending,setFolderPending]=useState(false),[folderError,setFolderError]=useState('');
  const lifecycle=useRef(0);
  const epochRef=useRef({generation:workspaceGeneration,available});
  epochRef.current={generation:workspaceGeneration,available};
  const command=useCallback(async(name,payload)=>{
    if(!available||epochRef.current.generation!==workspaceGeneration)throw new Error('This control is available in the private Mac workspace.');
    const epoch=lifecycle.current;
    const result=await desktop.workbench(name,payload);
    if(epoch!==lifecycle.current||epochRef.current.generation!==workspaceGeneration)return null;
    if(Array.isArray(result?.tabs))setBrowser(result);
    if(result&&Object.hasOwn(result,'target'))setComputer(result);
    return result;
  },[available,desktop,workspaceGeneration]);
  useEffect(()=>{
    ++lifecycle.current;
    setBrowser(EMPTY_BROWSER);setComputer(EMPTY_COMPUTER);setFolderPending(false);setFolderError('');
    if(!available)return;
    const epoch=lifecycle.current;
    const unsubscribe=desktop.onWorkbenchState?.(state=>{
      if(epoch!==lifecycle.current||epochRef.current.generation!==workspaceGeneration)return;
      if(state.browser)setBrowser(state.browser);
      if(state.computer)setComputer(state.computer);
    });
    void command('browserState').catch(()=>{});
    void command('computerState').catch(()=>{});
    return ()=>{
      ++lifecycle.current;
      unsubscribe?.();
      void desktop.workbench('release').catch(()=>{});
    };
  },[available,command,desktop,workspaceGeneration]);
  async function chooseFolder(){
    if(!available||folderPending||permissions.pending)return;
    const epoch=lifecycle.current;
    setFolderPending(true);setFolderError('');
    try{
      const choice=await command('chooseFolder');
      if(!choice||epoch!==lifecycle.current)return;
      if(!await permissions.setPermissions({selected_folder:choice.path}))throw new Error('The folder selection could not be saved.');
    }catch(error){
      if(epoch===lifecycle.current)setFolderError(error.message||'Could not open the folder picker.');
    }finally{
      if(epoch===lifecycle.current)setFolderPending(false);
    }
  }
  return {available,command,browser,computer,folderPending,folderError,chooseFolder};
}
