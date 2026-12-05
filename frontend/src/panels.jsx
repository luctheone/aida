import React, {useState,useEffect,useMemo,useCallback,useRef} from 'react';
import SourceBitmap from './SourceBitmap';
import AidaSigil from './AidaSigil';
import {readLocalChat} from './chatTransport.mjs';
import './board-dossier.css';
import FigmaArchiveReading from './FigmaArchiveReading';
import {sourceDiagramAnnotation,sourceDiagramConnection} from './sourceDiagramEdges.mjs';
import './source-diagram.css';
import ImageSheet from './ImageSheet';
import {dateInputValue, BOARD_FORMS, boardForm} from './boardModel.mjs';
import {Search,Plus,Lock,Scan,Orbit,Network,ArrowUpRight,ArrowRight,X,Pin,FileText,Clock,Link2,Upload,Download,Settings2,ChevronRight,ChevronDown,Check,Shield,Activity,MoreHorizontal,Expand,Filter,Eye,GitBranch,Command,Trash2,CheckCircle2,AlertCircle,Image as ImageIcon,Layers,RefreshCw,LoaderCircle,BookOpen,Target,Send,Calendar,Database,Menu,ExternalLink,UserRound,Building2,Compass,Handshake,CircleHelp} from 'lucide-react';

const TYPES=['person','org','organization','initiative','project','goal','fact','hypothesis','strategy','task','commitment','decision','question','note'];
const COLORS=['#d9a35e','#73cbd2','#bd9ce2','#8bba91','#d88f83','#9da9b1'];
const ICONS={person:UserRound,org:Building2,initiative:Network,organization:Building2,project:Network,goal:Target,fact:CheckCircle2,hypothesis:GitBranch,strategy:Compass,task:Check,commitment:Handshake,decision:Pin,question:CircleHelp,note:FileText,source:BookOpen};
const color=c=>({amber:'#d9a35e',cyan:'#73cbd2',purple:'#bd9ce2',green:'#8bba91',rose:'#d88f83',slate:'#9da9b1'}[c]||c||'#d9a35e');
const pretty=s=>{if(s==='org'||s==='organization')return 'Organisation';const text=String(s||'note').replace(/[_.]/g,' ');return text.charAt(0).toUpperCase()+text.slice(1)};
const when=s=>{if(!s)return 'Undated';const d=new Date(s);return Number.isNaN(+d)?s:d.toLocaleDateString('en-SG',{timeZone:'Asia/Singapore',day:'numeric',month:'short',year:'numeric'});};
const sourceFormat=value=>value==='aida_figma_archive'?'Figma board':value;
const relative=s=>{if(!s)return 'No source yet';const n=(Date.now()-+new Date(s))/86400000;if(n<0)return when(s);return n<1?'Today':n<2?'Yesterday':`${Math.floor(n)}d ago`;};
const INTERNAL_CONTEXT_TAGS=new Set(['all','seed','codex','imported','private','demo','curated','source-backed','needs-review','aida-internal','fictional-preview']);
const humanSpace=value=>typeof value==='string'&&value.trim()&&!INTERNAL_CONTEXT_TAGS.has(value.trim().toLowerCase())?value.trim():null;
const contextSpace=(node={})=>humanSpace(node.space)||(node.tags||[]).map(humanSpace).find(Boolean)||'Personal';
const OPEN_LOOP_TYPES=new Set(['question','hypothesis','commitment','task']);
const CLOSED_LOOP_STATUSES=new Set(['completed','superseded','archived']);
const isOpenLoop=(node={})=>OPEN_LOOP_TYPES.has(node.type)&&!CLOSED_LOOP_STATUSES.has(node.status);
const editorDraft=node=>({...node,space:contextSpace(node),tagsText:(node.tags||[]).join(', ')});
const memoryFromDraft=draft=>{const {tagsText,...data}=draft;return {...data,space:humanSpace(data.space)||'Personal',tags:tagsText.split(',').map(tag=>tag.trim()).filter(Boolean)}};
const key=()=>crypto.randomUUID();
let token='';
async function api(path,body,method,{signal}={}){const r=await fetch(`/api${path}`,{method:method||(body===undefined?'GET':'POST'),credentials:'same-origin',signal,headers:{'Content-Type':'application/json','X-AIDA-CSRF':token},...(body===undefined?{}:{body:JSON.stringify(body)})});const text=await r.text();let d;try{d=JSON.parse(text);}catch{throw Error(`Server returned ${r.status}: ${text.slice(0,130)}`);}if(!r.ok)throw Object.assign(Error(d.error||d.message||`Request failed (${r.status})`),{status:r.status,code:d.code,workspace_changed:d.workspace_changed});if(d.csrf)token=d.csrf;return d;}
function Mark({large=false}){return <AidaSigil size={large?88:40} className={`aida-mark ${large?'large':''}`}/>;}
async function streamLocalChat(payload,{signal,onEvent}={}){const response=await fetch('/api/inference/chat',{method:'POST',credentials:'same-origin',signal,headers:{'Content-Type':'application/json','X-AIDA-CSRF':token},body:JSON.stringify(payload)});return readLocalChat(response,onEvent,{signal});}

