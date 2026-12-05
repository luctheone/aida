import React,{useCallback,useEffect,useRef,useState} from 'react';
import {Check,ChevronRight,Copy,Cpu,KeyRound,Radar,Users} from 'lucide-react';
import {isPickable,presetGroup,stateWord} from './responderRoster.mjs';
import {beginPlanSignIn,cancelPlanSignIn,connectService,deviceCodeText,selectLocalModels} from './accountConnect.mjs';

const KINDS=[
  {id:'plan',label:'A ChatGPT plan',note:'Sign in with the account you already pay for.',icon:Users},
  {id:'gemini',label:'A Gemini plan',note:'Use your Google plan through Antigravity.',icon:Users},
  {id:'metered',label:'An API key',note:'Usage is billed by your provider.',icon:KeyRound},
  {id:'bridge',label:'A service on this Mac',note:'Connect to something already running here.',icon:Radar},
  {id:'local',label:'A model on this Mac',note:'Runs locally. Nothing to sign in to.',icon:Cpu},
];

/** One account entry point. Directories and provider identifiers stay out of the form. */
export default function AddAccountSheet({power,codex,demo=false,deployed=false,onOpenModels,onUsed,onPlanUsed}){
  const [kind,setKind]=useState('');
  const [rows,setRows]=useState([]);
  const [preset,setPreset]=useState(null);
  const [secret,setSecret]=useState('');
  const [addressValue,setAddressValue]=useState('');
  const [busy,setBusy]=useState('');
  const [notice,setNotice]=useState('');
  const [pendingPlan,setPendingPlan]=useState(null);
  const [googlePending,setGooglePending]=useState(false);
  const inFlight=useRef(false);
  const pendingRef=useRef(null);
  const callbacks=useRef({power,onUsed,onPlanUsed});
  callbacks.current={power,onUsed,onPlanUsed};
  const responders=power.state?.responder?.responders||[];
  // Keep saved providers reachable too: a key rejected during setup needs a retry in this same form.
  const choices=(power.endpoints?.presets||[]).filter(item=>presetGroup(item)===kind);

  const readRows=useCallback(async()=>{
    if(demo)return [];
    const answer=await codex.accounts();
    const accounts=await Promise.all((answer?.accounts||[]).map(async(row,index)=>{
      let email='';
      if(row.signed_in){
        try{
          const status=await codex.accountAction('status',{account_id:row.account_id});
          email=status?.account?.account?.email||status?.account?.email||'';
        }catch{/* A missing identity must not turn a known login into a failed one. */}
      }
      return {...row,displayName:email||row.label||`ChatGPT account ${index+1}`};
    }));
    setRows(accounts);return accounts;
  },[codex,demo]);

  const pick = (next) => {
    setKind(next); setNotice(''); setPreset(null); setSecret(''); setAddressValue(''); setPendingPlan(null); pendingRef.current=null; setGooglePending(false);
  };
  useEffect(()=>{if(!demo)void readRows().catch(()=>setNotice('The saved accounts could not be read.'));},[demo,readRows]);
  useEffect(()=>{if(!demo&&!power.endpoints)void power.loadEndpoints();},[demo,power.endpoints,power.loadEndpoints]);

  useEffect(()=>()=>{
    const attempt=pendingRef.current;pendingRef.current=null;
    if(attempt)void cancelPlanSignIn(codex,attempt).catch(()=>{});
  },[codex]);

  const choosePlan=async id=>{
    const {power,onPlanUsed,onUsed}=callbacks.current;
    if(!await power.setSetting({provider:'codex',model:''}))throw new Error('The account could not be selected. Please try again.');
    onPlanUsed?.(id);
    await power.probeResponders();
    onUsed?.();
    setNotice('ChatGPT is signed in and selected.');
  };

  // Only a matching completion notification and a usable saved login can select an account.
  // A stale code, failed approval, or another account becoming signed in cannot complete this flow.
  useEffect(()=>{
    if(!pendingPlan||demo)return undefined;
    let open=true,reading=false;
    const current=()=>open&&pendingRef.current===pendingPlan;
    const check=async()=>{
      if(reading||document.hidden)return;
      reading=true;
      try{
        const status=pendingPlan.loginId?await codex.accountAction('login-status',{
          account_id:pendingPlan.accountId,login_id:pendingPlan.loginId}):{state:'completed'};
        if(!current())return;
        if(['failed','cancelled','unknown','timed_out'].includes(status?.state)){
          if(status.state==='timed_out')void cancelPlanSignIn(codex,pendingPlan).catch(()=>{});
          pendingRef.current=null;setPendingPlan(null);
          setNotice(status.notice||'Sign-in did not complete. Please try again.');
          void readRows().catch(()=>{});return;
        }
        if(status?.state!=='completed')return;
        const accounts=await readRows();
        if(current()&&accounts.some(row=>row.account_id===pendingPlan.accountId&&row.signed_in)){
          pendingRef.current=null;setPendingPlan(null);await choosePlan(pendingPlan.accountId);
        }
      }catch(error){if(current())setNotice(error.message||'The sign-in could not be checked.');}
      finally{reading=false;}
    };
    const timer=setInterval(()=>void check(),2000);
    window.addEventListener('focus',check);
    return()=>{open=false;clearInterval(timer);window.removeEventListener('focus',check);};
  },[pendingPlan,demo,readRows,codex]);

  const openLogin=async url=>{
    if(window.aidaDesktop?.openCodexLogin){
      const result=await window.aidaDesktop.openCodexLogin(url);
      if(result?.opened!==true)throw new Error('The browser could not be opened.');
      return true;
    }
    return Boolean(window.open(url,'_blank','noopener,noreferrer'));
  };

  const signInPlan=async(accountId='',method='browser')=>{
    if(demo||inFlight.current||pendingRef.current)return;
    inFlight.current=true;setBusy('plan:'+(accountId||'new'));setNotice('');
    try{
      const login=await beginPlanSignIn(codex,accountId,method);
      pendingRef.current=login;setPendingPlan(login);
      if(method==='browser'){
        try{await openLogin(login.url);}catch{/* Continue in browser offers the same page again. */}
        setNotice('Finish signing in in your browser. This page will update when you return.');
      }else setNotice('Waiting for approval. Enter this code on the account owner’s device.');
    }catch(error){setNotice(error.message||'The sign-in could not be started.');}
    finally{setBusy('');inFlight.current=false;void readRows().catch(()=>{});}
  };

  const cancelLogin=async()=>{
    const attempt=pendingRef.current;
    if(!attempt||inFlight.current)return;
    inFlight.current=true;setBusy('cancel');
    try{
      const result=await cancelPlanSignIn(codex,attempt);
      if(pendingRef.current===attempt){
        pendingRef.current=null;setPendingPlan(null);setNotice(result?.notice||'Sign-in cancelled.');
      }
    }catch(error){setNotice(error.message||'Sign-in could not be cancelled. Please try again.');}
    finally{setBusy('');inFlight.current=false;}
  };

  const copyCode=async()=>{
    const attempt=pendingRef.current;
    if(!attempt||attempt.method!=='device')return;
    try{
      if(window.aidaDesktop?.copyCodexCode){
        const result=await window.aidaDesktop.copyCodexCode({url:attempt.url,code:attempt.code});
        if(result?.copied!==true)throw new Error('Copy was not confirmed.');
      }else await navigator.clipboard.writeText(deviceCodeText(attempt));
      if(pendingRef.current===attempt)setNotice('Code and link copied. Approval is still pending.');
    }catch{if(pendingRef.current===attempt)setNotice('Could not copy. You can select and copy the code below.');}
  };

  const signInGoogle=async()=>{
    if(demo||inFlight.current)return;
    inFlight.current=true;setBusy('google');setNotice('');
    try{
      if(!window.aidaDesktop?.openGoogleLogin)throw new Error('Google sign-in is available in the AIDA desktop app.');
      const result=await window.aidaDesktop.openGoogleLogin();
      if(result?.opened!==true)throw new Error('Google sign-in could not open.');
      setGooglePending(true);
      setNotice('Finish Google sign-in in the window that opened, then check here.');
    }catch(error){setNotice(error.message||'Google sign-in could not start.');}
    finally{inFlight.current=false;setBusy('');}
  };

  const checkGoogle=async()=>{
    if(demo||inFlight.current)return;
    inFlight.current=true;setBusy('google-check');setNotice('Checking your Google sign-in…');
    try{
      const report=await power.probeResponders();
      const row=report?.responders?.find(item=>item.id==='gemini');
      if(!row?.ready)throw new Error(row?.notice||'Google sign-in is not ready yet. Finish it in the window that opened, then try again.');
      if(!await power.setSetting({provider:'gemini',model:''}))throw new Error('Gemini could not be selected.');
      setGooglePending(false);onUsed?.();setNotice('Gemini is signed in and selected.');
    }catch(error){setNotice(error.message||'Google sign-in could not be checked.');}
    finally{inFlight.current=false;setBusy('');}
  };

  const addEndpoint=async()=>{
    if(demo||inFlight.current)return;
    inFlight.current=true;setBusy('service');setNotice('');
    try{
      const result=await connectService(power,{preset,key:secret,address:addressValue});
      setSecret('');setPreset(null);setNotice(result.notice);onUsed?.();
    }catch(error){setNotice(error.message||'The account could not be added.');}
    finally{setBusy('');inFlight.current=false;}
  };

  const use=async row=>{
    if(demo||inFlight.current)return;
    inFlight.current=true;setBusy('select');setNotice('');
    try{
      if(!await power.setSetting({provider:row.id}))throw new Error('The account could not be selected.');
      onUsed?.();setNotice(`${row.name} is selected.`);
    }catch(error){setNotice(error.message);}
    finally{setBusy('');inFlight.current=false;}
  };

  const chooseLocal=async()=>{
    if(demo||inFlight.current)return;
    inFlight.current=true;setBusy('local');setNotice('');
    try{await selectLocalModels(power);onUsed?.();onOpenModels?.();}
    catch(error){setNotice(error.message);}
    finally{setBusy('');inFlight.current=false;}
  };

  if(!kind)return <div className="add-account">
    <p className="add-account-ask">How should AIDA answer?</p>
    <div className="add-account-kinds">{KINDS.map(item=><button key={item.id} type="button" disabled={demo||Boolean(busy)} onClick={()=>pick(item.id)}>
      <item.icon size={16}/><span><strong>{item.label}</strong><small>{item.note}</small></span>
      <ChevronRight size={14} className="is-into"/></button>)}</div>
    <p className="add-account-foot">{deployed?'Chats are saved in this deployment\'s encrypted workspace.':'Your chats are saved on this Mac.'} Online services receive the messages you send them.</p>
    {demo&&<p role="status">Accounts cannot be changed in the example.</p>}
    {notice&&<p className="add-account-notice" role="status">{notice}</p>}
  </div>;

  if(kind==='local')return <div className="add-account is-step">
    <header><button type="button" className="sheet-quiet" disabled={Boolean(busy)} onClick={() => pick('')}>All ways to answer</button><strong>A model on this Mac</strong></header>
    <p>Choose one of the models installed on this Mac. Nothing to sign in to.</p>
    <button type="button" className="sheet-action" disabled={Boolean(busy)} onClick={()=>void chooseLocal()}><Cpu size={14}/><span>Choose a model</span></button>
    {notice&&<p className="add-account-notice" role="status">{notice}</p>}
  </div>;

  if(kind==='gemini')return <div className="add-account is-step">
    <header><button type="button" className="sheet-quiet" disabled={Boolean(busy)} onClick={()=>pick('')}>All ways to answer</button><strong>A Gemini plan</strong></header>
    <p>Continue with your Google account. Antigravity handles sign-in; AIDA never reads your Google password or tokens.</p>
    <button type="button" className="sheet-action google-login-start" disabled={Boolean(busy)} onClick={()=>void signInGoogle()}>
      <Users size={14}/><span>{busy==='google'?'Opening…':googlePending?'Open Google sign-in again':'Continue with Google'}</span></button>
    <button type="button" className="sheet-quiet google-login-check" disabled={Boolean(busy)} onClick={()=>void checkGoogle()}>
      <Check size={14}/><span>{busy==='google-check'?'Checking…':'Check sign-in and use Gemini'}</span></button>
    <p className="add-account-foot">Google sign-in opens in Terminal and your browser. This uses your Google plan, with no API key. Gemini currently answers text; file and desktop tools are available through Codex.</p>
    {notice&&<p className="add-account-notice" role="status">{notice}</p>}
  </div>;

  if(kind==='plan')return <div className="add-account is-step">
    <header><button type="button" className="sheet-quiet" disabled={Boolean(busy)||Boolean(pendingPlan)} onClick={() => pick('')}>All ways to answer</button><strong>A ChatGPT plan</strong></header>
    <p>Sign in here, or approve a one-time code on another device. Your other accounts and apps stay signed in.</p>
    {rows.map(row=><div className="add-account-row" key={row.account_id}>
      <span><strong>{row.displayName}</strong><small>{row.signed_in?'Signed in':'Not signed in yet'}</small></span>
      {row.signed_in?<button type="button" disabled={Boolean(busy)||Boolean(pendingPlan)} onClick={()=>void choosePlan(row.account_id).catch(error=>setNotice(error.message))}>
        <Check size={12}/>Use</button>
        :<div className="account-login-actions"><button type="button" disabled={Boolean(busy)||Boolean(pendingPlan)} onClick={()=>void signInPlan(row.account_id)}>
          {busy==='plan:'+row.account_id?'Opening…':'Sign in'}</button>
          <button type="button" disabled={Boolean(busy)||Boolean(pendingPlan)} onClick={()=>void signInPlan(row.account_id,'device')}>Use a code</button></div>}
    </div>)}
    <button type="button" className="sheet-action" disabled={Boolean(busy)||Boolean(pendingPlan)} onClick={()=>void signInPlan('')}>
      <Users size={14}/><span>{rows.length?'Add another ChatGPT account':'Sign in with ChatGPT'}</span></button>
    <button type="button" className="sheet-quiet account-device-start" disabled={Boolean(busy)||Boolean(pendingPlan)} onClick={()=>void signInPlan('','device')}>
      <KeyRound size={14}/><span>Sign in with a code</span></button>
    {pendingPlan?.method==='device'&&<section className="account-device" aria-label="Device sign-in">
      <p>Open this page on the account owner’s device and enter the code:</p>
      <span className="account-device-link">{pendingPlan.url}</span>
      <code className="account-device-code" aria-label="Sign-in code">{pendingPlan.code}</code>
      <div className="account-login-actions">
        <button type="button" className="sheet-quiet" onClick={()=>void copyCode()}><Copy size={13}/><span>Copy code and link</span></button>
        <button type="button" className="sheet-quiet" onClick={()=>void openLogin(pendingPlan.url).catch(()=>setNotice('The browser could not be opened.'))}>Open verification page</button>
      </div>
      <small>Device-code login must be enabled in ChatGPT security settings or workspace permissions.</small>
    </section>}
    {pendingPlan&&<div className="add-account-form">
      {pendingPlan.method!=='device'&&<button type="button" className="sheet-quiet"
        onClick={()=>void openLogin(pendingPlan.url).catch(()=>setNotice('The browser could not be opened.'))}>Continue in browser</button>}
      <button type="button" className="sheet-quiet" disabled={Boolean(busy)} onClick={()=>void cancelLogin()}>{busy==='cancel'?'Cancelling…':'Not now'}</button>
    </div>}
    {notice&&<p className="add-account-notice" role="status">{notice}</p>}
  </div>;

  return <div className="add-account is-step">
    <header><button type="button" className="sheet-quiet" disabled={Boolean(busy)} onClick={() => pick('')}>All ways to answer</button><strong>{kind==='bridge'?'A service on this Mac':'An API key'}</strong></header>
    {!preset&&<div className="add-account-providers">{choices.map(item=><button key={item.id} type="button" disabled={demo||Boolean(busy)}
      onClick={()=>{setPreset(item);setAddressValue(item.base_url||'');setNotice('');}}>
      <span><strong>{item.label}</strong><small>{item.detail}</small></span></button>)}
      {!choices.length&&<p className="add-account-notice">{power.error||'The provider list is loading.'}</p>}</div>}
    {preset&&<div className="add-account-form">
      <p>{preset.detail||(kind==='bridge'?'Messages go to the service at this address.':'Usage is billed by your provider.')}</p>
      {preset.warning&&<p className="responder-disclosure">{preset.warning}</p>}
      {kind==='bridge'?<input type="text" autoComplete="off" spellCheck={false} value={addressValue} aria-label="Address of the service"
        placeholder="http://127.0.0.1:8317/v1" onChange={event=>setAddressValue(event.currentTarget.value)}/>
        :<input type="password" autoComplete="off" spellCheck={false} value={secret} aria-label="API key" placeholder="Paste your key"
          onChange={event=>setSecret(event.currentTarget.value)} onKeyDown={event=>{if(event.key==='Enter')void addEndpoint();}}/>}
      <button type="button" className="sheet-action" disabled={Boolean(busy)} onClick={()=>void addEndpoint()}><KeyRound size={14}/><span>{busy?'Adding…':`Connect ${preset.label}`}</span></button>
      <p className="add-account-foot">{deployed?'Saved in this deployment only.':'Saved privately on this Mac.'}</p>
    </div>}
    {notice&&<p className="add-account-notice" role="status">{notice}</p>}
    {!!responders.filter(row=>row.group===kind).length&&<div className="add-account-row-list">{responders.filter(row=>row.group===kind).map(row=><div className="add-account-row" key={row.id}>
      <span><strong>{row.name}</strong><small>{stateWord(row)}</small></span>
      {isPickable(row)&&<button type="button" disabled={Boolean(busy)} onClick={()=>void use(row)}>Use</button>}
    </div>)}</div>}
  </div>;
}
