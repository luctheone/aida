import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {ChevronRight,CircleSlash,Clock,FolderTree,HardDrive,Paperclip,Plus,RefreshCw,Server,Square,Sparkles,UserCog,X} from 'lucide-react';
import {codexStore} from './codexStore.mjs';
import {readNotice,poolRows} from './codexStore.mjs';
import {remainingLabel,windowLabel,planWindows} from './planModel.mjs';

/**
 * The Codex engine's rail, inside the conversation surface.
 *
 * It is a sheet of this harness, not a second screen: work-area files and their preview, the
 * threads this home actually lists, the skills/hooks/MCP catalogs, the account card with the models
 * it reported, and the child-process report. Each section reads one documented route and shows what
 * that route returned — when a call fails its own `notice` is printed verbatim instead of a spinner
 * that never ends or a value AIDA made up.
 */

const SECTIONS=[{id:'files',label:'Work area'},{id:'threads',label:'Threads'},
  {id:'catalogs',label:'Skills & tools'},{id:'account',label:'Account'},{id:'usage',label:'Usage'},
  {id:'report',label:'Child'}];

const bytes=value=>{
  const size=Number(value)||0;
  return size>=1e6?`${(size/1e6).toFixed(1)} MB`:size>=1e3?`${Math.round(size/1e3)} KB`:`${size} B`;
};

/** One read, one state: loading, an answer, or the failure sentence the route itself provided. */
function useSection(read,key,enabled){
  const [state,setState]=useState({loading:false,data:null,error:''});
  const load=useCallback(async()=>{
    if(!enabled){setState({loading:false,data:null,error:''});return}
    setState(current=>({...current,loading:true}));
    try{const data=await read();setState({loading:false,data,error:''})}
    catch(error){setState({loading:false,data:null,error:error.notice||error.message||'The route answered nothing.'})}
  },[read,enabled]);
  useEffect(()=>{void load()},[load,key]);
  return {...state,reload:load};
}

function Failure({error}){
  return <p className="codex-rail-notice" role="status">{error}</p>;
}

/** The folder line, kept above a failure so the sheet can always be read again. */
function FilesHead({cwd,onReload,busy}){
  return <div className="codex-files-head">
    <p className="codex-rail-path" title={cwd}>{cwd}</p>
    <button type="button" className="head-icon" aria-label="Read the work area again"
      disabled={busy} onClick={onReload}><RefreshCw size={12}/></button>
  </div>;
}

/** The work area: directories expand against the same route, a file opens into the preview. */
function FilesSection({store,cwd,accountId,threadId,onAttach}){
  const [path,setPath]=useState('');
  const [open,setOpen]=useState({'':true});
  // One counter re-reads the tree and the attachment list together, so a "read again" cannot leave
  // one half of the sheet describing a moment the other has moved past.
  const [tick,setTick]=useState(0);
  const reload=useCallback(()=>setTick(value=>value+1),[]);
  const listing=useSection(useCallback(()=>store.files({accountId,path:'',cwd}),[store,accountId,cwd]),`root:${tick}`,Boolean(cwd));

  if(!cwd)return <p className="codex-rail-notice">No coding folder is chosen, so there is no work area to read.</p>;
  if(listing.loading&&!listing.data)return <p className="codex-rail-line">Reading the work area…</p>;
  if(listing.error)return <div className="codex-files">
    <FilesHead cwd={cwd} onReload={reload} busy={listing.loading}/>
    <Failure error={listing.error}/>
  </div>;

  const entries=listing.data?.entries||[];
  return <div className="codex-files">
    <FilesHead cwd={cwd} onReload={reload} busy={listing.loading}/>
    {!entries.length&&<p className="codex-rail-notice">The work area listed no entries.</p>}
    <ul className="codex-tree">
      {entries.map(entry=>{
        const expanded=open[entry.name]===true;
        return <li key={entry.name} data-kind={entry.kind}>
          {entry.kind==='dir'||entry.kind==='directory'
            ?<button type="button" className="tree-dir" aria-expanded={expanded}
              onClick={()=>setOpen(value=>({...value,[entry.name]:!expanded}))}>
              <ChevronRight size={12}/><span>{entry.name}</span>
              {Number.isFinite(Number(entry.bytes))&&<em>{bytes(entry.bytes)}</em>}</button>
            :<button type="button" className={`tree-file ${path===entry.name?'is-on':''}`}
              onClick={()=>setPath(entry.name)}>
              <span>{entry.name}</span>{Number.isFinite(Number(entry.bytes))&&<em>{bytes(entry.bytes)}</em>}</button>}
          {expanded&&(entry.kind==='dir'||entry.kind==='directory')
            &&<FilesBranch store={store} cwd={cwd} accountId={accountId} path={entry.name} onPick={setPath}/>}
        </li>})}
    </ul>
    {threadId&&<Attached store={store} accountId={accountId} threadId={threadId} tick={tick}/>}
    {path&&<FilePreview store={store} cwd={cwd} accountId={accountId} path={path} threadId={threadId}
      onAttach={async name=>{await onAttach?.(name);reload()}} onClose={()=>setPath('')}/>}
  </div>;
}

