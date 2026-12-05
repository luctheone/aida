'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {cleanId,createNativeBridge}=require('../native-bridge.cjs');

const OPERATION={operation_id:'op-1234567890',tool:'browser_inspect',target_id:'tab-1',args:{},deadline_ms:Date.now()+30000};

function fakeServer({refuseTargets=false,take=null,runs=[],status=null}={}){
  const calls=[];
  let handed=false;
  const json=(body,options={})=>({ok:options.ok!==false,status:options.status||200,
    text:async()=>JSON.stringify(body)});
  const fetchImpl=async(url,options={})=>{
    const body=options.body?JSON.parse(options.body):null;
    calls.push({url,method:options.method||'GET',body,headers:options.headers||{}});
    if(url.endsWith('/api/agent/runs'))return json({runs,workspace_generation:'scope-one'});
    if(url.endsWith('/api/agent/targets')){
      if(refuseTargets&&body.browser)return json({error:'Only the AIDA app on this Mac can report a shared tab or window'},
        {ok:false,status:403});
      return json({shared:Object.fromEntries(['browser','computer'].filter(key=>body[key]).map(key=>[key,body[key]])),
        workspace_generation:'scope-one'});
    }
    if(url.endsWith('/api/agent/native')){
      // The real route answers 409 to any handoff that cannot name the current workspace, so a
      // missing scope here would otherwise pass a test the running app fails.
      if(body.workspace_generation!=='scope-one')return json({error:'This window belongs to another AIDA session.'},
        {ok:false,status:409});
      // The real route hands an operation out once: a second take sees it claimed.
      if(body.action==='take'){
        const operation=take&&!handed?take:null;
        if(operation)handed=true;
        return json({operation,run:status});
      }
      return json({completed:true,run:status});
    }
    return json({});
  };
  return {calls,fetchImpl};
}

function harness(options={}){
  const server=fakeServer(options);
  const performed=[];
  let timer=null;
  const bridge=createNativeBridge({fetchImpl:server.fetchImpl,origin:'http://127.0.0.1:8787',token:'desktop-token',
    surfaces:()=>options.surfaces??{},
    execute:async operation=>{performed.push(operation);
      if(options.reject)throw new Error(options.reject);
      return options.result??{ok:true,text:'done'};},
    setIntervalImpl:fn=>{timer=fn;return 11},clearIntervalImpl:()=>{timer=null}});
  return {...server,bridge,performed,tick:()=>bridge.tick(),beat:()=>timer?.()};
}

test('a tick publishes exactly what the wrapper is sharing, under the scope it just read',async()=>{
  const {bridge,calls,tick}=harness({surfaces:{browser:'tab-1',computer:'win-9'}});
  await tick();
  const published=calls.find(call=>call.url.endsWith('/api/agent/targets'));
  assert.deepEqual(published.body,{browser:'tab-1',computer:'win-9',workspace_generation:'scope-one'});
  assert.equal(published.headers['X-AIDA-Desktop'],'desktop-token');
  assert.deepEqual(bridge.state().shared,{browser:'tab-1',computer:'win-9'});
  assert.equal(bridge.state().error,'');
});

test('an unshared surface publishes nothing, so a mirror cannot outlive the share',async()=>{
  const {calls,tick}=harness({surfaces:{browser:null,computer:'win-9'}});
  await tick();
  const published=calls.find(call=>call.url.endsWith('/api/agent/targets'));
  assert.equal(published.body.browser,null);
  assert.equal(published.body.computer,'win-9');
});

test('a target id the wrapper cannot name is dropped instead of invented',()=>{
  assert.equal(cleanId('tab-1'),'tab-1');
  for(const weak of [null,undefined,'',42,'x'.repeat(129),{}])assert.equal(cleanId(weak),null);
});

test('a parked operation is taken, performed and completed with its own id',async()=>{
  const {bridge,calls,performed,tick}=harness({surfaces:{browser:'tab-1'},take:OPERATION,
    runs:[{run_id:'run-a',state:'running',waiting_native:{tool:'browser_inspect',claimed:false}}]});
  await tick();
  const completes=calls.filter(call=>call.body&&call.body.action==='complete');
  assert.equal(completes.length,1,JSON.stringify(completes.map(call=>call.body)));
  assert.deepEqual(completes[0].body,{action:'complete',run_id:'run-a',workspace_generation:'scope-one',
    operation_id:'op-1234567890',result:{ok:true,text:'done'}});
  assert.deepEqual(performed,[OPERATION]);
  assert.equal(bridge.state().completed,1);
  assert.equal(bridge.state().failed,0);
});

test('an action the desktop cannot perform answers as a failure rather than a timeout',async()=>{
  const {bridge,calls,tick}=harness({surfaces:{computer:'win-9'},take:{...OPERATION,tool:'computer_click'},
    runs:[{run_id:'run-b',state:'running',waiting_native:{tool:'computer_click',claimed:false}}],
    reject:'Accessibility access has not been granted'});
  await tick();
  const completes=calls.filter(call=>call.body&&call.body.action==='complete');
  assert.equal(completes[0].body.result.ok,false);
  assert.equal(completes[0].body.result.error,'Accessibility access has not been granted');
  assert.equal(bridge.state().failed,1);
  assert.equal(bridge.state().completed,1);
});

