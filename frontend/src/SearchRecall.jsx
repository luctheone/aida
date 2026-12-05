import React, {useEffect, useRef, useState} from 'react';
import {ArrowUpRight, FileText, Network, Search, X} from 'lucide-react';
import {when, pretty, ICONS} from './panels';

function Match({text='',query=''}) {
  const index=String(text).toLowerCase().indexOf(query.toLowerCase());
  if(index<0||!query)return String(text);
  return <>{text.slice(0,index)}<mark>{text.slice(index,index+query.length)}</mark>{text.slice(index+query.length)}</>;
}

export default function SearchRecall({query,results,sources,onSelect,onClose}) {
  const root=useRef(null),[active,setActive]=useState(-1);
  useEffect(()=>setActive(-1),[query,results]);
  const returned=results?.results||[];
  // Keep the retrieval system's strongest result first. Grouping by record kind
  // must not push an original exact mention underneath loosely related cards.
  const first=returned[0],remaining=returned.slice(1);
  const memories=remaining.filter(result=>result.kind!=='chunk');
  const conversations=remaining.filter(result=>result.kind==='chunk');
  const rows=first?[first,...memories,...conversations]:[];
  function keys(event,index){
    if(event.key==='Escape'){event.stopPropagation();onClose();return}
    if(!['ArrowDown','ArrowUp'].includes(event.key))return;
    event.preventDefault();
    const next=(index+(event.key==='ArrowDown'?1:-1)+rows.length)%rows.length;
    root.current?.querySelector(`[data-recall-index="${next}"]`)?.focus();
  }
  function row(result,index){
    const record=result.record||result;
    const original=result.kind==='chunk';
    const source=original?sources.find(source=>source.id===record.source_id):null;
    const title=result.title||record.title||source?.title||'Source';
    const image=!original&&(record.image_url||record.image_data);
    const date=record.message_at||record.at||record.last_evidence_at;
    const role=original?(record.actor==='user'?'User message':record.actor==='assistant'?'Assistant message':'Original record'):pretty(record.type);
    const Icon=original?FileText:ICONS[record.type]||Network;
    return <button role="option" aria-selected={active===index} data-recall-index={index} key={`${result.kind}:${result.id}`} onFocus={()=>setActive(index)} onMouseEnter={()=>setActive(index)} onKeyDown={event=>keys(event,index)} onClick={()=>onSelect(result)}>
      <span className={`recall-mark ${record.type==='person'?'is-person':''}`}>{image?<img src={image} alt=""/>:<Icon size={16}/>}</span>
      <span className="recall-copy"><strong><Match text={title} query={query}/></strong><small className="recall-meta">{role}{date&&<><i/>{when(date)}</>}</small><span className="recall-excerpt"><Match text={String(result.excerpt||record.display_summary||'').slice(0,150)} query={query}/></span></span>
      <ArrowUpRight className="recall-arrow" size={14}/>
    </button>;
  }
  return <section ref={root} className="search-results recall-results" aria-label="Search results">
    <header><span><Search size={12}/>Search results</span><button className="icon-button" aria-label="Close search" onClick={onClose}><X size={14}/></button></header>
    {query.length<2?<p className="recall-empty">Enter at least two characters.</p>:!results?<p className="recall-empty">Searching…</p>:!rows.length?<div className="recall-empty"><Search size={22}/><p>No results.</p><small>Try another name or phrase.</small></div>:<div className="recall-scroll" role="listbox" aria-label="Matching context"><div className="recall-section">Top result</div>{row(first,0)}{memories.length>0&&<><div className="recall-section">Board<span>{memories.length}</span></div>{memories.map((result,index)=>row(result,index+1))}</>}{conversations.length>0&&<><div className="recall-section">Sources<span>{conversations.length}</span></div>{conversations.map((result,index)=>row(result,index+memories.length+1))}</>}</div>}
    <footer><span><kbd>↑</kbd><kbd>↓</kbd>Move<kbd>↵</kbd>Open</span></footer>
  </section>;
}