/**
 * What the live child actually holds.
 *
 * The list is per process, so an empty one after a restart is the truth: the new Codex child was
 * never given the file. AIDA's own transcript still shows the attachment as part of the conversation,
 * which is a different claim, and this line says so rather than implying the responder can still see it.
 */
function Attached({store,accountId,threadId,tick}){
  const list=useSection(useCallback(()=>store.attachments({accountId,threadId}),[store,accountId,threadId]),`${threadId}:${tick}`,true);
  if(list.loading&&!list.data)return <p className="codex-rail-line">Reading attachments…</p>;
  if(list.error)return <Failure error={list.error}/>;
  const rows=list.data?.attachments||[];
  return <div className="codex-attached">
    <p className="codex-rail-label">{rows.length?`Attached to this Codex thread (${rows.length})`:'Nothing attached to this thread'}</p>
    {rows.map((row,i)=><p className="codex-rail-line" key={`${row.name}-${i}`}>
      <Paperclip size={11}/><span>{row.name}</span>{Number.isFinite(Number(row.bytes))&&<em>{bytes(row.bytes)}</em>}</p>)}
  </div>;
}

/** A file's own text, or the notice the route said instead of it. */
function FilePreview({store,cwd,accountId,path,onClose,threadId,onAttach}){
  const preview=useSection(useCallback(()=>store.file({path,cwd,accountId}),[store,accountId,cwd,path]),path,true);
  return <div className="codex-preview">
    <header><span>{path}</span>
      <button type="button" className="head-icon" aria-label={`Attach ${path} to this Codex thread`}
        title={threadId?'Hand this file to the live Codex thread'
          :'This conversation has no live Codex thread, so a file cannot be attached to it'}
        disabled={!threadId} onClick={()=>void onAttach?.(path)}><Paperclip size={12}/></button>
      <button type="button" className="head-icon" aria-label="Close the preview" onClick={onClose}><X size={12}/></button></header>
    {preview.loading&&<p className="codex-rail-line">Reading {path}…</p>}
    {preview.error&&<Failure error={preview.error}/>}
    {preview.data&&(typeof preview.data.text==='string'
      ?<pre className="codex-preview-body" tabIndex={0}>{preview.data.text}</pre>
      :<p className="codex-rail-notice">{readNotice(preview.data,null,'This route returned no text for the file.')}</p>)}
  </div>;
}

