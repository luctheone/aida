import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {ArrowUpRight,BookOpen,ChevronDown,ChevronLeft,ChevronRight,FileText,MoreHorizontal,PenLine,Pin,PinOff,Plus,RefreshCw,Search,Settings2,ShieldCheck,Shirt,X,LayoutGrid} from 'lucide-react';
import AidaOrb from './AidaOrb';
import AidaSigil from './AidaSigil';
import MemoryRepository from './MemoryRepository';
import YouRepository from './YouRepository';
import {boardViewContext} from './youModel.mjs';
import ChatDock from './ChatDock';
import OrbWardrobe,{useOrbAppearance} from './OrbWardrobe';
import {createCompanionBridge,publishCompanionProjection} from './orb/companionBridge.mjs';
import {contextSpace,pretty} from './panels';
import {cardSummary} from './boardModel.mjs';
import {InstrumentButton,InstrumentSegments} from './DashboardControls';
import AgentPermissions,{useAgentPermissions} from './AgentPermissions';
import AgentView from './AgentView';
import {useWorkbench} from './useWorkbench.mjs';
import './personal-desk.css';
import './unified-workspace.css';
import './workbench.css';

const protectedRecord=node=>['sensitive','restricted'].includes(node?.sensitivity);
const date=value=>value&&Number.isFinite(Date.parse(value))?new Date(value).toLocaleDateString('en-SG',{timeZone:'Asia/Singapore',day:'numeric',month:'short'}):'Undated';

