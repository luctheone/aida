import test from 'node:test';
import assert from 'node:assert/strict';
import {beginPlanSignIn,cancelPlanSignIn,connectService,deviceCodeText,loginURL,selectLocalModels} from './accountConnect.mjs';

test('ChatGPT login returns the full trusted URL separately from its notice',async()=>{
  const calls=[];
  const url='https://auth.openai.com/oauth/authorize?state=fictional&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback';
  const result=await beginPlanSignIn({accountAction:async(action,body)=>{
    calls.push({action,body});return action==='add'?{account_id:'plan-1'}:{started:true,auth_url:url};
  }});
  assert.deepEqual(calls,[{action:'add',body:{}},{action:'sign-in',body:{account_id:'plan-1'}}]);
  assert.deepEqual(result,{accountId:'plan-1',url,loginId:'',method:'browser'});
});
test('retrying a login reuses its account and failures never count as a login',async()=>{
  const calls=[];
  await assert.rejects(beginPlanSignIn({accountAction:async(action,body)=>{
    calls.push({action,body});return {started:false,notice:'The CLI is unavailable.'};
  }},'plan-2'),/CLI is unavailable/);
  assert.deepEqual(calls,[{action:'sign-in',body:{account_id:'plan-2'}}]);
  await assert.rejects(beginPlanSignIn({accountAction:async()=>({})}),/could not be created/);
});
test('login refuses an absent URL and arbitrary external or executable URLs',async()=>{
  for(const value of ['', 'javascript:alert(1)','file:///tmp/login','http://auth.openai.com/authorize',
    'https://auth.openai.com.evil.example/','https://evil.example/','https://user@auth.openai.com/',
    'https://auth.openai.com:444/','https://auth.openai.com/#token'])assert.equal(loginURL(value),'');
  assert.equal(loginURL('https://chatgpt.com/authorize?state=fixture'),'https://chatgpt.com/authorize?state=fixture');
  await assert.rejects(beginPlanSignIn({accountAction:async()=>({started:true})},'plan-1'),/usable sign-in page/);
});

const preset={id:'fixture',label:'Fixture provider',billing:'metered'};
function power(overrides={}){
  const calls=[];
  return {calls,changeEndpoint:async(body)=>{calls.push(body);return {responders:[]};},
    setSetting:async(body)=>{calls.push(body);return true;},
    probeResponders:async()=>({responders:[{id:'endpoint:fixture',state:'ready'}]}),...overrides};
}
test('API setup selects only after definition and key are saved and checks before claiming connected',async()=>{
  const p=power();const result=await connectService(p,{preset,key:'fictional-key'});
  assert.deepEqual(p.calls,[{action:'add',id:'fixture',config:{preset:'fixture'}},
    {action:'key',id:'fixture',key:'fictional-key'},{provider:'endpoint:fixture'}]);
  assert.equal(result.ready,true);assert.match(result.notice,/connected and selected/);
  const unverified=await connectService(power({probeResponders:async()=>null}),{preset,key:'fictional-key'});
  assert.equal(unverified.ready,false);assert.match(unverified.notice,/has not been verified/);
});
test('failed saves and failed selection never report success or select a half-configured account',async()=>{
  let selected=0;
  for(const failAt of ['add','key']){
    await assert.rejects(connectService(power({
      changeEndpoint:async body=>body.action===failAt?null:{responders:[]},
      setSetting:async()=>{selected++;return true;}
    }),{preset,key:'fictional-key'}),/not saved/);
  }
  assert.equal(selected,0);
  await assert.rejects(connectService(power({setSetting:async()=>false}),{preset,key:'fictional-key'}),/could not be selected/);
});
test('invalid input makes no changes and a local service address is saved in its original definition',async()=>{
  const p=power();await assert.rejects(connectService(p,{preset,key:''}),/Paste the key/);
  assert.deepEqual(p.calls,[]);
  await connectService(p,{preset:{...preset,billing:'bridge'},address:'http://127.0.0.1:8318/v1'});
  assert.deepEqual(p.calls,[{action:'add',id:'fixture',config:{preset:'fixture',base_url:'http://127.0.0.1:8318/v1'}},
    {provider:'endpoint:fixture'}]);
});


test('choosing a local model changes the answerer without loading weights',async()=>{
  const calls=[];
  await selectLocalModels({setSetting:async patch=>{calls.push(patch);return true;},setEnabled:()=>assert.fail('must not load weights')});
  assert.deepEqual(calls,[{provider:'local',model:''}]);
  await assert.rejects(selectLocalModels({setSetting:async()=>false}),/could not be selected/);
});


test('device sign-in returns the code and verification page without opening a browser',async()=>{
  const calls=[];
  const login=await beginPlanSignIn({accountAction:async(action,body)=>{
    calls.push({action,body});
    return {started:true,login_id:'device-fixture',verification_url:'https://auth.openai.com/codex/device',user_code:'ABCD-1234'};
  }},'plan-b','device');
  assert.deepEqual(calls,[{action:'sign-in',body:{account_id:'plan-b',login_method:'device'}}]);
  assert.deepEqual(login,{accountId:'plan-b',method:'device',loginId:'device-fixture',
    url:'https://auth.openai.com/codex/device',code:'ABCD-1234'});
  assert.equal(deviceCodeText(login),'https://auth.openai.com/codex/device\nCode: ABCD-1234');
});
test('unusable device replies are cancelled and never displayed as an approval code',async()=>{
  for(const override of [{verification_url:'https://evil.example/device'},{user_code:'<script>'},{user_code:''}]){
    const calls=[];
    const codex={accountAction:async(action,body)=>{
      calls.push({action,body});
      return action==='cancel-sign-in'?{cancelled:true}:{started:true,login_id:'fixture',verification_url:'https://auth.openai.com/codex/device',user_code:'ABCD-1234',...override};
    }};
    await assert.rejects(beginPlanSignIn(codex,'plan-b','device'),/usable sign-in code/);
    assert.deepEqual(calls.at(-1),{action:'cancel-sign-in',body:{account_id:'plan-b',login_id:'fixture'}});
  }
});
test('cancellation names only its own attempt and preserves a cancellation failure',async()=>{
  let sent;
  const login={accountId:'plan-b',loginId:'fixture',method:'device',code:'ABCD-1234',url:'https://auth.openai.com/codex/device'};
  await cancelPlanSignIn({accountAction:async(action,body)=>{sent={action,body};return {cancelled:true};}},login);
  assert.deepEqual(sent,{action:'cancel-sign-in',body:{account_id:'plan-b',login_id:'fixture'}});
  await assert.rejects(cancelPlanSignIn({accountAction:async()=>({cancelled:false,state:'pending',notice:'Connection lost'})},login),/Connection lost/);
  await assert.rejects(beginPlanSignIn({accountAction:()=>assert.fail('must not call')} ,'plan-b','apiKey'),/browser or code/);
});
