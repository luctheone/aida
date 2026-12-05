import React from 'react';
import {Check,Shield,Terminal,X} from 'lucide-react';

export default function ToolApproval({approval,pending,error,onDecision}){
  if(!approval)return null;
  return <section className="workbench-approval" aria-label="Permission request" aria-live="polite">
    <header><span className="workbench-approval-icon">{approval.tool==='command_run'?<Terminal size={15}/>:<Shield size={15}/>}</span><div><span>Permission request</span><h3>{approval.title}</h3></div></header>
    {approval.detail&&<p>{approval.detail}</p>}
    {approval.diff&&<pre aria-label="Proposed changes" tabIndex={0}>{approval.diff.split('\n').map((line,index)=><span key={index} className={line.startsWith('+')?'is-added':line.startsWith('-')?'is-removed':''}>{line||' '}{'\n'}</span>)}</pre>}
    {error&&<p className="workbench-approval-error" role="alert">{error}</p>}
    <div className="workbench-approval-actions">
      <button type="button" disabled={pending} onClick={()=>onDecision(false)}><X size={12}/>Deny</button>
      <button type="button" className="is-approve" disabled={pending} onClick={()=>onDecision(true)}><Check size={12}/>{pending?'Sending…':'Allow once'}</button>
    </div>
  </section>;
}
