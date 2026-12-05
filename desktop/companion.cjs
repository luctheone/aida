'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {publicUpdate,clampBounds,staticRequestAllowed,isCompanionSender,readPreferences}=require('./companion-policy.cjs');

/** Public cosmetic/activity projection only: this window never receives vault access. */
function createCompanion({BrowserWindow,Menu,ipcMain,session,screen,app,origin,dataDir,getMainWindow,onStatus=()=>{}}) {
  const preferenceFile=path.join(dataDir,'companion-preferences.json');
  const entryUrl=origin+'/companion.html';
  let target=null, disposed=false, dragging=null, lease=null, saveTimer=null, nativeLocked=false;
  let preferences=readPreferences(null,screen.getAllDisplays());
  let reported=publicUpdate(null,{appearance:preferences.appearance});
  try {
    const stat=fs.lstatSync(preferenceFile);
    if(!stat.isSymbolicLink() && stat.isFile() && stat.uid===process.getuid() && stat.size<=16384) {
      preferences=readPreferences(JSON.parse(fs.readFileSync(preferenceFile,'utf8')),screen.getAllDisplays());
      reported=publicUpdate(null,{appearance:preferences.appearance});
    }
  } catch {}

  function state() {
    return {mode:reported.mode, appearance:JSON.parse(JSON.stringify(reported.appearance)),
      paused:preferences.paused, visible:!!target&&!target.isDestroyed()&&target.isVisible()};
  }
  function status() {return {supported:true,enabled:preferences.enabled,paused:preferences.paused,
    visible:state().visible,appearance:JSON.parse(JSON.stringify(reported.appearance))};}
  function publish() {
    if(target&&!target.isDestroyed()&&!target.webContents.isDestroyed())target.webContents.send('aida:companion-public-state',state());
    onStatus(status());
  }
  function save() {
    if(disposed)return;
    let temporary;
    try {
      if(fs.existsSync(preferenceFile)&&fs.lstatSync(preferenceFile).isSymbolicLink())return;
      temporary=preferenceFile+'.'+crypto.randomUUID()+'.tmp';
      fs.writeFileSync(temporary,JSON.stringify({...preferences,appearance:reported.appearance})+'\n',{mode:0o600,flag:'wx'});
      fs.renameSync(temporary,preferenceFile);
      temporary=null;
    } catch {} finally {if(temporary)try{fs.unlinkSync(temporary);}catch{}}
  }
  function saveSoon() {clearTimeout(saveTimer);saveTimer=setTimeout(save,200);saveTimer.unref?.();}
  function validate(event) {if(!isCompanionSender(event,target,entryUrl))throw new Error('Untrusted companion request.');}
  function showMain() {
    const main=getMainWindow();
    if(!main||main.isDestroyed())return {opened:false};
    if(main.isMinimized())main.restore();
    main.show();main.focus();reconcile();return {opened:true};
  }
  function menu() {
    if(!target||target.isDestroyed())return;
    Menu.buildFromTemplate([
      {label:'Open AIDA',click:showMain},
      {type:'separator'},
      {label:'Pause ambient motion',type:'checkbox',checked:preferences.paused,
        click:item=>{preferences.paused=item.checked;saveSoon();publish();}},
      {label:'Reset position',click:()=>{preferences.bounds=clampBounds(null,screen.getAllDisplays());target?.setBounds(preferences.bounds);saveSoon();}},
      {type:'separator'},
      {label:'Hide desktop orb',click:()=>setEnabled(false)},
      {label:'Quit AIDA',click:()=>app.quit()}
    ]).popup({window:target});
  }
  const handlers={
    'aida:companion-state':event=>{validate(event);return state();},
    'aida:companion-open':event=>{validate(event);return showMain();},
    'aida:companion-menu':event=>{validate(event);menu();return {shown:true};},
    'aida:companion-drag-start':event=>{
      validate(event);dragging={cursor:screen.getCursorScreenPoint(),bounds:target.getBounds()};return {started:true};
    },
    'aida:companion-drag-end':event=>{validate(event);dragging=null;saveSoon();return {ended:true};}
  };
  for(const [channel,handler] of Object.entries(handlers))ipcMain.handle(channel,handler);
  function onDrag(event) {
    if(!isCompanionSender(event,target,entryUrl))return;
    if(!dragging)return;
    const cursor=screen.getCursorScreenPoint();
    preferences.bounds=clampBounds({x:dragging.bounds.x+cursor.x-dragging.cursor.x,
      y:dragging.bounds.y+cursor.y-dragging.cursor.y},screen.getAllDisplays());
    target.setBounds(preferences.bounds);
  }
  ipcMain.on('aida:companion-drag',onDrag);

  function create() {
    if(disposed||target)return;
    preferences.bounds=clampBounds(preferences.bounds,screen.getAllDisplays());
    const isolated=session.fromPartition('aida-companion');
    isolated.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
    isolated.setPermissionCheckHandler(()=>false);
    isolated.webRequest.onBeforeRequest({urls:['*://*/*','file://*/*']},(details,callback)=>
      callback({cancel:details.method!=='GET'||!staticRequestAllowed(details.url,origin)}));
    isolated.on('will-download',event=>event.preventDefault());
    target=new BrowserWindow({
      ...preferences.bounds,title:'AIDA desktop companion',show:false,frame:false,
      transparent:true,backgroundColor:'#00000000',hasShadow:false,alwaysOnTop:true,
      skipTaskbar:true,focusable:false,resizable:false,minimizable:false,maximizable:false,
      fullscreenable:false,autoHideMenuBar:true,
      webPreferences:{session:isolated,preload:path.join(__dirname,'companion-preload.cjs'),
        contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true,
        allowRunningInsecureContent:false,webviewTag:false,navigateOnDragDrop:false,
        spellcheck:false,devTools:false,backgroundThrottling:true}
    });
    target.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    target.webContents.on('will-navigate',(event,url)=>{if(url!==entryUrl)event.preventDefault();});
    target.webContents.on('will-attach-webview',event=>event.preventDefault());
    target.webContents.on('page-title-updated',event=>event.preventDefault());
    target.webContents.on('did-finish-load',()=>{publish();reconcile();});
    // did-finish-load can precede isLoading() becoming false. Reconcile again
    // after the load has stopped so the first minimize can reveal the orb.
    target.webContents.on('did-stop-loading',()=>{publish();reconcile();});
    target.on('closed',()=>{target=null;dragging=null;publish();});
    target.on('close',event=>{if(!disposed){event.preventDefault();setEnabled(false);}});
    target.on('hide',publish);target.on('show',publish);
    target.loadURL(entryUrl).catch(()=>{if(target&&!target.isDestroyed())target.hide();});
  }
  function reconcile() {
    if(disposed)return;
    const main=getMainWindow();
    const shouldShow=preferences.enabled&&main&&!main.isDestroyed()&&(!main.isVisible()||main.isMinimized());
    if(shouldShow) {
      if(!target)create();
      if(target&&!target.isDestroyed()&&!target.webContents.isLoading())target.showInactive();
    } else if(target&&!target.isDestroyed())target.hide();
    publish();
  }
  function setEnabled(value) {
    if(typeof value!=='boolean')throw new TypeError('Companion enabled must be a boolean.');
    preferences.enabled=value;saveSoon();reconcile();return status();
  }
  function update(value) {
    const next=publicUpdate(value,reported);
    if(nativeLocked)next.mode='locked';
    const changed=JSON.stringify(next)!==JSON.stringify(reported);
    const appearanceChanged=JSON.stringify(next.appearance)!==JSON.stringify(reported.appearance);
    reported=next;clearTimeout(lease);
    if(['working','speaking','listening','error'].includes(reported.mode)) {
      lease=setTimeout(()=>{reported={...reported,mode:'idle'};publish();},120000);lease.unref?.();
    }
    if(appearanceChanged)saveSoon();
    if(changed)publish();
    return status();
  }
  function lock() {nativeLocked=true;update({mode:'locked'});}
  function unlock() {nativeLocked=false;update({mode:'idle'});}
  function displayChanged() {
    preferences.bounds=clampBounds(preferences.bounds,screen.getAllDisplays());
    target?.setBounds(preferences.bounds);saveSoon();
  }
  for(const event of ['display-added','display-removed','display-metrics-changed'])screen.on(event,displayChanged);
  function dispose() {
    if(disposed)return;
    clearTimeout(lease);clearTimeout(saveTimer);save();disposed=true;
    for(const channel of Object.keys(handlers))ipcMain.removeHandler(channel);
    ipcMain.removeListener('aida:companion-drag',onDrag);
    for(const event of ['display-added','display-removed','display-metrics-changed'])screen.removeListener(event,displayChanged);
    if(target&&!target.isDestroyed())target.destroy();target=null;
  }
  return {status,state,setEnabled,update,lock,unlock,reconcile,showMain,dispose};
}

module.exports={createCompanion};
