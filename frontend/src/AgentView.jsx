import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {ArrowUp,Bell,BookOpen,ChevronDown,ChevronRight,CircleDashed,CircleUser,Clock,Folder,Gamepad2,GitCompare,Globe,LayoutGrid,Lock,Maximize2,Minimize2,MousePointer2,PanelLeftClose,PanelLeftOpen,Plus,RefreshCw,ScanText,Search,Settings,ShieldCheck,Sparkles,Square,Terminal,Trash2,Type,Users,X,XCircle} from 'lucide-react';
import AidaSigil from './AidaSigil';
import {api} from './panels';
import ToolApproval from './ToolApproval';
import CodexApproval from './CodexApproval.jsx';
import CodexBlocks from './CodexBlocks.jsx';
import CodexRail from './CodexRail.jsx';
import CodexQueue from './CodexQueue.jsx';
import MarkdownAnswer from './MarkdownAnswer';
import ModelManager from './ModelManager';
import AgentPermissions from './AgentPermissions';
import AddAccountSheet from './AddAccountSheet.jsx';
import WorkbenchBrowser from './WorkbenchBrowser';
import {useModelPower} from './ModelPowerControl';
import {responderChip, responderName} from './responderChip.mjs';
import {modelLabel} from './modelLabel.mjs';
import {toolSwitchState, resumedSwitchOn} from './agentToolSwitch.mjs';
import {agentRunStore,isTerminalRun} from './agentRuns.mjs';
import {engineLabel,ENGINE_LINE} from './codexEvents.mjs';
import {keyAction,allowsGlobalKey,recallLast,fieldClaims} from './codexKeys.mjs';
import {codexStore} from './codexStore.mjs';
import {describePresence} from './presenceModel.mjs';
import {GROUPS} from './responderRoster.mjs';
import {planState, planWindows, remainingLabel, windowLabel, resetCredits, limitWarning, creditsLine, meterSource} from './planModel.mjs';
import {createPlanAccountStore} from './planAccountStore.mjs';
import './agent-view.css';

// Codex's own words for what a run is doing; AIDA has the same five states, so it says them the same way.
// An interrupted run ended with an approval still unanswered, so it stores no error sentence — calling
// that "Failed" would claim a failure the record cannot show.
const STATE_LABEL={queued:'Queued',running:'Working',waiting_approval:'Awaiting approval',completed:'Done',
  failed:'Failed',stopped:'Stopped',interrupted:'Interrupted',unknown:'Not in this session'};
const STAGE_LABEL={preparing:'Preparing context',starting:'Starting',thinking:'Thinking',writing:'Working',completed:'Done'};
const TOOL_ICON={command_run:Terminal,file_read:BookOpen,file_list:Folder,file_search:Search,code_edit_propose:GitCompare,
  browser_read:Globe,browser_navigate:Globe,browser_capture:Globe,computer_screenshot:Gamepad2,
  computer_click:MousePointer2,computer_press:MousePointer2,computer_type:Type,computer_write:Type,
  computer_inspect:ScanText};
const GROUP_LABEL=Object.fromEntries(GROUPS.map(group=>[group.id,group.label]));
const GROUP_ORDER=Object.fromEntries(GROUPS.map((group,index)=>[group.id,index]));
const PANELS=[{id:'changes',label:'Changes',icon:GitCompare},{id:'console',label:'Console',icon:Terminal},{id:'browser',label:'Browser',icon:Globe}];
// Every sheet the harness opens is reachable from inside it, because the desk's curtains stay
// retracted while this view is the stage.
const SHEET_TITLE={models:'Models and responders',usage:'Usage',account:'Account',add:'Add account',permissions:'Permissions',settings:'Settings'};
const SHEET_NOTE={models:'What answers you, what it costs, and what may be sent.',
  usage:'Review your usage and available options',
  account:'What your signed-in account reports, and the meter it reads.',
  add:'',
  permissions:'The coding folder, AIDA tools and what a run may reach on this Mac.',
  settings:'Workspace settings for this vault.'};

const ago=value=>{const seconds=Math.max(0,Date.now()/1000-(Date.parse(value)||0)/1000);
  return seconds<60?'now':seconds<3600?`${Math.floor(seconds/60)}m`:seconds<86400?`${Math.floor(seconds/3600)}h`:`${Math.floor(seconds/86400)}d`};

/** Ledger counts are large and read better short: 12.4k tokens, not 12431. */
const short=value=>{const number=Number(value)||0;
  return number>=1e6?`${(number/1e6).toFixed(number>=1e7?0:1)}M`:number>=1e3?`${(number/1e3).toFixed(number>=1e4?0:1)}k`:String(number)};

const folderName=path=>String(path||'').split('/').filter(Boolean).at(-1)||'';

/** A menu belongs to the harness, so a press anywhere else or an Escape closes it. */
function useEscape(open,setOpen){
  useEffect(()=>{
    if(!open)return undefined;
    const key=event=>{if(event.key==='Escape'){event.stopPropagation();setOpen('')}};
    document.addEventListener('keydown',key);
    return()=>document.removeEventListener('keydown',key);
  },[open,setOpen]);
}

function StatePill({state}){return <span className={`agent-state is-${state}`}><i/>{STATE_LABEL[state]||state}</span>}

function StepList({tools}){
  const running=tools.filter(row=>row.status==='running').length;
  // A saved thread never carries a diff or command output, so this only widens the list for a run
  // still on screen: the detail stays visible while it is news, and the archived row keeps its
  // one-line compactness.
  const shown=running>0||tools.some(row=>row.diff||row.output);
  return <details className="agent-steps" open={shown}>
    <summary><span>{tools.length} {tools.length===1?'step':'steps'}</span>{running>0&&<em>{running} running</em>}</summary>
    <ul>{tools.map((row,index)=>{const Icon=TOOL_ICON[row.tool]||CircleDashed;
      const detailed=row.diff||row.output;
      return <li key={`${row.tool}-${index}`} data-status={row.status} className={detailed?'has-body':''}>
        <span className="agent-step-line"><Icon size={14}/><span>{row.title}</span><small>{row.summary||row.status}</small></span>
        {row.diff&&<StepDiff diff={row.diff}/>}
        {row.output&&<StepOutput output={row.output}/>}
      </li>})}</ul>
  </details>;
}

/** The lines an approved command printed, under the argv that was approved. */
function StepOutput({output}){
  const [command,...rest]=output.split('\n');
  return <pre className="agent-step-output" tabIndex={0} aria-label="Command output">
    <span className="agent-step-command">{command}</span>{rest.length?`\n${rest.join('\n')}\n`:''}
  </pre>;
}

/** The lines an approved edit actually wrote, in the same added/removed language as the approval card. */
function StepDiff({diff}){
  return <pre className="agent-step-diff" tabIndex={0} aria-label="Changes written">{
    diff.split('\n').map((line,index)=><span key={index}
      className={line.startsWith('+')?'is-added':line.startsWith('-')?'is-removed':''}>{line||' '}{'\n'}</span>)}</pre>;
}

