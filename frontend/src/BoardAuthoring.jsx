import React,{useLayoutEffect,useRef,useState} from 'react';
import {Type,StickyNote,ImagePlus,Pencil,Copy,Archive,Undo2,Redo2,X,Check,AlertCircle} from 'lucide-react';
import {BOARD_FORMS,boardForm,cardWidth,cardHeight} from './boardModel.mjs';
import {COLORS,color} from './panels';
import {canAuthorNode,canArchiveNode,authoringDraft,draftFields,editorPatch,duplicatePayload,requireSavedNode,emptyAuthoringHistory,rememberAuthoring,planAuthoringHistory,completeAuthoringHistory,readBoardImage,boardShortcut,FORM_LABELS} from './boardAuthoringModel.mjs';
import './board-authoring.css';

const historyLabel=entry=>entry?({edit:'edit',create:'addition',archive:'archive'}[entry.kind]):'';

// Mounted only on the real Working canvas and keyed by board/workspace identity.
// Drafts/history are session-only; parent state is the sole source of canvas nodes.
export default function BoardAuthoring({nodes,selected,onCreateBoardNode,onUpdateBoardNode,onArchiveBoardNode,getPlacement,surface,controlsRef,disabled=false,onCreated,onArchived}){
  const [editor,setEditor]=useState(null),[confirmation,setConfirmation]=useState(null);
  const [pending,setPending]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [history,setHistory]=useState(emptyAuthoringHistory);
  const alive=useRef(false),run=useRef(null),latest=useRef(null),historyRef=useRef(history),fileInput=useRef(null),titleInput=useRef(null);
  latest.current={nodes,selected,onCreateBoardNode,onUpdateBoardNode,onArchiveBoardNode,getPlacement,disabled,onCreated,onArchived,editor,confirmation};
  historyRef.current=history;
  const selectedNode=nodes.find(node=>node.id===selected),editable=canAuthorNode(selectedNode),archivable=canArchiveNode(selectedNode);
  const locked=disabled||Boolean(pending),occupied=Boolean(editor||confirmation),canArchive=Boolean(onArchiveBoardNode&&onUpdateBoardNode);
  const currentEditorNode=editor?.base&&nodes.find(node=>node.id===editor.base.id);
  const stale=Boolean(editor?.base&&(!currentEditorNode||currentEditorNode.revision!==editor.base.revision));

  useLayoutEffect(()=>{
    alive.current=true;
    return()=>{alive.current=false;const ticket=run.current;run.current=null;ticket?.abort?.abort();};
  },[]);
  useLayoutEffect(()=>{if(editor){titleInput.current?.focus();if(!editor.base)titleInput.current?.select();}},[editor?.key]);

  const active=ticket=>alive.current&&run.current===ticket;
  function begin(label){
    if(!alive.current||run.current||latest.current.disabled)return null;
    const ticket={abort:new AbortController()};run.current=ticket;
    setPending(label);setError('');setNotice('');return ticket;
  }
  function finish(ticket){if(active(ticket)){run.current=null;setPending('');}}
  function fail(ticket,caught){if(active(ticket))setError(caught?.message||'The operation failed. Nothing has been confirmed saved.');}
  function publishHistory(next){historyRef.current=next;setHistory(next);}
  function returnFocus(){surface.current?.focus({preventScroll:true});}
  function available(){
    if(run.current||latest.current.disabled)return false;
    if(latest.current.editor||latest.current.confirmation){setError('Save or cancel the open edit first.');return false;}
    return true;
  }
  function positionFor(payload){
    const position=latest.current.getPlacement?.(payload);
    if(!position||!Number.isFinite(position.x)||!Number.isFinite(position.y))throw Error('The canvas is not ready for placement. Try again once it is visible.');
    return position;
  }
  function openNew(form){
    if(!latest.current.onCreateBoardNode||!available())return;
    try{
      const payload={type:'note',title:form==='annotation'?'Untitled text':'Untitled note',body:'',color:'amber',status:'draft',presentation:form==='annotation'?{form,width:320}:{form,width:380,height:360}};
      const position=positionFor(payload);
      setEditor({key:crypto.randomUUID(),base:null,position,draft:authoringDraft(payload)});setError('');setNotice('');
    }catch(caught){setError(caught.message);}
  }
  function openEdit(id=latest.current.selected){
    if(!latest.current.onUpdateBoardNode||!available())return;
    const node=latest.current.nodes.find(item=>item.id===id);
    if(!canAuthorNode(node))return;
    setEditor({key:crypto.randomUUID(),base:node,draft:authoringDraft(node)});setError('');setNotice('');
  }
  function closeEditor(){if(run.current)return;setEditor(null);setError('');returnFocus();}
  function change(field,value){setEditor(current=>current?{...current,draft:{...current.draft,[field]:value}}:current);}

  async function chooseImage(event,replacement=false){
    const file=event.target.files?.[0];event.target.value='';
    if(!file||(!replacement&&(!latest.current.onCreateBoardNode||!available())))return;
    const oldEditor=latest.current.editor;
    if(replacement&&(!oldEditor||(!oldEditor.base&&!latest.current.onCreateBoardNode)||(oldEditor.base&&!latest.current.onUpdateBoardNode)))return;
    const ticket=begin('Reading image…');if(!ticket)return;
    try{
      const template={type:'note',title:file.name.replace(/\.[^.]+$/,'').slice(0,1000)||'Image',body:'',color:'amber',status:'draft',presentation:{form:'image',width:360,height:280}};
      const position=replacement?null:positionFor(template);
      const image=await readBoardImage(file,{signal:ticket.abort.signal});
      if(!active(ticket))return;
      if(replacement){
        setEditor(current=>current?.key===oldEditor.key?{...current,draft:{...current.draft,image_url:image,image_data:''}}:current);
      }else{
        setEditor({key:crypto.randomUUID(),base:null,position,draft:{...authoringDraft(template),image_url:image}});
      }
    }catch(caught){fail(ticket,caught);}finally{finish(ticket);}
  }

  async function save(event){
    event?.preventDefault();
    const draftEditor=latest.current.editor;if(!draftEditor)return;
    const callback=draftEditor.base?latest.current.onUpdateBoardNode:latest.current.onCreateBoardNode;
    if(!callback)return;
    const ticket=begin('Saving…');if(!ticket)return;
    try{
      let payload,keys=[];
      if(draftEditor.base){
        const current=latest.current.nodes.find(node=>node.id===draftEditor.base.id);
        if(!current||current.revision!==draftEditor.base.revision)throw Error('This record changed while you were editing. Your draft is intact. Reload the current revision before saving.');
        const patch=editorPatch(draftEditor.base,draftEditor.draft);keys=Object.keys(patch);
        if(!keys.length){setEditor(null);setNotice('No changes to save.');returnFocus();return;}
        payload={id:draftEditor.base.id,revision:draftEditor.base.revision,...patch};
      }else payload={type:'note',status:'draft',...draftFields(draftEditor.draft),...draftEditor.position};
      const saved=requireSavedNode(await callback(payload),draftEditor.base);
      if(!active(ticket))return;
      publishHistory(rememberAuthoring(historyRef.current,draftEditor.base?'edit':'create',draftEditor.base,saved,keys));
      setEditor(null);setNotice(draftEditor.base?'Board object saved.':'Board object added.');returnFocus();
      if(!draftEditor.base)latest.current.onCreated?.(saved.id);
    }catch(caught){fail(ticket,caught);}finally{finish(ticket);}
  }

  async function duplicate(){
    if(!available()||!latest.current.onCreateBoardNode)return;
    const node=latest.current.nodes.find(item=>item.id===latest.current.selected);if(!canAuthorNode(node))return;
    const ticket=begin('Duplicating…');if(!ticket)return;
    try{
      const callback=latest.current.onCreateBoardNode;
      const saved=requireSavedNode(await callback(duplicatePayload(node,positionFor(node))));
      if(saved.id===node.id)throw Error('Duplicate did not return a new identity. Check the board before retrying.');
      if(!active(ticket))return;
      publishHistory(rememberAuthoring(historyRef.current,'create',null,saved));setNotice('Working copy added; linked sources retained.');
      latest.current.onCreated?.(saved.id);
    }catch(caught){fail(ticket,caught);}finally{finish(ticket);}
  }
  function requestArchive(){
    if(!available()||!latest.current.onArchiveBoardNode||!latest.current.onUpdateBoardNode)return;
    const node=latest.current.nodes.find(item=>item.id===latest.current.selected);if(!canArchiveNode(node))return;
    setConfirmation(node);setError('');setNotice('');
  }
  async function archive(){
    const node=latest.current.confirmation,callback=latest.current.onArchiveBoardNode;if(!canArchiveNode(node)||!callback)return;
    const ticket=begin('Archiving…');if(!ticket)return;
    try{
      const current=latest.current.nodes.find(item=>item.id===node.id);
      if(!current||current.revision!==node.revision)throw Error('This record changed. Cancel and select it again before archiving.');
      const saved=requireSavedNode(await callback(node),node);
      if(saved.status!=='archived')throw Error('Archive was not confirmed by the returned record.');
      if(!active(ticket))return;
      publishHistory(rememberAuthoring(historyRef.current,'archive',node,saved));setConfirmation(null);setNotice('Archived. Undo restores this object.');returnFocus();
      latest.current.onArchived?.(node.id);
    }catch(caught){fail(ticket,caught);}finally{finish(ticket);}
  }
  async function travel(direction){
    if(!available()||!latest.current.onUpdateBoardNode||!latest.current.onArchiveBoardNode)return;
    const ticket=begin(direction==='undo'?'Undoing…':'Redoing…');if(!ticket)return;
    try{
      const plan=planAuthoringHistory(historyRef.current,direction,latest.current.nodes);if(!plan)return;
      const callback=plan.action==='archive'?latest.current.onArchiveBoardNode:latest.current.onUpdateBoardNode;
      const saved=requireSavedNode(await callback(plan.payload),plan.entry.current);
      if(plan.action==='archive'&&saved.status!=='archived')throw Error('Archive was not confirmed by the returned record.');
      if(plan.action==='update'&&plan.payload.status&&saved.status!==plan.payload.status)throw Error('Restoring the object was not confirmed by the returned record.');
      if(!active(ticket))return;
      publishHistory(completeAuthoringHistory(historyRef.current,direction,plan,saved));setNotice(`${direction==='undo'?'Undid':'Redid'} ${historyLabel(plan.entry)}.`);returnFocus();
      if(saved.status==='archived')latest.current.onArchived?.(saved.id);
    }catch(caught){fail(ticket,caught);}finally{finish(ticket);}
  }

  useLayoutEffect(()=>{
    const controls={openEdit,keyDown:event=>{
      const action=boardShortcut(event,surface.current);if(!action||locked||occupied)return;
      const allowed={text:onCreateBoardNode,note:onCreateBoardNode,image:onCreateBoardNode,edit:editable&&onUpdateBoardNode,duplicate:editable&&onCreateBoardNode,archive:archivable&&canArchive,undo:canArchive&&history.undo.length,redo:canArchive&&history.redo.length};
      if(!allowed[action])return;
      event.preventDefault();event.stopPropagation();
      ({text:()=>openNew('annotation'),note:()=>openNew('paper'),image:()=>fileInput.current?.click(),edit:()=>openEdit(),duplicate,archive:requestArchive,undo:()=>travel('undo'),redo:()=>travel('redo')})[action]();
    }};
    controlsRef.current=controls;
    return()=>{if(controlsRef.current===controls)controlsRef.current=null;};
  });

  const draftImage=editor&&(editor.draft.image_url||editor.draft.image_data);
  return <div className="board-authoring nodrag nopan nowheel" aria-label="Working board authoring" aria-busy={Boolean(pending)}>
    {editor&&<form className="board-authoring-sheet" aria-label={editor.base?'Edit board object':'Add board object'} onSubmit={save}>
      <header><div><span>{editor.base?`EDIT · REVISION ${editor.base.revision}`:'NEW WORKING OBJECT'}</span><h3>{editor.base?'Edit on canvas':editor.draft.form==='image'?'Place an image':editor.draft.form==='paper'?'Write a note':'Add text'}</h3></div><button type="button" aria-label="Cancel board edit" disabled={Boolean(pending)} onClick={closeEditor}><X size={16}/></button></header>
      <div className="board-authoring-fields">
        {editor.base&&canAuthorNode(editor.base)&&!canArchiveNode(editor.base)&&<p className="board-authoring-hint">Editing this Working record leaves Figma original unchanged. Source original retained; copy to archive independently.</p>}
        {stale&&<div className="board-authoring-conflict" role="alert"><p>The saved record changed or left this view. Your draft has not been overwritten.</p>{currentEditorNode&&canAuthorNode(currentEditorNode)&&<button type="button" disabled={locked} onClick={()=>{setEditor({key:crypto.randomUUID(),base:currentEditorNode,draft:authoringDraft(currentEditorNode)});setError('');}}>Reload current · discard draft</button>}</div>}
        <fieldset disabled={locked}>
          <label>Title<input ref={titleInput} value={editor.draft.title} onChange={event=>change('title',event.target.value)} maxLength={1000} required placeholder="A short title"/></label>
          <label>Body<textarea value={editor.draft.body} onChange={event=>change('body',event.target.value)} maxLength={200000} rows={6} placeholder="Write directly onto your board…"/></label>
          {editor.base?.display_summary&&<p className="board-authoring-hint">Editing the body replaces the displayed working summary. Earlier text remains in revision history.</p>}
          {draftImage&&<figure className="board-authoring-image"><img src={draftImage} alt="Unsaved board image preview"/><button type="button" onClick={()=>setEditor(current=>({...current,draft:{...current.draft,image_url:'',image_data:''}}))}>Remove image</button></figure>}
          <label className="board-authoring-file">{draftImage?'Replace image':'Attach image'}<input type="file" accept="image/png,image/jpeg,image/webp" onChange={event=>chooseImage(event,true)}/></label>
          <div className="board-authoring-grid">
            <label>Form<select value={editor.draft.form} onChange={event=>change('form',event.target.value)}><option value="">Automatic ({FORM_LABELS[boardForm(editor.base||{type:'note'})]})</option>{BOARD_FORMS.map(form=><option key={form} value={form}>{FORM_LABELS[form]}</option>)}</select></label>
            <label>Image fit<select value={editor.draft.fit} onChange={event=>change('fit',event.target.value)}><option value="">Automatic</option><option value="contain">Whole image</option><option value="cover">Fill frame</option></select></label>
            <label>Width<input type="number" min={140} max={1000} step="any" value={editor.draft.width} placeholder={`Auto · ${cardWidth(editor.base||{type:'note'})}`} onChange={event=>change('width',event.target.value)}/></label>
            <label>Height<input type="number" min={80} max={1600} step="any" value={editor.draft.height} placeholder={cardHeight(editor.base||{})?String(cardHeight(editor.base||{})):'Automatic'} onChange={event=>change('height',event.target.value)}/></label>
          </div>
          <button type="button" className="board-authoring-reset" onClick={()=>setEditor(current=>({...current,draft:{...current.draft,width:'',height:''}}))}>Reset dimensions</button>
          <div className="board-authoring-colors" role="group" aria-label="Object highlight">{COLORS.map((value,index)=><button key={value} type="button" style={{'--authoring-swatch':value}} aria-label={['Amber','Cyan','Purple','Green','Rose','Slate'][index]} aria-pressed={color(editor.draft.color)===value} onClick={()=>change('color',value)}>{color(editor.draft.color)===value&&<Check size={12}/>}</button>)}</div>
        </fieldset>
        <p className="board-authoring-hint">PNG, JPEG or WebP · up to 2 MB. Text is saved to the board record, not a file. Linked sources and assertion authorship are not edited here.</p>
      </div>
      <footer><button type="button" disabled={Boolean(pending)} onClick={closeEditor}>Cancel</button><button type="submit" className="board-authoring-primary" disabled={locked||stale||!(editor.base?onUpdateBoardNode:onCreateBoardNode)||!editor.draft.title.trim()}><Check size={14}/>{pending||'Save to board'}</button></footer>
    </form>}
    {confirmation&&<section className="board-authoring-confirm" aria-label="Confirm archive"><strong>Archive “{confirmation.title}”?</strong><p>This hides the working object; it does not erase its history or sources. Undo is available in this editor session.</p><div><button disabled={Boolean(pending)} onClick={()=>{setConfirmation(null);setError('');returnFocus();}}>Cancel</button><button className="board-authoring-primary" disabled={locked} onClick={archive}><Archive size={14}/>Archive object</button></div></section>}
    {error&&<div className="board-authoring-message is-error" role="alert"><AlertCircle size={14}/><span>{error}</span><button aria-label="Dismiss authoring error" onClick={()=>setError('')}><X size={13}/></button></div>}
    {!error&&(pending||notice)&&<div className="board-authoring-message" role="status">{pending||notice}</div>}
    {selectedNode&&editable&&!archivable&&!occupied&&<div className="board-authoring-message">Source original retained; copy to archive independently.</div>}
    <div className="board-authoring-toolbar" role="group" aria-label="Board editing tools">
      <div className="board-authoring-tool-group">
        <button disabled={locked||occupied||!onCreateBoardNode} onClick={()=>openNew('annotation')} title="Add text (T)"><Type size={15}/><span>Text</span></button>
        <button disabled={locked||occupied||!onCreateBoardNode} onClick={()=>openNew('paper')} title="Add paper note (N)"><StickyNote size={15}/><span>Note</span></button>
        <button disabled={locked||occupied||!onCreateBoardNode} onClick={()=>fileInput.current?.click()} title="Add image (I)"><ImagePlus size={15}/><span>Image</span></button>
        <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp" hidden disabled={locked||occupied||!onCreateBoardNode} onChange={event=>chooseImage(event)}/>
      </div>
      <div className="board-authoring-tool-group">
        <button disabled={locked||occupied||!editable||!onUpdateBoardNode} onClick={()=>openEdit()} aria-label="Edit selected object" title="Edit selected object (F2); image double-click still opens the viewer"><Pencil size={15}/></button>
        <button disabled={locked||occupied||!editable||!onCreateBoardNode} onClick={duplicate} aria-label="Duplicate selected object" title="Duplicate selected object (⌘/Ctrl D)"><Copy size={15}/></button>
        <button disabled={locked||occupied||!archivable||!canArchive} onClick={requestArchive} aria-label="Archive selected object" title="Archive selected object (Delete)"><Archive size={15}/></button>
      </div>
      <div className="board-authoring-tool-group">
        <button disabled={locked||occupied||!canArchive||!history.undo.length} onClick={()=>travel('undo')} aria-label={`Undo${history.undo.length?' '+historyLabel(history.undo.at(-1)):''}`} title="Undo board-editor operation (⌘/Ctrl Z); excludes moves and resizes"><Undo2 size={15}/></button>
        <button disabled={locked||occupied||!canArchive||!history.redo.length} onClick={()=>travel('redo')} aria-label={`Redo${history.redo.length?' '+historyLabel(history.redo.at(-1)):''}`} title="Redo board-editor operation (⌘/Ctrl Shift Z)"><Redo2 size={15}/></button>
      </div>
    </div>
  </div>;
}