/** A directory opened under the root: one read per expansion, no recursive crawl of the folder. */
function FilesBranch({store,cwd,accountId,path,onPick}){
  const section=useSection(useCallback(()=>store.files({accountId,path,cwd}),[store,accountId,cwd,path]),path,true);
  if(section.loading)return <p className="codex-rail-line">Reading {path}…</p>;
  if(section.error)return <Failure error={section.error}/>;
  const entries=section.data?.entries||[];
  if(!entries.length)return <p className="codex-rail-empty">{path} has no entries.</p>;
  return <ul className="codex-tree codex-tree-sub">
    {entries.map(entry=>{
      const child=`${path}/${entry.name}`;
      const directory=entry.kind==='dir'||entry.kind==='directory';
      return <li key={child} data-kind={entry.kind}>
        {directory
          ?<span className="tree-leaf"><ChevronRight size={11}/><span>{entry.name}</span></span>
          :<button type="button" className="tree-file" onClick={()=>onPick(child)}>
            <span>{entry.name}</span>{Number.isFinite(Number(entry.bytes))&&<em>{bytes(entry.bytes)}</em>}</button>}
      </li>})}
  </ul>;
}

/**
 * The thread's standing goal, read back from the live child instead of remembered here.
 *
 * A goal is Codex's state inside its own thread, not an AIDA memory: after a restart this shows what
 * the new child reports, which is often nothing, and saying so is the point. Setting one takes an
 * objective; the token budget is optional and the CLI keeps its own floor.
 */
function GoalBlock({store,accountId,threadId}){
  const section=useSection(useCallback(()=>store.goal('get',{account_id:accountId,thread_id:threadId}),
    [store,accountId,threadId]),threadId,Boolean(threadId));
  const [draft,setDraft]=useState({objective:'',budget:''});
  const [busy,setBusy]=useState('');
  const [notice,setNotice]=useState('');
  const act=async(action)=>{
    setBusy(action);setNotice('');
    let answer=null,error=null;
    try{
      answer=await store.goal(action,{account_id:accountId,thread_id:threadId,objective:draft.objective,
        token_budget:draft.budget?Number(draft.budget):undefined});
    }catch(failure){error=failure}
    setBusy('');
    // A goal call answers with the CLI's own object, which carries no sentence, so the block states the
    // outcome the route already guaranteed (an RPC failure throws before this line) instead of reporting
    // that the response had no prose. The read-back below shows the objective the child now holds.
    setNotice(readNotice(answer,error,action==='clear'?'Goal cleared for this thread.'
      :action==='set'?`Goal set${draft.objective.trim()?`: ${draft.objective.trim().slice(0,90)}`:''}.`
        :'This Codex home reported no goal for the thread.'));
    void section.reload();
    if(!error&&action==='set')setDraft({objective:'',budget:''});
  };
  if(!threadId)return <section className="account-add codex-goal">
    <strong>Goal</strong>
    <p className="codex-rail-empty">This conversation has no live Codex thread, so there is no goal to
      read or set. Send a message on the Codex responder first.</p>
  </section>;
  const goal=section.data?.goal||{};
  const objective=typeof goal.objective==='string'?goal.objective:'';
  return <section className="account-add codex-goal">
    <strong>Goal for this thread</strong>
    {section.loading&&!section.data&&<p className="codex-rail-line">Reading the goal…</p>}
    {section.error&&<Failure error={section.error}/>}
    {objective?<p className="codex-rail-line">{objective}
      {Number(goal.tokenBudget)>0&&` · ${goal.tokenBudget} token budget`}
      {goal.status&&goal.status!=='active'&&` · ${goal.status}`}</p>
      :<p className="codex-rail-empty">{section.data?'This thread reports no goal set.'
        :'The goal is not reported yet.'}</p>}
    <textarea aria-label="Goal objective" rows={2} placeholder="What this thread is working towards"
      value={draft.objective} onChange={event=>setDraft({...draft,objective:event.currentTarget.value})}/>
    <div className="codex-goal-row">
      <input aria-label="Goal token budget" inputMode="numeric" placeholder="Token budget (optional)"
        value={draft.budget} onChange={event=>setDraft({...draft,budget:event.currentTarget.value.replace(/\D/g,'')})}/>
      <button type="button" disabled={Boolean(busy)||!draft.objective.trim()}
        onClick={()=>void act('set')}>{busy==='set'?'Setting…':'Set goal'}</button>
      {objective&&<button type="button" className="is-danger" disabled={Boolean(busy)}
        onClick={()=>void act('clear')}>{busy==='clear'?'Clearing…':'Clear goal'}</button>}
    </div>
    {notice&&<p className="codex-rail-notice" role="status">{notice}</p>}
  </section>;
}

