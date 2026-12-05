import React,{useEffect,useRef,useState} from 'react';
import {ArrowLeft,ArrowRight,Globe,Plus,RefreshCw,ScanEye,ShieldCheck,X} from 'lucide-react';
import {InstrumentButton} from './DashboardControls';

export default function WorkbenchBrowser({workbench,permissions,obscured=false,onPermissions}){
  const {available,browser,command}=workbench;
  const current=browser.tabs.find(tab=>tab.id===browser.activeId);
  const shared=Boolean(current&&browser.sharedTabId===current.id);
  const [address,setAddress]=useState(''),[error,setError]=useState('');
  const viewport=useRef(null);

  useEffect(()=>{setAddress(current?.url&&current.url!=='about:blank'?current.url:'')},[current?.id,current?.url]);
  useEffect(()=>{
    const surface=viewport.current;
    if(!available||!surface)return;
    let frame=0,previous='';
    function update(){
      const rect=surface.getBoundingClientRect();
      const bounds={x:Math.ceil(rect.x),y:Math.ceil(rect.y),width:Math.max(0,Math.floor(rect.width)-1),height:Math.max(0,Math.floor(rect.height)-1)};
      const target={...bounds,visible:Boolean(current&&!obscured&&!document.hidden&&bounds.width>0&&bounds.height>0)};
      const key=JSON.stringify(target);
      if(key!==previous){previous=key;void command('browserBounds',target).catch(()=>{})}
    }
    const schedule=()=>{
      cancelAnimationFrame(frame);
      frame=requestAnimationFrame(update);
    };
    const observer=new ResizeObserver(schedule);
    observer.observe(surface);
    window.addEventListener('resize',schedule);
    document.addEventListener('visibilitychange',schedule);
    schedule();
    return ()=>{
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize',schedule);
      document.removeEventListener('visibilitychange',schedule);
      void command('browserBounds',{visible:false,x:0,y:0,width:0,height:0}).catch(()=>{});
    };
  },[available,command,Boolean(current),obscured]);

  async function act(name,payload){
    setError('');
    try{await command(name,payload)}catch(error){setError(error.message||'The browser action could not finish.')}
  }
  function navigate(event){
    event.preventDefault();
    const url=address.trim();
    if(!url||!available)return;
    void act(current?'browserNavigate':'browserOpen',{url});
  }
  function share(){
    if(shared){void act('browserUnshare');return}
    if(!permissions?.tools_enabled||!permissions.browser_use){onPermissions?.();return}
    void act('browserShare',{id:current.id});
  }
  return <section className="workbench-browser" aria-label="In-app browser">
    <header className="workbench-browser-chrome">
      <div className="workbench-browser-tab-strip">
        <div role="group" aria-label="Browser tabs" className="workbench-browser-tabs">
          {browser.tabs.map(tab=><div key={tab.id} className={`workbench-browser-tab ${tab.id===current?.id?'is-active':''}`}>
            <button type="button" aria-pressed={tab.id===current?.id} title={tab.title||tab.url} onClick={()=>void act('browserSelect',{id:tab.id})}><Globe size={12}/><span>{tab.title||'New tab'}</span>{tab.id===browser.sharedTabId&&<span className="workbench-shared-dot" aria-label="Shared with AIDA"/>}</button>
            <InstrumentButton icon={X} label={`Close ${tab.title||'tab'}`} onClick={()=>void act('browserClose',{id:tab.id})}/>
          </div>)}
        </div>
        <InstrumentButton icon={Plus} label="New browser tab" disabled={!available} onClick={()=>void act('browserNew')}/>
      </div>
      <form className="workbench-browser-toolbar" onSubmit={navigate}>
        <InstrumentButton icon={ArrowLeft} label="Back" disabled={!current?.canGoBack} onClick={()=>void act('browserBack')}/>
        <InstrumentButton icon={ArrowRight} label="Forward" disabled={!current?.canGoForward} onClick={()=>void act('browserForward')}/>
        <InstrumentButton icon={RefreshCw} label="Reload" disabled={!current} onClick={()=>void act('browserReload')}/>
        <label className="workbench-address"><Globe size={13}/><input value={address} aria-label="Browser address" placeholder="Enter a web address" disabled={!available} onChange={event=>setAddress(event.target.value)}/></label>
        <InstrumentButton icon={shared?ShieldCheck:ScanEye} label={shared?'Stop sharing tab':'Share tab with AIDA'} active={shared} aria-pressed={shared} disabled={!current||!available} onClick={share}/>
      </form>
      {(error||browser.error||current?.loading||shared)&&<div className={`workbench-browser-status ${error||browser.error?'is-error':''}`} role="status">
        {error||browser.error||(current?.loading?'Loading…':'Tab shared with AIDA')}
      </div>}
    </header>
    <div ref={viewport} className="workbench-browser-viewport">
      {!current&&<div className="workbench-browser-empty"><Globe size={29}/><h2>Browser</h2><p>{available?'Enter an address to open a page. Share a tab when you want AIDA to work in it.':'Open the AIDA Mac app to use the browser.'}</p></div>}
    </div>
  </section>;
}
