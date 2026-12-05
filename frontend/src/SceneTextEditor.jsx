import React,{useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {createTextHistory,formatTextRange,moveTextHistory,readEditableText,reconcileTextRuns,recordTextEdit,replaceTextRange,restoreTextSelection,selectedTextStyle,textCss,textSegments,toggleTextRange} from './sceneRichText.mjs';

const fonts=['Instrument Sans','Instrument Serif','Inter','Arial','Georgia','Courier New'];
const emphasis={b:'fontWeight',i:'fontStyle',u:'textDecoration'};
const sameRange=(a,b)=>a.start===b.start&&a.end===b.end&&Boolean(a.backward)===Boolean(b.backward);
const emptyStyle={};

function revealCaret(element){
  const document=element.ownerDocument,selection=document.getSelection();
  if(!selection?.focusNode||!element.contains(selection.focusNode))return;
  const caret=document.createRange();caret.setStart(selection.focusNode,selection.focusOffset);caret.collapse(true);
  // A trailing placeholder BR has a box even when the collapsed Range does not.
  const rect=caret.getClientRects()[0]||selection.focusNode.childNodes[selection.focusOffset]?.getBoundingClientRect?.();
  if(!rect)return;
  const viewport=element.getBoundingClientRect(),padding=12;
  if(rect.bottom>viewport.bottom-padding)element.scrollTop+=rect.bottom-viewport.bottom+padding;
  else if(rect.top<viewport.top+padding)element.scrollTop+=rect.top-viewport.top-padding;
}

export default function SceneTextEditor({text='',runs=[],style=emptyStyle,onSave,onCancel,busy=false}){
  const history=useRef(null);
  if(!history.current)history.current=createTextHistory({text,runs});
  const [draft,setDraft]=useState(history.current.present),[renderVersion,setRenderVersion]=useState(0),[error,setError]=useState('');
  const [range,setRange]=useState(draft.selection),[composing,setComposing]=useState(false),[sizeInput,setSizeInput]=useState(null);
  const root=useRef(null),paintedRoot=useRef(null),selection=useRef(draft.selection),before=useRef(null),composition=useRef(false),restore=useRef(!busy),scroll=useRef({top:0,left:0});
  // Native mutations are never reconciled against React's old child tree. Each
  // committed edit renders only safe spans, then restores the logical selection.
  const chunks=useMemo(()=>textSegments(history.current.present.text,history.current.present.runs),[renderVersion]);
  const selected=selectedTextStyle(draft.text,draft.runs,range.start,range.end,style);
  const disabled=busy||composing,hasSelection=range.end>range.start;

  function rememberRange(value=readEditableText(root.current).range){
    if(!value)return selection.current;
    selection.current=value;setRange(previous=>sameRange(previous,value)?previous:value);return value;
  }
  function renderDraft(focus=true){
    scroll.current={top:root.current?.scrollTop||0,left:root.current?.scrollLeft||0};
    const present=history.current.present;
    rememberRange(present.selection);setDraft(present);restore.current=focus;setRenderVersion(value=>value+1);setError('');
  }
  function commit(next,after,beforeRange=selection.current,focus=true){
    history.current=recordTextEdit(history.current,{...next,selection:after},beforeRange);
    renderDraft(focus);
  }
  function changed(){
    if(composition.current)return;
    if(busy){renderDraft(false);return;}
    const value=readEditableText(root.current),previous=history.current.present;
    const prior=before.current?.range||selection.current,after=value.range||prior;
    let replacement=prior;
    if(before.current?.type?.startsWith('delete')&&prior.start===prior.end){
      const removed=Array.from(previous.text).length-Array.from(value.text).length;
      replacement={start:Math.min(prior.start,after.start),end:Math.min(prior.start,after.start)+Math.max(0,removed)};
    }
    before.current=null;
    commit({text:value.text,runs:reconcileTextRuns(previous.text,value.text,previous.runs,replacement)},after,prior);
  }
  function insert(insertion){
    if(busy||composition.current)return;
    const prior=rememberRange(),previous=history.current.present;
    const next=replaceTextRange(previous.text,previous.runs,prior.start,prior.end,insertion);
    const caret=prior.start+Array.from(insertion).length;
    before.current=null;commit(next,{start:caret,end:caret},prior);
  }
  function format(patch,{toggle,focus=true}={}){
    if(busy||composition.current)return;
    const current=history.current.present,{start,end}=rememberRange();
    try{
      const nextRuns=toggle?toggleTextRange(current.text,current.runs,start,end,toggle,style):formatTextRange(current.text,current.runs,start,end,patch);
      commit({...current,runs:nextRuns},selection.current,selection.current,focus);
    }catch(failure){setError(failure.message);}
  }
  function travel(direction){
    if(busy||composition.current)return;
    const next=moveTextHistory(history.current,direction,rememberRange());
    if(next===history.current)return;
    history.current=next;before.current=null;setSizeInput(null);renderDraft();
  }
  function beforeInput(event){
    if(busy){event.preventDefault();return;}
    if(composition.current||event.isComposing)return;
    before.current={range:rememberRange(),type:event.inputType};
    if(!event.cancelable)return;
    if(event.inputType==='historyUndo'||event.inputType==='historyRedo'){
      event.preventDefault();travel(event.inputType==='historyUndo'?'undo':'redo');
    }else if(['formatBold','formatItalic','formatUnderline'].includes(event.inputType)){
      event.preventDefault();format(null,{toggle:{formatBold:'fontWeight',formatItalic:'fontStyle',formatUnderline:'textDecoration'}[event.inputType]});
    }else if(event.inputType==='insertParagraph'||event.inputType==='insertLineBreak'){
      event.preventDefault();insert('\n');
    }else if(['insertText','insertReplacementText'].includes(event.inputType)&&event.data!==null){
      event.preventDefault();insert(event.data);
    }else if(['insertFromPaste','insertFromDrop','insertFromYank'].includes(event.inputType)){
      // Paste has its own text/plain path. Never let native rich HTML in.
      event.preventDefault();
    }
  }
  useLayoutEffect(()=>{
    const element=root.current,remounted=paintedRoot.current!==element;paintedRoot.current=element;
    element.addEventListener('beforeinput',beforeInput);
    if(remounted){
      if(restore.current&&!busy){
        element.focus({preventScroll:true});
        const {start,end,backward}=selection.current;restoreTextSelection(element,start,end,backward);
      }
      element.scrollTop=scroll.current.top;element.scrollLeft=scroll.current.left;
      if(restore.current&&!busy)revealCaret(element);
      restore.current=false;
    }
    if(busy&&composition.current){
      // A disabled editor cannot keep a half-composed native DOM alive.
      composition.current=false;before.current=null;setComposing(false);renderDraft(false);
    }
    return()=>element.removeEventListener('beforeinput',beforeInput);
  },[renderVersion,busy,style]);
  useEffect(()=>{
    const update=()=>{if(!composition.current)rememberRange();};
    const document=root.current.ownerDocument;
    document.addEventListener('selectionchange',update);return()=>document.removeEventListener('selectionchange',update);
  },[]);
  function keyboard(event){
    event.stopPropagation();
    if(busy){if(event.key!=='Tab')event.preventDefault();return;}
    // Escape/Enter are IME controls until composition has actually committed.
    if(composition.current||event.nativeEvent.isComposing||event.keyCode===229)return;
    const modifier=event.metaKey||event.ctrlKey,key=event.key.toLowerCase();
    if(event.key==='Escape'){event.preventDefault();onCancel();}
    else if(modifier&&event.key==='Enter'){event.preventDefault();onSave({text:history.current.present.text,runs:history.current.present.runs});}
    else if(!event.target.matches('input,select')){
      if(modifier&&(key==='z'||key==='y')){event.preventDefault();travel(key==='y'||event.shiftKey?'redo':'undo');}
      else if(modifier&&emphasis[key]){event.preventDefault();format(null,{toggle:emphasis[key]});}
    }
  }
  const holdSelection=event=>{event.preventDefault();rememberRange();};
  const save=()=>{if(!busy&&!composition.current)onSave({text:history.current.present.text,runs:history.current.present.runs});};
  return <div className="scene-text-editing" aria-busy={busy} onPointerDown={event=>event.stopPropagation()} onWheel={event=>event.stopPropagation()} onKeyDown={keyboard}>
    <div className="scene-text-format" role="toolbar" aria-label="Selected text formatting">
      <button type="button" disabled={disabled||!history.current.past.length} onPointerDown={holdSelection} onClick={()=>travel('undo')} aria-label="Undo text edit">Undo</button>
      <button type="button" disabled={disabled||!history.current.future.length} onPointerDown={holdSelection} onClick={()=>travel('redo')} aria-label="Redo text edit">Redo</button>
      <button type="button" disabled={disabled||!hasSelection} onPointerDown={holdSelection} onClick={()=>format(null,{toggle:'fontWeight'})} aria-pressed={selected.fontWeight===null?'mixed':Number(selected.fontWeight)>=600} aria-label="Bold selected text"><b>B</b></button>
      <button type="button" disabled={disabled||!hasSelection} onPointerDown={holdSelection} onClick={()=>format(null,{toggle:'fontStyle'})} aria-pressed={selected.fontStyle===null?'mixed':selected.fontStyle==='italic'} aria-label="Italic selected text"><i>I</i></button>
      <button type="button" disabled={disabled||!hasSelection} onPointerDown={holdSelection} onClick={()=>format(null,{toggle:'textDecoration'})} aria-pressed={selected.textDecoration===null?'mixed':selected.textDecoration==='underline'} aria-label="Underline selected text"><u>U</u></button>
      <button type="button" disabled={disabled||!hasSelection} onPointerDown={holdSelection} onClick={()=>format({fontWeight:400,fontStyle:'normal',textDecoration:'none'})}>Regular</button>
      <label>Font<select aria-label="Selected text font" disabled={disabled||!hasSelection} style={{color:'inherit',background:'#202122',font:'inherit',maxWidth:140}} value={selected.fontFamily??''} onChange={event=>format({fontFamily:event.target.value},{focus:false})}>
        <option value="" disabled>{hasSelection?'Mixed':'Select text'}</option>
        {[...new Set([...fonts,...(selected.fontFamily?[selected.fontFamily]:[])])].map(font=><option key={font}>{font}</option>)}
      </select></label>
      <label>Size<input type="number" aria-label="Selected text size" disabled={disabled||!hasSelection} min="1" max="1000" step="any" placeholder={hasSelection?'Mixed':''} style={{width:58}} value={sizeInput??selected.fontSize??''} onBlur={()=>setSizeInput(null)} onChange={event=>{
        const value=event.target.value;setSizeInput(value);
        const fontSize=Number(value);
        if(value&&Number.isFinite(fontSize)&&fontSize>=1&&fontSize<=1000)format({fontSize},{focus:false});
        else setError('Choose a text size from 1 to 1000.');
      }}/></label>
      <label>Colour<input type="color" aria-label="Selected text colour" disabled={disabled||!hasSelection} value={/^#[0-9a-f]{6}$/i.test(selected.fill)?selected.fill:'#efebe3'} onChange={event=>format({fill:event.target.value},{focus:false})}/></label>
      <button type="button" onClick={()=>{if(!disabled)onCancel();}} disabled={disabled}>Cancel</button>
      <button type="button" className="scene-primary" onClick={save} disabled={disabled}>Save text</button>
    </div>
    <div key={renderVersion} ref={root} contentEditable={!busy} suppressContentEditableWarning role="textbox" aria-label="Edit canvas text" aria-multiline="true" aria-disabled={busy} spellCheck="false" className="scene-editable-text" style={textCss({...style,textDecoration:'none'})} onInput={changed} onCompositionStart={()=>{
      if(busy)return;
      before.current={range:rememberRange(),type:'insertCompositionText'};composition.current=true;setComposing(true);
    }} onCompositionEnd={()=>{composition.current=false;setComposing(false);changed();}} onPaste={event=>{
      event.preventDefault();if(!busy&&!composition.current){const value=event.clipboardData.getData('text/plain');if(value)insert(value.replace(/\r\n?/g,'\n'));}
    }} onDrop={event=>event.preventDefault()} onDragStart={event=>event.preventDefault()}>
      {/* Decorations belong on leaves: an ancestor's underline cannot be cancelled by a child. */}
      {chunks.map((segment,index)=><span key={index} style={textCss({...style,...segment.style})}>{segment.text}</span>)}
      {(!draft.text||draft.text.endsWith('\n'))&&<br data-scene-placeholder="true"/>}
    </div>
    {error&&<p className="scene-inline-error" role="alert">{error}</p>}
    <p className="scene-text-help">Select words to format. ⌘/Ctrl + Z undoes; Shift + Z redoes. ⌘/Ctrl + Enter saves; Escape cancels.</p>
  </div>;
}
