import React,{useState,useEffect,useMemo,useCallback,useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {ReactFlowProvider} from '@xyflow/react';
import {Search,Plus,Lock,Orbit,Network,ArrowUpRight,X,FileText,Upload,Download,ChevronRight,ChevronDown,Check,Shield,Activity,MoreHorizontal,RefreshCw,LoaderCircle,BookOpen,Settings2,PanelLeftClose,PanelLeft,Scan,Folder,Command,Keyboard,Focus,Database} from 'lucide-react';
import {api,Mark,Button,Modal,NodeEditor,NewNode,ImportPanel,SourcePanel,AuditPanel,ConnectPanel,TYPES,color,pretty,when,humanSpace,contextSpace,isOpenLoop} from './panels';
import EvidenceBoard from './EvidenceBoard';
import {cardWidth,vacantPosition} from './boardModel.mjs';
import AidaOrb from './AidaOrb';
import SearchRecall from './SearchRecall';
import WorkspaceShell from './WorkspaceShell';
import PersonalDesk from './PersonalDesk';
import AidaGate from './AidaGate';
import WorkspaceSettings from './WorkspaceSettings';
import './panels.css';
import './styles.css';
import './reading-surfaces.css';
import './unified-reading.css';
import './unified-board.css';

const EMPTY={nodes:[],edges:[],sources:[],events:[],stats:{}};
const LEGACY_BOARD='robotics-conquest';
const nodeBoard=node=>node.board_id||LEGACY_BOARD;
const initials=s=>(s||'').split(/\s+/).filter(Boolean).map(w=>w[0]).slice(0,2).join('').toUpperCase();
const key=()=>crypto.randomUUID();
const native=!!window.aidaDesktop?.isNative;
const inSpace=(node,name)=>contextSpace(node)===name;
const sessionChanged=()=>Object.assign(new Error('The private workspace changed before this operation finished.'),{code:'AIDA_SESSION_CHANGED'});

function availableCardPosition(position,nodes,type){
  // The selected-anchor fallback has no measured canvas. Reserve conservative
  // card extents, with the same widths and clear-space search as the real board.
  const size=kind=>({width:cardWidth({type:kind}),height:['org','organization','initiative','project'].includes(kind)?280:260});
  const occupied=nodes.filter(node=>node.status!=='archived').map(node=>({x:node.x||0,y:node.y||0,...size(node.type),...(node.image_url||node.image_data)&&!['person','org','organization','initiative','project'].includes(node.type)?{height:410}:{}}));
  return vacantPosition(position,size(type),occupied);
}

function newMemoryContext({nodes,selected,space,placement,type,defaultSpace='Personal'}){
  const chosen=nodes.find(node=>node.id===selected&&node.status!=='archived');
  const target=humanSpace(space)||(chosen?contextSpace(chosen):defaultSpace);
  const beside=node=>({x:Math.round((node.x||0)+340),y:Math.round(node.y||0)});
  let position=chosen&&inSpace(chosen,target)?beside(chosen):placement?.(type);
  if(!position||!Number.isFinite(position.x)||!Number.isFinite(position.y)){
    const members=nodes.filter(node=>node.status!=='archived'&&inSpace(node,target));
    const anchor=members.find(node=>node.title?.toLowerCase()===target.toLowerCase())||members.find(node=>['org','organization','initiative','project'].includes(node.type))||members[0];
    position=anchor?beside(anchor):{x:160,y:160};
  }
  position=availableCardPosition(position,nodes,type);
  return {space:target,tags:[target],x:Math.round(position.x),y:Math.round(position.y)};
}

function matchesMemoryFilter(node,filter){
  return filter==='all'||(filter==='open'?isOpenLoop(node):node.type===filter||node.tags?.includes(filter));
}

function navigationAfterSave(previous,next,filter){
  return {spaceChanged:!!previous&&contextSpace(previous)!==contextSpace(next),filterHides:!!previous&&(previous.type!==next.type||previous.status!==next.status)&&!matchesMemoryFilter(next,filter)};
}

function App(){
  const [status,setStatus]=useState(null),[state,setState]=useState(EMPTY);
  const [mode,setMode]=useState(()=>{const saved=localStorage.getItem('aida-view-v2')||'hud';return saved==='browser'?'agent':saved});
  const [selected,setSelected]=useState(null);
  const [boardId,setBoardId]=useState(LEGACY_BOARD);
  const [focusRequest,setFocusRequest]=useState(0);
  const [space,setSpace]=useState('all'),[filter,setFilter]=useState('all');
  const [query,setQuery]=useState(''),[searchOpen,setSearchOpen]=useState(false),[searchResults,setSearchResults]=useState(null);
  const [modal,setModal]=useState(null),[connection,setConnection]=useState(null),[busy,setBusy]=useState(false);
  const [error,setError]=useState(''),[toast,setToast]=useState(''),[brief,setBrief]=useState(null),[briefOpen,setBriefOpen]=useState(false),[sourceId,setSourceId]=useState(null),[sourceMessage,setSourceMessage]=useState(null);
  const focusRef=useRef(()=>{}),placementRef=useRef(null),entityFocusRef=useRef(null),vaultSessionRef=useRef(0),workspaceGenerationRef=useRef(null),searchRef=useRef(null),attachRef=useRef(0);
  const clearPrivate=useCallback(()=>{vaultSessionRef.current+=1;workspaceGenerationRef.current=null;focusRef.current=()=>{};placementRef.current=null;entityFocusRef.current=null;setState(EMPTY);setBoardId(LEGACY_BOARD);setSelected(null);setQuery('');setSearchResults(null);setSearchOpen(false);setModal(null);setSourceId(null);setSourceMessage(null);setConnection(null);setBrief(null);setBriefOpen(false);setFilter('all');setSpace('all');setToast('');setBusy(false);setError('');},[]);
  const load=useCallback(async()=>{
    let epoch=vaultSessionRef.current;
    try{
      const s=await api('/status');
      if(epoch!==vaultSessionRef.current)return null;
      if(!s.unlocked){clearPrivate();setStatus(s);return s}
      if(!s.workspace_generation)throw sessionChanged();
      if(workspaceGenerationRef.current&&workspaceGenerationRef.current!==s.workspace_generation){clearPrivate();epoch=vaultSessionRef.current;setStatus(null)}
      workspaceGenerationRef.current=s.workspace_generation;
      const d=await api('/state');
      if(epoch!==vaultSessionRef.current)return null;
      if(d.workspace_generation!==s.workspace_generation)throw sessionChanged();
      setState({...EMPTY,...d});setStatus(s);return s;
    }catch{
      if(epoch!==vaultSessionRef.current)return null;
      clearPrivate();setStatus(previous=>previous?{...previous,unlocked:false}:previous);
      setError('The private workspace is unavailable. Reload AIDA to reopen it.');
      return null;
    }
  },[clearPrivate]);
  useEffect(()=>{load().catch(e=>setError(e.message))},[load]);
  // The process opened the vault with this account's credential at launch, so the window
  // attaches instead of asking for a passphrase. Bounded, so a failure cannot loop.
  useEffect(()=>{if(!status||status.unlocked||!status.local_open||attachRef.current>=3)return;attachRef.current+=1;void gate('/vault/open',{})},[status]);
  useEffect(()=>{localStorage.setItem('aida-view-v2',mode)},[mode]);
  useEffect(()=>{if(!status?.unlocked)return;let disposed=false,checking=false;async function check(){if(disposed||checking)return;checking=true;const epoch=vaultSessionRef.current;try{const s=await api('/status');if(!disposed&&epoch===vaultSessionRef.current){if(!s.unlocked){clearPrivate();setStatus(s)}else if(!s.workspace_generation||s.workspace_generation!==workspaceGenerationRef.current){clearPrivate();setStatus(null);void load()}else{setStatus(s);setState(previous=>({...previous,stats:{...previous.stats,semantic_index:s.semantic_index,agent_activity:s.agent_activity}}))}}}catch{if(!disposed&&epoch===vaultSessionRef.current){clearPrivate();setStatus(s=>({...s,unlocked:false}));setError('AIDA is unavailable. Reload the workspace to continue.')}}finally{checking=false}}const timer=setInterval(check,12000);const visible=()=>document.visibilityState==='visible'&&check();document.addEventListener('visibilitychange',visible);return()=>{disposed=true;clearInterval(timer);document.removeEventListener('visibilitychange',visible)}},[status?.unlocked,clearPrivate,load]);
  useEffect(()=>{if(!toast)return;const timer=setTimeout(()=>setToast(''),4500);return()=>clearTimeout(timer)},[toast]);
  useEffect(()=>{const handle=e=>{if((e.metaKey||e.ctrlKey)&&e.key==='k'){e.preventDefault();setSearchOpen(true);searchRef.current?.focus()}if(e.key==='Escape'){if(modal){setModal(null)}else if(connection){setConnection(null)}else if(briefOpen){setBriefOpen(false)}else if(searchOpen){setSearchOpen(false)}else setSelected(null)}if((e.metaKey||e.ctrlKey)&&e.key==='1'){e.preventDefault();setMode('hud')}if((e.metaKey||e.ctrlKey)&&e.key==='2'){e.preventDefault();setMode('board')}if((e.metaKey||e.ctrlKey)&&e.key==='3'){e.preventDefault();setMode('agent')}};window.addEventListener('keydown',handle);return()=>window.removeEventListener('keydown',handle)},[modal,connection,briefOpen,searchOpen]);
  useEffect(()=>{if(!status?.unlocked||query.length<2){setSearchResults(null);return}let cancelled=false;const epoch=vaultSessionRef.current;const timer=setTimeout(()=>api(`/search?q=${encodeURIComponent(query)}`).then(r=>!cancelled&&epoch===vaultSessionRef.current&&setSearchResults(r)).catch(e=>!cancelled&&epoch===vaultSessionRef.current&&setError(e.message)),300);return()=>{cancelled=true;clearTimeout(timer)}},[query,status?.unlocked]);
  async function operation(fn,message,{allowPassphrasePrompt=false}={}){
    const epoch=vaultSessionRef.current;setBusy(true);setError('');
    try{
      const result=await fn();
      if(epoch!==vaultSessionRef.current)throw sessionChanged();
      if(allowPassphrasePrompt&&result?.passphrase_required)return result;
      const snapshot=await load();
      if(epoch!==vaultSessionRef.current||!snapshot)throw sessionChanged();
      if(message)setToast(message);return result;
    }catch(e){
      if(epoch===vaultSessionRef.current&&e?.code!=='AIDA_SESSION_CHANGED')setError(e.message);
      throw epoch===vaultSessionRef.current?e:sessionChanged();
    }finally{if(epoch===vaultSessionRef.current)setBusy(false)}
  }
  async function gate(path,body){clearPrivate();try{await operation(()=>api(path,body))}catch{}}
  async function nativeUnlock(){clearPrivate();try{return await operation(()=>window.aidaDesktop.unlock(),undefined,{allowPassphrasePrompt:true})}catch{}}
  async function leaveDemo(){
    clearPrivate();setStatus(previous=>previous?{...previous,unlocked:false}:previous);
    const epoch=vaultSessionRef.current;setBusy(true);
    try{await api('/demo/close',{});if(epoch===vaultSessionRef.current)await load()}
    catch(e){if(epoch===vaultSessionRef.current)setError(e.message)}
    finally{if(epoch===vaultSessionRef.current)setBusy(false)}
  }
  async function saveNode(n){try{
    const epoch=vaultSessionRef.current,previous=state.nodes.find(node=>node.id===n.id);
    const {spaceChanged,filterHides}=navigationAfterSave(previous,n,filter);
    const result=await operation(()=>api('/nodes',{...n,workspace_generation:workspaceGenerationRef.current}),'Saved');
    if(epoch!==vaultSessionRef.current||(!spaceChanged&&!filterHides))return;
    const saved=result?.node||result||n;
    if(saved.status==='archived'){entityFocusRef.current=null;setSelected(null);return}
    if(spaceChanged)setSpace(contextSpace(saved));
    if(filterHides)setFilter('all');
    requestEntityFocus(saved.id||n.id);
    setMode('board');setSelected(saved.id||n.id);
  }catch{}}
  async function sceneApi(path,payload,method,options){
    const epoch=vaultSessionRef.current,generation=workspaceGenerationRef.current;
    if(payload&&payload.workspace_generation!==generation)throw sessionChanged();
    const result=await api(path,payload,method,options);
    if(epoch!==vaultSessionRef.current||generation!==workspaceGenerationRef.current||result.workspace_generation!==generation)throw sessionChanged();
    if(result.nodes?.length)setState(previous=>{const changed=new Map(result.nodes.map(node=>[node.id,node]));return {...previous,nodes:[...previous.nodes.map(node=>{const next=changed.get(node.id);changed.delete(node.id);return next&&next.revision>node.revision?next:node;}),...changed.values()]};});
    return result;
  }
  async function move(id,p){const n=state.nodes.find(n=>n.id===id);if(!n)return;const epoch=vaultSessionRef.current;try{const result=await api('/nodes',{...n,workspace_generation:workspaceGenerationRef.current,x:Math.round(p.x),y:Math.round(p.y)});if(epoch===vaultSessionRef.current)setState(s=>({...s,nodes:s.nodes.map(item=>item.id===id?result:item)}))}catch(e){if(epoch===vaultSessionRef.current){setError(e.message);await load()}}}
  async function changePresentation(id,presentation,position){const n=state.nodes.find(n=>n.id===id);if(!n)return;const epoch=vaultSessionRef.current;try{const result=await api('/nodes',{...n,workspace_generation:workspaceGenerationRef.current,presentation,...(Number.isFinite(position?.x)&&Number.isFinite(position?.y)?{x:Math.round(position.x),y:Math.round(position.y)}:{})});if(epoch===vaultSessionRef.current)setState(s=>({...s,nodes:s.nodes.map(item=>item.id===id?result:item)}))}catch(e){if(epoch===vaultSessionRef.current){setError(e.message);await load()}}}
  async function create(n){try{
    const epoch=vaultSessionRef.current;
    const context=newMemoryContext({nodes:boardNodes,selected,space,placement:placementRef.current,type:n.type,defaultSpace:activeBoardId===LEGACY_BOARD?'Personal':activeBoard?.name});
    const draft={...n,...context,tags:[...new Set([...context.tags,...(n.tags||[]).map(humanSpace).filter(Boolean)])],id:key(),board_id:activeBoardId};
    const result=await operation(()=>api('/nodes',{...draft,workspace_generation:workspaceGenerationRef.current}),'Added');
    if(epoch!==vaultSessionRef.current)return;
    const id=result?.node?.id||result?.id||draft.id;
    requestEntityFocus(id);
    if(!matchesMemoryFilter(draft,filter))setFilter('all');
    if(space!=='all'&&!inSpace(draft,space))setSpace(context.space);
    setMode('board');setSearchOpen(false);setModal(null);setSelected(id);
  }catch{}}
  async function writeBoardNode(draft,isNew=false){
    const epoch=vaultSessionRef.current,generation=workspaceGenerationRef.current,board=activeBoardId;
    const payload=isNew?{type:'note',status:'active',sensitivity:activeBoard?.sensitivity||'private',asserted_by:'user',source_ids:[],...draft,id:key(),board_id:board,space:draft.space||activeBoard?.name||'Personal'}:draft;
    try{
      const result=await api('/nodes',{...payload,workspace_generation:generation});
      if(epoch!==vaultSessionRef.current||generation!==workspaceGenerationRef.current)throw sessionChanged();
      setState(previous=>({...previous,nodes:previous.nodes.some(node=>node.id===result.id)?previous.nodes.map(node=>node.id===result.id?result:node):[...previous.nodes,result]}));
      return result;
    }catch(failure){if(epoch===vaultSessionRef.current&&(failure.status===409||failure.workspace_changed))await load();throw failure}
  }
  async function saveEdge(label){if(!connection)return;try{const old=state.edges.find(e=>e.id===connection.id);await operation(()=>api('/edges',{...(old||{}),id:old?.id||key(),from_id:connection.source,to_id:connection.target,label,...(!old?{status:'active'}:{}),source_ids:old?.source_ids||[],workspace_generation:workspaceGenerationRef.current}),'Connection saved');setConnection(null)}catch{}}
  async function removeEdge(){if(!connection?.id)return;try{await operation(()=>api(`/edges/${connection.id}`,undefined,'DELETE'),'Connection removed');setConnection(null)}catch{}}
  async function archive(id){const n=state.nodes.find(n=>n.id===id);if(!n)return;try{await operation(()=>api('/nodes',{...n,status:'archived',workspace_generation:workspaceGenerationRef.current}),'Archived');setSelected(null)}catch{}}
  async function importSource(data){try{await operation(()=>api('/import',data),'Source imported');setModal(null)}catch{}}
  async function backup(){const epoch=vaultSessionRef.current;try{await operation(()=>api('/backup',{}));if(epoch===vaultSessionRef.current)setToast('Encrypted backup saved on this Mac.')}catch{}}
  async function briefing(){const epoch=vaultSessionRef.current;setBriefOpen(true);try{const result=await api('/briefing');if(epoch===vaultSessionRef.current)setBrief(result)}catch(e){if(epoch===vaultSessionRef.current)setError(e.message)}}
  async function changeRepository(action,fields){
    const epoch=vaultSessionRef.current,generation=workspaceGenerationRef.current;
    try{
      const result=await api('/repository',{...fields,action,revision:state.repository.revision,workspace_generation:generation});
      if(epoch!==vaultSessionRef.current||result.workspace_generation!==generation)throw sessionChanged();
      setState(previous=>previous.repository?.revision>result.repository.revision?previous:{...previous,repository:result.repository});
      return result.item;
    }catch(error){
      if(epoch===vaultSessionRef.current&&(error.status===409||error.workspace_changed))await load();
      throw error;
    }
  }
  const activeBoard=state.repository?.boards.find(board=>board.id===boardId)||state.repository?.boards[0];
  const activeBoardId=activeBoard?.id||LEGACY_BOARD;
  const allNodes=useMemo(()=>state.nodes.filter(n=>n.status!=='archived'),[state.nodes]);
  const boardNodes=useMemo(()=>allNodes.filter(node=>nodeBoard(node)===activeBoardId),[allNodes,activeBoardId]);
  const allNodeIds=useMemo(()=>boardNodes.map(node=>node.id),[boardNodes]);
  const boardEdges=useMemo(()=>{const ids=new Set(allNodeIds);return state.edges.filter(edge=>ids.has(edge.from_id)&&ids.has(edge.to_id))},[state.edges,allNodeIds]);
  const spaces=useMemo(()=>{const counts={};boardNodes.forEach(n=>{const name=contextSpace(n);counts[name]=(counts[name]||0)+1});return Object.entries(counts).sort((a,b)=>a[0].localeCompare(b[0])).map(([name,count])=>{const mark=boardNodes.find(n=>contextSpace(n)===name&&n.title?.toLowerCase()===name.toLowerCase()&&(n.image_data||n.image_url))||boardNodes.find(n=>contextSpace(n)===name&&['org','organization','project','initiative'].includes(n.type)&&(n.image_data||n.image_url));return {id:name,name,count,image_data:mark?.image_data,image_url:mark?.image_url}})},[boardNodes]);
  const visibleNodes=useMemo(()=>boardNodes.filter(n=>(space==='all'||inSpace(n,space))&&(filter!=='open'||isOpenLoop(n))),[boardNodes,space,filter]);
  const visibleState=useMemo(()=>({...state,nodes:visibleNodes,edges:boardEdges}),[state,visibleNodes,boardEdges]);
  const chosen=allNodes.find(n=>n.id===selected),isDemo=state.stats?.mode==='demo'||status?.demo,deployed=!!status?.hosted;
  const user=allNodes.find(n=>n.type==='person'&&/^(you|me)$/i.test(n.title));
  const recent=useMemo(()=>[...allNodes].sort((a,b)=>(b.recorded_at||'').localeCompare(a.recorded_at||'')).slice(0,4),[allNodes]);
  const viewFilter=filter==='open'?'all':filter;
  const connectionRecord=state.edges.find(edge=>edge.id===connection?.id);
  useEffect(()=>{
    const id=entityFocusRef.current;
    if(!id||mode!=='board'||selected!==id||!visibleState.nodes.some(node=>node.id===id))return;
    if(focusRef.current(id)===true)entityFocusRef.current=null;
  },[mode,selected,visibleState.nodes,filter,space,focusRequest,activeBoardId]);
  function requestEntityFocus(id){entityFocusRef.current=id;setFocusRequest(value=>value+1)}
  function chooseSpace(value){setSpace(value);setSelected(null);setFilter('all')}
  function sourceLibrary(id=null,message=null){setSourceId(id);setSourceMessage(message);setModal('sources')}
  function chooseBoard(id){
    if(!state.repository?.boards.some(board=>board.id===id))return;
    setBoardId(id);setSelected(null);setSpace('all');setFilter('all');setConnection(null);setMode('board');
    entityFocusRef.current=null;
  }
  function followMemory(id){revealMemory(id);setMode('board')}
  function revealMemory(id){
    const node=allNodes.find(node=>node.id===id);
    if(node)setBoardId(nodeBoard(node));
    requestEntityFocus(id);setSelected(id);setSpace('all');setFilter('all');
  }
  function selectResult(r){const n=r.record||r;if(r.kind==='chunk'){sourceLibrary(n.source_id,n.message_id||null)}else revealMemory(n.id);setQuery('');setSearchOpen(false)}
  if(!status)return <div className="app-loading"><Mark large/><span>{error||'Opening AIDA'}</span>{error&&<Button onClick={()=>load().catch(e=>setError(e.message))}>Retry</Button>}</div>;
  if(!status.unlocked)return <AidaGate native={native} status={status} run={gate} busy={busy} error={error} onNativeUnlock={nativeUnlock}/>;
  return <WorkspaceShell key={status.workspace_generation} mode={mode} className="is-desk is-unified" onModeChange={setMode} space={space} spaces={spaces} onSpaceChange={chooseSpace} onAdd={()=>setModal('new')} onSources={()=>sourceLibrary()} onSettings={()=>setModal('settings')} busy={busy} native={native} deployed={deployed}
    status={isDemo?'Fictional example':busy?'Saving…':status.semantic_index?.state==='warming'?'Indexing…':null}
    searchOpen={searchOpen} onSearchOpenChange={setSearchOpen}
    searchContent={<div className="workspace-search"><Search size={16}/><input ref={searchRef} aria-label="Search vault" placeholder="Search people, boards and sources" role="combobox" aria-expanded={!!query} aria-autocomplete="list" onKeyDown={e=>{if(e.key==='ArrowDown'&&query){e.preventDefault();document.querySelector('[data-recall-index="0"]')?.focus()}}} value={query} onChange={e=>setQuery(e.target.value)}/>{query&&<SearchRecall query={query} results={searchResults} sources={state.sources} onSelect={selectResult} onClose={()=>{setSearchOpen(false);searchRef.current?.focus()}}/>}</div>}
    overlays={<>
    {error&&<div className="error-toast" role="alert"><span>{error}</span><button className="icon-button" onClick={()=>setError('')} aria-label="Dismiss error"><X size={13}/></button></div>}{toast&&<div className="toast" role="status"><Check size={14}/>{toast}</div>}
    {modal==='new'&&<NewNode onClose={()=>setModal(null)} onCreate={create} busy={busy}/>}{modal==='import'&&<ImportPanel onClose={()=>setModal(null)} onImport={importSource} busy={busy}/>}{modal==='sources'&&<SourcePanel state={state} initialSource={sourceId} initialMessage={sourceMessage} onClose={()=>{setModal(null);setSourceId(null);setSourceMessage(null)}} onImport={()=>setModal('import')}/>}{modal==='audit'&&<AuditPanel state={state} onClose={()=>setModal(null)}/>}{connection&&<ConnectPanel from={state.nodes.find(n=>n.id===connection.source)} to={state.nodes.find(n=>n.id===connection.target)} onClose={()=>setConnection(null)} onSave={saveEdge} onDelete={removeEdge} edge={connectionRecord} onSource={(id,rawId)=>{setConnection(null);sourceLibrary(id,rawId)}} initialLabel={connectionRecord?.label??connection.label} existing={!!connection.id} busy={busy}/>}
    {modal==='settings'&&<Modal title="Settings" onClose={()=>setModal(null)}><WorkspaceSettings workspaceGeneration={status.workspace_generation} demo={isDemo} deployed={deployed} sourceCount={state.sources.length} busy={busy} onImport={()=>setModal('import')} onSources={()=>sourceLibrary()} onAudit={()=>setModal('audit')} onBackup={backup} onDataFolder={native?()=>window.aidaDesktop.revealDataFolder():undefined} onAttention={()=>{setModal(null);briefing()}} onRefresh={()=>load().then(snapshot=>snapshot?.unlocked&&setToast('Refreshed'))} onLeaveDemo={leaveDemo}/></Modal>}
    {briefOpen&&<Modal title="Attention" subtitle="Recorded dates and open questions." onClose={()=>setBriefOpen(false)} wide><div className="brief-content">{!brief?<LoaderCircle className="spin"/>:<div className="brief-blocks">{Object.entries(brief).filter(([k,v])=>Array.isArray(v)&&k!=='rules').map(([name,items])=><section key={name}><span className="section-kicker">{pretty(name)}</span>{items.length?items.map((item,i)=><button key={item.id||i} onClick={()=>{const id=item.node?.id||item.id;if(allNodes.some(n=>n.id===id)){requestEntityFocus(id);setSpace('all');setFilter('all');setSelected(id);setBriefOpen(false)}}}><strong>{item.title||item.node?.title||item.action||'Open record'}</strong><p>{item.node?.body||item.body||item.reason}</p>{item.reasons&&<small>{item.reasons.map(r=>r.label).join(' · ')}</small>}</button>):<p className="muted">No entries.</p>}</section>)}</div>}</div></Modal>}
    </>}
  >
    <section className="canvas-surface"><PersonalDesk deployed={deployed} activeBoardId={activeBoardId} workspaceGeneration={status.workspace_generation} state={visibleState} repositoryState={state} workbenchObscured={!!(modal||connection||briefOpen||searchOpen)} mode={mode} onModeChange={setMode} selected={selected} onSelect={setSelected} filter={viewFilter} setFilter={setFilter} busy={busy} space={space} spaces={spaces} onSpaceChange={chooseSpace} onBoard={()=>setMode('board')} onOpenMemory={followMemory} onRepositorySelect={revealMemory} onSources={sourceLibrary} onAudit={()=>setModal('audit')} onSearch={()=>setSearchOpen(true)} onSettings={()=>setModal('settings')} onAdd={()=>setModal('new')} onAttention={briefing} onRefresh={()=>load()} demo={isDemo} deployed={deployed}
      repositoryActions={{onInitYou:()=>changeRepository('init_you',{}),onCreateArea:fields=>changeRepository('create_area',fields),onCreateFolder:fields=>changeRepository('create_folder',fields),onCreateBoard:fields=>changeRepository('create_board',fields),onRenameFolder:fields=>changeRepository('rename_folder',fields),onRenameBoard:fields=>changeRepository('rename_board',fields),onMoveFolder:fields=>changeRepository('move_folder',fields),onMoveBoard:fields=>changeRepository('move_board',fields),onOpenBoard:chooseBoard}}
      settingsContent={<WorkspaceSettings workspaceGeneration={status.workspace_generation} demo={isDemo} deployed={deployed} sourceCount={state.sources.length} busy={busy} presence={status.agent} onImport={()=>setModal('import')} onSources={()=>sourceLibrary()} onAudit={()=>setModal('audit')} onBackup={backup} onDataFolder={native?()=>window.aidaDesktop.revealDataFolder():undefined} onAttention={briefing} onRefresh={()=>load().then(snapshot=>snapshot?.unlocked&&setToast('Refreshed'))} onLeaveDemo={leaveDemo}/>}
      board={<ReactFlowProvider key={activeBoardId}><EvidenceBoard sceneApi={sceneApi} sceneNodes={boardNodes} sceneEdges={state.edges.filter(edge=>boardNodes.some(node=>node.id===edge.from_id)&&boardNodes.some(node=>node.id===edge.to_id))} workspaceGeneration={status.workspace_generation} onCreateBoardNode={draft=>writeBoardNode(draft,true)} onUpdateBoardNode={writeBoardNode} onArchiveBoardNode={node=>writeBoardNode({...node,status:'archived'})} state={visibleState} allNodeIds={allNodeIds} selected={selected} onSelect={setSelected} onMove={move} onPresentationChange={changePresentation} onConnect={c=>c.source!==c.target&&setConnection(c)} filter={viewFilter} query="" focusRef={focusRef} placementRef={placementRef} onAdd={()=>setModal('new')} repository={state.repository} boardId={activeBoardId} onBoardChange={chooseBoard} boardSwitchDisabled={busy}/></ReactFlowProvider>}
      inspector={chosen?<NodeEditor onSelect={revealMemory} onSource={sourceLibrary} node={chosen} state={state} onSave={saveNode} onClose={()=>setSelected(null)} onDelete={archive} busy={busy}/>:null}
    /></section>
  </WorkspaceShell>
}
createRoot(document.getElementById('root')).render(<App/>);