/** Threads this Codex home reports, with the actions the route documents. */
function ThreadsSection({store,accountId,cwd,threadId,onOpen}){

  const section=useSection(useCallback(()=>store.threads({accountId,cwd}),[store,accountId,cwd]),'threads',true);
  const [action,setAction]=useState({busy:false,notice:''});
  if(section.loading&&!section.data)return <p className="codex-rail-line">Reading threads…</p>;
  if(section.error)return <Failure error={section.error}/>;
  const rows=section.data?.threads||[];
  const run=async(next)=>{
    setAction({busy:true,notice:''});
    try{
      const result=await store.threadAction(next.action,{accountId,thread_id:next.thread_id,name:next.name});
      setAction({busy:false,notice:result?.notice||''});
      await section.reload();
      next.after&&next.after(result);
    }catch(error){setAction({busy:false,notice:error.notice||error.message||'The action was not accepted.'})}
  };
  return <div className="codex-threads">
    <GoalBlock store={store} accountId={accountId} threadId={threadId}/>
    {!rows.length&&<p className="codex-rail-notice">This Codex home lists no threads yet.</p>}
    <ul>{rows.map(row=><li key={row.thread_id}>
      <button type="button" className="thread-open" onClick={()=>onOpen?.(row)}>
        <span>{row.name||row.thread_id}</span>
        <small>{[row.model,row.cwd].filter(Boolean).join(' · ')}</small></button>
      <time>{row.updated_at?new Date(row.updated_at).toLocaleString('en-SG',{timeZone:'Asia/Singapore'}):'no date reported'}</time>
      <div className="thread-actions">
        <button type="button" onClick={()=>void run({action:'compact',thread_id:row.thread_id})}>Compact</button>
        <button type="button" onClick={()=>void run({action:'archive',thread_id:row.thread_id})}>Archive</button>
        <button type="button" onClick={()=>void run({action:'fork',thread_id:row.thread_id})}>Fork</button>
      </div>
    </li>)}</ul>
    {action.notice&&<p className="codex-rail-notice">{action.notice}</p>}
    {action.busy&&<p className="codex-rail-line">Waiting for Codex…</p>}
  </div>;
}

/** Skills, hooks and MCP servers: labels and details exactly as the catalog route returned them. */
function CatalogsSection({store,accountId}){
  const [kind,setKind]=useState('skills');
  const section=useSection(useCallback(()=>store.catalogs(kind,accountId),[store,accountId,kind]),kind,true);
  return <div className="codex-catalogs">
    <div className="catalog-tabs">{['skills','hooks','mcp'].map(row=>
      <button type="button" key={row} className={kind===row?'is-on':''} aria-pressed={kind===row} onClick={()=>setKind(row)}>
        {row==='mcp'?'MCP':row[0].toUpperCase()+row.slice(1)}</button>)}</div>
    {section.loading&&!section.data&&<p className="codex-rail-line">Reading {kind}…</p>}
    {section.error&&<Failure error={section.error}/>}
    {!section.loading&&!section.error&&!(section.data?.items||[]).length&&
      <p className="codex-rail-notice">The {kind} catalog returned no items.</p>}
    <ul>{(section.data?.items||[]).map((item,index)=><li key={`${item.label}-${index}`}>
      <span>{item.label}</span>{item.detail&&<small>{item.detail}</small>}</li>)}</ul>
  </div>;
}

