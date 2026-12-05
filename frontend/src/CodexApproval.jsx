import React,{useEffect,useMemo,useState} from 'react';
import {Check,Shield,Terminal,X,XCircle} from 'lucide-react';
import {decisionButtons, approvalHeading, approvalCommands, approvalFiles, approvalPayload,
  questionPayload, answersPayload, questionsAnswered, isSecretQuestion, emptyDecisionNotice,
  expirySeconds, expiryLabel} from './codexApproval.mjs';

/**
 * A parked request from the Codex harness, or from AIDA's own tool loop.
 *
 * The card shows what the child asked for — the exact command lines, the file list, the proposed
 * diff — and offers one button per decision the card itself listed, in the words a reader would
 * use. Nothing is auto-accepted, no button is drawn for a decision the responder did not offer, and
 * a card with no live option says so instead of presenting a control that cannot work. A question
 * card sends `answers` keyed by the question's own id.
 */

const KIND_ICON={command:Terminal,fileChange:Shield,permissions:Shield,question:Check,
  elicitation:Shield,dynamicTool:Terminal};

/** One second a tick, so an expired card stops claiming time it does not have. */
function useCountdown(seconds){
  const [elapsed,setElapsed]=useState(0);
  useEffect(()=>{
    setElapsed(0);
    if(!seconds)return undefined;
    const timer=setInterval(()=>setElapsed(value=>value+1),1000);
    return()=>clearInterval(timer);
  },[seconds]);
  return expirySeconds(seconds,elapsed);
}

function QuestionSet({questions,picked,onPick}){
  return <div className="approval-questions">{questions.map(question=>{
    const id=String(question.id??'');
    const secret=isSecretQuestion(question);
    const chosen=[].concat(picked[id]??[]);
    return <fieldset className="approval-question" key={id||question.question}>
      <legend>{question.header||question.question||'Answer'}</legend>
      {question.header&&question.question&&<p className="approval-question-text">{question.question}</p>}
      {secret
        ?<p className="approval-secret">This answer is marked secret, so AIDA will not send it as text.</p>
        :<div className="approval-options">{(question.options||[]).map(option=>{
          const value=option.label||option.value||'';
          const active=chosen.includes(value);
          return <label className="approval-option" data-on={active?'true':'false'} key={`${id}-${value}`}>
            <input type={question.isOther?'checkbox':'radio'} name={`q-${id}`} checked={active}
              onChange={()=>onPick(id,value,question.isOther?null:'single')}/>
            <span><strong>{value}</strong>{option.description&&<small>{option.description}</small>}</span>
          </label>})}
          {question.isOther&&<input className="approval-other"
            aria-label={`Another answer for ${question.header||question.question||'this question'}`}
            placeholder="Or type your own" value={picked[`${id}-other`]||''}
            onChange={event=>onPick(id,event.target.value,'other')} />}
        </div>}
    </fieldset>})}</div>;
}

export default function CodexApproval({approval,pending,error='',onDecision,onStopTurn}){
  const [picked,setPicked]=useState({});
  const remaining=useCountdown(approval?.expires_in);
  const buttons=useMemo(()=>decisionButtons(approval),[approval]);
  const questions=Array.isArray(approval?.questions)?approval.questions:[];
  const commands=approvalCommands(approval);
  const files=approvalFiles(approval);
  const isQuestion=String(approval?.kind||'')==='question'&&questions.length>0;
  const notice=emptyDecisionNotice(approval);
  const answered=questionsAnswered(questions,picked);
  const Icon=KIND_ICON[approval?.kind]||Shield;
  if(!approval)return null;

  const pick=(id,value,mode)=>setPicked(current=>{
    if(mode==='other'){
      // The free-text box is the "or write your own" option: it replaces a picked choice rather
      // than joining it, so exactly one answer travels for this question.
      const next={...current,[`${id}-other`]:value};
      if(value)next[id]=[value];else delete next[id];
      return next;
    }
    if(mode==='multi'){
      const rows=current[id]||[];
      return {...current,[id]:rows.includes(value)?rows.filter(row=>row!==value):[...rows,value],
        [`${id}-other`]:'',};
    }
    return {...current,[id]:[value],[`${id}-other`]:''};
  });

  const send=(decision,approved)=>{
    const payload=approvalPayload({...approval,run_id:approval.run_id},decision);
    onDecision?.({...payload,approved});
  };

  return <section className="workbench-approval is-codex" data-kind={approval.kind||''}
    aria-label="Permission request" aria-live="polite">
    <header>
      <span className="workbench-approval-icon"><Icon size={15}/></span>
      <div><span>Codex is waiting on you{approval.method?` · ${approval.method}`:''}</span>
        <h3>{approvalHeading(approval)}</h3></div>
      {remaining!==null&&<em className={`approval-expiry ${remaining<=30?'is-low':''}`}
        title="AIDA answers nothing on your behalf when this runs out">
        {remaining>0?`${expiryLabel(remaining)} left`:'Expired'}</em>}
    </header>

    {commands.length>0&&<div className="approval-commands">{commands.map((line,index)=><pre key={index}
      tabIndex={0} aria-label={`Command ${index+1}`}>{line}</pre>)}</div>}
    {files.length>0&&<ul className="approval-files">{files.map((row,index)=><li key={`${row.path}-${index}`}>
      <span>{row.path}</span>{row.kind&&<em>{row.kind}</em>}</li>)}</ul>}
    {!commands.length&&!files.length&&approval.detail&&<p>{approval.detail}</p>}
    {approval.grant_root&&<p className="approval-grant">Requested root: {approval.grant_root}</p>}
    {approval.diff&&<pre aria-label="Proposed changes" tabIndex={0}>{approval.diff.split('\n').map((line,index)=><span key={index}
      className={line.startsWith('+')?'is-added':line.startsWith('-')?'is-removed':''}>{line||' '}{'\n'}</span>)}</pre>}

    {isQuestion&&<QuestionSet questions={questions} picked={picked} onPick={pick}/>}
    {error&&<p className="workbench-approval-error" role="alert">{error}</p>}

    {buttons.length===0&&!isQuestion&&<p className="approval-empty" role="status">{notice}</p>}

    <div className="workbench-approval-actions">
      {isQuestion&&<>
        <button type="button" disabled={pending||!answered}
          onClick={()=>send('accept',true)}><Check size={12}/>{pending?'Sending…':'Send answer'}</button>
        <button type="button" className="is-danger" disabled={pending}
          onClick={()=>{const base=approvalPayload(approval,'cancel');
            onDecision?.({...base,approved:false,decision:'cancel'})}}>
          <XCircle size={12}/>Decline</button>
      </>}
      {buttons.map(row=>{
        const blocked=isQuestion&&!answered&&row.approved;
        return <button type="button" key={row.decision} data-tone={row.tone}
          className={`approval-decision ${row.approved?'is-approve':''} ${row.tone}`}
          title={row.title||undefined} disabled={pending||blocked}
          onClick={()=>send(row.decision,row.approved)}>
          {row.approved?<Check size={12}/>:<X size={12}/>}
          <span>{pending?'Sending…':row.label}</span></button>})}
      {onStopTurn&&<button type="button" className="approval-stop" disabled={pending}
        onClick={()=>void onStopTurn()}><XCircle size={12}/><span>Stop the turn</span></button>}
    </div>
  </section>;
}

export {answersPayload, questionPayload};
