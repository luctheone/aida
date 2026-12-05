import React,{useEffect,useState} from 'react';
import {ChevronLeft,Monitor,MonitorOff,Moon,Sun} from 'lucide-react';
import {api} from './panels';
import {describePresence,PRESENCE_POLICY} from './presenceModel.mjs';
import './model-power.css';

const SCREEN_ICONS = {awake:Sun, locked:Moon, asleep:Moon};

/** Read-only. AIDA reports what the wrapper observed and never offers a power control. */
export default function AgentPresence({presence,apiClient=api,onBack}){
  const [live,setLive]=useState(presence||null);
  useEffect(()=>{
    let active=true;
    const read=()=>{apiClient('/agent/status').then(row=>{if(active)setLive(row)}).catch(()=>{})};
    read();
    const timer=setInterval(read,5000);
    return()=>{active=false;clearInterval(timer)};
  },[apiClient]);
  const view=describePresence(live||{});
  const ScreenIcon=SCREEN_ICONS[live?.screen]||MonitorOff;
  return <section className="workbench-permissions" aria-label="Unattended work">
    {onBack&&<button type="button" className="workbench-back" onClick={onBack}><ChevronLeft size={13}/>Settings</button>}
    <h2>Unattended work</h2>
    <div className={`model-power ${view.attended?'is-on':'is-off'}`}>
      <div className="model-power-heading"><span className="model-power-icon"><ScreenIcon size={14}/></span>
        <div><strong>{view.label}</strong><small>{view.reason||(view.attended?'You are at this Mac.':'This Mac is not showing an active screen.')}</small></div>
      </div>
    </div>
    <section className="workbench-permission-scope" aria-label="Observed signals">
      <div><Monitor size={14}/><strong>Observed on this Mac</strong></div>
      <p>Screens: {live?.screen ? view.screen : 'the app has not reported a lock or sleep'}. Lid: {view.lid.toLowerCase()}. {view.surfaces.length?`Shared: ${view.surfaces.join(' and ')}.`:'No window or tab is shared.'}</p>
    </section>
    <section className="workbench-permission-scope" aria-label="What happens when you step away">
      {PRESENCE_POLICY.map(line=><p key={line.slice(0,24)}>{line}</p>)}
    </section>
  </section>;
}
