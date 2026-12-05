const MAX_BYTES=256*1024;
const MAX_LINE=128*1024;
const aborted=()=>new DOMException('Local chat cancelled.','AbortError');

/** Bounded NDJSON from the authenticated local backend. No persistence. */
export async function readLocalChat(response,onEvent=()=>{},{signal}={}) {
  if(!response.ok){
    let error;
    try{error=(await response.json()).error}catch{}
    throw new Error(error||`Local chat failed (${response.status})`);
  }
  if(!response.body)throw new Error('The local model returned no stream.');
  const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
  let pending='',bytes=0,finished=false;
  const assertActive=()=>{if(signal?.aborted)throw aborted()};
  const cancel=()=>{void reader.cancel().catch(()=>{})};
  signal?.addEventListener('abort',cancel,{once:true});
  const decode=(value,stream)=>{
    try{return decoder.decode(value,{stream})}catch{throw new Error('The local model returned invalid UTF-8.');}
  };
  const line=raw=>{
    assertActive();
    if(!raw.trim())return;
    if(raw.length>MAX_LINE)throw new Error('The local answer fragment is too large.');
    if(finished)throw new Error('The local model returned data after completion.');
    let event;
    try{event=JSON.parse(raw)}catch{throw new Error('The local model returned an invalid stream.');}
    if(!event||typeof event!=='object'||Array.isArray(event)||!['meta','delta','done','error','approval','approval_resolved','tool','notice','stage'].includes(event.type))throw new Error('Unknown local chat event.');
    if(event.type==='error')throw new Error(typeof event.error==='string'?event.error:'Local generation failed.');
    if(event.type==='delta'&&typeof event.text!=='string')throw new Error('Invalid answer fragment.');
    if(event.type==='notice'&&typeof event.notice!=='string')throw new Error('Invalid provider notice.');
    if(event.type==='stage'&&(typeof event.stage!=='string'||!['preparing','starting','thinking','writing','completed'].includes(event.stage)))throw new Error('Invalid provider stage.');
    if(event.type==='approval'&&(![event.request_id,event.approval_id,event.tool,event.title].every(value=>typeof value==='string')||(event.diff!=null&&typeof event.diff!=='string')||(event.detail!=null&&typeof event.detail!=='string')))throw new Error('Invalid permission request.');
    if(event.type==='approval_resolved'&&(typeof event.approval_id!=='string'||typeof event.approved!=='boolean'))throw new Error('Invalid permission response.');
    if(event.type==='tool'&&(typeof event.title!=='string'||!['running','done','denied','error'].includes(event.status)))throw new Error('Invalid tool progress.');
    if(event.type==='done')finished=true;
    onEvent(event);
  };
  try{
    assertActive();
    for(;;){
      const {value,done}=await reader.read();
      assertActive();
      if(done)break;
      bytes+=value.byteLength;
      if(bytes>MAX_BYTES)throw new Error('The local answer exceeded its size limit.');
      pending+=decode(value,true);
      let end;
      while((end=pending.indexOf('\n'))>=0){line(pending.slice(0,end));pending=pending.slice(end+1)}
      if(pending.length>MAX_LINE)throw new Error('The local answer fragment is too large.');
      if(finished){if(pending.trim())throw new Error('The local model returned data after completion.');break;}
    }
    assertActive();
    pending+=decode(undefined,false);
    if(pending.trim())line(pending);
    if(!finished)throw new Error('The local answer stopped before completion.');
  }finally{
    signal?.removeEventListener('abort',cancel);
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}
