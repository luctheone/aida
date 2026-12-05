'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {publicUpdate,sanitizeAppearance,clampBounds,staticRequestAllowed,isCompanionSender}=require('../companion-policy.cjs');
const {createCompanion}=require('../companion.cjs');
const ORIGIN='http://127.0.0.1:8787';

test('companion can load bundled static files but never the backend or external resources',()=>{
  for(const url of [ORIGIN+'/companion.html',ORIGIN+'/assets/orb-hash.js',ORIGIN+'/fonts/InstrumentSans.ttf',ORIGIN+'/orb-accessories/fedora.svg'])assert.equal(staticRequestAllowed(url,ORIGIN),true,url);
  for(const url of [ORIGIN+'/api/status',ORIGIN+'/api/state',ORIGIN+'/%61pi/state',ORIGIN+'/assets/../../api/state',
    ORIGIN+'/assets/%252e%252e/api/state',ORIGIN+'/assets/data.js?private=1',ORIGIN+'/index.html',
    'http://127.0.0.1:8788/assets/main.js','https://example.com/assets/main.js','file:///etc/passwd',
    'http://user:pass@127.0.0.1:8787/assets/main.js'])assert.equal(staticRequestAllowed(url,ORIGIN),false,url);
});

test('companion state drops private text and admits only bounded known cosmetics',()=>{
  const state=publicUpdate({mode:'working',message:'secret situation',nodes:[{body:'private'}],appearance:{
    context:'private',items:[{id:'fedora',x:100,y:-100,scale:8,rotation:900,title:'private'},
      {id:'fedora',x:.5},{id:'unknown-contact-name'},{id:'crown',x:NaN,y:Infinity}]
  }});
  assert.deepEqual(state,{mode:'working',appearance:{version:1,items:[
    {id:'fedora',x:1.2,y:-1.2,scale:1.7,rotation:180},
    {id:'crown',x:0,y:0,scale:1,rotation:0}]
  }});
  assert.equal(JSON.stringify(state).includes('private'),false);
  assert.equal(publicUpdate({mode:'arbitrary private words'},state).mode,'working');
  assert.deepEqual(sanitizeAppearance(null),{version:1,items:[]});
  assert.equal(sanitizeAppearance({items:Array.from({length:50},(_,i)=>({id:['fedora','crown','bow','halo','cat-ears','nightcap','monocle'][i%7]}))}).items.length,6);
});

test('saved companion position stays on a real display including negative-coordinate screens',()=>{
  const displays=[{workArea:{x:0,y:24,width:1440,height:876}},{workArea:{x:-1920,y:0,width:1920,height:1080}}];
  assert.deepEqual(clampBounds({x:-1800,y:20},displays),{x:-1800,y:20,width:248,height:278});
  assert.deepEqual(clampBounds({x:99999,y:99999},displays),{x:1192,y:622,width:248,height:278});
  assert.deepEqual(clampBounds({x:-99999,y:-99999},displays),{x:-1920,y:0,width:248,height:278});
  assert.deepEqual(clampBounds(null,[{workArea:{x:0,y:0,width:120,height:100}}]),{x:0,y:0,width:120,height:100});
});

test('only the top frame of the isolated companion window may use its IPC',()=>{
  const target={webContents:{},isDestroyed:()=>false};
  const valid={sender:target.webContents,senderFrame:{url:ORIGIN+'/companion.html',parent:null}};
  assert.equal(isCompanionSender(valid,target,ORIGIN+'/companion.html'),true);
  assert.equal(isCompanionSender({...valid,sender:{}},target,ORIGIN+'/companion.html'),false);
  assert.equal(isCompanionSender({...valid,senderFrame:{...valid.senderFrame,parent:{}}},target,ORIGIN+'/companion.html'),false);
  assert.equal(isCompanionSender({...valid,senderFrame:{url:ORIGIN+'/',parent:null}},target,ORIGIN+'/companion.html'),false);
});

function fixture(options={}){
  const directory=options.directory||fs.mkdtempSync(path.join(os.tmpdir(),'aida-companion-check-'));
  const initiallyLoading=options.initiallyLoading===true;
  const windows=[],handlers=new Map(),requests=[];
  class FakeWindow extends EventEmitter{
    constructor(options){super();this.options=options;this.visible=false;this.destroyed=false;this.bounds={x:options.x,y:options.y,width:options.width,height:options.height};
      this.loading=initiallyLoading;
      this.webContents=new EventEmitter();this.webContents.isDestroyed=()=>false;this.webContents.isLoading=()=>this.loading;
      this.webContents.send=(channel,value)=>requests.push({channel,value});
      this.webContents.setWindowOpenHandler=handler=>{this.popupPolicy=handler;};windows.push(this);}
    isDestroyed(){return this.destroyed;}
    isVisible(){return this.visible;}
    loadURL(url){this.url=url;return Promise.resolve();}
    showInactive(){if(!this.visible){this.visible=true;this.emit('show');}}
    hide(){if(this.visible){this.visible=false;this.emit('hide');}}
    getBounds(){return this.bounds;}
    setBounds(bounds){this.bounds=bounds;}
    destroy(){this.destroyed=true;this.visible=false;this.emit('closed');}
  }
  const main={visible:true,minimized:false,isDestroyed:()=>false,isVisible(){return this.visible;},isMinimized(){return this.minimized;},
    restore(){this.minimized=false;},show(){this.visible=true;},focus(){this.focused=true;}};
  const ipc=new EventEmitter();ipc.handle=(channel,handler)=>handlers.set(channel,handler);ipc.removeHandler=channel=>handlers.delete(channel);
  const isolated=new EventEmitter();isolated.webRequest={onBeforeRequest(_filter,handler){isolated.request=handler;}};
  isolated.setPermissionRequestHandler=handler=>{isolated.permission=handler;};isolated.setPermissionCheckHandler=handler=>{isolated.check=handler;};
  const display=new EventEmitter();display.getAllDisplays=()=>[{workArea:{x:0,y:24,width:1440,height:876}}];display.getCursorScreenPoint=()=>({x:500,y:400});
  const controller=createCompanion({BrowserWindow:FakeWindow,Menu:{buildFromTemplate:()=>({popup(){}})},ipcMain:ipc,
    session:{fromPartition:name=>{isolated.partition=name;return isolated;}},screen:display,app:{quit(){}},origin:ORIGIN,dataDir:directory,getMainWindow:()=>main});
  return {controller,main,windows,handlers,requests,isolated,ipc,directory,
    close(){controller.dispose();fs.rmSync(directory,{recursive:true,force:true});}};
}