export function Turn({turn,onCitation,onRepeat}){
  const live=Boolean(turn.runId)&&!isTerminalRun(turn.state||'running');
  if(turn.role==='user')return <article className="agent-turn is-user"><p>{turn.text}</p></article>;
  // The engine claim comes only from this run's own meta.provider/meta.engine. A local-model log
  // never sets it, so an ordinary answer keeps its existing head and says nothing about Codex.
  const engine=turn.engine&&turn.engine!=='unknown'?turn.engine:'';
  return <article className={`agent-turn is-assistant ${turn.failed?'is-interrupted':''}`} data-live={live?'true':'false'} data-engine={engine||''}>
    <div className="agent-answer-head">
      <strong>AIDA</strong>
      {turn.runId&&<StatePill state={turn.state||'running'}/>}
      {engine&&<span className="agent-engine" title={ENGINE_LINE[engine]||''}>{engineLabel(engine)}</span>}
      {turn.stage&&<em>{STAGE_LABEL[turn.stage]||turn.stage}</em>}
      {turn.responder&&<small>{turn.responder==='local'?'This Mac':responderName(turn.responder)||turn.responder}{turn.model?` · ${turn.model}`:''}</small>}
    </div>
    {turn.tools?.length>0&&<StepList tools={turn.tools}/>}
    <CodexBlocks blocks={turn.blocks} goal={turn.goal} limits={turn.limits} usageMetrics={turn.usageMetrics}/>
    {turn.text&&<MarkdownAnswer className="agent-answer" text={turn.text}/>}
    {!turn.text&&!turn.error&&turn.runId&&<p className="agent-awaiting">{turn.state==='waiting_approval'?'Paused until you decide.':'Working…'}</p>}
    {turn.reasons?.length>0&&<ul className="agent-reasons">{turn.reasons.map(reason=><li key={reason}>{reason}</li>)}</ul>}
    {turn.citations?.length>0&&<div className="agent-citations">{turn.citations.map(citation=><button key={citation.label} onClick={()=>onCitation?.(citation)}><BookOpen size={12}/>{citation.label}<span>{citation.title}</span></button>)}</div>}
    {turn.recall&&<p className="agent-recall">{turn.recall} recall{turn.citations?.length?' · read from memory':''}</p>}
    {turn.usage?.input_tokens!=null&&<p className="agent-usage">{turn.usage.input_tokens} in · {turn.usage.output_tokens||0} out{turn.contextTokens?` · ${turn.contextTokens} context`:''}</p>}
    {(turn.notices||[]).map((notice,index)=><p key={index} className="agent-notice">{notice}</p>)}
    {turn.error&&<p className="agent-error" role="alert">{turn.error}</p>}
    {turn.state==='failed'&&turn.text&&!onRepeat&&<p className="agent-error">This run stopped before it answered.</p>}
    {turn.failed&&turn.runId&&<button className="agent-repeat" onClick={()=>onRepeat?.(turn.text)}>Send it again</button>}
  </article>;
}

/** Chats grouped under the coding folder they worked in, the way Codex groups chats under a project. */
function Chats({threads,activeId,live,query,onOpen,onDelete}){
  const wanted=query.trim().toLowerCase();
  const rows=(threads||[]).filter(row=>!wanted||String(row.title).toLowerCase().includes(wanted));
  const groups=new Map();
  for(const row of rows){
    const key=row.folder||'';
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(row);
  }
  const ordered=[...groups.entries()].sort((a,b)=>a[0]===b[0]?0:a[0]?b[0]?a[0].localeCompare(b[0]):-1:1);
  return <div className="sidebar-chats">
    {!rows.length&&<p className="sidebar-empty">{threads?.length
      ?'No chat matches that name.'
      :'Chats appear here once you ask the agent to work. Closing this pane never stops a run.'}</p>}
    {ordered.map(([folder,list])=><section className="chat-group" key={folder||'standalone'}>
      <header className="chat-group-head">
        <Folder size={13}/>
        <span className="chat-group-name" title={folder||undefined}>{folder?folderName(folder):'Standalone'}</span>
        <em>{list.length}</em>
      </header>
      <ul>{list.map(row=>{const state=live[row.id]==='waiting_approval'?'waiting':live[row.id]?'working':'idle';
        return <li key={row.id} className={`chat-row ${row.id===activeId?'is-active':''}`} data-state={state}>
          <button type="button" className="chat-row-open" onClick={()=>onOpen(row.id)}>
            {state==='working'&&<i className="chat-spinner"/>}
            {state==='waiting'&&<i className="chat-flag"/>}
            <span>{row.title}</span>
            <time>{ago(row.updated_at)}</time>
          </button>
          <button type="button" className="chat-row-del" aria-label={`Delete chat: ${row.title}`} onClick={()=>onDelete(row.id)}><Trash2 size={13}/></button>
        </li>})}</ul>
    </section>)}
  </div>;
}

/** The plan meter, in the app's own words: one bar per window, the percentage left, the countdown. */
function PlanMeters({plan}){
  const windows=planWindows(plan);
  const warning=limitWarning(plan);
  const credits=resetCredits(plan);
  if(!windows.length)return <p className="plan-note">Your plan answered, but reported no usage window.</p>;
  return <div className="plan-meters">
    {windows.map(window=><div className="limit-row" data-low={window.remaining<=15?'true':'false'} key={window.kind||window.minutes}>
      <header><span>{windowLabel(window)}</span><b>{window.remaining}% left</b></header>
      <div className="limit-bar" role="img" aria-label={`${window.remaining} percent of the ${windowLabel(window)} remaining`}>
        <i style={{width:`${Math.max(2,Math.min(100,window.remaining))}%`}}/></div>
      <small>{window.resets_in||'No reset reported'}{warning?` · ${warning}`:''}</small>
    </div>)}
    {credits&&<p className="plan-note"><CircleDashed size={13}/>
      <span>{`${credits.available} ${credits.available===1?'reset':'resets'} available · ${credits.titles[0]||'Rate-limit reset'}`}</span></p>}
    <p className="plan-foot">Shared across all of ChatGPT and Codex. AIDA reads this meter and never redeems a reset for you.</p>
  </div>;
}

/** Usage: the plan windows the CLI reports, then what AIDA's own ledger measured. */
function UsageSheet({plan,usage,error,onAddAccount,onRefresh,busy,deployed=false}){
  const state=planState(plan);
  const credits=creditsLine(plan);
  return <div className="sheet-usage">
    <section className="usage-block">
      <header><strong>{state.signedIn?`${state.who}`:'No plan account'}</strong>
        <small>{state.signedIn?`ChatGPT ${state.plan||'plan'} · ${state.accountTitle}`:state.line}</small></header>
      {state.signedIn
        ?<><PlanMeters plan={plan}/>{credits&&<p className="plan-note">{credits}</p>}</>
        :<><p className="plan-note">{deployed?'This deployment ships no plan account, so nothing here can be billed to one.':'Nothing is billed until a Codex row signs into its own AIDA home. Your own plan allowance stays where it is.'}</p>
          {onAddAccount&&<button type="button" className="sheet-action" onClick={onAddAccount}><Users size={14}/><span>Add account</span></button>}</>}
    </section>
    <div className="profile-sep" role="separator"/>
    <section className="usage-block">
      <header><strong>{deployed?'This deployment':'This Mac'}</strong><small>Runs, tokens and reported cost per responder. Counts only — no prompt or answer text is recorded.</small></header>
      {(usage?.by_group||[]).map(row=><div className="usage-row" key={row.group}>
        <span>{GROUP_LABEL[row.group]||row.group}</span>
        <b>{row.requests} <i>runs</i></b>
        <b>{short((row.input_tokens||0)+(row.output_tokens||0))} <i>tokens</i></b>
        {Number(row.cost_credits)>0&&<b>${Number(row.cost_credits).toFixed(4)}</b>}
        {row.errors>0&&<em>{row.errors} failed</em>}
      </div>)}
      {!usage?.by_group?.length&&<p className="panel-empty">Nothing recorded in this vault yet.</p>}
      {usage&&<p className="usage-foot">{`${usage.rows_in_window||0} of ${usage.rows_total||0} rows · last ${usage.window_days||14} days`}</p>}
      {(error||usage?.notice)&&<p className="usage-foot">{error||usage.notice}</p>}
      <button type="button" className="sheet-quiet" disabled={busy} onClick={onRefresh}><RefreshCw size={13}/><span>{busy?'Checking…':'Check again'}</span></button>
    </section>
  </div>;
}