test('a completion the workspace refuses is reported, never counted as done',async()=>{
  const server=fakeServer({take:OPERATION,runs:[{run_id:'run-d',state:'running',
    waiting_native:{tool:'browser_inspect',claimed:false}}]});
  const posted=[];
  const fetchImpl=async(url,options={})=>{
    const body=options.body?JSON.parse(options.body):null;
    if(url.endsWith('/api/agent/native')&&body&&body.action==='complete'){
      posted.push(body);
      return {ok:false,status:409,text:async()=>JSON.stringify({error:'This window belongs to another AIDA session.'})};
    }
    return server.fetchImpl(url,options);
  };
  const bridge=createNativeBridge({fetchImpl,origin:'http://127.0.0.1:8787',token:'t',
    surfaces:()=>({browser:'tab-1'}),execute:async()=>({ok:true}),
    setIntervalImpl:()=>11,clearIntervalImpl:()=>{}});
  await bridge.tick();
  assert.equal(posted.length,1);
  assert.equal(posted[0].workspace_generation,'scope-one','the handoff carries the scope it read');
  assert.equal(bridge.state().completed,0);
  assert.equal(bridge.state().parked,1);
  assert.match(bridge.state().error,/another AIDA session/);
});

test('a claimed operation is left alone because another hand already holds it',async()=>{
  const {calls,performed,tick}=harness({surfaces:{browser:'tab-1'},take:OPERATION,
    runs:[{run_id:'run-c',state:'running',waiting_native:{tool:'browser_inspect',claimed:true}}]});
  await tick();
  assert.equal(calls.some(call=>call.body&&call.body.action==='take'),false);
  assert.deepEqual(performed,[]);
});

test('a surface read that fails is never published as nothing shared',async()=>{
  const server=fakeServer({refuseTargets:true});
  let timer=null;
  const bridge=createNativeBridge({fetchImpl:server.fetchImpl,origin:'http://127.0.0.1:8787',token:'t',
    surfaces:()=>{throw new Error('the workbench is not ready');},execute:async()=>({ok:true}),
    setIntervalImpl:fn=>{timer=fn;return 5},clearIntervalImpl:()=>{timer=null}});
  bridge.start();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(bridge.state().error,/workbench is not ready/);
  assert.equal(server.calls.some(call=>call.url.endsWith('/api/agent/targets')),false);
  assert.ok(timer,'the beat survives a refusal');
  const reads=server.calls.filter(call=>call.url.endsWith('/api/agent/runs')).length;
  await bridge.tick();
  assert.equal(server.calls.filter(call=>call.url.endsWith('/api/agent/runs')).length,reads+1);
  await bridge.stop();
  assert.equal(timer,null);
});

test('stopping clears the mirror and a retained timer cannot publish afterwards',async()=>{
  const {bridge,calls,beat}=harness({surfaces:{browser:'tab-1'}});
  bridge.start();
  await new Promise(resolve=>setImmediate(resolve));
  const before=calls.length;
  await bridge.stop();
  const cleared=calls.slice(before).find(call=>call.url.endsWith('/api/agent/targets'));
  assert.deepEqual(cleared.body,{browser:null,computer:null,workspace_generation:'scope-one'});
  const after=calls.length;
  beat();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,after);
});


test('active native runs are checked within 250ms; shares stay fresh without posting on every check',async()=>{
  let clock=1000,beat,interval;
  const server=fakeServer({runs:[{run_id:'active',state:'running'}]});
  const bridge=createNativeBridge({fetchImpl:server.fetchImpl,origin:'http://127.0.0.1:8787',token:'fixture',
    surfaces:()=>({computer:'win-9'}),execute:async()=>({ok:true}),now:()=>clock,
    setIntervalImpl:(fn,ms)=>{beat=fn;interval=ms;return 1;},clearIntervalImpl:()=>{}});
  bridge.start(); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(interval,250);
  const before=server.calls.filter(row=>row.url.endsWith('/api/agent/runs')).length;
  clock+=249; beat(); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(server.calls.filter(row=>row.url.endsWith('/api/agent/runs')).length,before);
  clock+=1; beat(); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(server.calls.filter(row=>row.url.endsWith('/api/agent/runs')).length,before+1);
  assert.equal(server.calls.filter(row=>row.url.endsWith('/api/agent/targets')).length,1);
  await bridge.stop();
});


test('stopping during a delayed listing cannot republish a surface afterwards',async()=>{
 let release;const writes=[];
 const bridge=createNativeBridge({origin:'http://127.0.0.1:8787',token:'fixture',
  fetchImpl:async(url,options={})=>{
   if(url.endsWith('/api/agent/runs'))await new Promise(resolve=>{release=resolve;});
   else writes.push(options.body);
   return {ok:true,status:200,text:async()=>JSON.stringify({runs:[],workspace_generation:'scope-one'})};
  },surfaces:()=>({computer:'window-late'}),execute:async()=>({ok:true})});
 const reading=bridge.tick();await new Promise(resolve=>setImmediate(resolve));
 await bridge.stop();release();await reading;
 assert.deepEqual(writes,[]);
});
