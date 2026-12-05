'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createComputerUse,createIdentityStore,helperPath,request}=require('../computer-use.cjs');

const WINDOWS=[{window:103,pid:1724,launch:1796107315.0515509,name:'Safari · Docs'},{window:57,pid:658,launch:1796107219.50146,name:'Qoder'}];
const SHOT={ok:true,name:'Safari · Docs',width:1152,height:720,frame:[12,40,1152,720],image_base64:'/9j/4AAQ',mime_type:'image/jpeg'};
const NODES=[
  {ref:'r.0',fp:'aa11',role:'AXButton',t:'New Note',f:[112.4,160.2,88,24],act:['AXPress']},
  {ref:'r.1.0',fp:'bb22',role:'AXTextArea',v:'Shopping list',f:[120,240,760,400]},
  {ref:'r.1.1',fp:'cc33',role:'AXSecureTextField',f:[10,10,100,20],off:true}];
const TREE={ok:true,name:'Safari · Docs',frame:[12,40,1152,720],root:'window',nodes:NODES,count:3,visits:41,truncated:false};
// Measured on this Mac: macOS returns each app's own element in place of a window, yet its menu bar
// arrives complete — and pressing a menu bar item populates the menu items with real geometry.
const MENU_NODES=[
  {ref:'m',fp:'mm00',role:'AXMenuBar',f:[0,0,1512,33],act:['AXCancel']},
  {ref:'m.2',fp:'mm02',role:'AXMenuBarItem',t:'File',f:[103,0,42,33],act:['AXPress','AXPick']},
  {ref:'m.2.0.1',fp:'mm21',role:'AXMenuItem',t:'New Folder',f:[99,63,277,24],off:true}];
const MENU_TREE={ok:true,name:'Safari · Docs',frame:[0,0,1512,33],root:'menu',nodes:MENU_NODES,count:3,visits:389,truncated:false};

function server(rows,{tree, ...flags}={}){
  const calls=[];
  const state={rows,capture:SHOT,tree:tree||TREE,press:{ok:true,pressed:{ref:'r.0',role:'AXButton',title:'New Note'}},
    write:{ok:true,role:'AXTextArea'},click:{ok:true},type:{ok:true},
    list:{accessibility:true,screen_recording:true,ax_readable:true,...flags}};
  const run=async(binary,payload)=>{
    calls.push(payload);
    if(payload.action==='list')return {targets:state.rows,...state.list};
    const reply=payload.action in state?state[payload.action]:{ok:true};
    if(!reply)throw new Error(`no canned reply for ${payload.action}`);
    return reply;
  };
  return {calls,state,run};
}
function harness(rows=WINDOWS,flags={}){
  const helper=server(rows,flags),published=[],timers=[];let clock=1_000_000;
  const computer=createComputerUse({run:helper.run,binary:'/helper/aida-computer-use',now:()=>clock,
    publish:state=>published.push(state.target?state.target.name:null),
    setTimeoutImpl:fn=>{timers.push(fn);return 11},clearTimeoutImpl:()=>{timers.length=0}});
  return {calls:helper.calls,canned:helper.state,computer,published,
    advance:ms=>{clock+=ms},expire:()=>{for(const fn of timers.splice(0))fn()}};
}
const op=(tool,id,args={},over={})=>({tool,target_id:id,args,deadline_ms:Date.now()+30000,...over});