/**
 * The account card: which sign-in, which model, what the meter says.
 *
 * A row is AIDA's own private Codex home. Adding one is a single click because AIDA mints the id;
 * signing it in is deliberately not a form — AIDA starts the CLI's own browser login inside that home
 * and prints what the CLI answers back, so no credential ever passes through AIDA. Deleting takes the
 * id typed again, because it removes a directory.
 */
function AccountSection({store,accountId,model,onModel,onChanged,onAddAccount}){
  const accounts=useSection(useCallback(()=>store.accounts(),[store]),'accounts',true);
  const models=useSection(useCallback(()=>store.models(accountId),[store,accountId]),'models',Boolean(accountId));
  const rows=accounts.data?.accounts||[];
  const isolation=accounts.data?.isolation||{};
  const [confirming,setConfirming]=useState('');
  const [typed,setTyped]=useState('');
  const [busy,setBusy]=useState('');
  const [notice,setNotice]=useState('');
  const act=async(action,body)=>{
    setBusy(`${action}:${body.account_id||''}`);setNotice('');
    let answer=null,error=null;
    try{answer=await store.accountAction(action,body)}catch(failure){error=failure}
    setBusy('');
    setNotice(readNotice(answer,error,'The roster was read again; the rows above are the answer.'));
    void accounts.reload();
    if(!error&&action==='remove'){setConfirming('');setTyped('')}
    // A sign-in changes what the meter and the responder roster can say, so whoever opened this
    // section is told to read them again rather than leaving a stale refusal on screen.
    if(!error)onChanged?.(action,answer);
  };
  return <div className="codex-account">
    {accounts.loading&&!accounts.data&&<p className="codex-rail-line">Reading accounts…</p>}
    {accounts.error&&<Failure error={accounts.error}/>}
    {!rows.length&&!accounts.loading&&!accounts.error&&
      <p className="codex-rail-notice">AIDA has no ChatGPT sign-in of its own yet. Add one below, then pick it here.</p>}
    <ul>{rows.map(row=><li key={row.account_id} data-on={row.account_id===accountId?'true':'false'}>
      <button type="button" className="account-row" onClick={()=>onModel?.({account:row.account_id})}>
        <span>{row.label||'ChatGPT plan'}</span>
        <small>{row.signed_in?'Signed in':'Not signed in yet'}</small>
        {row.notice&&<em className="account-notice">{row.notice}</em>}</button>
      <div className="account-actions">
        {!row.signed_in&&<button type="button" disabled={Boolean(busy)}
          onClick={()=>void act('sign-in',{account_id:row.account_id})}>
          {busy===`sign-in:${row.account_id}`?'Opening…':'Sign in'}</button>}
        {row.signed_in&&<button type="button" disabled={Boolean(busy)}
          onClick={()=>void act('sign-out',{account_id:row.account_id})}>
          {busy===`sign-out:${row.account_id}`?'Signing out…':'Sign out'}</button>}
        <button type="button" className="is-danger" disabled={Boolean(busy)}
          onClick={()=>{setTyped('');setConfirming(confirming===row.account_id?'':row.account_id)}}>
          {confirming===row.account_id?'Cancel':'Remove'}</button>
      </div>
      {confirming===row.account_id&&<div className="account-confirm">
        <p className="codex-rail-notice">This removes AIDA's own sign-in for
          {' '}<code>{row.account_id}</code>, including what it saved on this Mac. Your other Codex
          logins stay where they are. Type the id to confirm.</p>
        <input aria-label={`Type ${row.account_id} to confirm`} placeholder={row.account_id}
          value={typed} onChange={event=>setTyped(event.currentTarget.value)}
          onKeyDown={event=>{if(event.key==='Enter'&&typed===row.account_id)
            void act('remove',{account_id:row.account_id,confirm:typed})}}/>
        <button type="button" disabled={Boolean(busy)||typed!==row.account_id}
          onClick={()=>void act('remove',{account_id:row.account_id,confirm:typed})}>
          {busy===`remove:${row.account_id}`?'Removing…':'Delete this sign-in'}</button>
      </div>}
    </li>)}</ul>
    <div className="account-add">
      {/* The rail never creates a row of its own: one sheet everywhere is the whole point of it, and a
          second create-form is a second place for the same decision to be wrong. */}
      <button type="button" className="sheet-action" onClick={onAddAccount}>
        <Plus size={13}/><span>Add account</span></button>
      <p className="codex-rail-empty">Each ChatGPT login AIDA keeps is its own sign-in on this Mac, and
        AIDA never reads the one this Mac already has.</p>
    </div>
    {notice&&<p className="codex-rail-notice" role="status">{notice}</p>}
    {/* Read from the keys the isolation payload actually sends. `fallback` is the store's own sentence
        about what it refuses to do, so rendering it as a boolean printed "fallback in use" on a build
        that has never fallen back, and `foreign_home` was a key that does not exist. */}
    {isolation.root&&<p className="codex-rail-path"
      title={`${isolation.root} · mode ${isolation.mode||'not reported'} · fallback: ${isolation.fallback||'not reported'} · this Mac's own Codex login: ${isolation.foreign?.present?'present, not read':'not present'}`}>
      AIDA’s Codex sign-ins live in their own folder here
      {isolation.foreign?.present?', apart from the Codex login this Mac already has.':'. There is no other Codex login on this Mac.'}</p>}
    <div className="account-models">
      <strong>Models</strong>
      {models.loading&&!models.data&&<p className="codex-rail-line">Reading models…</p>}
      {models.error&&<Failure error={models.error}/>}
      {(models.data?.models||[]).map(row=><button type="button" key={row.id}
        className={model===row.id?'is-on':''} aria-pressed={model===row.id}
        onClick={()=>onModel?.({model:row.id})}>
        <span>{row.label||row.id}</span>
        <small>{[row.reasoning&&'reasoning',(row.input||[]).length?`${(row.input||[]).join('/')}`:'',
          row.context?`${Math.round(row.context/1000)}k context`:''].filter(Boolean).join(' · ')||row.id}</small>
        {row.default&&<em>default</em>}</button>)}
      {!models.loading&&!models.error&&!(models.data?.models||[]).length&&
        <p className="codex-rail-notice">{accountId?'Codex returned no model list for this account.'
          :'Choose an account above to see its models.'}</p>}
    </div>
  </div>;
}