function Button({children,icon:Icon,className='',...props}){return <button className={`button ${className}`} {...props}>{Icon&&<Icon size={15}/>} {children}</button>}
function Modal({title,subtitle,onClose,children,wide=false}){
  const box=useRef(null);
  useEffect(()=>{const previous=document.activeElement;box.current?.querySelector('button,a[href],input,select,textarea,[tabindex="0"]')?.focus();return()=>previous?.isConnected&&previous.focus()},[]);
  function keyboard(e){
    if(e.key==='Escape'){e.stopPropagation();onClose();return}
    if(e.key!=='Tab')return;
    const items=[...box.current.querySelectorAll('button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]')].filter(el=>el.getClientRects().length);
    if(!items.length)return;
    const first=items[0],last=items[items.length-1];
    if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus()}
    else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}
  }
  return <div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&onClose()}><section ref={box} onKeyDown={keyboard} className={`modal ${wide?'wide':''}`} role="dialog" aria-modal="true" aria-label={title}><header><div><h2>{title}</h2>{subtitle&&<p>{subtitle}</p>}</div><button className="icon-button" onClick={onClose} aria-label="Close"><X size={19}/></button></header>{children}</section></div>;
}
function Tag({children,color}){return <span className="tag" style={color?{'--tag-color':color}:{}}>{children}</span>}
function Empty({title,body,action}){return <div className="empty"><Network size={34}/><h3>{title}</h3><p>{body}</p>{action}</div>}

function RevisionRecord({record}){
  const editor=record.editorship_version===1?{user:'you',assistant:'AIDA'}[record.last_edited_by]:null;
  return <details className="revision-record"><summary><span>Revision {record.revision}{editor&&<small className="revision-editor">{record.revision===1?'Added':'Edited'} by {editor}</small>}</span><time>{when(record.recorded_at)}</time></summary><strong>{record.title}</strong>{record.display_summary&&<p>{record.display_summary}</p>}{record.body&&(record.display_summary&&record.body!==record.display_summary?<details className="revision-notes"><summary>Notes</summary><p>{record.body}</p></details>:<p>{record.body}</p>)}<small className="revision-context">{pretty(record.type)} · {pretty(record.status)} · {contextSpace(record)}</small></details>;
}