test('the packaged helper wins and an absent helper is reported, not invented',()=>{
  const seen=new Set(['/runtime/desktop/aida-computer-use','/repo/desktop/build/desktop/aida-computer-use']);
  const exists=p=>seen.has(p);
  assert.equal(helperPath({resourceRoot:'/runtime',dirname:'/repo/desktop',exists}),'/runtime/desktop/aida-computer-use');
  assert.equal(helperPath({resourceRoot:'/missing',dirname:'/repo/desktop',exists}),'/repo/desktop/build/desktop/aida-computer-use');
  assert.equal(helperPath({resourceRoot:'/missing',dirname:'/repo/desktop',exists:()=>false}),'');
});
test('one window keeps one id across listings and a closed window is forgotten',()=>{
  const ids=createIdentityStore();
  assert.equal(ids.idFor(WINDOWS[0]),ids.idFor({...WINDOWS[0],name:'Safari · Another document'}));
  const safari=ids.idFor(WINDOWS[0]),qoder=ids.idFor(WINDOWS[1]);
  ids.keep([qoder]);
  assert.equal(ids.get(safari),null);
  assert.equal(ids.size(),1);
});
test('the picker lists shareable windows and names the missing macOS consent',async()=>{
  assert.equal((await harness().computer.command('computerTargets')).permission,'granted');
  const listed=await harness().computer.command('computerTargets');
  assert.deepEqual(listed.targets.map(row=>row.name),['Safari · Docs','Qoder']);
  assert.equal((await harness(WINDOWS,{screen_recording:false}).computer.command('computerTargets')).permission,'granted');
  assert.equal((await harness(WINDOWS,{accessibility:false}).computer.command('computerTargets')).permission,'denied');
});
test('only a window from a listing AIDA actually made can be shared',async()=>{
  const {computer,calls}=harness();
  await assert.rejects(()=>computer.command('computerSelect',{id:'window-invented'}),/current list/);
  assert.deepEqual(calls,[]);
  const listed=await computer.command('computerTargets');
  assert.equal((await computer.command('computerSelect',{id:listed.targets[0].id})).target.name,'Safari · Docs');
});
test('a click sends the exact frame the capture reported and is spent afterwards',async()=>{
  const {computer,calls}=harness();
  const listed=await computer.command('computerTargets');
  const id=listed.targets[0].id;
  await computer.command('computerSelect',{id});
  const shot=await computer.tool(op('computer_screenshot',id));
  assert.equal(shot.image_base64,SHOT.image_base64);
  assert.equal(shot.mime_type,'image/jpeg');
  assert.deepEqual([calls[0].action,calls[1].action],['list','capture']);
  await computer.tool(op('computer_click',id,{x:.25,y:.5}));
  assert.deepEqual([calls[2].frame,calls[2].x,calls[2].y],[SHOT.frame,.25,.5]);
  await assert.rejects(()=>computer.tool(op('computer_click',id,{x:.25,y:.5})),/Capture the shared window/);
});
test('bad coordinates and oversized text are refused before the helper runs',async()=>{
  const {computer,calls}=harness();
  const listed=await computer.command('computerTargets');
  const id=listed.targets[0].id;
  await computer.command('computerSelect',{id});
  await computer.tool(op('computer_screenshot',id));
  await assert.rejects(()=>computer.tool(op('computer_click',id,{x:1.4,y:0})),/between 0 and 1/);
  await assert.rejects(()=>computer.tool(op('computer_type',id,{text:'é'.repeat(3000)})),/too long/);
  await assert.rejects(()=>computer.tool(op('computer_type',id,{text:''})),/too long/);
  await assert.rejects(()=>computer.tool(op('computer_scroll',id)),/no action/);
  assert.equal(calls.filter(call=>call.action!=='capture').length,1);
});
test('the wrapper never acts on a window nobody shared',async()=>{
  const {computer,calls}=harness();
  await assert.rejects(()=>computer.tool(op('computer_screenshot','window-other')),/Share a Mac window/);
  const listed=await computer.command('computerTargets');
  await computer.command('computerSelect',{id:listed.targets[0].id});
  await assert.rejects(()=>computer.tool(op('computer_screenshot',listed.targets[1].id)),/not the window you shared/);
  assert.deepEqual(calls.map(call=>call.action),['list']);
});
test('a macOS refusal comes back in the helper’s own words',async()=>{
  const {computer,canned}=harness();
  const listed=await computer.command('computerTargets');
  await computer.command('computerSelect',{id:listed.targets[0].id});
  canned.capture={ok:false,error:'Allow AIDA in macOS Accessibility settings before controlling a window.'};
  await assert.rejects(()=>computer.tool(op('computer_screenshot',listed.targets[0].id)),/Accessibility settings/);
  assert.equal(computer.state().failures,1);
  assert.match(computer.state().error,/Accessibility/);
});
test('a shared window that closes is withdrawn and the sheet is told',async()=>{
  const {computer,canned,published}=harness();
  const listed=await computer.command('computerTargets');
  const id=listed.targets[0].id;
  await computer.command('computerSelect',{id});
  await computer.command('computerTargets');
  assert.equal(computer.state().target.id,id);
  canned.rows=[WINDOWS[1]];
  const after=await computer.command('computerTargets');
  assert.equal(after.target,null);
  assert.equal(after.error,'The shared window closed. Pick it again to continue.');
  assert.deepEqual(published,['Safari · Docs',null]);
});
test('an expired share stops the next action instead of following an old deadline',async()=>{
  const {computer,advance,expire,published}=harness();
  const listed=await computer.command('computerTargets');
  const id=listed.targets[0].id;
  await computer.command('computerSelect',{id});
  advance(11*60*1000);
  expire();
  assert.equal(computer.state().target,null);
  await assert.rejects(()=>computer.tool(op('computer_screenshot',id)),/Share a Mac window/);
  assert.equal(published.at(-1),null);
  const fresh=harness();
  const other=await fresh.computer.command('computerTargets');
  await fresh.computer.command('computerSelect',{id:other.targets[0].id});
  await assert.rejects(()=>fresh.computer.tool(op('computer_screenshot',other.targets[0].id,{},
    {deadline_ms:900_000})),/share ended/);
});
test('a helper that never answers is killed rather than hanging the run',async()=>{
  const child=new EventEmitter();
  child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin={write(){},end(){},on(){}};
  const killed=[];child.kill=name=>killed.push(name);
  let alarm=null;
  const pending=request('/helper/aida-computer-use',{action:'list'},
    {timeoutMs:5000,spawnImpl:()=>child,setTimeoutImpl:fn=>{alarm=fn;return 3}});
  alarm();
  await assert.rejects(()=>pending,/did not answer in time/);
  assert.deepEqual(killed,['SIGKILL']);
  await assert.rejects(()=>request('',{action:'list'},{timeoutMs:5000,spawnImpl:()=>child}),/not installed/);
});
test('an unreadable answer, a spawn failure and an oversized capture all read as failures',async()=>{
  const garbled=new EventEmitter();garbled.kill=()=>{};
  garbled.stdout=new EventEmitter();garbled.stderr=new EventEmitter();garbled.stdin={write(){},end(){},on(){}};
  garbled.kill=()=>{};
  const unreadable=request('/helper',{action:'list'},{timeoutMs:5000,spawnImpl:()=>garbled,setTimeoutImpl:()=>null});
  garbled.stdout.emit('data',Buffer.from('this is not json'));
  garbled.emit('close');
  await assert.rejects(()=>unreadable,/unreadable/);
  const broken=new EventEmitter();broken.kill=()=>{};
  broken.stdout=new EventEmitter();broken.stderr=new EventEmitter();broken.stdin={write(){},end(){},on(){}};
  const spawnFailed=request('/helper',{action:'list'},{timeoutMs:5000,spawnImpl:()=>broken,setTimeoutImpl:()=>null});
  broken.emit('error',Object.assign(new Error('ENOENT'),{code:'ENOENT'}));
  await assert.rejects(()=>spawnFailed,/could not run/);
  const huge=new EventEmitter();
  huge.stdout=new EventEmitter();huge.stderr=new EventEmitter();huge.stdin={write(){},end(){},on(){}};
  const killed=[];huge.kill=name=>killed.push(name);
  const oversized=request('/helper',{action:'capture'},{timeoutMs:5000,maxReply:64,spawnImpl:()=>huge,setTimeoutImpl:()=>null});
  huge.stdout.emit('data',Buffer.from('x'.repeat(200)));
  await assert.rejects(()=>oversized,/too large to read/);
  assert.deepEqual(killed,['SIGKILL']);
});
test('window inventory does not claim it has read a window',async()=>{
  assert.equal((await harness().computer.command('computerTargets')).read,'unread');
  assert.equal((await harness(WINDOWS,{accessibility:false,screen_recording:false})
    .computer.command('computerTargets')).read,'blocked');
  const {computer}=harness();const listed=await computer.command('computerTargets');
  await computer.command('computerSelect',{id:listed.targets[0].id});
  await computer.tool(op('computer_inspect',listed.targets[0].id));
  assert.equal(computer.state().read,'tree');
});
test('a withheld window still reads as menus, and a menu item presses by its own path',async()=>{
  const {computer,calls}=harness(WINDOWS,{ax_readable:false,menu_readable:true,tree:MENU_TREE});
  const listed=await computer.command('computerTargets');
  const id=listed.targets[0].id;
  await computer.command('computerSelect',{id});
  const read=await computer.tool(op('computer_inspect',id));
  assert.equal(read.source,'menus');
  assert.equal(read.text.split('\n')[0],'Menus of Safari · Docs — the window itself gave AIDA no controls:');
  assert.equal(read.text.split('\n')[2],'c1_2 MenuBarItem "File" @103,0 42x33');
  assert.equal(read.text.split('\n')[3],'c1_3 MenuItem "New Folder" @99,63 277x24 disabled');
  const done=await computer.tool(op('computer_press',id,{ref:'c1_2'}));
  const press=calls.find(call=>call.action==='press');
  assert.deepEqual([press.ref,press.fp],['m.2','mm02'],'a menu reference travels to the helper intact');
  assert.equal(done.control,'File');
});
test('a control read costs the model short ids and no tree path',async()=>{
  const {computer,calls}=harness();
  const listed=await computer.command('computerTargets');
  await computer.command('computerSelect',{id:listed.targets[0].id});
  const read=await computer.tool(op('computer_inspect',listed.targets[0].id));
  const tree=calls.find(call=>call.action==='tree');
  assert.equal(tree.nodes,140);
  assert.equal(read.controls,2);
  assert.equal(read.more,false);
  assert.equal(read.source,'controls');
  assert.equal(read.text.split('\n')[0],'Controls of Safari · Docs:');
  assert.equal(read.text.split('\n')[1],'c1_1 Button "New Note" @112,160 88x24');
  assert.ok(!read.text.includes('SecureTextField'));
  assert.equal(read.control_labels.length,2);
  assert.ok(!read.text.includes('r.1.0'),'the tree path stays behind the wrapper id');
  assert.ok(!read.text.includes('bb22'),'the fingerprint never reaches the model');
});
test('a press sends the path and fingerprint the read recorded, then spends the read',async()=>{
  const {computer,calls}=harness();
  const listed=await computer.command('computerTargets');
  const id=listed.targets[0].id;
  await computer.command('computerSelect',{id});
  await computer.tool(op('computer_inspect',id,{nodes:40}));
  const done=await computer.tool(op('computer_press',id,{ref:'c1_1'}));
  const press=calls.find(call=>call.action==='press');
  assert.deepEqual([press.ref,press.fp,press.window,press.pid],['r.0','aa11',103,1724]);
  assert.equal(done.control,'New Note');
  assert.equal(calls.find(call=>call.action==='tree').nodes,40);
  await assert.rejects(()=>computer.tool(op('computer_press',id,{ref:'c1_2'})),/Read the shared window/);
});
test('an invented control id is refused before the helper runs',async()=>{
  const {computer,calls}=harness();
  const listed=await computer.command('computerTargets');
  const id=listed.targets[0].id;
  await computer.command('computerSelect',{id});
  await assert.rejects(()=>computer.tool(op('computer_press',id,{ref:'r.0'})),/Read the shared window/);
  await computer.tool(op('computer_inspect',id));
  await assert.rejects(()=>computer.tool(op('computer_press',id,{ref:'c1_9'})),/not in the last read/);
  await assert.rejects(()=>computer.tool(op('computer_write',id,{ref:'c1_8',text:'hi'})),/not in the last read/);
  assert.deepEqual(calls.map(call=>call.action).filter(name=>name!=='list'),['tree']);
});
test('a write keeps the read alive so sending needs no third look',async()=>{
  const {computer,calls}=harness();
  const listed=await computer.command('computerTargets');
  const id=listed.targets[0].id;
  await computer.command('computerSelect',{id});
  await computer.tool(op('computer_inspect',id));
  const written=await computer.tool(op('computer_write',id,{ref:'c1_2',text:'milk'}));
  const write=calls.find(call=>call.action==='write');
  assert.deepEqual([write.ref,write.fp,write.text],['r.1.0','bb22','milk']);
  assert.equal(written.characters,4);
  await computer.tool(op('computer_press',id,{ref:'c1_1'}));
  assert.deepEqual(calls.map(call=>call.action).filter(name=>name!=='list'),['tree','write','press']);
});
test('a control id belongs to one window and one read',async()=>{
  const {computer,calls}=harness();
  const listed=await computer.command('computerTargets');
  await computer.command('computerSelect',{id:listed.targets[0].id});
  await computer.tool(op('computer_inspect',listed.targets[0].id));
  await computer.command('computerSelect',{id:listed.targets[1].id});
  await assert.rejects(()=>computer.tool(op('computer_press',listed.targets[1].id,{ref:'c1_1'})),
    /Read the shared window/);
  await computer.tool(op('computer_inspect',listed.targets[1].id));
  await computer.tool(op('computer_screenshot',listed.targets[1].id));
  await computer.tool(op('computer_click',listed.targets[1].id,{x:.5,y:.5}));
  await assert.rejects(()=>computer.tool(op('computer_press',listed.targets[1].id,{ref:'c1_1'})),
    /Read the shared window/);
  assert.equal(calls.filter(call=>call.action==='press').length,0);
});
test('window text is bounded and a helper refusal keeps its own sentence',async()=>{
  const {computer,canned}=harness();
  const listed=await computer.command('computerTargets');
  const id=listed.targets[0].id;
  await computer.command('computerSelect',{id});
  canned.tree={ok:true,name:'Safari · Docs',frame:[12,40,1152,720],truncated:true,
    nodes:Array.from({length:200},(_,i)=>({ref:`r.${i}`,fp:`f${i}`,role:'AXStaticText',t:'x'.repeat(400)}))};
  const read=await computer.tool(op('computer_inspect',id));
  assert.ok(read.controls<=140&&read.controls>0);
  assert.ok(read.text.length<=9100);
  assert.equal(read.more,true);
  canned.press={ok:false,error:'That control changed after AIDA read it, so nothing was done. Read the window again.'};
  await assert.rejects(()=>computer.tool(op('computer_press',id,{ref:'c1_1'})),/changed after AIDA read it/);
  await computer.tool(op('computer_inspect',id));
  await assert.rejects(()=>computer.tool(op('computer_write',id,{ref:'c2_1',text:'é'.repeat(3000)})),/too long/);
});


