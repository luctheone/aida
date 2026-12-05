import React, {useEffect, useId, useMemo, useRef, useState} from 'react';
import {ArrowUpRight, BookOpen, Check, ChevronDown, LayoutGrid, Orbit, Plus, Search, Settings2, X} from 'lucide-react';
import './workspace-shell.css';

/**
 * App frame only; data and actions remain owned by the application.
 *
 * `spaces`: existing [name,count] pairs, or
 * {id?,name,title?,count?,image_url?,image_data?} objects. IDs default to name.
 * `space`: 'all' or the corresponding ID. `onSpaceChange(id)` selects it.
 * `mode`: 'board' | 'hud'. `onModeChange(mode)` changes the visible instrument.
 * `children`: canvas + optional NodeEditor, direct children of workspace-content.
 * `overlays`: existing Modal/toast nodes, retained inside .aida-app for theming.
 * `searchContent`: optional existing search UI in a shell-owned search dialog.
 * Without searchContent, Search calls onSearch, allowing parent-owned recall.
 * No persistence, provider calls, private content or invented status lives here.
 */
export default function WorkspaceShell({
  children, overlays, mode='board', onModeChange, space='all', spaces=[],
  onSpaceChange, onAdd, onSources, onSettings, onSearch,
  searchContent, searchOpen: controlledSearchOpen, onSearchOpenChange, busy=false, status, deployed=false, native=false, className='',
}) {
  const [pickerOpen,setPickerOpen]=useState(false);
  const [internalSearchOpen,setInternalSearchOpen]=useState(false);
  const searchOpen=controlledSearchOpen??internalSearchOpen;
  const setSearchOpen=onSearchOpenChange||setInternalSearchOpen;
  const [pickerQuery,setPickerQuery]=useState('');
  const [activeIndex,setActiveIndex]=useState(0);
  const pickerRef=useRef(null),pickerButton=useRef(null),pickerInput=useRef(null);
  const searchRef=useRef(null),searchButton=useRef(null);
  const pickerId=useId(),listId=useId(),searchId=useId();
  const boards=useMemo(()=>spaces.map(item=>{
    if(Array.isArray(item))return {id:item[0],name:item[0],count:item[1]};
    const name=String(item.name||item.title||item.id||'');
    return {...item,id:item.id||name,name: item.title||name};
  }).filter(item=>item.id&&item.id!=='all'),[spaces]);
  const total=boards.reduce((sum,item)=>sum+(Number.isFinite(item.count)?item.count:0),0);
  const current=boards.find(item=>item.id===space);
  const selectedName=space==='all'?'All boards':current?.name||space;
  const choices=useMemo(()=>[{id:'all',name:'All boards',count:total},...boards].filter(item=>
    !pickerQuery.trim()||item.name.toLocaleLowerCase().includes(pickerQuery.trim().toLocaleLowerCase())
  ),[boards,total,pickerQuery]);

  function closePicker(restoreFocus=false) {
    setPickerOpen(false);setPickerQuery('');
    if(restoreFocus)pickerButton.current?.focus();
  }
  function choose(id) {onSpaceChange?.(id);closePicker(true);}
  function openSearch() {
    closePicker();
    if(searchContent){setSearchOpen(true);return;}
    onSearch?.();
  }
  function closeSearch(restoreFocus=false) {
    setSearchOpen(false);
    if(restoreFocus)searchButton.current?.focus();
  }
  useEffect(()=>{setActiveIndex(0)},[pickerQuery]);
  useEffect(()=>{
    if(!pickerOpen)return;
    pickerInput.current?.focus();
    const pointer=event=>{
      if(!pickerRef.current?.contains(event.target)&&!pickerButton.current?.contains(event.target))closePicker();
    };
    const key=event=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closePicker(true);}
    };
    document.addEventListener('pointerdown',pointer);
    document.addEventListener('keydown',key,true);
    return()=>{document.removeEventListener('pointerdown',pointer);document.removeEventListener('keydown',key,true)};
  },[pickerOpen]);
  useEffect(()=>{
    if(!searchOpen)return;
    const previous=document.activeElement;
    (searchRef.current?.querySelector('input')||searchRef.current?.querySelector('button,[tabindex="0"]'))?.focus();
    const key=event=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeSearch(true);}
    };
    document.addEventListener('keydown',key,true);
    return()=>{document.removeEventListener('keydown',key,true);if(previous?.isConnected)previous.focus()};
  },[searchOpen]);
  useEffect(()=>{
    if(!searchContent)return;
    const key=event=>{
      if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='k'){
        event.preventDefault();closePicker();setSearchOpen(true);
      }
    };
    document.addEventListener('keydown',key);
    return()=>document.removeEventListener('keydown',key);
  },[searchContent]);

  function navigateChoices(event) {
    if(!['ArrowDown','ArrowUp','Home','End','Enter'].includes(event.key))return;
    if(!choices.length)return;
    event.preventDefault();
    let next=Math.max(0,Math.min(activeIndex,choices.length-1));
    if(event.key==='ArrowDown')next=(next+1)%choices.length;
    if(event.key==='ArrowUp')next=(next-1+choices.length)%choices.length;
    if(event.key==='Home')next=0;
    if(event.key==='End')next=choices.length-1;
    if(event.key==='Enter'){choose(choices[next].id);return;}
    setActiveIndex(next);
    pickerRef.current?.querySelector(`[data-board-choice="${next}"]`)?.scrollIntoView({block:'nearest'});
  }
  const activeChoice=Math.min(activeIndex,Math.max(0,choices.length-1));

  return <div className={`aida-app aida-shell ${mode==='hud'?'is-orb':'is-board'} ${native?'is-native':''} ${className}`}>
    {native&&<div className="aida-shell__titlebar" aria-hidden="true"><span>AIDA</span></div>}
    <aside className="aida-shell__rail" aria-label="Workspace navigation">
      <button type="button" className="aida-shell__brand" aria-label="All boards" title="All boards" onClick={()=>{onModeChange?.('board');onSpaceChange?.('all')}}><AidaGlyph/><span>AIDA</span></button>
      <nav className="aida-shell__modes" aria-label="View">
        <button type="button" aria-current={mode==='board'?'page':undefined} onClick={()=>onModeChange?.('board')} title="Board · ⌘2"><LayoutGrid size={20}/><span>Board</span></button>
        <button type="button" aria-current={mode==='hud'?'page':undefined} onClick={()=>onModeChange?.('hud')} title="AIDA · ⌘1"><Orbit size={21}/><span>AIDA</span></button>
        {onSources&&<button type="button" onClick={onSources} aria-label="Sources" title="Sources"><BookOpen size={20}/><span>Sources</span></button>}
      </nav>
      <div className="aida-shell__rail-bottom">
        {onSettings&&<button type="button" onClick={onSettings} aria-label="Settings" title="Settings"><Settings2 size={19}/></button>}
        <span className="aida-shell__local" title={deployed?'Hosted workspace':'Local workspace'}><i/>{deployed?'Hosted':'Local'}</span>
      </div>
    </aside>
    <header className="aida-shell__bar">
      <div className="aida-shell__leading">
        <div className="aida-shell__board-switch">
          <button type="button" ref={pickerButton} className={`aida-shell__board-button ${pickerOpen?'is-open':''}`} aria-label={`Choose board: ${selectedName}`} aria-haspopup="dialog" aria-expanded={pickerOpen} aria-controls={pickerId} onClick={()=>{setSearchOpen(false);setPickerOpen(value=>!value)}}>
            <BoardThumbnail board={current||{id:"all",name:"All boards"}}/><span className="aida-shell__board-copy"><small>{mode==='hud'?'AIDA instrument':'Workspace'}</small><strong>{selectedName}</strong></span><ChevronDown size={14}/>
          </button>
          {pickerOpen&&<section ref={pickerRef} id={pickerId} className="aida-board-picker" role="dialog" aria-label="Choose a board" onBlur={event=>{if(event.relatedTarget&&!event.currentTarget.contains(event.relatedTarget)&&!pickerButton.current?.contains(event.relatedTarget))closePicker()}}>
            <header><span>Boards</span><button type="button" aria-label="Close board picker" onClick={()=>closePicker(true)}><X size={15}/></button></header>
            <label className="aida-board-picker__search"><Search size={15}/><input ref={pickerInput} value={pickerQuery} onChange={event=>setPickerQuery(event.target.value)} onKeyDown={navigateChoices} placeholder="Find a board" aria-label="Find a board" role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list" aria-activedescendant={choices.length?`${listId}-${activeChoice}`:undefined}/><kbd>esc</kbd></label>
            <div id={listId} className="aida-board-picker__list" role="listbox" aria-label="Boards">
              {choices.map((item,index)=><button type="button" id={`${listId}-${index}`} data-board-choice={index} key={item.id} role="option" aria-selected={space===item.id} className={activeChoice===index?'is-focused':''} tabIndex={-1} onMouseEnter={()=>setActiveIndex(index)} onMouseDown={event=>event.preventDefault()} onClick={()=>choose(item.id)}>
                <BoardThumbnail board={item}/><span className="aida-board-picker__name">{item.name}</span>{Number.isFinite(item.count)&&<small>{item.count}</small>}{space===item.id&&<Check className="aida-board-picker__check" size={14}/>}<ArrowUpRight className="aida-board-picker__arrow" size={13}/>
              </button>)}
              {!choices.length&&<p>No boards found.</p>}
            </div>
            {onSources&&<footer><button type="button" onClick={()=>{closePicker();onSources()}}><BookOpen size={14}/>Sources</button></footer>}
          </section>}
        </div>

      </div>
      <div className="aida-shell__actions">
        {status&&<span className={`aida-shell__status ${busy?'is-busy':''}`} role="status"><i/>{status}</span>}
        {(onSearch||searchContent)&&<button type="button" ref={searchButton} className="aida-shell__search" onClick={openSearch} aria-label="Search" title="Search · ⌘K" aria-haspopup={searchContent?'dialog':undefined} aria-expanded={searchContent?searchOpen:undefined}><Search size={16}/><span>Search</span><kbd>⌘K</kbd></button>}
        {onAdd&&<button type="button" className="aida-shell__add" onClick={onAdd} aria-label="Add to board" title="Add to board"><Plus size={16}/><span>Add record</span></button>}
      </div>
    </header>
    <main className="aida-workspace aida-shell__workspace"><div className="workspace-content">{children}</div></main>
    {searchOpen&&searchContent&&<div className="aida-shell__search-backdrop" onMouseDown={event=>event.target===event.currentTarget&&closeSearch(true)}><section ref={searchRef} id={searchId} className="aida-shell__search-dialog" role="dialog" aria-modal="true" aria-label="Search" onKeyDown={event=>{
      if(event.key!=='Tab')return;
      const items=[...event.currentTarget.querySelectorAll('button:not(:disabled),input:not(:disabled),[tabindex="0"]')].filter(item=>item.getClientRects().length);
      if(!items.length)return;
      if(event.shiftKey&&document.activeElement===items[0]){event.preventDefault();items.at(-1).focus()}
      else if(!event.shiftKey&&document.activeElement===items.at(-1)){event.preventDefault();items[0].focus()}
    }}><header><span>Search</span><button type="button" onClick={()=>closeSearch(true)} aria-label="Close search"><X size={17}/></button></header>{searchContent}</section></div>}
    {overlays}
  </div>;
}

function BoardThumbnail({board}) {
  const [failed,setFailed]=useState(false);
  const source=board.image_data||board.image_url;
  useEffect(()=>setFailed(false),[source]);
  return <span className={`aida-board-picker__image ${board.id==='all'?'is-all':''}`} aria-hidden="true">
    {board.id==='all'?<LayoutGrid size={16}/>:source&&!failed?<img src={source} alt="" onError={()=>setFailed(true)}/>:<span>{board.name.slice(0,2).toUpperCase()}</span>}
  </span>;
}

function AidaGlyph() {
  return <svg className="aida-shell__glyph" viewBox="0 0 30 30" fill="none" aria-hidden="true"><path className="glyph-bracket" d="M3.5 10V4h6M20 4h6v6M26 20v6h-6M9.5 26h-6v-6"/><path className="glyph-a" d="m8.5 22 6.6-14 6.5 14M11.2 16.7h7.5"/><circle cx="15.1" cy="16.7" r="1.3"/></svg>;
}