/** Usage: the windows the CLI pushes, in the same words the account sheet uses. */
function UsageSection({store,accountId,limits}){
  const section=useSection(useCallback(()=>store.accountAction('usage',{account_id:accountId}),[store,accountId]),'usage',Boolean(accountId));
  const payload=section.data?.account?section.data:limits?{account:{available:true,limits}}:null;
  const windows=payload?planWindows(payload):[];
  return <div className="codex-usage">
    {section.loading&&!section.data&&<p className="codex-rail-line">Reading usage…</p>}
    {section.error&&<Failure error={section.error}/>}
    {!windows.length&&!section.loading&&!section.error&&<p className="codex-rail-notice">No usage window was reported.</p>}
    {windows.map(window=><div className="limit-row" key={window.kind||window.minutes}>
      <header><span>{windowLabel(window)}</span><b>{window.remaining}% left</b></header>
      <div className="limit-bar" role="img" aria-label={`${window.remaining} percent remaining`}>
        <i style={{width:`${Math.max(2,Math.min(100,window.remaining))}%`}}/></div>
      <small>{window.resets_in||'No reset reported'}</small></div>)}
    {payload&&<p className="codex-rail-line">{remainingLabel(payload)||''}</p>}
  </div>;
}

/** The child processes AIDA actually spawned: pid, idle, and why a dead one died. */
function ReportSection({store}){
  const section=useSection(useCallback(()=>store.report(),[store]),'report',true);
  const report=section.data;
  const rows=poolRows(report||{});
  return <div className="codex-report">
    {section.loading&&!report&&<p className="codex-rail-line">Reading the process pool…</p>}
    {section.error&&<Failure error={section.error}/>}
    {report&&<p className="codex-rail-line">{`${report.pool?.live??0} live of ${report.pool?.capacity??0} capacity · `
      +`${report.pool?.spawns??0} spawns · ${report.epoch!=null?`epoch ${report.epoch}`:'no epoch reported'}`}</p>}
    {!rows.length&&!section.loading&&!section.error&&<p className="codex-rail-notice">No app-server child is pooled right now.</p>}
    <ul>{rows.map((row,index)=><li key={`${row.pid}-${index}`} data-dead={row.dead_reason?'true':'false'}>
      <span>pid {row.pid??'not reported'}</span>
      <small>{[row.account_id&&`account ${row.account_id}`,
        row.alive?`last used ${row.idle_seconds??'?'}s ago`:'stopped',
        row.logs_pruned?`${row.logs_pruned} diagnostic ${row.logs_pruned===1?'log':'logs'} pruned`:'',
        row.dead_reason?`dead: ${row.dead_reason}`:''].filter(Boolean).join(' · ')}</small>
    </li>)}</ul>
    {(report?.live_threads||[]).length>0&&<p className="codex-rail-line">
      {`${report.live_threads.length} ${report.live_threads.length===1?'thread':'threads'} held by a child`}</p>}
  </div>;
}