function NodeEditor({node,state,onSave,onClose,onDelete,onSelect,onSource,busy,historyLoader}){
  const [draft,setDraft]=useState(()=>editorDraft(node));
  const [tab,setTab]=useState('context'),[editing,setEditing]=useState(false),[revisions,setRevisions]=useState([]),[error,setError]=useState('');
  const [attachingSources,setAttachingSources]=useState(false),[sourceQuery,setSourceQuery]=useState(''),[inspectingImage,setInspectingImage]=useState(false);
  useEffect(()=>{if(tab!=='history')return;let active=true;(historyLoader?historyLoader(node.id):api(`/nodes/${node.id}/history`)).then(r=>active&&setRevisions(r.revisions||[])).catch(e=>active&&setError(e.message));return()=>{active=false}},[node.id,tab,historyLoader]);
  useEffect(()=>{setDraft(editorDraft(node));setTab('context');setEditing(false);setAttachingSources(false);setSourceQuery('');setError('');setRevisions([]);setInspectingImage(false)},[node.id,node.revision]);
  const set=(k,v)=>setDraft(p=>({...p,[k]:v}));
  const sources=state.sources.filter(s=>draft.source_ids?.includes(s.id));
  const spaces=useMemo(()=>[...new Set(state.nodes.map(contextSpace))].sort((a,b)=>a.localeCompare(b)),[state.nodes]);
  const sourceDate=s=>s.source_time?when(s.source_time):s.recorded_at?`Stored ${when(s.recorded_at)}`:'Undated';
  const openSource=s=>onSource?.(s.id,s.format==='aida_figma_archive'?draft.figma_provenance?.node_id:draft.citations?.find(c=>c.source_id===s.id)?.message_id);
  const sourceCandidates=useMemo(()=>{
    const query=sourceQuery.trim().toLowerCase();
    return state.sources.filter(s=>!query||`${s.title||''} ${s.format||''}`.toLowerCase().includes(query)).slice().sort((a,b)=>Number(draft.source_ids?.includes(b.id))-Number(draft.source_ids?.includes(a.id))||String(a.title||'').localeCompare(String(b.title||'')));
  },[state.sources,draft.source_ids,sourceQuery]);
  const liveNodes=new Map(state.nodes.filter(n=>n.status!=='archived').map(n=>[n.id,n]));
  const connections=state.edges.filter(e=>e.status!=='archived'&&liveNodes.has(e.from_id)&&liveNodes.has(e.to_id)&&(e.from_id===node.id||e.to_id===node.id)),Icon=ICONS[draft.type]||FileText;
  const related=e=>liveNodes.get(e.from_id===node.id?e.to_id:e.from_id);
  const save=()=>onSave(memoryFromDraft(draft));
  async function attach(e){const file=e.target.files[0];if(!file)return;if(!['image/png','image/jpeg','image/webp'].includes(file.type)){setError('Choose a PNG, JPEG or WebP image.');return}if(file.size>2*1024*1024){setError('Keep images under 2 MB.');return}const reader=new FileReader();reader.onload=()=>{set('image_url',reader.result);setError('')};reader.readAsDataURL(file)}
  return <aside className={`inspector ${editing||attachingSources?'is-editing':'is-reading'}`} data-memory-type={node.type} data-presentation-form={node.presentation?.form} aria-label={`Memory dossier: ${node.title}`}>
    {inspectingImage&&<ImageSheet node={node} onClose={()=>setInspectingImage(false)}/>}
    <div className="inspector-heading"><span className="eyebrow"><Icon size={13}/>{pretty(node.type)}</span><button className="icon-button" onClick={onClose} aria-label="Close memory"><X size={17}/></button></div>
    <div className="inspector-tabs" aria-label="Memory views">{['context','evidence','history'].map(t=><button key={t} className={tab===t?'active':''} aria-pressed={tab===t} onClick={()=>setTab(t)}>{t==='context'?'Overview':t==='evidence'?'Sources':'History'}{t==='evidence'&&<small>{sources.length}</small>}</button>)}</div>
    <div className="inspector-body">
    {tab==='context'&&!editing?<div className="memory-overview">
      <div className={`memory-identity ${node.type==='person'?'is-person':''} ${node.image_url||node.image_data?'has-image':''}`}><div className="memory-portrait">{node.image_url||node.image_data?<button className="memory-image-open" aria-label={`View image: ${node.title}`} onClick={()=>setInspectingImage(true)}><SourceBitmap src={node.image_url||node.image_data} alt={node.title}/><span className="memory-image-affordance"><Expand size={13}/></span></button>:['person','org','organization'].includes(node.type)?<span className="memory-initials">{node.title.split(/\s+/).map(t=>t[0]).slice(0,2).join('')}</span>:<Icon size={28}/>}</div><div className="memory-identity-copy"><span>{contextSpace(node)}</span><h2>{node.title}</h2></div></div>
      <div className="memory-status-line"><span>{node.status==='proposed'?'For review':pretty(node.status)}</span><span><Lock size={10}/>{node.sensitivity||'private'}</span></div>
      {(node.display_summary||node.body)&&<p className="memory-lede">{node.display_summary||node.body?.slice(0,380)}</p>}
      {node.display_summary_kind==='assistant-curation'&&<p className="memory-interpretation" title={node.display_summary_note}><Orbit size={11}/>AIDA interpretation</p>}
      {(node.due_at||node.review_at)&&<div className="memory-timing-dates">{node.due_at&&<span><Calendar size={12}/><span>Due<strong>{when(node.due_at)}</strong></span></span>}{node.review_at&&<span><Clock size={12}/><span>Review<strong>{when(node.review_at)}</strong></span></span>}</div>}
      {node.last_evidence_at&&<div className="memory-evidence-date"><Clock size={12}/><span>Latest cited conversation<strong>{when(node.last_evidence_at)}</strong></span></div>}
      {connections.length>0&&<section className="memory-related"><h3>Connections<span>{connections.length}</span></h3>{connections.map(e=>{const other=related(e),drawing=sourceDiagramConnection(e),annotation=drawing?sourceDiagramAnnotation(e,24):'';return other&&<button key={e.id} onClick={()=>onSelect?.(other.id)} aria-label={drawing?`Open ${other.title}: Source drawing; untyped source geometry${annotation?`; Source annotation, uninterpreted: ${annotation}`:''}`:`Open ${other.title}: ${e.label}${e.status==='proposed'?' (proposed relationship)':''}`}><span className={`connection-avatar ${other.type==='person'?'is-person':''}`}>{other.image_url||other.image_data?<SourceBitmap src={other.image_url||other.image_data} alt=""/>:<span>{other.title.split(/\s+/).map(t=>t[0]).slice(0,2).join('')}</span>}</span><span><small>{drawing?`Source drawing${annotation?` · ${annotation}`:''}`:`${e.label}${e.status==='proposed'?' · Proposed':''}`}</small><strong>{other.title}</strong></span><ArrowUpRight size={13}/></button>})}</section>}
      {sources.length>0&&<section className="memory-source-trail"><h3>Sources<span>{sources.length}</span></h3>{sources.slice(0,3).map(s=><button key={s.id} onClick={()=>openSource(s)}><FileText size={14}/><span>{s.title}<small>{s.format} · original</small></span><ChevronRight size={12}/></button>)}{sources.length>3&&<button className="all-sources-link" onClick={()=>setTab('evidence')}>All {sources.length} sources<ChevronRight size={12}/></button>}</section>}
      {node.body&&<details className="memory-original-excerpts"><summary>Notes & excerpts<ChevronDown size={12}/></summary><p>{node.body}</p></details>}
    </div>:tab==='context'?<>
      <div className="editor-kind"><select aria-label="Memory type" value={draft.type} onChange={e=>set('type',e.target.value)}>{TYPES.map(t=><option key={t} value={t}>{pretty(t)}</option>)}</select><span className="muted">{['hypothesis','strategy'].includes(draft.type)?'Assessment':'Record'}</span></div>
      <input className="title-input" aria-label="Memory title" value={draft.title} onChange={e=>set('title',e.target.value)}/>
      {draft.image_url&&<div className="editor-image"><SourceBitmap src={draft.image_url} alt={draft.title}/><button className="icon-button" onClick={()=>set('image_url','')} aria-label="Remove image"><X size={13}/></button></div>}
      <label className="field-label">Board summary</label><textarea className="summary-input" aria-label="Board summary" value={draft.display_summary||''} onChange={e=>{set('display_summary',e.target.value);set('display_summary_kind','user-edited')}} placeholder="Short summary" rows={3}/>
      <div className="editor-row"><label>Appearance<select aria-label="Board appearance" value={boardForm(draft)} onChange={e=>set('presentation',{...draft.presentation,form:e.target.value})}>{BOARD_FORMS.map(form=><option key={form} value={form}>{({landmark:'Logo',portrait:'Portrait',image:'Image',annotation:'Text',paper:'Paper',commitment:'Commitment',record:'Record'})[form]}</option>)}</select></label><label>Image fit<select aria-label="Board image fit" value={draft.presentation?.fit||(boardForm(draft)==='portrait'?'cover':'contain')} onChange={e=>set('presentation',{...draft.presentation,fit:e.target.value})}><option value="contain">Show whole image</option><option value="cover">Fill frame</option></select></label></div>
      {Boolean(draft.presentation?.width||draft.presentation?.height)&&<button className="text-button" onClick={()=>set('presentation',{...(draft.presentation?.form?{form:draft.presentation.form}:{}),...(draft.presentation?.fit?{fit:draft.presentation.fit}:{})})}>Reset size</button>}
      <label className="field-label context-field-label">Notes</label><textarea className="context-input" aria-label="Memory context" value={draft.body||''} onChange={e=>set('body',e.target.value)} placeholder="Notes, questions or source excerpts"/>
      <label className="field-label" htmlFor="memory-space">Board</label><input id="memory-space" list="memory-space-options" value={draft.space||''} aria-label="Memory space" onChange={e=>set('space',e.target.value)} placeholder="Personal"/><datalist id="memory-space-options">{spaces.map(name=><option key={name} value={name}/>)}</datalist>
      <label className="field-label" htmlFor="memory-tags">Tags</label><input id="memory-tags" value={draft.tagsText} aria-label="Memory tags" onChange={e=>set('tagsText',e.target.value)} placeholder="Separate with commas"/>
      <div className="editor-row"><label>Status<select value={draft.status||'active'} onChange={e=>set('status',e.target.value)}>{['active','draft','confirmed','proposed','completed','paused','waiting','superseded','archived','disputed'].map(s=><option key={s}>{s}</option>)}</select></label><label>Sensitivity<select value={draft.sensitivity||'private'} onChange={e=>set('sensitivity',e.target.value)}>{['private','sensitive','restricted','public'].map(s=><option key={s}>{s}</option>)}</select></label></div>
      <div className="editor-row"><label>Due<input type="date" value={dateInputValue(draft.due_at)} onChange={e=>set('due_at',e.target.value||null)}/></label><label>Review<input type="date" value={dateInputValue(draft.review_at)} onChange={e=>set('review_at',e.target.value||null)}/></label></div>
      <label className="field-label">Highlight</label><div className="colors">{COLORS.map(c=><button key={c} aria-label={`Colour ${c}`} onClick={()=>set('color',c)} style={{background:c}} className={draft.color===c?'active':''}>{draft.color===c&&<Check size={11}/>}</button>)}<label className="attach-label"><ImageIcon size={13}/>Add image<input type="file" accept="image/png,image/jpeg,image/webp" onChange={attach}/></label></div>
      <p className="inspector-note"><Shield size={12}/>Original sources are unchanged.</p>
    </>:tab==='evidence'?<section className="node-source-pane">
      <header className="node-source-heading"><h3>{attachingSources?'Attach sources':'Sources'}</h3>{!attachingSources&&<Button icon={Plus} disabled={busy||!state.sources.length} onClick={()=>{setAttachingSources(true);setSourceQuery('')}}>Attach sources</Button>}</header>
      <p className="node-source-note">{attachingSources?'Select sources, then save.':'Original records.'}</p>
      {attachingSources?<>
        <label className="node-source-search"><Search size={13}/><input aria-label="Find sources to attach" autoFocus value={sourceQuery} onChange={e=>setSourceQuery(e.target.value)} placeholder="Search sources"/></label>
        <div className="node-source-selection-head"><span>{sourceCandidates.length} {sourceCandidates.length===1?'record':'records'}</span><span>{sources.length} selected</span></div>
        {sourceCandidates.length?<div className="node-source-checklist">{sourceCandidates.map(s=><div className="node-source-check" key={s.id}><label><input type="checkbox" disabled={busy} checked={draft.source_ids?.includes(s.id)||false} onChange={e=>set('source_ids',e.target.checked?[...(draft.source_ids||[]),s.id]:(draft.source_ids||[]).filter(id=>id!==s.id))}/><span><strong>{s.title}</strong><small>{pretty(s.format||'record')} · {sourceDate(s)}</small></span></label><button className="icon-button" aria-label={`Open original record: ${s.title}`} title="Open original record" onClick={()=>openSource(s)}><ArrowUpRight size={14}/></button></div>)}</div>:<p className="node-source-empty">No matching sources.</p>}
      </>:sources.length?<div className="node-source-linked">{sources.map(s=><button className="node-source-record" key={s.id} onClick={()=>openSource(s)}><FileText size={15}/><span><strong>{s.title}</strong><small>{pretty(s.format||'record')} · {sourceDate(s)}</small></span><ChevronRight size={13}/></button>)}</div>:<p className="node-source-empty">{state.sources.length?'No linked sources.':'No sources imported.'}</p>}
    </section>:<><h3>Changes</h3><p className="muted">Revision {node.revision||1} · {when(node.recorded_at)}</p>{revisions.map(r=><RevisionRecord key={r.revision} record={r}/>)}{state.events.filter(e=>e.entity_id===node.id).slice().reverse().map(e=><div className="history-item" key={e.id}><span className="history-dot"/><strong>{pretty(e.action)}</strong><time>{new Date(e.at).toLocaleString('en-SG',{timeZone:'Asia/Singapore'})}</time></div>)}</>}
    {error&&<p className="form-error">{error}</p>}</div>
    <footer className="inspector-footer"><button className={`icon-button ${draft.pinned?'is-pinned':''}`} disabled={busy||editing||attachingSources} title={draft.pinned?'Unpin position':'Pin position'} aria-label={draft.pinned?'Unpin position':'Pin position'} onClick={()=>onSave({...node,pinned:!node.pinned})}><Pin size={14}/></button>{editing&&<button className="icon-button danger" onClick={()=>onDelete(node.id)} title="Archive memory" aria-label="Archive memory"><Trash2 size={15}/></button>}{editing||attachingSources?<><button className="text-button" onClick={()=>{setDraft(editorDraft(node));setEditing(false);setAttachingSources(false);setSourceQuery('');setTab('context')}}>Cancel</button><Button className="primary" disabled={busy||!draft.title.trim()} icon={Check} onClick={save}>Save</Button></>:<Button icon={Settings2} onClick={()=>{setTab('context');setEditing(true)}}>Edit</Button>}</footer>
  </aside>;
}