/** The account sheet says who is answering and what their meter reads. Nothing else.
 *
 * Adding or removing an account is the one Add account sheet's job, and the Codex rail carries the row
 * controls for a live conversation. This sheet used to repeat the sign-in sentence twice, then dump the
 * home path, its octal mode and rollout counts at someone who only wanted to know which plan was on.
 * A meter is read-only: it is what the account already answered, not something this sheet can change.
 */
function AccountSheet({plan,onAdd,onManage}){
  const state=planState(plan);
  const signed=state.signedIn;
  const source=meterSource(plan);
  return <div className="sheet-account">
    <section className="usage-block">
      <header><strong>{signed?state.who:'No account is signed in'}</strong>
        <small>{signed?`${state.line} · ${state.plan?`ChatGPT ${state.plan}`:'plan'}`:'Pick how AIDA should answer.'}</small></header>
      {signed&&<dl className="account-facts">
        <div><dt>Account</dt><dd>{state.accountTitle}</dd></div>
        <div><dt>Signed in with</dt><dd>{state.line.replace('Logged in with ','')}</dd></div>
        {state.userIdTail&&<div><dt>User ID</dt><dd>ends {state.userIdTail}</dd></div>}
        <div><dt>Allowance</dt><dd>{remainingLabel(plan)||'Not reported'}</dd></div>
      </dl>}
      {signed&&<PlanMeters plan={plan}/>}
      {signed&&<p className="plan-note">{`This meter reads ${source}. AIDA only reads it.`}</p>}
    </section>
    <div className="profile-sep" role="separator"/>
    <section className="usage-block">
      {onAdd&&<button type="button" className="sheet-action" onClick={onAdd}><Plus size={14}/><span>Add account</span></button>}
      <button type="button" className="sheet-quiet" onClick={onManage}><Settings size={13}/><span>Manage responders</span></button>
    </section>
  </div>;
}

/** The account menu. Codex keeps accounts, usage and settings behind the avatar, never in the chat list.
 *
 * There is no log-out item: logging the Mac out of Codex would take the operator's own login with it, which is
 * exactly what requirement 1 forbids. A row is signed out from Models, in its own AIDA home.
 */
function ProfileMenu({open,chip,plan,usage,onModels,onAccount,onAddAccount,onUsage,onSettings,onPermissions,deployed=false}){
  const state=planState(plan);
  return open&&<div className="profile-menu" role="menu" aria-label="Account">
    <button type="button" role="menuitem" className="profile-head" disabled={!state.userIdTail}
      title={state.userIdTail?'Copy the user ID tail for this account':'No account is signed in'}
      onClick={()=>{if(state.userIdTail)void navigator.clipboard?.writeText(state.userIdTail).catch(()=>{})}}>
      <span className="profile-avatar"><CircleUser size={17}/></span>
      <span className="profile-who"><strong>{state.signedIn?state.who:chip.badge}</strong>
        <small>{state.signedIn?`${state.line} · ${state.plan}`:state.line}</small></span>
    </button>
    {!deployed&&<button type="button" role="menuitem" className="profile-add" onClick={onAddAccount}>
      <Plus size={13}/><span>Add account…</span></button>}
    <button type="button" role="menuitem" onClick={onUsage}><Clock size={14}/><span>Usage</span>
      <em>{remainingLabel(plan)||(usage?.rows_total?`${usage.rows_total} ${usage.rows_total===1?'run':'runs'}`:'not reported')}</em></button>
    <button type="button" role="menuitem" onClick={onAccount}><CircleUser size={14}/><span>Account</span></button>
    <div className="profile-sep" role="separator"/>
    <button type="button" role="menuitem" onClick={onModels}><Sparkles size={14}/><span>Models and responders</span></button>
    {!deployed&&<button type="button" role="menuitem" onClick={onPermissions}><ShieldCheck size={14}/><span>Permissions</span></button>}
    <button type="button" role="menuitem" onClick={onSettings}><Settings size={14}/><span>Settings</span></button>
  </div>;
}

/** The composer model picker: only the models this responder actually reported, never a download. */
function ModelMenu({open,demo,rows,busy,error,picked,needsSignIn,onPick,onAddAccount,onManage,onRefresh}){
  return open&&<div className="model-menu" role="menu" aria-label="Choose a model">
    <div className="model-head"><span>Model</span>
      <button type="button" className="head-icon" aria-label="Refresh the model list" disabled={busy||demo} onClick={onRefresh}><RefreshCw size={13}/></button></div>
    {!rows.length&&<p className="model-group-empty">{demo?'The fictional example reports no models.'
      :busy?'Reading models…':error||'Could not load models. Check that you are signed in to the account and workspace this model belongs to.'}</p>}
    {!rows.length&&needsSignIn&&!busy&&onAddAccount&&<button type="button" role="menuitem" className="model-signin" onClick={onAddAccount}>
      <Users size={13}/><span>Add account…</span></button>}
    {rows.map(row=>{const usable=row.selectable!==false;
      return <button type="button" role="menuitemradio" aria-checked={picked===row.name} disabled={!usable}
        key={row.name} onClick={()=>onPick(row.name)}>
        <span><strong>{modelLabel(row.name)}</strong><small>{[row.parameter_size,row.quantization_level,row.description].filter(Boolean).join(' · ')||row.name}</small></span>
        {row.loaded===true&&<em>Loaded</em>}
        {picked===row.name&&<ChevronRight size={13}/>}</button>})}
    <div className="profile-sep" role="separator"/>
    <button type="button" role="menuitem" className="model-manage" onClick={onManage}>Manage models and responders…</button>
  </div>;
}

