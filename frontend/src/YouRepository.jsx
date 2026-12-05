import React,{useEffect,useMemo,useRef,useState} from 'react';
import {ArrowUpRight,ChevronDown,ChevronRight,ChevronsUpDown,Check,Folder,Layers,LockKeyhole,MapPin,PenLine,Plus,Search,ShieldCheck,X} from 'lucide-react';
import {YOU_ROOT,buildYouAtlas,searchYouAreas} from './youModel.mjs';
import './you.css';

const plural=(count,word)=>`${count} ${word}${count===1?'':'s'}`;
export default function YouRepository({repository,state,actions={},boardId,workspaceGeneration,onOpenBoard,deployed=false}) {
  const [pending,setPending]=useState(false),[error,setError]=useState(''),[query,setQuery]=useState(''),[expanded,setExpanded]=useState(()=>new Set()),[form,setForm]=useState(null),[name,setName]=useState(''),[sensitivity,setSensitivity]=useState('sensitive'),[selectedFolder,setSelectedFolder]=useState(null);
  const scope=useRef(workspaceGeneration),alive=useRef(true),saving=useRef(null),openAfterCreate=useRef(null);
  scope.current=workspaceGeneration;
  const atlas=useMemo(()=>buildYouAtlas(repository,state?.nodes),[repository,state?.nodes]);
  const {folders,boards,byId,paths,collections,childrenByFolder,boardsByFolder,folderStats,boardStats}=atlas;
  const root=byId.get(YOU_ROOT),selected=byId.get(boards.find(board=>board.id===boardId)?.folder_id);
  const currentFolder=byId.get(selectedFolder)||selected||root||null;
  const path=paths.get(currentFolder?.id)||[],currentBoards=boardsByFolder.get(currentFolder?.id)||[];
  const search=query.trim(),results=useMemo(()=>searchYouAreas(atlas,query),[atlas,query]);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[]);
  useEffect(()=>{saving.current=null;setPending(false);setError('');setQuery('');setForm(null);setName('');setSelectedFolder(null);setExpanded(new Set());openAfterCreate.current=null},[workspaceGeneration]);
  useEffect(()=>{const id=openAfterCreate.current;if(id){const createdBoards=boardsByFolder.get(id)||[];if(createdBoards.length===1){openAfterCreate.current=null;onOpenBoard?.(createdBoards[0].id)}else if(createdBoards.length>1)openAfterCreate.current=null}},[boardsByFolder,onOpenBoard,selectedFolder]);
  useEffect(()=>{if(selected)setSelectedFolder(selected.id)},[boardId,selected?.id]);
  useEffect(()=>{if(!currentFolder)return;setExpanded(previous=>{const next=new Set(previous);for(const folder of path)if(folder.parent_id)next.add(folder.parent_id);return next})},[currentFolder?.id,folders]);
  async function work(fn){if(saving.current)return;const ticket={};saving.current=ticket;setPending(true);setError('');const generation=scope.current;try{return await fn(()=>alive.current&&scope.current===generation&&saving.current===ticket)}catch(failure){if(alive.current&&scope.current===generation)setError(failure.message)}finally{if(saving.current===ticket){saving.current=null;if(alive.current&&scope.current===generation)setPending(false)}}}
  function openFolder(folder){
    setSelectedFolder(folder.id);setForm(null);setQuery('');setExpanded(previous=>new Set([...previous,folder.id]));
    const areaBoards=boardsByFolder.get(folder.id)||[];
    // Multi-board areas require an explicit choice; never jump to an arbitrary first board.
    if(areaBoards.length===1)onOpenBoard?.(areaBoards[0].id);
  }
  function begin(kind,folder){setForm({kind,id:folder?.id||YOU_ROOT});setName(kind==='rename'?folder.name:'');setSensitivity('sensitive');setError('')}
  async function submit(event){event.preventDefault();if(!name.trim()||!form)return;const draft={...form,name:name.trim(),sensitivity};await work(async current=>{let item;if(draft.kind==='rename')item=await actions.onRenameFolder({id:draft.id,name:draft.name});else item=await actions.onCreateArea({name:draft.name,parent_id:draft.id,sensitivity:draft.sensitivity});if(current()){if(draft.kind!=='rename'){openAfterCreate.current=item.id;setExpanded(previous=>new Set([...previous,draft.id]));setSelectedFolder(item.id)}setForm(null);setName('')}})}
  const expandable=folders.filter(folder=>(childrenByFolder.get(folder.id)||[]).length);
  const allExpanded=expandable.every(folder=>expanded.has(folder.id));
  function renderFolder(folder,depth=0,ancestors=new Set()){
    if(ancestors.has(folder.id))return null;
    const children=childrenByFolder.get(folder.id)||[],stats=folderStats.get(folder.id),open=expanded.has(folder.id),isCurrent=currentFolder?.id===folder.id;
    return <div key={folder.id} className="you-tree-branch">
      <div className={`you-tree-row ${isCurrent?'is-current':''}`} style={{'--depth':Math.min(depth,5)}}>
        <button className="you-tree-chevron" aria-label={`${open?'Collapse':'Expand'} ${folder.name}`} aria-expanded={children.length?open:undefined} disabled={!children.length||Boolean(search)} onClick={()=>setExpanded(previous=>{const next=new Set(previous);next.has(folder.id)?next.delete(folder.id):next.add(folder.id);return next})}>{children.length?(open?<ChevronDown size={12}/>:<ChevronRight size={12}/>):<span/>}</button>
        <button className="you-tree-entry" aria-label={folder.name} onClick={()=>openFolder(folder)} aria-current={isCurrent?'page':undefined}>
          <span className="you-folder-glyph">{children.length?<Folder size={14}/>:<Layers size={14}/>}</span>
          <span className="you-area-copy"><span className="you-area-name">{folder.name}</span>{search?<small className="you-search-path">{(paths.get(folder.id)||[]).map(item=>item.name).join(' / ')}</small>:stats.preview&&<small className="you-area-preview">{stats.preview}</small>}</span>
          <small className="you-area-count" title={plural(stats.boardCount,'board')}>{stats.boardCount}<span>bd</span></small>{isCurrent&&<ArrowUpRight size={12}/>}
        </button>
      </div>
      {!search&&open&&children.map(child=>renderFolder(child,depth+1,new Set([...ancestors,folder.id])))}
    </div>;
  }
  return <section className="you-repository" aria-label="You personal repository" aria-busy={pending}>
    <div className="you-scroll">
      {!root?<div className="you-onboarding"><span className="you-onboarding-icon"><Layers size={22}/></span><h3>{deployed?'Add areas to this example.':'Start your personal repository.'}</h3><p>Body, Face, Movement and Care. Empty boards to make your own, with room for any other area.</p><button className="you-primary" disabled={pending||!actions.onInitYou} onClick={()=>void work(async current=>{await actions.onInitYou();if(current())setExpanded(new Set())})}><Plus size={13}/>{pending?'Creating your areas…':deployed?'Create areas here':'Create my personal repository'}</button><small>No scores. No assumptions.</small></div>:<>
        {!collections.length&&<p className="you-no-results">No areas yet. Add an area to start.</p>}
        <div className="you-navigation">
          <label className="you-search"><Search size={13}/><input aria-label="Find a personal area" placeholder="Find any area…" value={query} onChange={event=>setQuery(event.target.value)}/>{query&&<button aria-label="Clear personal area search" onClick={()=>setQuery('')}><X size={12}/></button>}</label>
          {search?<div className="you-results-heading" role="status">{plural(results.length,'matching area')}</div>:<nav className="you-breadcrumbs" aria-label="Personal area path"><button onClick={()=>openFolder(root)}>You</button>{path.map((folder,index)=><React.Fragment key={folder.id}><ChevronRight size={10}/><button aria-current={index===path.length-1?'location':undefined} onClick={()=>openFolder(folder)}>{folder.name}</button></React.Fragment>)}</nav>}
          <div className="you-area-heading"><span>{search?'SEARCH RESULTS':'AREAS'}</span><button title="Expand all areas" aria-label="Expand all areas" aria-pressed={allExpanded} onClick={()=>setExpanded(allExpanded?new Set():new Set(folders.map(folder=>folder.id)))} disabled={Boolean(search)||!expandable.length}><ChevronsUpDown size={13}/></button></div>
          <nav className="you-tree" aria-label="Personal areas">{search?results.map(folder=>renderFolder(folder)):collections.map(folder=>renderFolder(folder))}</nav>
          {search&&!results.length&&<div className="you-no-results"><Search size={20}/><strong>No areas found</strong><span>No name or path matches “{query}”.</span><button onClick={()=>setQuery('')}>Clear search</button></div>}
          {!search&&currentFolder&&<section className="you-board-picker" aria-label={`Boards in ${currentFolder.name}`}><header><span>{currentFolder.id===YOU_ROOT?'YOUR BOARDS':'AREA BOARDS'}</span><small>{currentBoards.length}</small></header>{currentBoards.map(board=><button key={board.id} className={`you-board-option ${board.id===boardId?'is-selected':''}`} aria-label={`Open board ${board.name}`} aria-current={board.id===boardId?'page':undefined} onClick={()=>onOpenBoard?.(board.id)}><Layers size={13}/><span><strong>{board.name}</strong><small>{plural(boardStats.get(board.id).nodeCount,'item')}</small></span>{board.id===boardId?<span className="you-board-current"><Check size={10}/>On canvas</span>:<ArrowUpRight size={12}/>}</button>)}{!currentBoards.length&&<p>{currentFolder.id===YOU_ROOT?'Choose an area to open its boards.':'No board in this area. Nested areas are still available above.'}</p>}{currentBoards.length>1&&!currentBoards.some(board=>board.id===boardId)&&<p>Choose a board to put it on the canvas.</p>}</section>}
        </div>
      </>}
      {error&&<div className="you-error" role="alert">{error}<button onClick={()=>setError('')} aria-label="Dismiss personal repository error"><X size={11}/></button></div>}
    </div>
    {form&&<form className="you-area-form" onSubmit={submit}><header><strong>{form.kind==='rename'?'Rename area':'New personal area'}</strong><button type="button" aria-label="Cancel personal area form" disabled={pending} onClick={()=>setForm(null)}><X size={13}/></button></header><p className="you-form-parent">In {byId.get(form.id)?.name||'You'}</p><input autoFocus aria-label="Personal area name" value={name} onChange={event=>setName(event.target.value)} placeholder="Name your area" maxLength={120} required disabled={pending}/>{form.kind!=='rename'&&<label>Privacy<select aria-label="Personal area privacy" value={sensitivity} disabled={pending} onChange={event=>setSensitivity(event.target.value)}><option value="sensitive">Sensitive · explicit chat access</option><option value="restricted">Restricted · intimate / personal</option></select></label>}<button className="you-primary" disabled={pending||!name.trim()}>{pending?'Saving…':form.kind==='rename'?'Save name':'Create area & board'}<ArrowUpRight size={12}/></button></form>}
    {root&&!form&&<div className="you-actions-bar">{currentFolder&&currentFolder.id!==YOU_ROOT&&<div className="you-area-actions"><span><MapPin size={11}/>{currentFolder.name}</span><button title="Rename area" aria-label="Rename personal area" disabled={pending||!actions.onRenameFolder} onClick={()=>begin('rename',currentFolder)}><PenLine size={13}/></button><button title="Add nested area" aria-label="Add nested personal area" disabled={pending||!actions.onCreateArea} onClick={()=>begin('create',currentFolder)}><Plus size={14}/></button></div>}<button className="you-primary you-add-area" aria-label="Add personal area" disabled={pending||!actions.onCreateArea} onClick={()=>begin('create',root)}><Plus size={14}/>Add an area<ArrowUpRight size={13}/></button></div>}
    <footer className="you-footer"><LockKeyhole size={10}/><span>{deployed?'Encrypted · in this deployment':'Encrypted · on this Mac'}</span><span role="status">{pending?'Saving…':<><ShieldCheck size={10}/>{deployed?'Shared example':'Private repository'}</>}</span></footer>
  </section>;
}