function RecordReading(props){
  return props.source.format==='aida_figma_archive'?<FigmaArchiveReading {...props}/>:<TextRecordReading {...props}/>;
}

function TextRecordReading({source,initialMessage=null}){
  const messages=Array.isArray(source.messages)?source.messages:[];
  const target=messages.findIndex(m=>(m.external_id||m.id)===initialMessage);
  const [query,setQuery]=useState(''),[page,setPage]=useState(target>=0?Math.floor(target/30):-1);
  const reading=useRef(null);
  useEffect(()=>{if(!initialMessage)return;const frame=requestAnimationFrame(()=>reading.current?.querySelector('.is-cited')?.scrollIntoView({block:'center'}));return()=>cancelAnimationFrame(frame)},[initialMessage,page]);
  const filtered=useMemo(()=>messages.filter(m=>!query||String(m.content||m.text||'').toLowerCase().includes(query.toLowerCase())),[messages,query]);
  const pages=Math.max(1,Math.ceil(filtered.length/30));
  const current=page<0?pages-1:Math.min(page,pages-1);
  return <div ref={reading} className="record-reading">
    {messages.length>0?<><div className="record-tools"><label><Search size={13}/><input aria-label="Find in source" placeholder="Find in source" value={query} onChange={e=>{setQuery(e.target.value);setPage(-1)}}/></label><span>{filtered.length} {filtered.length===1?'message':'messages'}</span></div><div className="message-page-controls"><button disabled={current===0} onClick={()=>setPage(current-1)}>← Earlier</button><span>{current+1} / {pages}</span><button disabled={current===pages-1} onClick={()=>setPage(current+1)}>Later →</button></div><div className="original-messages">{filtered.slice(current*30,(current+1)*30).map((m,i)=><article key={m.id||m.external_id||i} className={`original-message ${m.actor==='user'?'from-user':''} ${(m.external_id||m.id)===initialMessage?'is-cited':''}`}><header>{(m.external_id||m.id)===initialMessage&&<small>Cited</small>}<span>{m.actor==='user'?'the operator':m.actor==='assistant'?'Assistant':m.actor||'Unknown speaker'}</span><time>{when(m.at||m.message_at)}</time></header><div>{String(m.content||m.text||'').slice(0,3000)}</div>{String(m.content||m.text||'').length>3000&&<details><summary>Read more</summary><div>{String(m.content||m.text||'').slice(3000)}</div></details>}<footer>Original message · {m.external_id||m.id||'ID not reported'}</footer></article>)}</div></>:<pre>{source.content||'No source text.'}</pre>}
  </div>;
}
function SourceText({id}){
  const [source,setSource]=useState(null);
  useEffect(()=>{let active=true;setSource(null);api(`/sources/${id}`).then(s=>active&&setSource(s)).catch(e=>active&&setSource({content:e.message}));return()=>{active=false}},[id]);
  return source?<RecordReading key={id} source={source}/>:<p className="muted">Loading…</p>;
}
function SourcePanel({state,onClose,onImport,initialSource=null,initialMessage=null}){
  const [selected,setSelected]=useState(initialSource),[query,setQuery]=useState('');
  const [source,setSource]=useState(null),[sourceError,setSourceError]=useState(''),[directoryOpen,setDirectoryOpen]=useState(false);
  useEffect(()=>{if(!selected)return;let active=true;setSource(null);setSourceError('');api(`/sources/${selected}`).then(s=>active&&setSource(s)).catch(e=>active&&setSourceError(e.message));return()=>{active=false}},[selected]);
  const sources=state.sources.filter(s=>!query||s.title.toLowerCase().includes(query.toLowerCase()));
  const chooseSource=id=>{setSelected(id);setDirectoryOpen(false)};
  return <Modal title="Sources" onClose={onClose} wide><div className={`source-browser ${directoryOpen?'is-directory-open':''}`}>
    <div className="source-compact-switcher"><label><span>Source</span><select aria-label="Choose a source" value={selected||''} onChange={event=>chooseSource(event.target.value)}><option value="" disabled>Select a source</option>{state.sources.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}</select></label><button aria-label="Search source directory" aria-expanded={directoryOpen} onClick={()=>setDirectoryOpen(value=>!value)}><Search size={14}/><span>{directoryOpen?'Close':'Search'}</span></button></div>
    <div className="source-directory"><label className="source-directory-search"><Search size={13}/><input aria-label="Find a source" value={query} onChange={e=>setQuery(e.target.value)} placeholder="Search sources"/></label><span className="source-directory-caption">{sources.length} {sources.length===1?"SOURCE":"SOURCES"}</span>{sources.map(s=><button key={s.id} className={selected===s.id?'active':''} onClick={()=>chooseSource(s.id)}><FileText size={16}/><span>{s.title}<small>{sourceFormat(s.format)} · {when(s.source_time||s.recorded_at)}</small></span><ChevronRight size={13}/></button>)}{!state.sources.length&&<Empty title="No sources yet" body="Import a conversation or note." action={<Button icon={Upload} onClick={onImport}>Import</Button>}/>}</div>
    <div className="source-reading">{sourceError?<p className="form-error">{sourceError}</p>:source?<><span className="eyebrow">{sourceFormat(source.format)} / ORIGINAL RECORD</span><h2>{source.title}</h2><span className="muted">Stored {when(source.recorded_at)} · {source.sensitivity}</span><RecordReading key={source.id} source={source} initialMessage={initialMessage}/></>:<Empty title={selected?'Loading…':'Select a source'}/>}</div>
  </div></Modal>;
}
function ImportPanel({onClose,onImport,busy}){const [format,setFormat]=useState('text');const [title,setTitle]=useState('');const [data,setData]=useState('');const [error,setError]=useState('');async function file(e){const f=e.target.files[0];if(!f)return;if(f.size>6*1024*1024){setError('Exports must be under 6 MB.');return;}setTitle(title||f.name);setData(await f.text());setError('');}return <Modal title="Import" onClose={onClose}><div className="form-body"><label>Format<select value={format} onChange={e=>setFormat(e.target.value)}><option value="text">Text or transcript</option><option value="claude">Claude conversation export</option><option value="chatgpt">ChatGPT conversation export</option></select></label><label>Title<input value={title} onChange={e=>setTitle(e.target.value)} placeholder="Source name"/></label><label className="file-drop"><Upload size={20}/><strong>Choose file</strong><span>JSON or text</span><input type="file" accept=".json,.txt,.md,.csv" onChange={file}/></label><textarea aria-label="Source text" placeholder="Paste source text" value={data} onChange={e=>setData(e.target.value)}/>{error&&<p className="form-error">{error}</p>}<p className="muted small">Stored in your encrypted vault. Original text stays unchanged.</p><Button className="primary" icon={busy?LoaderCircle:Upload} disabled={busy||!data.trim()||!title.trim()} onClick={()=>{let d=data;if(format!=='text'){try{d=JSON.parse(data);}catch{setError('This export is not valid JSON.');return;}}onImport({format,data:d,source_title:title});}}>Import</Button></div></Modal>}
function NewNode({onClose,onCreate,busy}){const [title,setTitle]=useState('');const [type,setType]=useState('note');const [context,setContext]=useState('');return <Modal title="Add" onClose={onClose}><form className="form-body" onSubmit={e=>{e.preventDefault();onCreate({title,type,body:context,tags:[],source_ids:[],status:'active',sensitivity:'private',color:COLORS[TYPES.indexOf(type)%COLORS.length]});}}><label>Title<input autoFocus value={title} onChange={e=>setTitle(e.target.value)} placeholder="Name or title" required/></label><label>Type<select value={type} onChange={e=>setType(e.target.value)}>{TYPES.map(t=><option key={t} value={t}>{pretty(t)}</option>)}</select></label><label>Notes (optional)<textarea aria-label="Initial context" value={context} onChange={e=>setContext(e.target.value)} placeholder="Notes, questions or source excerpts" rows={4} style={{marginTop:7}}/></label><Button className="primary" icon={Plus} disabled={busy||!title.trim()}>Add</Button></form></Modal>}
function ConnectPanel({from,to,onClose,onSave,onDelete,onSource,edge,busy,initialLabel,existing}){
  const [label,setLabel]=useState(initialLabel||'related to');
  const diagram=sourceDiagramConnection(edge);
  return <Modal title="Connection" subtitle={`${from?.title||'Record'} → ${to?.title||'Record'}`} onClose={onClose}><form className="form-body" onSubmit={event=>{event.preventDefault();onSave(label);}}>
    {diagram&&<div className="connection-source-diagram"><p className="muted small">Source diagram · untyped</p>{diagram.annotationText&&<p className="connection-source-annotation" aria-label={`Source annotation, uninterpreted: ${diagram.annotationText}`}>{diagram.annotationText}</p>}{diagram.sourceId&&onSource&&<div className="connection-source-links"><Button type="button" icon={BookOpen} onClick={()=>onSource(diagram.sourceId,diagram.rawId)}>Figma source</Button>{diagram.rawIds.filter(id=>id!==diagram.rawId).map((id,index)=><Button key={id} type="button" icon={BookOpen} aria-label={`Open Figma supporting line ${id}`} onClick={()=>onSource(diagram.sourceId,id)}>Line {index+2}</Button>)}{diagram.annotationRawIds.map((id,index)=><Button key={id} type="button" icon={BookOpen} aria-label={`Open Figma annotation ${id}`} onClick={()=>onSource(diagram.sourceId,id)}>Annotation{diagram.annotationRawIds.length>1?` ${index+1}`:''}</Button>)}</div>}</div>}
    <label>{diagram?'Diagram label':'Relationship'}<input value={label} onChange={event=>setLabel(event.target.value)} autoFocus placeholder={diagram?'Label this diagram if you know what it means':'Introduces, works with, depends on'} required/></label>
    <div className="relationship-actions">{existing&&<Button icon={Trash2} onClick={onDelete} disabled={busy} type="button">Remove</Button>}<Button className="primary" icon={Link2} disabled={busy||!label.trim()}>{existing?'Save':'Connect'}</Button></div>
  </form></Modal>;
}
function AuditPanel({state,onClose}){const [verification,setVerification]=useState(null);const [checking,setChecking]=useState(false);async function verify(){setChecking(true);try{setVerification(await api('/audit/verify'));}catch(e){setVerification({verified:false,error:e.message});}finally{setChecking(false);}}return <Modal title="Activity" onClose={onClose} wide><div className="audit-summary"><Tag color="#73cbd2">{state.events.length} {state.events.length===1?"event":"events"}</Tag><span>{verification?(verification.verified?'Audit verified':'Verification failed'):'Encrypted audit log'}</span><Button icon={checking?LoaderCircle:Shield} onClick={verify} disabled={checking}>{checking?'Checking…':'Verify'}</Button></div>{verification&&<p className="audit-verification">{verification.error||verification.limit||verification.method}</p>}<div className="audit-table">{state.events.map((e,i)=><div key={e.id}><span className="audit-num">{String(state.events.length-i).padStart(3,'0')}</span><Activity size={13}/><strong>{pretty(e.action)}</strong><time>{new Date(e.at).toLocaleString('en-SG',{timeZone:'Asia/Singapore'})}</time><code title={e.hash}>{e.hash?.slice(0,18)}</code></div>)}{!state.events.length&&<Empty title="No activity" body="Saved changes appear here."/>}</div></Modal>}


export {api,streamLocalChat,Mark,Button,Modal,Tag,Empty,NodeEditor,NewNode,ImportPanel,SourcePanel,AuditPanel,ConnectPanel,TYPES,COLORS,ICONS,color,pretty,when,relative,humanSpace,contextSpace,isOpenLoop};