test('a second read never reassigns an old reference to a different control',async()=>{
  const {computer,canned,calls}=harness();
  const listed=await computer.command('computerTargets'); const id=listed.targets[0].id;
  await computer.command('computerSelect',{id});
  const first=await computer.tool(op('computer_inspect',id));
  const old=first.control_labels[0].ref;
  canned.tree={...TREE,nodes:[{...NODES[0],ref:'r.2',fp:'different',t:'Delete everything'}]};
  const second=await computer.tool(op('computer_inspect',id));
  assert.notEqual(second.control_labels[0].ref,old);
  await assert.rejects(()=>computer.tool(op('computer_press',id,{ref:old})),/not in the last read/);
  assert.equal(calls.filter(row=>row.action==='press').length,0);
});

test('a delayed read cannot publish controls into a different share',async()=>{
  let finish;
  const computer=createComputerUse({binary:'/fixture',run:async(_,payload)=>{
    if(payload.action==='list')return {targets:WINDOWS,accessibility:true,screen_recording:false};
    return new Promise(resolve=>{finish=resolve;});
  }});
  const listed=await computer.command('computerTargets');
  await computer.command('computerSelect',{id:listed.targets[0].id});
  const reading=computer.tool(op('computer_inspect',listed.targets[0].id));
  await new Promise(resolve=>setImmediate(resolve));
  await computer.command('computerSelect',{id:listed.targets[1].id});
  finish(TREE);
  await assert.rejects(reading,/share changed/);
  await assert.rejects(()=>computer.tool(op('computer_press',listed.targets[1].id,{ref:'c1_1'})),/Read the shared window/);
  computer.release();
});

test('overlapping actions are serialized and one snapshot cannot press twice',async()=>{
  const {computer,calls}=harness(); const listed=await computer.command('computerTargets'); const id=listed.targets[0].id;
  await computer.command('computerSelect',{id});
  const read=await computer.tool(op('computer_inspect',id));
  const ref=read.control_labels[0].ref;
  const actions=await Promise.allSettled([computer.tool(op('computer_press',id,{ref})),computer.tool(op('computer_press',id,{ref}))]);
  assert.equal(actions[0].status,'fulfilled'); assert.equal(actions[1].status,'rejected');
  assert.equal(calls.filter(row=>row.action==='press').length,1);
});
