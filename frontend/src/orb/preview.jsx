import React,{useState,useMemo,useCallback} from 'react';
import {createRoot} from 'react-dom/client';
import AidaOrb from '../AidaOrb.jsx';
const titles=['Northstar','Morgan','Field robotics','Signal lab','Aster','Operator conversations','Research programme','Working agreement','Prototype review','Open questions','Core hypothesis','Pilot preparation','Next conversation','Evidence gathering','Interface study','Access and context','Systems research','Strategy review','Local inference','Community pilot','Future direction','Memory continuity','Autonomy lab','Narrow the offer'];
const types=['initiative','person','initiative','org','person','note','initiative','commitment','task','question','hypothesis','strategy'];
const spaces=['Northstar','Field lab','Signal network'];
const studies=['Sensor review','Field notes','Context handoff','Model evaluation','Interface research','Evidence review','Prototype scope','Partner questions'];
const excerpts=[
  'Start with the operator’s actual bottleneck. Research what would make the next conversation useful before proposing an introduction.',
  'Morgan is waiting for the field notes. The next conversation depends on that evidence, rather than another generic follow-up.',
  'Keep the fast control loop onboard. Test offboard reasoning only where the network and timing budget make it useful.',
  'Understand what someone needs and what they can offer. A useful route may run through a contact they have never mentioned.',
  'The community pilot begins with a small number of careful human conversations. Record consent before sharing private context.',
  'Separate what was said, our interpretation and what remains uncertain. A working summary is not an original quotation.',
  'The research programme needs a demonstrable result before the next institutional discussion. Decide what that evidence should be.',
  'A promise is an open loop until it has been completed or explicitly renegotiated. Preserve the history when context changes.',
];
const fixtureSources=Array.from({length:12},(_,i)=>({id:'source-'+i,title:['Operator interview','Northstar planning session','Field lab meeting','Research notebook'][i%4]+` / ${i+1}`,format:i%2?'meeting transcript':'note'}));
const fixtureEvents=[{id:'demo-event-1',action:'node.revised',at:'2026-10-24T13:18:00Z'},{id:'demo-event-2',action:'source.created',at:'2026-10-24T12:02:00Z'},{id:'demo-event-3',action:'edge.created',at:'2026-10-24T11:40:00Z'}];
function makeFixture(count){
  const nodes=Array.from({length:count},(_,i)=>({
    id:`sample-${i}`,title:titles[i]||`${spaces[i%spaces.length]} — ${studies[(i-titles.length)%studies.length]} ${1+Math.floor((i-titles.length)/studies.length)}`,
    type:types[i%types.length],body:excerpts[i%excerpts.length],
    tags:[spaces[Math.floor(i/8)%spaces.length]],revision:1+i%4,status:i%9===0?'completed':'active',source_ids:['source-'+i%12,...(i%3===0?['source-'+(i+4)%12]:[])],asserted_by:i%5===0?'assistant':'user',
  }));
  const edges=nodes.slice(1).map((node,i)=>({id:`relationship-${i}`,from_id:nodes[Math.floor(i/3)].id,to_id:node.id,label:'connected context'}));
  // The larger fixture includes six deterministic cross-links, rather than
  // drawing from the real vault or regenerating geometry during sampling.
  if(count===70)for(let i=11;i<count;i+=11)edges.push({id:`cross-link-${i}`,from_id:nodes[i-5].id,to_id:nodes[i].id,label:'shared fictional study'});
  return {nodes,edges};
}
const fixtures={24:makeFixture(24),70:makeFixture(70)};
// Explicit fictional copy stress study; never imported by the production app.
const longCopyStudy=new URLSearchParams(window.location.search).get('copy')==='long';
const outsideFocusStudy=new URLSearchParams(window.location.search).get('focus')==='outside';
if(longCopyStudy)for(const fixture of Object.values(fixtures))fixture.nodes[0]={...fixture.nodes[0],
  title:'Northstar — evidence, permissions and preparation for the next research partnership conversation',
  body:'This fictional study checks how a long saved context reads in a small inspection sheet. The team needs to review the operator’s evidence, identify what remains uncertain, and agree which details may be shared before the next conversation. Keep the original meeting notes separate from the working interpretation. A proposed introduction is not a completed agreement. The source count and revision remain available below the excerpt, and the action footer must stay reachable while this text scrolls.',
};
const controlStyle={color:'#c8bda8',border:'1px solid #373737',borderRadius:5,padding:'4px 7px',background:'#191919',font:'inherit'};
function Preview(){
  const[selected,setSelected]=useState(null),[filter,setFilter]=useState('all'),[notice,setNotice]=useState(''),[mode,setMode]=useState('ready');
  const[study,setStudy]=useState('all');
  const[density,setDensity]=useState(70),[frameSample,setFrameSample]=useState(null);
  const{nodes,edges}=fixtures[density];
  const sources=fixtureSources;
  const stats=useMemo(()=>({
    semantic_index:mode==='indexing'?{state:'warming',indexed:30,total:50,pending:20}:{state:'ready',indexed:50,total:50,pending:0},
    agent_activity:['reading','writing','building'].includes(mode)?{mode,message:`Fictional ${mode} state for visual testing`,focus_ids:outsideFocusStudy?['outside-visual-study']:['sample-0'],updated_at:new Date().toISOString(),expires_at:new Date(Date.now()+300000).toISOString()}:null,
  }),[mode]);
  // A measured sample is supplied by the renderer. This fixture never starts
  // its own clock or estimates GPU completion/model work from frame cadence.
  const onFrameSample=useCallback(sample=>{
    if(!sample||![sample.fps,sample.meanFrameMs,sample.frames].every(Number.isFinite)||sample.fps<=0||sample.meanFrameMs<=0||sample.frames<1)return;
    setFrameSample({fps:sample.fps,meanFrameMs:sample.meanFrameMs,frames:Math.floor(sample.frames)});
  },[]);
  const state=useMemo(()=>({nodes,edges,sources,events:fixtureEvents,stats}),[nodes,edges,sources,stats]);
  const changeDensity=event=>{setDensity(Number(event.target.value));setFrameSample(null);setSelected(null);setFilter('all');};
  return <>
    <AidaOrb study={study} state={state} selected={selected} onSelect={setSelected} filter={filter} setFilter={setFilter} onFrameSample={onFrameSample} onSources={()=>setNotice('Source carrier selected')} onAudit={()=>setNotice('Audit carrier selected')}/>
    <div className="orb-preview-tools" style={{position:'absolute',left:'50%',top:18,transform:'translateX(-50%)',color:'#888',font:'10px Instrument Sans,sans-serif',display:'flex',alignItems:'center',gap:10,whiteSpace:'nowrap'}}>
      Fictional visual study
      <select aria-label="Preview state" value={mode} onChange={e=>setMode(e.target.value)} style={controlStyle}>
        <option value="ready">Ready</option><option value="reading">Reading</option><option value="writing">Writing</option><option value="building">Building</option><option value="indexing">Indexing</option>
      </select>
      <select aria-label="Fictional memory density" value={density} onChange={changeDensity} style={controlStyle}>
        <option value={24}>24 memories</option><option value={70}>70 memories</option>
      </select>
    </div>
    <span className="orb-preview-raf" title="Developer QA: actual requestAnimationFrame intervals. This does not measure GPU completion, model activity or agent work." style={{position:'absolute',left:'50%',bottom:30,transform:'translateX(-50%)',color:'#757575',font:'10px Instrument Sans,sans-serif',fontVariantNumeric:'tabular-nums',whiteSpace:'nowrap',pointerEvents:'none'}}>
      {frameSample?`QA · RAF ${frameSample.fps.toFixed(1)} fps · ${frameSample.meanFrameMs.toFixed(1)} ms · ${frameSample.frames} frames / sample`:'QA · Waiting for a measured RAF sample'}
    </span>
    <select aria-label="Visual layer study" value={study} onChange={e=>setStudy(e.target.value)} style={{...controlStyle,position:'absolute',right:25,bottom:3,fontSize:9,padding:'2px 5px'}}><option value="all">All layers</option><option value="words">Word surfaces</option><option value="structure">Mechanical structure</option></select>
    {notice&&<button role="status" onClick={()=>setNotice('')} style={{position:'absolute',right:32,top:150,color:'#eed399',fontSize:12}}>{notice}</button>}
  </>;
}
createRoot(document.getElementById('root')).render(<Preview/>);
