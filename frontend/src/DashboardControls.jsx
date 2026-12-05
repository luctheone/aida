import React, {useMemo} from 'react';
import {Maximize2, Minimize2, Pause, Play, RotateCcw} from 'lucide-react';
import './dashboard-controls.css';

/** Small, real controls. Visual depth never implies an unavailable operation. */
export function InstrumentButton({icon: Icon, label, children, active=false, className='', ...props}) {
  return <button type="button" className={`instrument-button ${active?'is-active':''} ${className}`} aria-label={label} title={label} {...props}>
    {Icon&&<Icon size={16} strokeWidth={1.65} aria-hidden="true"/>}
    {children}
  </button>;
}

export function InstrumentTransport({paused=false, onPause, onReset, onExpand, expanded=false}) {
  return <div className="instrument-transport" role="group" aria-label="Instrument controls">
    <InstrumentButton icon={RotateCcw} label="Reset instrument view" onClick={onReset} disabled={!onReset}/>
    <InstrumentButton className="instrument-transport__main" icon={paused?Play:Pause} label={paused?'Resume ambient motion':'Pause ambient motion'} active={paused} aria-pressed={paused} onClick={onPause} disabled={!onPause}/>
    <InstrumentButton icon={expanded?Minimize2:Maximize2} label={expanded?'Return to desk':'Open full instrument'} onClick={onExpand} disabled={!onExpand}/>
  </div>;
}

export function InstrumentSegments({options=[], value, onChange, label}) {
  const active=options.findIndex(option=>option.value===value),count=Math.max(1,options.length);
  return <div className="instrument-segments" role="group" aria-label={label} style={{gridTemplateColumns:`repeat(${count},minmax(0,1fr))`}}>
    {active>=0&&<span className="instrument-segments__thumb" aria-hidden="true" style={{left:`calc(4px + (100% - 5px) * ${active/count})`,width:`calc((100% - ${8+(count-1)*3}px) / ${count})`}}/>}
    {options.map(option=><button type="button" key={option.value} aria-pressed={value===option.value} onClick={()=>onChange?.(option.value)} disabled={!onChange}>
      {option.label}
    </button>)}
  </div>;
}

const SINGAPORE_DATE=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Singapore',year:'numeric',month:'2-digit',day:'2-digit'});
const SINGAPORE_WEEKDAY=new Intl.DateTimeFormat('en-SG',{timeZone:'Asia/Singapore',weekday:'short'});
function dayKey(date) {
  const parts=Object.fromEntries(SINGAPORE_DATE.formatToParts(date).map(part=>[part.type,part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** The bars are counts of supplied event timestamps, never generated telemetry. */
export function recordedActivityBins(events=[], now=new Date()) {
  const current=new Date(now);
  if(!Number.isFinite(+current))return [];
  const day=new Date(`${dayKey(current)}T12:00:00Z`);
  const bins=Array.from({length:7},(_,index)=>{
    const date=new Date(+day-(6-index)*86400000);
    return {date:dayKey(date),label:SINGAPORE_WEEKDAY.format(date),count:0};
  });
  const lookup=new Map(bins.map(bin=>[bin.date,bin]));
  for(const event of events) {
    const raw=event?.at||event?.recorded_at||event?.created_at;
    if(!raw)continue;
    const date=new Date(raw);
    if(!Number.isFinite(+date)||+date>+current)continue;
    const bin=lookup.get(dayKey(date));
    if(bin)bin.count+=1;
  }
  return bins;
}

export function InstrumentSignal({events=[], label='Recorded activity'}) {
  // Recompute on render so a parent status refresh also crosses midnight correctly.
  const dateKey=dayKey(new Date());
  const bins=useMemo(()=>recordedActivityBins(events),[events,dateKey]);
  const maximum=Math.max(1,...bins.map(bin=>bin.count));
  const total=bins.reduce((sum,bin)=>sum+bin.count,0);
  const description=bins.map(bin=>`${bin.label} ${bin.date}: ${bin.count}`).join('; ');
  return <div className="instrument-signal">
    <div className="instrument-signal__heading"><span>{label}</span><span>{total?`${total} in 7 days`:'No events in 7 days'}</span></div>
    <svg viewBox="0 0 280 62" role="img" aria-label={`${label}. ${description}`}>
      <line className="instrument-signal__axis" x1="7" y1="29" x2="273" y2="29"/>
      {bins.map((bin,index)=>{
        const x=20+index*40;
        const height=bin.count?6+38*(bin.count/maximum):1;
        return <g key={bin.date}>
          <title>{`${bin.date}: ${bin.count} recorded ${bin.count===1?'event':'events'}`}</title>
          <rect className={`instrument-signal__bar ${bin.count?'has-events':''}`} x={x-1} y={29-height/2} width="2" height={height} rx="1"/>
          <text x={x} y="58" textAnchor="middle">{bin.label.slice(0,1)}</text>
        </g>;
      })}
    </svg>
  </div>;
}
