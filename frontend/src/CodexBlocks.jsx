import React from 'react';
import {BookOpenCheck,CircleDashed,Clock,GitCompare,Lightbulb,Target,Terminal} from 'lucide-react';
import {goalProgress, usageLine, elapsedLabel} from './codexEvents.mjs';

/**
 * What a Codex turn shows beyond its prose.
 *
 * These are the blocks `/api/agent/events` carries for a run driven by the app-server: thinking, an
 * ordered plan that updates in place, live stdout for one command item, the turn's unified diff,
 * token counters, the goal and the plan's rate-limit windows. Nothing here invents a value — a block
 * renders only what its event reported, and a missing field reads as "not reported".
 */

const short = value => Number(value) || 0;

/** Model thinking, collapsed by default: it is context to reach for, not a wall to scroll past. */
export function ReasoningBlock({block}){
  if(!block.text)return null;
  return <details className="codex-block is-reasoning">
    <summary><Lightbulb size={13}/><span>Thinking</span><em>{block.open?'following':'read once'}</em></summary>
    <p className="codex-reasoning-text" tabIndex={0}>{block.text}</p>
  </details>;
}

/** The plan item as a checklist. A step has no completion signal of its own, so none is claimed. */
export function PlanBlock({block}){
  const steps=block.steps||[];
  if(!steps.length)return null;
  return <section className="codex-block is-plan" aria-label="Codex plan">
    <header><CircleDashed size={13}/><span>Plan</span><em>{steps.length} {steps.length===1?'step':'steps'}</em></header>
    <ol>{steps.map((step,index)=><li key={`${index}-${step}`}>
      <span className="plan-index">{index+1}</span><p>{step}</p></li>)}</ol>
    {block.buffer&&<p className="plan-streaming">{block.buffer.trim()}</p>}
  </section>;
}

/** Live stdout/patch text for one tool item: monospace, capped height, scrollable both ways. */
export function CommandStreamBlock({block}){
  const label=block.stream==='patch'?'Patch output':'Command output';
  return <section className="codex-block is-command" aria-label={label}>
    <header><Terminal size={13}/><span>{label}</span>
      {block.itemId&&<em title={block.itemId}>item {block.itemId.slice(0,10)}</em>}</header>
    <pre className="codex-stream" tabIndex={0} aria-label={label}>{block.text||'Nothing printed yet.'}</pre>
  </section>;
}

/** The turn-level diff, in the same added/removed language as an approval card's proposed change. */
export function TurnDiffBlock({block}){
  return <section className="codex-block is-diff" aria-label="Turn changes">
    <header><GitCompare size={13}/><span>Changes this turn</span></header>
    <pre className="agent-step-diff" tabIndex={0} aria-label="Changes written">{
      String(block.diff||'').split('\n').map((line,index)=><span key={index}
        className={line.startsWith('+')?'is-added':line.startsWith('-')?'is-removed':''}>{line||' '}{'\n'}</span>)}</pre>
  </section>;
}

/** A hook, MCP or terminal event the child reported about itself. */
export function SignalBlock({block}){
  const label={hook:'Hook',mcp:'MCP server',terminal:'Terminal'}[block.kind]||block.kind;
  return <section className={`codex-block is-${block.kind}`}>
    <header><Clock size={13}/><span>{label}</span></header>
    <p className="codex-signal-detail" tabIndex={0}>{block.detail}</p>
  </section>;
}

/** Tokens used against the budget the goal was set with, plus the elapsed clock it reported. */
export function GoalBlock({goal}){
  const progress=goalProgress(goal);
  if(!progress)return null;
  return <section className="codex-block is-goal" aria-label="Thread goal">
    <header><Target size={13}/><span>Goal</span>{goal.status&&<em>{goal.status}</em>}</header>
    {goal.objective&&<p className="goal-objective">{goal.objective}</p>}
    <div className="goal-meter" role="img" aria-label={progress.unbudgeted
      ?`${progress.used} tokens used, no budget set`
      :`${progress.percent} percent of ${progress.budget} tokens used`}>
      <i style={{width:`${Math.max(progress.unbudgeted?0:2,Math.min(100,progress.percent))}%`}}/></div>
    <small>{progress.unbudgeted
      ?`${progress.used} tokens · no budget reported`
      :`${progress.used} / ${progress.budget} tokens · ${progress.percent}%`}{goal.timeUsedSeconds!=null?` · ${elapsedLabel(goal.timeUsedSeconds)}`:''}</small>
  </section>;
}

/** The plan windows the child pushed, using the same meter words as the account sheet. */
export function LimitsBlock({limits}){
  const windows=Array.isArray(limits?.windows)?limits.windows:[];
  if(!windows.length)return null;
  return <section className="codex-block is-limits" aria-label="Rate limits">
    <header><BookOpenCheck size={13}/><span>Plan windows</span></header>
    {windows.map((window,index)=><div className="limit-row" key={window.kind||index}
      data-low={short(window.remaining_percent??window.remaining)<=15?'true':'false'}>
      <header><span>{window.label||window.kind||'Usage limit'}</span>
        <b>{window.remaining_percent!=null?`${window.remaining_percent}% left`
          :window.remaining!=null?`${window.remaining}% left`:'Not reported'}</b></header>
      {window.resets_in&&<small>{window.resets_in}</small>}
    </div>)}
    {limits?.notice&&<p className="codex-signal-detail">{limits.notice}</p>}
  </section>;
}

/** Counters a `usage` event carried. An empty metric set renders nothing rather than zeros. */
export function UsageBlock({metrics}){
  const line=usageLine(metrics||{});
  if(!line)return null;
  return <p className="codex-usage-line" aria-label="Tokens this turn">{line}</p>;
}

/** One folded batch of Codex blocks, in arrival order. */
export default function CodexBlocks({blocks=[],goal=null,limits=null,usageMetrics=null}){
  const rows=blocks||[];
  if(!rows.length&&!goal&&!limits&&!usageMetrics)return null;
  return <div className="codex-blocks">
    {rows.map(block=>{
      if(block.kind==='reasoning')return <ReasoningBlock key={block.id} block={block}/>;
      if(block.kind==='plan')return <PlanBlock key={block.id} block={block}/>;
      if(block.kind==='command')return <CommandStreamBlock key={block.id} block={block}/>;
      if(block.kind==='diff')return <TurnDiffBlock key={block.id} block={block}/>;
      return <SignalBlock key={block.id} block={block}/>;
    })}
    {goal&&<GoalBlock goal={goal}/>}
    {limits&&<LimitsBlock limits={limits}/>}
    {usageMetrics&&<UsageBlock metrics={usageMetrics}/>}
  </div>;
}