export default function PersonalDesk({state,repositoryState=state,repositoryActions,selected,onSelect,space='all',spaces=[],onSpaceChange,onModeChange,onBoard,onOpenMemory,onRepositorySelect,onSources,onAudit,onSearch,onSettings,onAdd,onAttention,onRefresh,settingsContent,busy=false,filter='all',setFilter,demo=false,deployed=false,mode='hud',board,inspector,chatProvider,apiClient,workspaceGeneration,workbenchObscured=false,activeBoardId}){
  const [leftTab,setLeftTab]=useState('memory'),[detailTab,setDetailTab]=useState('context'),[editing,setEditing]=useState(false),[now,setNow]=useState(Date.now),[repositoryExpanded,setRepositoryExpanded]=useState(false),[controlsHost,setControlsHost]=useState(null);
  const [appearance,setAppearance]=useOrbAppearance({demo});
  const [permissionsOpen,setPermissionsOpen]=useState(false);
  // ChatDock owns the responder/model pick; the agent surface reads it back so both views ask the same thing.
  const [deskModel,setDeskModel]=useState({});
  const scope=workspaceGeneration||state.workspace_generation;
  const permissions=useAgentPermissions({apiClient,workspaceGeneration:scope,demo});
  const workbench=useWorkbench({demo,workspaceGeneration:scope,permissions});
  const [wardrobeOpen,setWardrobeOpen]=useState(false),[selectedAccessory,setSelectedAccessory]=useState(null);
  const companionBridge=useMemo(()=>createCompanionBridge(window.aidaDesktop,{demo}),[demo]);
  const companionScope=useRef(null);
  const [companionReady,setCompanionReady]=useState(false);
  const [repositoryUi,setRepositoryUi]=useState({folder:'repository',view:'files',query:''});
  // The workspace remounts on vault/session generation changes. Stats polling
  // replaces repositoryState, but must not reset this workspace's graph view.
  const repositoryCacheScope=useRef({});
  const [leftOpen,setLeftOpen]=useState(()=>!window.matchMedia('(max-width:900px)').matches),[rightOpen,setRightOpen]=useState(()=>!window.matchMedia('(max-width:900px)').matches);
  const [leftPinned,setLeftPinned]=useState(false),[rightPinned,setRightPinned]=useState(false),[zoomed,setZoomed]=useState(false),[chatActivity,setChatActivity]=useState(null);
  const report=state.stats?.agent_activity;
  useEffect(()=>{
    let active=true;companionScope.current=null;setCompanionReady(false);
    if(!companionBridge.supported){setCompanionReady(true);return}
    companionBridge.status().then(result=>{if(active&&result.appearance)setAppearance(result.appearance)}).catch(()=>{}).finally(()=>{
      if(active){companionScope.current=companionBridge;setCompanionReady(true)}
    });
    return()=>{active=false;companionScope.current=null};
  },[companionBridge,setAppearance]);
  useEffect(()=>{
    if(!companionReady)return;
    let mode='idle';
    if(state?.locked||state?.stats?.semantic_index?.state==='locked')mode='locked';
    else if(chatActivity){mode=/speaking|playing/i.test(chatActivity)?'speaking':/listening|microphone/i.test(chatActivity)?'listening':'working'}
    else if(busy||(report?.mode&&report.mode!=='idle'&&Date.parse(report.expires_at)>now))mode='working';
    Promise.resolve(publishCompanionProjection(companionBridge,companionScope.current,{mode,appearance})).catch(()=>{});
  },[companionReady,companionBridge,appearance,chatActivity,busy,report,now,state?.locked,state?.stats?.semantic_index?.state]);
  useEffect(()=>{if(!wardrobeOpen)return;const close=event=>{if(event.key==='Escape'){setWardrobeOpen(false);setSelectedAccessory(null)}};window.addEventListener('keydown',close);return()=>window.removeEventListener('keydown',close)},[wardrobeOpen]);
  const progress=chatActivity||(report?.mode&&report.mode!=='idle'&&Date.parse(report.expires_at)>now?report.message:null);
  useEffect(()=>{const end=Date.parse(report?.expires_at);if(!Number.isFinite(end))return;const timer=setTimeout(()=>setNow(Date.now()),Math.max(0,Math.min(end-Date.now()+5,305000)));return()=>clearTimeout(timer)},[report?.expires_at]);
  const autoClosed=useRef({left:false,right:false}),responsiveClosed=useRef({left:false,right:false}),previousZoom=useRef(false);
  useEffect(()=>{if(selected){setLeftTab(previous=>previous==='you'?'you':'context');setLeftOpen(true)}setDetailTab('context');setEditing(false)},[selected]);
  useEffect(()=>{
    if(zoomed===previousZoom.current)return;
    previousZoom.current=zoomed;
    if(zoomed){if(!leftPinned&&leftOpen){autoClosed.current.left=true;setLeftOpen(false)}if(!rightPinned&&rightOpen){autoClosed.current.right=true;setRightOpen(false)}}
    else{if(autoClosed.current.left)setLeftOpen(true);if(autoClosed.current.right)setRightOpen(true);autoClosed.current={left:false,right:false}}
  },[zoomed,leftPinned,rightPinned,leftOpen,rightOpen]);
  useEffect(()=>{
    const query=window.matchMedia('(max-width:900px)');
    const changed=()=>{
      if(query.matches){
        if(!leftPinned)setLeftOpen(previous=>{responsiveClosed.current.left=previous;return false});
        if(!rightPinned)setRightOpen(previous=>{responsiveClosed.current.right=previous;return false});
      }else{
        if(responsiveClosed.current.left)setLeftOpen(true);
        if(responsiveClosed.current.right)setRightOpen(true);
        responsiveClosed.current={left:false,right:false};
      }
    };
    if(query.matches)changed();query.addEventListener('change',changed);
    return()=>query.removeEventListener('change',changed);
  },[leftPinned,rightPinned]);
  const viewChanged=useCallback(view=>setZoomed(view.zoomed),[]);
  // The curtains belong to the desk, not to a view: entering Agent closes them without forgetting
  // where they were, so leaving restores the sheets exactly as the operator had them.
  const showLeft=leftOpen&&mode!=='agent',showRight=rightOpen&&mode!=='agent';
  const toggleLeft=()=>{autoClosed.current.left=false;responsiveClosed.current.left=false;if(!leftOpen&&window.matchMedia('(max-width:900px)').matches&&!rightPinned)setRightOpen(false);setLeftOpen(value=>!value)};
  const toggleRight=()=>{autoClosed.current.right=false;responsiveClosed.current.right=false;if(!rightOpen&&window.matchMedia('(max-width:900px)').matches&&!leftPinned)setLeftOpen(false);setRightOpen(value=>!value)};
  const openChat=()=>{autoClosed.current.right=false;responsiveClosed.current.right=false;setRightOpen(true);if(window.matchMedia('(max-width:900px)').matches&&!leftPinned)setLeftOpen(false)};
  const openPermissions=()=>{setPermissionsOpen(true);setWardrobeOpen(false);setLeftTab('settings');setLeftOpen(true);if(window.matchMedia('(max-width:900px)').matches&&!rightPinned)setRightOpen(false)};
  const togglePanels=()=>{autoClosed.current={left:false,right:false};responsiveClosed.current={left:false,right:false};const next=!(leftOpen||rightOpen);setLeftOpen(next);setRightOpen(next)};
  const reveal=id=>{if(onRepositorySelect)onRepositorySelect(id);else onSelect(id);setLeftTab('context');setLeftOpen(true);setEditing(false);setRepositoryExpanded(false)};
  const openRepositoryBoard=id=>{repositoryActions?.onOpenBoard?.(id);setRepositoryExpanded(false)};
  const openPersonalBoard=id=>{openRepositoryBoard(id);if(window.matchMedia('(max-width:1200px)').matches&&!rightPinned)setRightOpen(false)};
  const viewContext=mode==='board'?boardViewContext(repositoryState.repository,activeBoardId):null;
  const repositoryProps={...repositoryActions,onOpenBoard:repositoryActions?.onOpenBoard?openRepositoryBoard:undefined,state:repositoryState,onSelect:reveal,onSource:id=>onSources(id),uiState:repositoryUi,onUiStateChange:setRepositoryUi,cacheScope:repositoryCacheScope.current};
  const nodes=repositoryState.nodes||[],chosen=nodes.find(node=>node.id===selected)||null;
  const related=useMemo(()=>{if(!chosen)return [];const ids=new Set((repositoryState.edges||[]).filter(edge=>edge.status!=='archived'&&(edge.from_id===chosen.id||edge.to_id===chosen.id)).map(edge=>edge.from_id===chosen.id?edge.to_id:edge.from_id));return nodes.filter(node=>ids.has(node.id)&&!protectedRecord(node)).slice(0,8)},[chosen,nodes,repositoryState.edges]);
  const sources=(repositoryState.sources||[]).filter(source=>chosen?.source_ids?.includes(source.id));
  const choose=id=>{onSelect(id);setLeftTab('context');setLeftOpen(true);setEditing(false)};
  const changeMode=value=>{if(onModeChange)onModeChange(value);else if(value==='board')onBoard()};
  const cite=citation=>{if(nodes.some(node=>node.id===citation.record_id))reveal(citation.record_id);else{const id=citation.citations?.[0]?.source_id||citation.record_id;if((repositoryState.sources||[]).some(source=>source.id===id))onSources(id)}};
  return <div className={`personal-desk unified-desk ${leftOpen?'left-open':''} ${rightOpen?'right-open':''} ${mode==='board'?'is-board-view':''} ${mode==='agent'?'is-agent-view':''} ${leftTab==='you'?'is-you-view':''}`} style={{'--desk-left-gap':showLeft?'var(--desk-panel-left)':'0px','--desk-right-gap':showRight?'var(--desk-panel-right)':'0px'}}>
    <div className="desk-chassis">
      <main className="desk-core" aria-label={mode==='board'?'Working board':mode==='agent'?'Agent harness':'AIDA instrument'}>
        <div className="desk-view-nav">{mode==='agent'?null:<><AidaSigil size={24}/><InstrumentSegments label="Workspace view" value={mode} options={[{value:'hud',label:'Desk'},{value:'board',label:'Board'},{value:'agent',label:'Agent'}]} onChange={changeMode}/><button type="button" className={`desk-wardrobe-toggle ${wardrobeOpen?'is-open':''}`} aria-label="Open orb wardrobe" aria-expanded={wardrobeOpen} onClick={()=>{setWardrobeOpen(value=>!value);setPermissionsOpen(false);setLeftTab('settings');setLeftOpen(true)}}><Shirt size={14}/></button></>}</div>
        {mode==='board'?<div className="desk-board-layer">{board}</div>:mode==='hud'?<div className="desk-orb-host"><AidaOrb appearance={appearance} onAppearanceChange={setAppearance} selectedAccessory={wardrobeOpen?selectedAccessory:null} onAccessorySelect={id=>{setSelectedAccessory(id);setWardrobeOpen(true);setLeftTab('settings');setLeftOpen(true)}} state={state} selected={selected} onSelect={choose} filter={filter} setFilter={setFilter} busy={busy||!!chatActivity} onSources={()=>onSources()} onAudit={onAudit} presentation="workspace" onViewChange={viewChanged} controlSlot={({paused,onPause,onReset,onZoomIn,onZoomOut})=><details className="desk-instrument-menu"><summary aria-label="Instrument options"><MoreHorizontal size={17}/></summary><div><button onClick={onPause}>{paused?'Resume ambient motion':'Pause ambient motion'}</button><button onClick={onReset}>Reset instrument view</button><button onClick={onZoomIn}>Zoom in</button><button onClick={onZoomOut}>Zoom out</button>{filter!=='all'&&<button onClick={()=>setFilter('all')}>Clear {pretty(filter)} filter</button>}</div></details>}/></div>:null}
        {mode==='agent'&&<AgentView apiClient={apiClient} workspaceGeneration={scope} demo={demo} deployed={deployed} permissions={permissions} workbench={workbench}
          model={deskModel.model} responder={deskModel.responder} inventory={deskModel.inventory} settingsContent={settingsContent}
          onModelChange={setDeskModel} browserObscured={workbenchObscured||repositoryExpanded} onLeaveAgent={()=>changeMode('hud')}
          onOpenBoard={()=>changeMode('board')}
          onOpenMemory={cite}/>}
        {progress&&<div className="desk-work-indicator" role="status"><span/>{progress}</div>}
      </main>
      <aside className="desk-brief desk-context-panel" aria-label="Context, memory, you and settings" inert={!showLeft?true:undefined}>
        <header className="desk-panel-head"><span className="desk-wordmark"><AidaSigil size={22}/>AIDA</span><div className="desk-header-actions"><InstrumentButton icon={leftPinned?Pin:PinOff} label={leftPinned?'Unpin tools panel':'Pin tools panel'} active={leftPinned} aria-pressed={leftPinned} onClick={()=>setLeftPinned(value=>!value)}/><InstrumentButton icon={ChevronLeft} label="Retract tools panel" onClick={toggleLeft}/></div></header>
        <InstrumentSegments label="Workspace tools" value={leftTab} onChange={value=>{setLeftTab(value);setEditing(false);if(value!=='settings'){setWardrobeOpen(false);setPermissionsOpen(false)}}} options={[{value:'context',label:'Context'},{value:'memory',label:'Memory'},{value:'you',label:'You'},{value:'settings',label:'Settings'}]}/>
        <div className="desk-tools-body">
          <div className="desk-you-pane" hidden={leftTab!=='you'}><YouRepository deployed={deployed} repository={repositoryState.repository} state={repositoryState} actions={repositoryActions} boardId={activeBoardId} workspaceGeneration={scope} onOpenBoard={openPersonalBoard}/>{chosen&&<button className="you-open-detail" onClick={()=>{setLeftTab('context');setEditing(true)}}><PenLine size={12}/><span>Edit selected record</span><ArrowUpRight size={12}/></button>}</div>
          <div className="desk-memory-pane" hidden={leftTab!=='memory'}><MemoryRepository deployed={deployed} {...repositoryProps} active={!repositoryExpanded&&leftTab==='memory'&&leftOpen} presentation="panel" onExpand={()=>setRepositoryExpanded(true)}/></div>
          {leftTab==='context'&&(editing&&inspector?<div className="desk-dossier"><button className="desk-back-to-context" onClick={()=>setEditing(false)}><ChevronLeft size={12}/>Back to context</button>{inspector}</div>:<div className="desk-focus-body">
            {chosen?<><div className="desk-focus-eyebrow"><span>{pretty(chosen.type)}</span><span>{contextSpace(chosen)}</span></div><div className="desk-record-heading"><h2>{chosen.title}</h2>{inspector&&<InstrumentButton icon={PenLine} label="Edit selected record" onClick={()=>setEditing(true)}/>}</div>
            <InstrumentSegments label="Record detail" value={detailTab} onChange={setDetailTab} options={[{value:'context',label:'Context'},{value:'sources',label:`Sources${sources.length?` · ${sources.length}`:''}`} ]}/>
            <div className="desk-focus-content" key={detailTab}>{detailTab==='context'?<><div className="desk-summary"><p>{cardSummary(chosen,2200)||'No notes saved.'}</p></div>{chosen.body&&chosen.display_summary&&chosen.body!==chosen.display_summary&&<details className="desk-notes"><summary>Full notes<ChevronDown size={12}/></summary><p>{chosen.body}</p></details>}{related.length>0&&<section className="desk-related"><h3>Linked records</h3>{related.map(node=><button key={node.id} onClick={()=>choose(node.id)}><span className="desk-link-dot"/><span>{node.title}</span><ArrowUpRight size={12}/></button>)}</section>}</>:<section className="desk-sources">{sources.length?sources.map(source=><button key={source.id} onClick={()=>onSources(source.id)}><BookOpen size={15}/><span><strong>{protectedRecord(source)?'Protected original record':source.title}</strong><small>{source.source_time?date(source.source_time):'Original record'}</small></span><ArrowUpRight size={12}/></button>):<p>No source is attached.</p>}</section>}</div>
            <div className="desk-record-meta"><span>Recorded {date(chosen.recorded_at)}</span><span>Revision {chosen.revision||1}</span></div><button className="desk-open-record" onClick={()=>onOpenMemory(chosen.id)}><LayoutGrid size={14}/><span>Show on board</span><ArrowUpRight size={15}/></button>
            </>:<div className="desk-context-empty"><FileText size={21}/><h2>Context</h2><p>Select something on the board, or open a record from memory.</p><button className="desk-open-record" onClick={()=>setLeftTab('memory')}><BookOpen size={14}/><span>Browse memory</span><ArrowUpRight size={14}/></button></div>}
          </div>)}
          <div className="desk-settings-pane" hidden={leftTab!=='settings'}>
            {wardrobeOpen&&<OrbWardrobe demo={demo} selected={selectedAccessory} onSelect={setSelectedAccessory} onClose={()=>{setWardrobeOpen(false);setSelectedAccessory(null)}}/>}
            {permissionsOpen&&<AgentPermissions apiClient={apiClient} workspaceGeneration={scope} demo={demo} workbench={workbench} onBack={()=>setPermissionsOpen(false)}/>}
            <div hidden={wardrobeOpen||permissionsOpen}>{settingsContent?React.cloneElement(settingsContent,{workbench}):<div className="desk-settings-fallback"><button onClick={onSettings}><Settings2 size={15}/>Open settings<ArrowUpRight size={13}/></button>{workbench.available&&<button onClick={openPermissions}><ShieldCheck size={15}/>Permissions</button>}<button onClick={()=>onSources()}><BookOpen size={15}/>Sources<ArrowUpRight size={13}/></button><button onClick={onRefresh}><RefreshCw size={15}/>Refresh memory</button></div>}</div>
          </div>
        </div>
        <footer className="desk-tools-footer"><label className="desk-workspace-picker"><LayoutGrid size={12}/><select aria-label="Choose workspace" value={space} onChange={event=>onSpaceChange(event.target.value)}><option value="all">All workspaces</option>{spaces.map(item=><option key={item.id||item.name} value={item.id||item.name}>{item.name||item.title}</option>)}</select><ChevronDown size={11}/></label><InstrumentButton icon={Search} label="Find in memory" onClick={onSearch}/><InstrumentButton icon={Plus} label="Add a record" onClick={onAdd}/></footer>
      </aside>
      <aside className="desk-focus desk-chat-panel" aria-label="AIDA conversation" inert={!showRight?true:undefined}>
        <header className="desk-panel-head"><span>Conversation</span><div className="desk-header-actions"><InstrumentButton icon={rightPinned?Pin:PinOff} label={rightPinned?'Unpin chat panel':'Pin chat panel'} active={rightPinned} aria-pressed={rightPinned} onClick={()=>setRightPinned(value=>!value)}/><InstrumentButton icon={ChevronRight} label="Retract chat panel" onClick={toggleRight}/></div></header>
        <ChatDock deployed={deployed} viewContext={viewContext} workspaceGeneration={scope} controlsHost={controlsHost} panelOpen={showRight} onOpenPanel={openChat} onTogglePanel={toggleRight} onExpand={togglePanels} panelsOpen={leftOpen||rightOpen} onActivity={setChatActivity} onCitation={cite} demo={demo} chatProvider={chatProvider} apiClient={apiClient} workbench={workbench} permissions={permissions.state} onPermissions={openPermissions} onModelChange={setDeskModel} onOpenAgent={()=>changeMode('agent')}/>
      </aside>
      {!showLeft&&mode!=='agent'&&<button className="desk-panel-tab is-left" aria-label="Restore tools panel" onClick={toggleLeft}><ChevronRight size={15}/></button>}
      {!showRight&&mode!=='agent'&&<button className="desk-panel-tab is-right" aria-label="Restore chat panel" onClick={toggleRight}><ChevronLeft size={15}/></button>}
      <div className="desk-voice-controls" ref={setControlsHost}/>
    </div>
    {repositoryExpanded&&<MemoryRepository deployed={deployed} {...repositoryProps} onClose={()=>setRepositoryExpanded(false)}/>}
  </div>;
}