export default function AgentView({apiClient=api,workspaceGeneration='',demo=false,deployed=false,permissions,workbench,
  agentStatus,model='',responder=null,inventory=null,browserObscured=false,
  onOpenMemory,onLeaveAgent,onOpenBoard,settingsContent=null,onModelChange}){
  const store=useMemo(()=>agentRunStore({apiClient,workspaceGeneration,demo,deployed}),[apiClient,workspaceGeneration,demo,deployed]);
  const planApi=useMemo(()=>createPlanAccountStore({apiClient,workspaceGeneration}),[apiClient,workspaceGeneration]);
  const codex=useMemo(()=>codexStore({apiClient,workspaceGeneration,demo}),[apiClient,workspaceGeneration,demo]);
  const state=React.useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
  const modelPower=useModelPower({apiClient,workspaceGeneration,demo});
  const [text,setText]=useState(''),[manualTools,setManualTools]=useState(null),[manualMemory,setManualMemory]=useState(null);
  const [manualProtected,setManualProtected]=useState(null),[sidebarOpen,setSidebarOpen]=useState(true);
  const [panel,setPanel]=useState(''),[panelWide,setPanelWide]=useState(false);
  const [notice,setNotice]=useState(''),[query,setQuery]=useState('');
  const [menu,setMenu]=useState(''),[sheet,setSheet]=useState('');
  // The Codex rail is a sheet of this conversation, never a second screen or perimeter.
  const [railOpen,setRailOpen]=useState(false),[railSection,setRailSection]=useState('files');
  const [accountId,setAccountId]=useState(''),[codexModel,setCodexModel]=useState('');
  const queueRef=useRef(null);
  const [accounts,setAccounts]=useState({rows:[],usage:null,error:''});
  // The plan card, its meter and the sign-in state come from the CLI's own account protocol.
  const [plan,setPlan]=useState({account:{available:false,notice:'Checking your account…'}});
  const [planBusy,setPlanBusy]=useState(false);
  const [catalog,setCatalog]=useState(null),[catalogBusy,setCatalogBusy]=useState(false);
  const [inventoryLocal,setInventoryLocal]=useState(null);
  const readInventory=inventoryLocal===null?inventory:inventoryLocal;
  const scroller=useRef(null),input=useRef(null),search=useRef(null),autoOpened=useRef('');
  useEscape(menu,setMenu);
  useEscape(sheet,setSheet);
  const saved=permissions?.state;
  // One report per surface: the wrapper's presence and the run counts both come from /agent/status,
  // and an absent field stays unreported instead of being guessed.
  const status=state.status||agentStatus||{};
  // A resumed thread answers with the switches its last run actually used, so each composer
  // switch follows the thread's own record until this session overrides it; a fresh thread
  // starts every switch off. Protected stays subject to the live responder permission.
  const toolsOn=resumedSwitchOn(state.turns,manualTools,'toolsOn');
  const memoryOn=resumedSwitchOn(state.turns,manualMemory,'memoryOn');
  const protectedRecord=resumedSwitchOn(state.turns,manualProtected,'protectedOn');
  // Only enable Tools for a capable responder and an explicitly selected folder or shared surface.
  const gate=toolSwitchState({toolsOn, permissions,
    supportsTools:modelPower.state?.responder?.policy?.supports_tools,
    shared:{browser:workbench?.browser?.sharedTargetId,computer:workbench?.computer?.target?.id}});
  const toolsAllowed=!demo&&gate.allowed;
  const toolsShown=toolsAllowed&&toolsOn;
  const tool=toolsShown===toolsOn?gate:toolSwitchState({toolsOn:toolsShown, permissions,
    supportsTools:modelPower.state?.responder?.policy?.supports_tools,
    shared:{browser:workbench?.browser?.sharedTargetId,computer:workbench?.computer?.target?.id}});
  // The chosen responder is saved preference, not a second pick kept in this surface.
  const responderPreferred=demo?'local':(responder||modelPower.state?.responder?.preferred||'local');
  const hosted=responderPreferred!=='local';
  const chip=responderChip({preferred:responderPreferred,selected:model,inventory,responder:{responders:accounts.rows},deployed});
  // A Codex turn is billed to the row's own AIDA home, so the picker asks for a sign-in from what the
  // roster actually saw there (`accounts` lists the homes with a credential), never from this Mac's
  // plan login. Before the roster answers, nothing is claimed.
  const planCard=planState(plan);
  const codexRow=accounts.rows.find(row=>row.id==='codex');
  const needsSignIn=!demo&&responderPreferred==='codex'&&Boolean(accounts.rows.length)&&!(codexRow?.accounts||[]).length;
  const liveTurn=state.turns.findLast?.(turn=>turn.role==='assistant'&&turn.runId===state.focused)
    ||state.turns.filter(turn=>turn.role==='assistant').at(-1);
  // Which Codex row this conversation belongs to: the one its run reported, unless the user picked
  // another. The saved row carries the claim, so a reopened thread reads its account, models and
  // meter from the home that actually answered instead of showing an empty card.
  const railAccount=liveTurn?.codexAccountId||state.thread?.account_id||accountId||'';
  // The meter follows the money: the row this conversation is bound to, else the first signable row the
  // roster saw. An empty id lets the server answer with its own refusal instead of guessing a plan.
  const meterRow=railAccount||(responderPreferred==='codex'?codexRow?.accounts?.[0]||'':'');
  const protectedAllowed=hosted&&modelPower.state?.responder?.include_protected===true;
  const protectedOn=memoryOn&&protectedAllowed&&protectedRecord;
  const busy=['queued','running','waiting_approval'].includes(liveTurn?.state||'');
  // Which engine this conversation is actually running, read only from the live run's own meta.
  const engine=liveTurn?.engine&&liveTurn.engine!=='unknown'?liveTurn.engine:'unknown';
  // Both readings come from the server's live binding: the turn's own claim while a run is in front of
  // it, otherwise the thread the payload says is bound right now. A reload inside one app session keeps
  // its goal/attach/steer controls; after a restart the route reports no binding and they stay dark.
  const codexThreadId=liveTurn?.codexThreadId||state.thread?.codex_thread||'';
  // Two id namespaces, one per route kind. `conversationId` is AIDA's own thread and is what the
  // turn routes take (they resolve the live child through it); `codexThreadId` is the child's id and
  // is what the thread-scoped routes take (goal, attach, review). Sending either to the other's
  // route resolves nothing, so each caller names the kind its route actually reads.
  const conversationId=state.thread?.id||'';
  const codexActive=engine==='codex';
  // /agent/status reports parked actions as a count; the run's own tool row names which one, in the
  // server's wording, so the waiting line, the approval card and the tool row never differ.
  const waitingNative=(status.waiting_native||0)>0;
  const nativeTool=waitingNative?liveTurn?.tools?.findLast?.(row=>row.status==='running'
    &&/^(browser|computer)_/.test(row.tool||'')):null;
  const shared=status.shared||{};
  // Every live run names the chat it belongs to, so each row in the list can say what it is doing
  // even while this window is reading a different conversation.
  const liveRuns=useMemo(()=>Object.fromEntries((status.stages||[]).map(row=>[row.session_id,row.state])),[status.stages]);
  // Every step this window has seen, for the panels that show work rather than prose.
  const steps=useMemo(()=>state.turns.flatMap(turn=>(turn.tools||[]).map(row=>({...row,turnId:turn.id}))),[state.turns]);
  const diffs=useMemo(()=>steps.filter(row=>row.diff),[steps]);
  const commands=useMemo(()=>steps.filter(row=>row.output),[steps]);
  const sheetOpen=Boolean(sheet);

  useEffect(()=>{setSidebarOpen(!window.matchMedia('(max-width:820px)').matches)},[]);
  useEffect(()=>{void store.refreshThreads();void store.refreshStatus()},[store]);
  useEffect(()=>{setManualTools(null);setManualMemory(null);setManualProtected(null)},[state.thread?.id]);
  // An outside click closes a menu and is swallowed, the way the removed full-window veil used to do it.
  // The veil could not stay: `.harness-sidebar` carries a backdrop-filter, which makes it a stacking
  // context, so `.profile-menu`'s z-index:24 was scoped inside that column and could never outrank the
  // veil's 20 — a real pointer hit the invisible veil on every row and the menu was dead on screen while
  // still answering a scripted `.click()`. Listening in the capture phase is what keeps the outside click
  // from also firing the control underneath it.
  useEffect(()=>{
    if(!menu)return undefined;
    const dismiss=event=>{
      const from=event.target instanceof Element?event.target:null;
      if(from?.closest('.profile-menu,.model-menu,.profile-btn,.composer-model'))return;
      event.stopPropagation();setMenu('');
    };
    document.addEventListener('click',dismiss,true);
    return()=>document.removeEventListener('click',dismiss,true);
  },[menu]);
  useEffect(()=>{
    if(demo)return undefined;
    // The lid and the shared surfaces belong to the app; this reads its report, it never guesses.
    const tick=setInterval(()=>{if(!document.hidden)void store.refreshStatus()},4000);
    return()=>clearInterval(tick);
  },[store,demo]);
  // The account menu states what answers and what it has cost, from the same two routes the Models sheet reads.
  useEffect(()=>{
    if(demo){setAccounts({rows:[],usage:null,error:''});return undefined}
    let open=true;
    const read=async()=>{
      try{
        const [models,report]=await Promise.all([apiClient('/settings/responders'),
          apiClient('/inference/usage').catch(()=>null)]);
        if(open)setAccounts({rows:[...(models?.responders||[])].sort((a,b)=>
          (GROUP_ORDER[a.group]??9)-(GROUP_ORDER[b.group]??9)),usage:report,error:''});
      }catch(error){if(open)setAccounts(current=>({...current,error:error.message||'Usage is unavailable.'}))}
    };
    void read();
    const tick=setInterval(()=>{if(!document.hidden)void read()},20000);
    return()=>{open=false;clearInterval(tick)};
  },[apiClient,demo,state.focused,responderPreferred]);
  // One account read per window open plus a slow ambient poll: the probe asks the CLI in one row's own
  // AIDA home, and a sheet open forces a fresh read. Nothing here can read the login this Mac holds.
  const readPlan=useCallback(async(refresh=false)=>{
    if(demo){setPlan({account:{available:false,signed_in:false,notice:'The fictional example has no accounts'}});return}
    setPlanBusy(true);
    try{
      const next=await planApi.read(refresh,meterRow);
      if(next?.account)setPlan(next);
    }catch(error){setPlan(current=>({account:{...(current.account||{}),available:false,
      notice:error.message||'The account could not be read.'}}))}
    finally{setPlanBusy(false)}
  },[demo,planApi,meterRow]);
  useEffect(()=>{void readPlan()},[readPlan]);
  useEffect(()=>{
    if(demo||!['usage','account'].includes(sheet))return undefined;
    void readPlan(true);
  },[sheet,demo,readPlan,state.focused]);
  useEffect(()=>{
    if(demo)return undefined;
    const tick=setInterval(()=>{if(!document.hidden)void readPlan()},300000);
    return()=>clearInterval(tick);
  },[demo,readPlan]);
  // AIDA never signs this Mac in to or out of Codex. Every affordance that would start a login opens
  // one sheet that asks how AIDA should answer and then does only that step. It cannot be the rail: the
  // rail only exists while a Codex run is live, and a run is only live once an account is signed in, so
  // a rail-only control is unreachable at exactly the moment someone needs it.
  const openAddAccount=()=>{setMenu('');setSheet('add')};
  useEffect(()=>{
    const node=scroller.current;
    if(node&&node.scrollHeight-node.scrollTop-node.clientHeight<180)node.scrollTo({top:node.scrollHeight,behavior:'smooth'});
  },[state.turns,panelWide,panel]);
  // Parked browser work is what the share exists for, so the surface it needs opens itself once
  // per tool row rather than fighting a panel the operator has closed by hand.
  useEffect(()=>{
    if(!nativeTool||!/^browser_/.test(nativeTool.tool||'')||autoOpened.current===nativeTool.title)return;
    autoOpened.current=nativeTool.title;
    setPanel('browser');
  },[nativeTool]);
  // Codex's own keys, in Codex's order: ⌘N a chat, ⌘B the sidebar, ⌘K the model picker. A modal
  // sheet owns the window while it is open, so only Escape reaches through it.
  //
  // Capture, not bubble. WorkspaceShell answers a global ⌘K with the vault search sheet, and both
  // handlers sit on document, so whichever registered first used to decide the winner in silence:
  // keyAction reads an already-prevented key as nothing, and the model picker just never opened.
  // The stage answers the chords raised on it; a key typed in the shell's own search field stays there.
  useEffect(()=>{
    const key=event=>{
      if(event.target!==document.body&&!event.target?.closest?.('.agent-harness'))return;
      if(!allowsGlobalKey(event,{modalOpen:!!sheet}))return;
      const action=keyAction(event,{busy});
      if(action==='new'){startChat('');input.current?.focus()}
      else if(action==='sidebar')setSidebarOpen(value=>!value);
      else if(action==='models')setMenu(value=>value==='model'?'':'model');
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    document.addEventListener('keydown',key,true);
    return()=>document.removeEventListener('keydown',key,true);
  });

  /** The prompts this conversation actually submitted, newest first — nothing invented. */
  const promptHistory=useMemo(()=>state.turns.filter(turn=>turn.role==='user'&&String(turn.text).trim())
    .map(turn=>turn.text).reverse(),[state.turns]);

  /** Stop the live turn: the run's stop route, and a Codex conversation also gets its own interrupt. */
  const stopTurn=useCallback(async()=>{
    // The route is conversation-scoped and resolves the child itself, so no child id is needed here;
    // a turn that had not reached Codex yet says so rather than claiming an interrupt that never sent.
    if(engine==='codex'&&conversationId){
      try{const done=await codex.turn('interrupt',{accountId:railAccount,thread_id:conversationId});
        if(done?.notice)setNotice(done.notice)}
      catch(error){setNotice(error.notice||error.message||'The interrupt was not accepted.')}
    }
    await store.stop();
  },[railAccount,codex,engine,conversationId,store]);

  /** Put one queued prompt into the running turn rather than starting another one. */
  const steerRow=useCallback(async(row,settle,refuse)=>{
    if(engine!=='codex'){
      refuse?.('Only a Codex turn can be steered; this prompt stays queued.');
      return;
    }
    if(!conversationId){
      // Nothing is saved, so there is no conversation for the route to resolve a live child through.
      refuse?.('This conversation is not saved yet, so there is nothing to steer.');
      return;
    }
    // The caller marks the row in flight, so nothing here may settle it before the child has taken
    // the text. A route that answers `ok:false` is a refusal, not a completion: the prompt goes back
    // to pending with the returned sentence, because a steer that did not land is work otherwise lost.
    try{
      const done=await codex.turn('steer',{accountId:railAccount,thread_id:conversationId,text:row.text});
      if(done?.ok===false){refuse?.(done.notice||'Codex did not accept the steering.');return}
      settle?.();
      if(done?.notice)setNotice(done.notice);
    }catch(error){
      // The prompt goes back on the list with the route's own sentence, never swallowed.
      refuse?.(error.notice||error.message||'Codex refused the steer, so the prompt stays queued.');
    }
  },[railAccount,codex,conversationId,engine]);

  /** Hand one work-area file to the live Codex thread. */
  const attachFile=useCallback(async path=>{
    if(!codexThreadId){
      setNotice(engine==='codex'
        ?'This conversation has no live Codex thread, so nothing was attached.'
        :'Only a Codex thread takes attachments; this responder reads files through its own tools.');
      return;
    }
    try{
      const done=await codex.attach({accountId:railAccount,thread_id:codexThreadId,path});
      setNotice(done?.notice||`${path} is attached to this Codex thread.`);
    }catch(error){
      // The file stays unshared, and the route's own sentence says why — a refusal is never shown as
      // a success, because an attachment the responder cannot open would otherwise look delivered.
      setNotice(error.notice||error.message||'Codex refused the attachment, so the file was not shared.');
    }
  },[railAccount,codex,codexThreadId,engine]);

  /** Add a typed prompt to this conversation's queue from the composer. */
  const queuePrompt=useCallback((prompt,options)=>queueRef.current?.add(prompt,options),[]);

  async function send({steer=false}={}){
    const prompt=text.trim();
    if(!prompt)return;
    // A turn is already running — or its POST is still open — so a plain Enter never starts a second
    // one on this conversation. Codex puts the text in its queue; the visible queue is AIDA's, and a
    // human decides which row steers the live turn. `busy` alone is not enough: during the POST that
    // starts a run the transcript row has no state yet, so Enter would otherwise double-submit.
    if((busy||state.loading)&&!steer){queuePrompt(prompt,{toolsOn:toolsShown,memoryOn,protectedOn});setText('');return}
    if(state.loading)return;
    const nativeTargets={};
    // The share token, not the local tab id: this is what the desktop matches an operation against.
    if(saved?.browser_use&&workbench?.browser?.sharedTargetId)nativeTargets.browser=workbench.browser.sharedTargetId;
    if(saved?.computer_use&&workbench?.computer?.target?.id)nativeTargets.computer=workbench.computer.target.id;
    setNotice('');
    const ack=await store.start({prompt,use_tools:toolsShown,use_memory:memoryOn,
      include_sensitive:Boolean(memoryOn&&protectedOn),model:model||undefined,
      // Which AIDA-owned Codex row and model this turn runs on. Sent only for the plan responder,
      // and the run's own meta event echoes the pair back so the rail never guesses.
      codex:responderPreferred==='codex'?{...(railAccount?{account_id:railAccount}:{}),
        ...(codexModel?{model:codexModel}:{})}:undefined,
      working_directory:toolsShown?saved?.selected_folder:undefined,native_targets:nativeTargets});
    if(ack)setText('');
  }

  /** ⌘Enter while a turn runs: steer it with what is typed, or with the next queued prompt. */
  async function steerNow(){
    const prompt=text.trim();
    if(prompt){
      setText('');
      await steerRow({text:prompt},()=>{},notice=>{setNotice(notice);setText(current=>current||prompt)});
      return;
    }
    queueRef.current?.steerNext();
  }

  const decide=useCallback(async payload=>{
    // A card's own decision verb travels with the boolean, so the local path stays byte-identical.
    const approved=payload?.approved===true;
    if(await store.decide(approved,{decision:payload?.decision||'',answers:payload?.answers||null}))
      setNotice(approved?'Allowed — the run continues.':'Denied — the responder is told you declined.');
  },[store]);

  const startChat=folder=>{
    store.newSession();
    setNotice('');setPanel('');setQuery('');
    if(folder&&workbench?.available&&folder!==saved?.selected_folder)void workbench.chooseFolder?.(folder).catch(()=>{});
  };
  const openModels=()=>{setSheet('models');setMenu('')};
  // The harness owns its permission sheet: in this view the desk's side curtains are retracted, so a
  // control that opened them would look pressed and change nothing.
  const showPermissions=()=>{setSheet('permissions');setMenu('')};
  // Closing a sheet forgets nothing but its own scroll position: there is no half-finished
  // sign-out state left behind, because AIDA runs no sign-out.
  const closeSheet=()=>{setSheet('')};
  const readCatalog=useCallback(async()=>{
    if(demo)return;
    setCatalogBusy(true);
    try{const result=await apiClient('/inference/models');setCatalog({rows:result?.models||[],error:''})}
    catch(error){setCatalog({rows:[],error:error.message||'Nothing reported the model list back.'})}
    finally{setCatalogBusy(false)}
  },[apiClient,demo]);
  // The picker reads on demand: opening it is the only time this list is needed, and a stale
  // loaded/standby state would be a false claim about what is resident in memory.
  useEffect(()=>{if(menu==='model'&&!catalog)void readCatalog()},[menu,catalog,readCatalog]);
  useEffect(()=>{setCatalog(null)},[responderPreferred]);
  const presence=describePresence(status,deployed);
  const attended=presence.attended;
  const sessions=state.threads||[];
  const waiting=status.waiting_approval||0;
  return <div className={`agent-harness ${sidebarOpen?'is-sidebar':''} ${panel?'has-panel':''} ${panelWide?'is-panel-wide':''}`} data-menu={menu||''}>
    <nav className="harness-rail" aria-label="AIDA">
      <button type="button" className="rail-item is-brand" title="Return to the desk" aria-label="Return to the desk" onClick={onLeaveAgent}><AidaSigil size={20}/></button>
      {onOpenBoard&&<button type="button" className="rail-item" title="Working board" aria-label="Working board" onClick={onOpenBoard}><LayoutGrid size={17}/></button>}
      <button type="button" className="rail-item" title="New chat" aria-label="New chat" onClick={()=>{startChat('');input.current?.focus()}}><Plus size={17}/></button>
      <button type="button" className="rail-item" title="Find a chat" aria-label="Find a chat"
        onClick={()=>{setSidebarOpen(true);requestAnimationFrame(()=>search.current?.focus())}}><Search size={17}/></button>
      <button type="button" className={`rail-item ${waiting?'is-flagged':''}`} title={waiting?`${waiting} chats waiting on you`:'Nothing is waiting on you'}
        aria-label="Chats needing attention" onClick={()=>setSidebarOpen(true)}><Bell size={17}/>{waiting>0&&<em>{waiting}</em>}</button>
      <button type="button" className={`rail-item ${sheet==='usage'?'is-on':''}`} title="Usage" aria-label={deployed?'Usage in this deployment':'Usage on this Mac'}
        onClick={()=>{setSheet('usage');setMenu('')}}><Clock size={17}/></button>
    </nav>
    <aside className="harness-sidebar" aria-label="Chats" inert={sidebarOpen?undefined:true}>
      <div className="sidebar-head">
        <strong>AIDA</strong>
        <button type="button" className="sidebar-collapse" aria-label={sidebarOpen?'Hide sidebar':'Show sidebar'} onClick={()=>setSidebarOpen(value=>!value)}>
          {sidebarOpen?<PanelLeftClose size={15}/>:<PanelLeftOpen size={15}/>}</button>
      </div>
      <button type="button" className="sidebar-new" onClick={()=>{startChat('');input.current?.focus()}}><Plus size={15}/><span>New chat</span></button>
      <label className="sidebar-search"><Search size={13}/>
        <input ref={search} aria-label="Find a chat" placeholder="Find chats" value={query} onChange={event=>setQuery(event.target.value)}/></label>
      <Chats threads={sessions} activeId={state.thread?.id} live={liveRuns} query={query}
        onOpen={id=>void store.openThread(id)} onDelete={id=>void store.deleteThread(id)}/>
      {state.threadsError&&<p className="sidebar-error">{state.threadsError}</p>}
      <div className="sidebar-foot">
        <button type="button" className="profile-btn" aria-haspopup="menu" aria-expanded={menu==='profile'} onClick={()=>setMenu(value=>value==='profile'?'':'profile')}>
          <span className="profile-avatar is-btn"><CircleUser size={17}/></span>
          <span className="profile-text"><strong>{planCard.who||chip.badge}</strong>
            <small>{planCard.signedIn?`ChatGPT ${planCard.plan||'plan'}`:planCard.line}</small></span>
          <ChevronDown size={13}/>
        </button>
        <ProfileMenu deployed={deployed} open={menu==='profile'} chip={chip} usage={accounts.usage} plan={plan}
          onModels={()=>{setMenu('');openModels()}} onAccount={()=>{setMenu('');setSheet('account')}}
          onAddAccount={deployed?null:openAddAccount}
          onUsage={()=>{setMenu('');setSheet('usage')}} onSettings={()=>{setMenu('');setSheet('settings')}}
          onPermissions={()=>{setMenu('');showPermissions()}}/>
      </div>
    </aside>
    <section className="harness-main">
      <header className="harness-head">
        <button type="button" className={`head-tab ${panel==='changes'?'is-on':''}`} aria-pressed={panel==='changes'} onClick={()=>setPanel(value=>value==='changes'?'':'changes')}>
          <GitCompare size={14}/><span>Changes</span>{diffs.length>0&&<em>{diffs.length}</em>}</button>
        <button type="button" className={`head-tab ${panel==='console'?'is-on':''}`} aria-pressed={panel==='console'} onClick={()=>setPanel(value=>value==='console'?'':'console')}>
          <Terminal size={14}/><span>Console</span>{commands.length>0&&<em>{commands.length}</em>}</button>
        <button type="button" className={`head-tab ${panel==='browser'?'is-on':''}`} aria-pressed={panel==='browser'} onClick={()=>setPanel(value=>value==='browser'?'':'browser')}>
          <Globe size={14}/><span>Browser</span>{workbench?.browser?.sharedTargetId&&<em>shared</em>}</button>
        <span className="head-spacer"/>
        {codexActive&&<button type="button" className={`head-tab ${railOpen?'is-on':''}`} aria-pressed={railOpen}
          title="The Codex engine: work area, threads, skills, account and the child process."
          onClick={()=>setRailOpen(value=>!value)}><Sparkles size={14}/><span>Codex</span></button>}
        <span className={`agent-engine-flag is-${engine}`}
          title={ENGINE_LINE[engine]||'This run has not reported its engine.'}>{engineLabel(engine)}</span>
        <span className={`agent-presence is-${attended?'attended':'unattended'}`}
          data-screen={status.screen||'unreported'} data-lid={status.lid===true||status.lid===false?String(status.lid):'unreported'}
          title={presence.reason||'This Mac reports you are at it'}><i/>{presence.label}</span>
        {status.active>0&&<span className="agent-active">{status.active} {status.active===1?'run':'runs'} going</span>}
        {status.active>0&&<button type="button" className="head-tab" onClick={()=>void store.stopAll()}><Square size={12}/><span>Stop all</span></button>}
        <button type="button" className="head-icon" aria-label="Refresh chats and runs" onClick={()=>{void store.refreshThreads();void store.refreshStatus()}}><RefreshCw size={14}/></button>
      </header>
      {!attended&&<p className="agent-presence-line" role="status">{presence.reason||'This run is unattended.'}</p>}
      <div className="harness-body">
        <div className="harness-thread">
          <div className="agent-transcript" ref={scroller} role="log" aria-live="polite">
            {!state.turns.length&&<div className="agent-empty">
              <h2>{demo?'The fictional example is ready.':'What should we work on?'}</h2>
              <p>A chat keeps running when you leave this view. Choose a folder or share a browser tab or Mac window. AIDA shows its steps and asks for approval before acting.</p>
              <ul>
                <li><Folder size={13}/>{saved?.selected_folder?`Coding folder: ${saved.selected_folder}`:(deployed?'This deployment runs no coding folder.':'No coding folder chosen yet.')}</li>
                {shared.browser&&<li><Globe size={13}/>{`Browser tab shared${workbench?.browser?.sharedTabId?' · ready':' · ended'}`}</li>}
                {shared.computer&&<li><Gamepad2 size={13}/>{`Mac window shared${workbench?.computer?.target?' · ready':' · ended'}`}</li>}
                {!saved?.tools_enabled&&<li><ShieldCheck size={13}/>{deployed?'This deployment grants no file or command tools.':'Agent tools are off in Permissions.'}</li>}
              </ul>
            </div>}
            {state.turns.map(turn=><Turn key={turn.id} turn={turn} onCitation={onOpenMemory}
              onRepeat={turn.runId===state.focused?null:(value=>{setText(value||'');input.current?.focus()})}/>)}
            {waitingNative&&busy&&<p className="agent-native">{nativeTool
              ?`Doing “${nativeTool.title}” in the AIDA app on this Mac.`
              :'Waiting for the AIDA app on this Mac to finish a window or tab action.'}</p>}
          </div>
          <div className="agent-decision">
            {(toolsOn||tool.block==='responder')&&tool.line&&<p className="agent-blocked">
              {tool.line}
              <button type="button" onClick={()=>tool.route==='models'?openModels():showPermissions()}>
                {tool.route==='models'?'Open models':'Open permissions'}</button></p>}
            {notice&&<p className="agent-notice-line">{notice}<button onClick={()=>setNotice('')} aria-label="Dismiss notice"><X size={12}/></button></p>}
            {state.error&&<p className="agent-error-line" role="alert"><XCircle size={13}/>{state.error}</p>}
            {state.pendingApproval&&(state.pendingApproval.kind||state.pendingApproval.decisions
              ?<CodexApproval approval={{...state.pendingApproval,run_id:state.pendingApproval.run_id||state.focused}}
                pending={state.decisionPending} error="" onDecision={decide}
                onStopTurn={busy?()=>void stopTurn():null}/>
              :<ToolApproval approval={state.pendingApproval} pending={state.decisionPending} error=""
                onDecision={approved=>void decide({approved})}/>)}
            <CodexQueue conversationKey={state.thread?.id||state.focused||'new'} control={queueRef}
              busy={busy} canSteer={engine==='codex'&&Boolean(conversationId)}
              onSteer={(row,settle,refuse)=>void steerRow(row,settle,refuse)}
              onSendNow={row=>{setText(row.text);queueRef.current?.drop(row.id)}}/>
          </div>
          <footer className="agent-composer">
            <div className="composer-pill">
              <textarea ref={input} aria-label="Ask the agent" rows={2} maxLength={8000} value={text}
                placeholder="Ask the agent to work" onChange={event=>setText(event.target.value)}
                onKeyDown={event=>{
                  const action=keyAction(event,{busy,hasText:text.trim().length>0});
                  // The field claims only the keys it answers: a newline belongs to the textarea and a
                  // ⌘-chord to the window handler, which reads a prevented key as nothing.
                  if(!fieldClaims(action))return;
                  event.preventDefault();
                  if(action==='send')void send();
                  else if(action==='steer')void steerNow();
                  else if(action==='stop'&&busy)void stopTurn();
                  else if(action==='history'){const last=recallLast(text,promptHistory);if(last!=null){setText(last)}}
                }}/>
              <div className="composer-row">
                <div className="composer-left">
                  {!deployed&&<button type="button" className="composer-chip" title={saved?.selected_folder||'Choose a coding folder'}
                    onClick={()=>workbench?.available?void workbench.chooseFolder():showPermissions()}>
                    <Folder size={13}/><span>{folderName(saved?.selected_folder)||'Folder'}</span></button>}
                  {!deployed&&<button type="button" className={`composer-chip ${toolsShown?'is-on':''}`} aria-pressed={toolsShown} disabled={demo}
                    title={tool.title}
                    onClick={()=>{if(tool.block){if(tool.route==='models')openModels();else showPermissions();return}setManualTools(!toolsShown)}}><ShieldCheck size={13}/>Tools</button>}
                  <button type="button" className={`composer-chip ${memoryOn?'is-on':''}`} aria-pressed={memoryOn}
                    onClick={()=>setManualMemory(!memoryOn)}><BookOpen size={13}/>Memory</button>
                  {protectedAllowed&&memoryOn&&<button type="button" className={`composer-chip ${protectedOn?'is-on':''}`} aria-pressed={protectedOn}
                    title={`Protected records are encrypted here. Sending them leaves ${deployed?'this deployment':'this Mac'} with the responder you chose.`} onClick={()=>setManualProtected(!protectedOn)}><Lock size={13}/>Protected</button>}
                </div>
                <div className="composer-right">
                  {codexActive&&<button type="button" className={`composer-chip ${railOpen?'is-on':''}`} aria-pressed={railOpen}
                    title="The Codex engine's own rail: work area, threads, skills, account and the child process."
                    onClick={()=>setRailOpen(value=>!value)}><Sparkles size={13}/><span>Codex</span></button>}
                  <button type="button" className="composer-model" aria-haspopup="menu" aria-expanded={menu==='model'} onClick={()=>setMenu(value=>value==='model'?'':'model')}>
                    <span>{chip.name}</span>{chip.badge&&<em>{chip.badge}</em>}<ChevronDown size={13}/></button>
                  {busy||state.loading?<button type="button" className="composer-send is-stop" aria-label="Stop this run" onClick={()=>void stopTurn()}><Square size={13}/></button>
                    :<button type="button" className="composer-send" aria-label="Send message" disabled={!text.trim()||state.loading} onClick={()=>void send()}><ArrowUp size={15}/></button>}
                  <ModelMenu open={menu==='model'} demo={demo} rows={catalog?.rows||[]} busy={catalogBusy} error={catalog?.error||''}
                    needsSignIn={needsSignIn} onAddAccount={deployed?null:openAddAccount}
                    picked={model||readInventory?.default_model||''}
                    onPick={name=>{setMenu('');onModelChange?.({model:name,responder:responderPreferred,inventory:readInventory})}}
                    onManage={()=>{setMenu('');openModels()}} onRefresh={()=>void readCatalog()}/>
                </div>
              </div>
            </div>
          </footer>
        </div>
        {/* The engine's own rail belongs to this conversation, so it sits inside the thread column:
            no second perimeter, no separate screen. It opens only for a run that reported Codex. */}
        {codexActive&&<CodexRail open={railOpen} section={railSection} onSection={setRailSection}
          apiClient={apiClient} workspaceGeneration={workspaceGeneration} demo={demo}
          accountId={railAccount} model={codexModel||model} cwd={saved?.selected_folder||''}
          threadId={codexThreadId} onAttach={attachFile}
          busy={busy} onInterrupt={()=>void stopTurn()}
          onModel={pick=>{if(pick.model)setCodexModel(pick.model);if(pick.account){if(state.thread?.id&&railAccount!==pick.account)startChat('');setAccountId(pick.account)}}}
          onAccounts={action=>{if(['sign-in','add','remove','sign-out'].includes(action))void readPlan(true)}}
          onAddAccount={openAddAccount}
          onOpenThread={thread=>{if(thread?.thread_id)setNotice(`Codex thread ${thread.thread_id}. AIDA keeps its own transcript as the record.`)}}/>}
        {panel&&<aside className="harness-panel" aria-label="Working surface">
          <div className="panel-head">
            <div className="panel-tabs">
              {PANELS.map(item=>{const Icon=item.icon;
                return <button type="button" key={item.id} className={`panel-tab ${panel===item.id?'is-on':''}`} aria-pressed={panel===item.id}
                  onClick={()=>setPanel(item.id)}><Icon size={13}/><span>{item.label}</span></button>})}
            </div>
            <button type="button" className="head-icon" aria-label={panelWide?'Show the chat too':'Give the panel the whole width'}
              onClick={()=>setPanelWide(value=>!value)}>{panelWide?<Minimize2 size={14}/>:<Maximize2 size={14}/>}</button>
            <button type="button" className="head-icon" aria-label="Close the panel" onClick={()=>setPanel('')}><X size={14}/></button>
          </div>
          <div className="panel-body">
            {panel==='changes'&&<div className="panel-list">{diffs.length?diffs.map((row,index)=><article key={`${row.turnId}-${index}`}>
              <header><GitCompare size={13}/><strong>{row.title}</strong><small>{row.summary||row.status}</small></header>
              <StepDiff diff={row.diff}/></article>):<p className="panel-empty">Nothing has been written in this window yet. Applied file text is shown while a run is on screen and is never saved into memory.</p>}</div>}
            {panel==='console'&&<div className="panel-list">{commands.length?commands.map((row,index)=><article key={`${row.turnId}-${index}`}>
              <header><Terminal size={13}/><strong>{row.title}</strong><small>{row.summary||row.status}</small></header>
              <StepOutput output={row.output}/></article>):<p className="panel-empty">No approved command has run in this window yet.</p>}</div>}
            {panel==='browser'&&<div className="panel-browser">{workbench?.available
              ?<WorkbenchBrowser workbench={workbench} permissions={saved} obscured={browserObscured} onPermissions={showPermissions}/>
              :<div className="panel-empty"><Globe size={22}/>
                <p>The in-app browser belongs to the AIDA Mac app, so this window can open a page but nothing can share one yet.</p>
                <button type="button" onClick={showPermissions}>Open permissions</button></div>}</div>}
          </div>
        </aside>}
      </div>
      {sheetOpen&&<div className="harness-scrim" role="presentation" onClick={closeSheet}>
        <div className={`harness-sheet is-${sheet}`} role="dialog" aria-modal="true" aria-label={SHEET_TITLE[sheet]} onClick={event=>event.stopPropagation()}>
          <header className="sheet-head">
            <div><strong>{SHEET_TITLE[sheet]}</strong><small>{SHEET_NOTE[sheet]}</small></div>
            <button type="button" className="head-icon" aria-label="Close" onClick={closeSheet}><X size={15}/></button>
          </header>
          <div className="sheet-body">
            {sheet==='models'&&<ModelManager deployed={deployed} modelPower={modelPower} workspaceGeneration={workspaceGeneration} active
              apiClient={apiClient} selected={model} onSelect={name=>onModelChange?.({model:name,responder:responderPreferred,inventory:readInventory})}
              onInventory={value=>{setInventoryLocal(value);onModelChange?.({model,responder:responderPreferred,inventory:value})}}
              onLoading={()=>{}} onActivity={()=>{}} demo={demo}/>}
            {sheet==='usage'&&<UsageSheet deployed={deployed} plan={plan} usage={accounts.usage} error={accounts.error} busy={planBusy}
              onAddAccount={deployed?null:openAddAccount} onRefresh={()=>void readPlan(true)}/>}
            {sheet==='account'&&<AccountSheet plan={plan} onAdd={deployed?null:()=>setSheet('add')} onManage={()=>setSheet('models')}/>}
            {sheet==='add'&&<AddAccountSheet deployed={deployed} power={modelPower} codex={codex} demo={demo}
              onOpenModels={()=>setSheet('models')} onUsed={()=>void readPlan(true)}
              onPlanUsed={id=>{
                // Existing runs keep their account and approvals; another login gets a fresh chat.
                if(state.thread?.id&&railAccount!==id)startChat('');
                setAccountId(id);setCodexModel('');setCatalog(null);
              }}/>}
            {sheet==='permissions'&&(workbench?.available
              ?<AgentPermissions apiClient={apiClient} workspaceGeneration={workspaceGeneration} demo={demo} workbench={workbench} onBack={()=>setSheet('')}/>
              :<div className="panel-empty"><ShieldCheck size={22}/>
                <p>The coding folder and the shared tab or window belong to the AIDA Mac app, so this browser tab cannot change them.</p></div>)}
            {sheet==='settings'&&(settingsContent?React.cloneElement(settingsContent,{workbench})
              :<div className="panel-empty">Settings are reached from the desk in this build.</div>)}
          </div>
        </div>
      </div>}
    </section>
  </div>;
}
