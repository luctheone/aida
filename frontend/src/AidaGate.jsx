import React,{useState} from 'react';
import {ArrowRight,ArrowUpRight,LockKeyhole,ShieldCheck} from 'lucide-react';
import AidaSigil from './AidaSigil';
import './aida-gate.css';

/** Presentation only. Opening the workspace stays owned by the process and App. */
export default function AidaGate({status,run,busy=false,error,onNativeUnlock,native=false}) {
  const [pass,setPass]=useState(''),[confirm,setConfirm]=useState('');
  const [manual,setManual]=useState(!native && !status.local_open);
  const creating=!status.exists, attaching=status.exists && !creating && status.local_open;
  async function unlockNative(){
    const result=await onNativeUnlock?.();
    if(result?.passphrase_required)setManual(true);
  }
  function submit(event){
    event.preventDefault();
    run(creating?'/vault/create':'/vault/unlock',{passphrase:pass});
  }
  if(status.hosted)return <HostedGate run={run} busy={busy} error={error}/>;
  return <div className={`aida-gate ${native?'is-native':''}`}>
    {native&&<div className="aida-gate__titlebar" aria-hidden="true"/>}
    <section className="aida-gate__symbol-zone" aria-label="AIDA">
      <div className="aida-gate__brand"><AidaSigil size={25}/><span>AIDA</span></div>
      <div className="aida-gate__emblem"><AidaSigil size={130}/></div>
      <span className="aida-gate__local"><ShieldCheck size={12}/>Private · on this Mac</span>
    </section>
    <main className="aida-gate__form-zone">
      <section className="aida-gate__form" aria-label={creating?'Create private workspace':'Private workspace'}>
        <span className="aida-gate__lock">{attaching||native?<ShieldCheck size={19} strokeWidth={1.3}/>:<LockKeyhole size={19} strokeWidth={1.3}/>}</span>
        <h1>{creating?'A place to begin.':'Welcome back.'}</h1>
        <p>{creating?'Create a private workspace on this Mac.':'Your board and memory are encrypted here.'}</p>
        {attaching&&!manual?<div className="aida-gate__native">
          <button type="button" className="aida-gate__primary" onClick={()=>run('/vault/open',{})} disabled={busy}>{busy?'Opening…':'Open AIDA'}<ArrowRight size={16}/></button>
          <button type="button" className="aida-gate__quiet" onClick={()=>setManual(true)} disabled={busy}>Use a vault passphrase instead</button>
        </div>:native&&status.exists&&!manual?<div className="aida-gate__native">
          <button type="button" className="aida-gate__primary" onClick={unlockNative} disabled={busy||!onNativeUnlock}>{busy?'Opening…':'Open AIDA'}<ArrowRight size={16}/></button>
          <button type="button" className="aida-gate__quiet" onClick={()=>setManual(true)} disabled={busy}>Use a vault passphrase instead</button>
        </div>:<form onSubmit={submit}>
          <label>{creating?'Choose a vault passphrase':'Vault passphrase'}<input aria-label="Vault passphrase" type="password" value={pass} minLength={12} autoComplete={creating?'new-password':'current-password'} onChange={event=>setPass(event.target.value)} placeholder="At least 12 characters" required disabled={busy}/></label>
          {creating&&<label>Confirm passphrase<input type="password" aria-label="Confirm passphrase" value={confirm} onChange={event=>setConfirm(event.target.value)} placeholder="Confirm passphrase" autoComplete="new-password" required disabled={busy}/></label>}
          <button type="submit" className="aida-gate__primary" disabled={busy||(creating&&(pass!==confirm||pass.length<12))}>{busy?'Opening…':creating?'Create private vault':'Open my vault'}</button>
        </form>}
        {status.credential_note&&<p className="aida-gate__error" role="alert">{status.credential_note}</p>}
        {error&&<p className="aida-gate__error" role="alert">{error}</p>}
        <div className="aida-gate__divider"/>
        <button type="button" className="aida-gate__example" onClick={()=>run('/demo',{})} disabled={busy}>Explore a fictional example<ArrowUpRight size={14}/></button>
        <footer><ShieldCheck size={12}/><span>Encrypted. Stored on this Mac.</span></footer>
      </section>
    </main>
  </div>;
}

/** A hosted instance serves one synthetic workspace; there is no vault on this machine to open. */
function HostedGate({run,busy,error}) {
  const [pass,setPass]=useState('');
  function submit(event){
    event.preventDefault();
    run('/demo',{demo_passphrase:pass});
  }
  return <div className="aida-gate">
    <section className="aida-gate__symbol-zone" aria-label="AIDA">
      <div className="aida-gate__brand"><AidaSigil size={25}/><span>AIDA</span></div>
      <div className="aida-gate__emblem"><AidaSigil size={130}/></div>
      <span className="aida-gate__local"><ShieldCheck size={12}/>Hosted demonstration</span>
    </section>
    <main className="aida-gate__form-zone">
      <section className="aida-gate__form" aria-label="Demonstration workspace">
        <span className="aida-gate__lock"><LockKeyhole size={19} strokeWidth={1.3}/></span>
        <h1>See how AIDA holds work.</h1>
        <p>One synthetic board and memory, running on Cloud Run. The passphrase is on the demo card.</p>
        <form onSubmit={submit}>
          <label>Demonstration passphrase<input aria-label="Demonstration passphrase" type="password" value={pass} minLength={8} autoComplete="off" onChange={event=>setPass(event.target.value)} placeholder="From the demo card" required disabled={busy}/></label>
          <button type="submit" className="aida-gate__primary" disabled={busy||pass.length<8}>{busy?'Opening…':'Open the workspace'}</button>
        </form>
        {error&&<p className="aida-gate__error" role="alert">{error}</p>}
        <footer><ShieldCheck size={12}/><span>Synthetic records. No personal vault on this host.</span></footer>
      </section>
    </main>
  </div>;
}
