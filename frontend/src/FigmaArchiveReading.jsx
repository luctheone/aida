import React,{useEffect,useId,useMemo,useRef,useState} from 'react';
import {ArrowUpRight,ChevronLeft,ChevronRight,Search,X} from 'lucide-react';
import {archiveIndexScrollTop,filterFigmaArchive,parseFigmaArchive} from './figmaArchiveModel.mjs';
import './FigmaArchiveReading.css';

const archiveDate=value=>value?new Date(value).toLocaleString('en-SG',{timeZone:'Asia/Singapore',day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}):'Unknown';

export default function FigmaArchiveReading({source,initialMessage=null}){
  const archive=useMemo(()=>parseFigmaArchive(source.content),[source.content]);
  const [query,setQuery]=useState(''),[selectedId,setSelectedId]=useState(initialMessage),[indexOpen,setIndexOpen]=useState(false);
  const indexRef=useRef(null),headingId=useId();
  const matching=useMemo(()=>filterFigmaArchive(archive.objects,query),[archive.objects,query]);
  const selected=matching.find(item=>item.id===selectedId)||matching[0]||null;
  const selectedIndex=selected?matching.findIndex(item=>item.id===selected.id):-1;
  const citedMissing=Boolean(initialMessage&&!archive.objects.some(item=>item.id===initialMessage));
  useEffect(()=>{setSelectedId(initialMessage);setQuery('');setIndexOpen(false)},[source.id,source.content,initialMessage]);
  useEffect(()=>{
    const parent=indexRef.current,button=parent?.querySelector('[aria-current="true"]');
    if(!parent||!button)return;
    const bounds=parent.getBoundingClientRect(),item=button.getBoundingClientRect();
    parent.scrollTop=archiveIndexScrollTop({scrollTop:parent.scrollTop,clientHeight:parent.clientHeight,parentTop:bounds.top,itemTop:item.top,itemBottom:item.bottom});
  },[selected?.id,indexOpen,query]);
  if(archive.error)return <section className="figma-archive-reading"><p className="figma-archive-error" role="status">{archive.error}</p><p className="figma-archive-note">The original source is preserved. No archive fields were changed.</p></section>;
  return <section className="figma-archive-reading" aria-label="Figma board archive">
    <dl className="figma-archive-dates"><div><dt>Captured</dt><dd>{archiveDate(archive.capturedAt)}</dd></div><div><dt>Statement date</dt><dd>{archiveDate(archive.statementAt)}</dd></div></dl>
    <p className="figma-archive-note">Source snapshot · mixed authorship. Capture time does not establish when a statement was made or whether it is current.</p>
    <div className="figma-archive-search"><label><Search size={14}/><input aria-label="Find an object in the Figma archive" placeholder="Find a name, phrase or object ID…" value={query} onChange={event=>{setQuery(event.target.value);setIndexOpen(Boolean(event.target.value))}}/>{query&&<button aria-label="Clear archive search" onClick={()=>{setQuery('');setIndexOpen(false)}}><X size={13}/></button>}</label><span aria-live="polite">{matching.length} / {archive.objects.length}</span></div>
    {citedMissing&&<p className="figma-archive-notice" role="status">The cited object is not present in this archive version.</p>}
    <button className="figma-archive-index-toggle" aria-expanded={indexOpen} onClick={()=>setIndexOpen(value=>!value)}><span>{indexOpen?'Close object index':'Browse source objects'}</span><span>{selected?.id||'—'}<ChevronRight size={12}/></span></button>
    <div className="figma-archive-layout">
      <nav ref={indexRef} className={`figma-archive-index ${indexOpen?'is-expanded':''}`} aria-label="Archived Figma objects">{matching.map(item=><button key={item.id} aria-current={item.id===selected?.id?'true':undefined} onClick={()=>setSelectedId(item.id)}><span>{item.title}</span><small>{item.id} · {item.sourceDiagram?'Source diagram':item.archiveOnly?'Archive only':item.kind}</small></button>)}{!matching.length&&<p>No objects match.</p>}</nav>
      {selected?<article className="figma-archive-object" aria-labelledby={headingId}>
        <header><div className="figma-object-position"><span>{selected.kind} / {selected.id}</span><div><button aria-label="Previous archive object" disabled={selectedIndex<=0} onClick={()=>setSelectedId(matching[selectedIndex-1].id)}><ChevronLeft size={15}/></button><button aria-label="Next archive object" disabled={selectedIndex>=matching.length-1} onClick={()=>setSelectedId(matching[selectedIndex+1].id)}><ChevronRight size={15}/></button></div></div><h3 id={headingId}>{selected.title}</h3><div className="figma-object-method"><span className={selected.archiveOnly?'is-archive-only':''}>{selected.roleLabel}</span><span>{selected.methodLabel}</span></div></header>
        {selected.hasBody?<div className="figma-object-body">{selected.body}</div>:<div className="figma-object-no-text"><p>{selected.kind==='text'?'Full source text was not captured for this object. Its node label is preserved above.':'No separate text is recorded for this visual object.'}</p><span>{selected.imageLabel}</span></div>}
        {selected.archiveOnly&&<p className="figma-object-archive-note">Retained in the source archive; this snapshot does not place it on the working canvas.</p>}
        <footer><span>Native object ID <code>{selected.id}</code></span>{selected.sourceUrl&&<a href={selected.sourceUrl} target="_blank" rel="noopener noreferrer">Open in Figma<ArrowUpRight size={13}/></a>}</footer>
      </article>:<div className="figma-archive-empty"><h3>Nothing matches this search.</h3><p>Try a name, phrase or native Figma object ID.</p></div>}
    </div>
  </section>;
}
