import {aidaState,semanticProgress,activityLabel} from './instrument.js';

const closed=new Set(['completed','superseded','archived']);
const loopTypes=new Set(['question','hypothesis','commitment','task']);
const privateTiers=new Set(['sensitive','restricted']);
const list=value=>Array.isArray(value)?value:[];
const count=value=>Math.max(0,Math.floor(Number(value)||0));
export const plainExcerpt=(value,limit=180)=>Array.from(String(value||'')
  .replace(/```[\s\S]*?```/g,' ').replace(/!\[[^\]]*\]\([^)]*\)/g,' ')
  .replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/[#*_`>|]/g,'').replace(/\s+/g,' ').trim()).slice(0,limit).join('');
const clippedExcerpt=(value,limit)=>{
  const characters=Array.from(plainExcerpt(value,limit+1));
  return characters.length>limit?`${characters.slice(0,limit-1).join('').trimEnd()}…`:characters.join('');
};
const short=value=>clippedExcerpt(value,140);

/** Ground visual objects in supplied records only. Does not extract new facts. */
export function deriveOrbMeaning(state={},now=Date.now(),{busy=false,selectedId=null}={}){
  const locked=state?.stats?.semantic_index?.state==='locked'||state?.locked===true;
  const index=semanticProgress(locked?{state:'locked'}:state?.stats?.semantic_index);
  const operation=aidaState({busy:!locked&&busy,semantic:locked?{state:'locked'}:state?.stats?.semantic_index,activity:locked?null:state?.stats?.agent_activity,now});
  const nodes=locked?[]:list(state.nodes).filter(node=>node&&typeof node.id==='string');
  const sources=locked?[]:list(state.sources).filter(source=>source&&typeof source.id==='string');
  const byId=new Map(nodes.map(node=>[node.id,node]));
  const focus=new Set(operation.focusIds);
  const revisions=nodes.reduce((sum,node)=>sum+Math.max(0,count(node.revision)-1),0);
  const loops=nodes.filter(node=>loopTypes.has(node.type)&&!closed.has(node.status));
  const edges=locked?[]:list(state.edges).filter(edge=>byId.has(edge.from_id)&&byId.has(edge.to_id));
  const recent=locked?[]:list(state.events).filter(event=>event&&typeof event.action==='string'&&!event.action.startsWith('chunk.'))
    .slice().sort((a,b)=>String(b.at||'').localeCompare(String(a.at||''))).slice(0,8);
  const safeTitle=node=>privateTiers.has(node.sensitivity)&&node.id!==selectedId?'Protected memory':short(node.title)||'Untitled memory';
  const records=nodes.slice().sort((a,b)=>Number(b.id===selectedId)-Number(a.id===selectedId)||Number(focus.has(b.id))-Number(focus.has(a.id))||a.id.localeCompare(b.id))
    .slice(0,72).sort((a,b)=>a.id.localeCompare(b.id)).map(node=>{
      const protectedText=privateTiers.has(node.sensitivity)&&node.id!==selectedId;
      const sourceIds=[...new Set(list(node.source_ids).filter(id=>typeof id==='string'))];
      return {
        id:node.id,title:safeTitle(node),text:protectedText?'Select this memory to reveal its context.':clippedExcerpt(node.display_summary||node.body,180),
        wordText:protectedText?'Protected context':plainExcerpt(node.display_summary||node.body,900),
        type:node.type||'note',section:protectedText?'Protected context':node.space||list(node.tags).find(tag=>!['seed','curated','codex','imported','private','demo','needs-review'].includes(tag))||node.type||'context',
        status:node.status||'unspecified',focus:focus.has(node.id),revision:Math.max(1,count(node.revision)),sourceIds,sourceCount:sourceIds.length,
        interpretation:!!node.display_summary||node.asserted_by==='assistant',protected:protectedText,
        provenance:node.display_summary?'Working summary':node.asserted_by==='assistant'?'Assistant-authored context':'Stored memory',
      };
    });
  const recordTitles=nodes.slice(0,5).map(safeTitle);
  const sourceTitle=source=>privateTiers.has(source.sensitivity)?'Protected original record':short(source.title)||'Original record';
  const revised=nodes.filter(node=>count(node.revision)>1).sort((a,b)=>count(b.revision)-count(a.revision)||a.id.localeCompare(b.id));
  const missingFocusCount=operation.focusIds.filter(id=>!byId.has(id)).length;
  const eventCount=locked?0:Math.max(recent.length,count(state?.stats?.events)||list(state.events).length);
  const reportLines=operation.agentReported&&operation.active
    ? [operation.agentMessage||operation.modeLabel,`${operation.focusIds.length} reported focus records`,missingFocusCount?`${missingFocusCount} outside this view`:'Focus is available in this view','Caller-authored progress report']
    : [operation.label,operation.source==='index'?`${index.pending} records pending recall indexing`:'No active agent report',...recent.slice(0,3).map(event=>activityLabel(event.action))];
  const modules=[
    {id:'context',label:'CONTEXT',value:String(nodes.length),summary:`${nodes.length} memories in this view · ${edges.length} stored links`,lines:recordTitles.length?recordTitles:['No context in this view'],items:nodes.map(node=>({kind:'record',id:node.id,title:safeTitle(node),detail:node.type})),active:records.some(record=>record.focus),count:nodes.length,capacity:nodes.length},
    {id:'sources',label:'EVIDENCE',value:String(sources.length),summary:`${sources.length} original records across the vault`,lines:sources.slice(0,5).map(sourceTitle),items:sources.slice(0,12).map(source=>({kind:'source',id:source.id,title:sourceTitle(source),detail:source.format||'Source metadata'})),active:operation.agentMode==='reading'||operation.agentMode==='researching',count:sources.length,capacity:sources.length},
    {id:'revisions',label:'REVISIONS',value:String(revisions),summary:'Additional revisions of memories in this view',lines:revised.slice(0,5).map(node=>`${safeTitle(node)} · ${Math.max(0,count(node.revision)-1)} revisions`),items:revised.map(node=>({kind:'record',id:node.id,title:safeTitle(node),detail:`Revision ${node.revision}`})),active:operation.agentMode==='writing',count:revisions,capacity:revisions},
    {id:'index',label:'RECALL',value:index.total?`${index.indexed}/${index.total}`:index.state==='disabled'?'OFF':'—',summary:index.detail,lines:[index.label,`${index.indexed} indexed`,`${index.pending} pending`,`${index.total} total`],items:[],active:index.state==='warming'&&index.pending>0,progress:index.ratio,count:index.indexed,capacity:index.total},
    {id:'activity',label:'PROCESS',value:!operation.active?'IDLE':operation.source==='paired-agent'?'LIVE':operation.source==='index'?'INDEX':'UPDATE',summary:operation.label,lines:reportLines.map(line=>plainExcerpt(line,110)),items:recent.map((event,i)=>({kind:'event',id:event.id||String(i),title:activityLabel(event.action),detail:event.at||'Time not recorded'})),active:operation.active,count:operation.active?1:0,capacity:1,reported:operation.agentReported,events:eventCount},
    {id:'open_loops',label:'OPEN LOOPS',value:String(loops.length),summary:'Unresolved questions, hypotheses, commitments and tasks in this view',lines:loops.slice(0,5).map(safeTitle),items:loops.map(node=>({kind:'record',id:node.id,title:safeTitle(node),detail:node.status||'Unspecified'})),active:loops.some(node=>focus.has(node.id)),count:loops.length,capacity:loops.length},
  ];
  return {records,modules,operation,index,recent,eventCount,missingFocusCount,viewCount:nodes.length,renderedCount:records.length,locked};
}