test('the first minimize reveals the companion when loading stops after did-finish-load',()=>{
  const f=fixture({initiallyLoading:true});try{
    f.controller.setEnabled(true);f.main.minimized=true;f.controller.reconcile();
    const target=f.windows[0];assert.equal(target.visible,false);
    target.webContents.emit('did-finish-load');assert.equal(target.visible,false);
    target.loading=false;target.webContents.emit('did-stop-loading');assert.equal(target.visible,true);
    f.main.minimized=false;f.controller.reconcile();assert.equal(target.visible,false);
    target.webContents.emit('did-stop-loading');assert.equal(target.visible,false);
  }finally{f.close();}
});

test('companion is opt-in and is shown only while the main window is hidden or minimized',()=>{
  const f=fixture();try{
    assert.equal(f.controller.status().enabled,false);assert.equal(f.windows.length,0);
    f.controller.setEnabled(true);assert.equal(f.windows.length,0);
    f.main.visible=false;f.controller.reconcile();assert.equal(f.windows.length,1);assert.equal(f.windows[0].visible,true);
    assert.equal(f.windows[0].options.webPreferences.nodeIntegration,false);
    assert.equal(f.windows[0].options.webPreferences.contextIsolation,true);
    assert.equal(f.windows[0].options.webPreferences.sandbox,true);
    assert.equal(f.isolated.partition,'aida-companion');assert.equal(f.isolated.check(),false);
    f.controller.update({mode:'speaking',message:'never shared'});
    assert.equal(f.controller.state().mode,'speaking');
    assert.equal(JSON.stringify(f.requests).includes('never shared'),false);
    f.controller.showMain();assert.equal(f.main.focused,true);assert.equal(f.windows[0].visible,false);
    f.main.minimized=true;f.controller.reconcile();assert.equal(f.windows[0].visible,true);
    f.controller.lock();assert.equal(f.controller.state().mode,'locked');
    f.controller.update({mode:'working'});assert.equal(f.controller.state().mode,'locked');
    f.controller.unlock();assert.equal(f.controller.state().mode,'idle');
    f.controller.setEnabled(false);assert.equal(f.windows[0].visible,false);
    assert.throws(()=>f.controller.setEnabled('yes'),/boolean/);
  }finally{f.close();}
});

test('companion IPC rejects foreign senders and local API requests, with clean teardown',()=>{
  const f=fixture();try{
    f.main.visible=false;f.controller.setEnabled(true);
    const target=f.windows[0],event={sender:target.webContents,senderFrame:{url:ORIGIN+'/companion.html',parent:null}};
    assert.deepEqual(f.handlers.get('aida:companion-state')(event),f.controller.state());
    assert.throws(()=>f.handlers.get('aida:companion-state')({...event,sender:{}}),/Untrusted/);
    assert.doesNotThrow(()=>f.ipc.emit('aida:companion-drag',{sender:{},senderFrame:{url:'https://evil.example'}}));
    let result;
    f.isolated.request({url:ORIGIN+'/api/state',method:'GET'},value=>{result=value;});assert.deepEqual(result,{cancel:true});
    f.isolated.request({url:ORIGIN+'/assets/main.js',method:'POST'},value=>{result=value;});assert.deepEqual(result,{cancel:true});
    f.isolated.request({url:ORIGIN+'/assets/main.js',method:'GET'},value=>{result=value;});assert.deepEqual(result,{cancel:false});
    f.controller.dispose();assert.equal(f.handlers.size,0);assert.equal(target.destroyed,true);
    const saved=JSON.parse(fs.readFileSync(path.join(f.directory,'companion-preferences.json'),'utf8'));
    assert.equal(saved.enabled,true);assert.equal(Object.hasOwn(saved,'mode'),false);
    assert.equal(fs.statSync(path.join(f.directory,'companion-preferences.json')).mode&0o777,0o600);
  }finally{f.close();}
});

test('cosmetics survive controller restart and are available before any renderer update',()=>{
  const first=fixture();let second;
  try{
    const appearance={version:1,items:[{id:'fedora',x:-.22,y:-.43,scale:1.1,rotation:-16}]};
    first.controller.update({mode:'working',appearance});first.controller.setEnabled(true);
    first.controller.dispose();
    second=fixture({directory:first.directory});
    assert.deepEqual(second.controller.status().appearance,appearance);
    assert.equal(second.controller.status().enabled,true);
    assert.equal(second.controller.state().mode,'idle');
    assert.equal(second.windows.length,0);
  }finally{second?.close();first.close();}
});