export default function CodexRail({open,section='files',onSection,apiClient,workspaceGeneration,demo,
  accountId,model,cwd,threadId,onAttach,onModel,onOpenThread,onInterrupt,onAccounts,onAddAccount,busy}){
  const store=useMemo(()=>codexStore({apiClient,workspaceGeneration,demo}),[apiClient,workspaceGeneration,demo]);
  if(!open)return null;
  return <aside className="codex-rail" aria-label="Codex engine">
    <div className="codex-rail-tabs" role="tablist">
      {SECTIONS.map(row=><button type="button" role="tab" key={row.id} aria-selected={section===row.id}
        className={`rail-tab ${section===row.id?'is-on':''}`} onClick={()=>onSection?.(row.id)}>
        {row.id==='files'&&<FolderTree size={12}/>}
        {row.id==='threads'&&<Clock size={12}/>}
        {row.id==='catalogs'&&<Sparkles size={12}/>}
        {row.id==='account'&&<UserCog size={12}/>}
        {row.id==='usage'&&<HardDrive size={12}/>}
        {row.id==='report'&&<Server size={12}/>}
        <span>{row.label}</span></button>)}
    </div>
    <div className="codex-rail-body">
      {section==='files'&&<FilesSection store={store} cwd={cwd} accountId={accountId} threadId={threadId} onAttach={onAttach}/>}
      {section==='threads'&&<ThreadsSection store={store} accountId={accountId} cwd={cwd} threadId={threadId} onOpen={onOpenThread}/>}
      {section==='catalogs'&&<CatalogsSection store={store} accountId={accountId}/>}
      {section==='account'&&<AccountSection store={store} accountId={accountId} model={model} onModel={onModel} onChanged={onAccounts}
        onAddAccount={onAddAccount}/>}
      {section==='report'&&<ReportSection store={store}/>}
      {section==='usage'&&<UsageSection store={store} accountId={accountId}/>}
    </div>
    <footer className="codex-rail-foot">
      {busy&&<button type="button" className="rail-stop" disabled={!busy} onClick={()=>void onInterrupt?.()}>
        <Square size={12}/><span>Interrupt this turn</span></button>}
      {!busy&&<p className="rail-idle"><CircleSlash size={12}/><span>No Codex turn is running.</span></p>}
    </footer>
  </aside>;
}

export {SECTIONS, useSection, FilesSection, ThreadsSection, GoalBlock, CatalogsSection, AccountSection,
  UsageSection, ReportSection, bytes};
