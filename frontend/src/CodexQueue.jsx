import React,{useEffect,useMemo,useState} from 'react';
import {ArrowUpLeft,ChevronDown,ChevronUp,Send,X,XCircle} from 'lucide-react';
import {emptyQueue,queueReducer,queueCountLabel,nextPending} from './codexQueue.mjs';

/**
 * Prompts typed while a turn is running.
 *
 * Codex keeps its own queue; this is the list AIDA shows so a submitted prompt is never invisible
 * between typing it and it reaching the child. It lives in the caller's state (persisted per
 * conversation), never in a backend table, and every row can be reordered, edited, deleted or
 * steered into the live turn. A steer that the route refused keeps its prompt on the list and
 * prints the returned notice instead of pretending it landed.
 */

const STORAGE='aida.codex.queue.v1';

/** Per-conversation persistence: a reload must not silently drop what the operator queued. */
export function loadQueue(storage,key){
  if(!storage||!key)return emptyQueue();
  try{
    const raw=storage.getItem(`${STORAGE}:${key}`);
    if(!raw)return emptyQueue();
    const parsed=JSON.parse(raw);
    const items=Array.isArray(parsed?.items)?parsed.items.filter(row=>typeof row?.text==='string'&&row.text):[];
    return {...emptyQueue(),items};
  }catch{return emptyQueue()}
}

export function saveQueue(storage,key,state){
  if(!storage||!key)return false;
  try{
    if(!state.items.length)storage.removeItem(`${STORAGE}:${key}`);
    else storage.setItem(`${STORAGE}:${key}`,JSON.stringify({items:state.items.map(row=>
      ({id:row.id,text:row.text,options:row.options||{},at:row.at}))}));
    return true;
  }catch{return false}
}

export default function CodexQueue({conversationKey,storage,busy,canSteer,onSteer,onSendNow,control}){
  const [state,dispatch]=React.useReducer(queueReducer,conversationKey,
    key=>loadQueue(typeof window==='undefined'?null:(storage||window.localStorage),key));
  useEffect(()=>{saveQueue(storage||window.localStorage,conversationKey,state)},[conversationKey,state,storage]);
  // The composer needs to add and steer from its own keys, so the handle is published to the caller
  // rather than reaching into this component's state from outside.
  useEffect(()=>{
    if(!control)return undefined;
    control.current={
      add:(text,options)=>dispatch({type:'enqueue',text,options}),
      drop:id=>dispatch({type:'remove',id}),
      steerNext(){
        const row=nextPending(state);
        if(!row)return false;
        // Marked in flight here so a second ⌘Enter cannot steer the same prompt twice while the first
        // request is still open; a refusal puts it back as pending, a landing removes it.
        dispatch({type:'sent',id:row.id});
        onSteer?.(row,()=>dispatch({type:'settle',id:row.id}),notice=>dispatch({type:'refuse',id:row.id,notice}));
        return true;
      },
    };
    return undefined;
  },[control,onSteer,state]);
  const pending=useMemo(()=>state.items.filter(row=>row.status!=='sent'),[state.items]);
  const next=nextPending(state);

  if(!state.items.length&&!state.error)return null;
  return <section className="codex-queue" aria-label="Queued prompts">
    <header><span>{queueCountLabel(pending.length)}</span>
      {state.error&&<p className="queue-error" role="status">{state.error}
        <button type="button" aria-label="Dismiss" onClick={()=>dispatch({type:'dismiss'})}><X size={11}/></button></p>}</header>
    <ol>{state.items.map((row,index)=><li key={row.id} data-status={row.status||'pending'}>
      <p className="queue-text">{row.text}</p>
      <div className="queue-actions">
        <button type="button" aria-label="Move up" disabled={index===0}
          onClick={()=>dispatch({type:'up',id:row.id})}><ChevronUp size={12}/></button>
        <button type="button" aria-label="Move down" disabled={index===pending.length-1}
          onClick={()=>dispatch({type:'down',id:row.id})}><ChevronDown size={12}/></button>
        <button type="button" title={canSteer?'Steer this turn with it':'Only a live Codex turn can be steered'}
          disabled={!busy||!canSteer||row.status==='sent'}
          onClick={()=>{dispatch({type:'sent',id:row.id});void onSteer?.(row,
            ()=>dispatch({type:'settle',id:row.id}),notice=>dispatch({type:'refuse',id:row.id,notice}))}}>
          <ArrowUpLeft size={12}/><span>Steer</span></button>
        <button type="button" title="Send it as the next turn instead" disabled={busy||row.status==='sent'}
          onClick={()=>void onSendNow?.(row,()=>dispatch({type:'settle',id:row.id}))}>
          <Send size={12}/></button>
        <button type="button" aria-label="Delete this prompt"
          onClick={()=>dispatch({type:'remove',id:row.id})}><XCircle size={12}/></button>
      </div>
    </li>)}</ol>
    {next&&busy&&canSteer&&<p className="queue-foot"><ArrowUpLeft size={11}/>⌘Enter steers the live turn with “{next.text.slice(0,60)}”.</p>}
  </section>;
}

export {emptyQueue,queueReducer,nextPending};
