import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {addablePresets,address,homeLine,homeTitle,isPickable,presetGroup,protectedCopy,rosterGroups,rowDetail,stateTone,stateWord} from './responderRoster.mjs';

const ROWS = [
  {id:'codex',name:'Codex',group:'plan',billing:'plan',state:'available',configured:true,notice:''},
  {id:'endpoint:openrouter',name:'OpenRouter',group:'metered',billing:'metered',state:'needs-key',
   configured:true,host:'openrouter.ai',data_policy:'paid',summary:'One key, many vendors.'},
  {id:'endpoint:gemini',name:'Google Gemini',group:'metered',billing:'metered',state:'ready',
   configured:true,host:'generativelanguage.googleapis.com',data_policy:'free-may-train'},
  {id:'local',name:'This Mac',group:'local',billing:'none',state:'standby',configured:true,
   requires_local_models:true},
];

test('the roster groups responders by what the user actually pays for',()=>{
  const groups=rosterGroups(ROWS);
  assert.deepEqual(groups.map(group=>group.id),['plan','metered','local']);
  assert.deepEqual(groups[1].rows.map(row=>row.id),['endpoint:openrouter','endpoint:gemini']);
});

test('an empty kind disappears instead of showing a hollow section',()=>{
  const groups=rosterGroups(ROWS.filter(row=>row.group!=='metered'));
  assert.deepEqual(groups.map(group=>group.id),['plan','local']);
});

test('the metered section stays while a preset can still be added',()=>{
  const presets=[{id:'openrouter'},{id:'gemini'}];
  const groups=rosterGroups(ROWS.filter(row=>row.group!=='metered'),presets);
  assert.deepEqual(groups.map(group=>group.id),['plan','metered','local']);
  assert.equal(groups[1].rows.length,0);
  assert.match(groups[1].note,/per token/);
  assert.deepEqual(rosterGroups([],presets).map(group=>group.id),['metered']);
});

test('a metered row without a key reads as a key, not as a failure',()=>{
  const row=ROWS.find(item=>item.state==='needs-key');
  assert.equal(stateWord(row),'Key needed');
  assert.equal(stateTone(row),'warn');
  assert.match(rowDetail(row),/add your API key/);
});

test('a ready metered row is calm and names its own vendor',()=>{
  const row=ROWS.find(item=>item.id==='endpoint:gemini');
  assert.equal(stateTone(row),'ok');
  assert.equal(stateWord(row),'Ready');
});

test('the local row explains the standby it is in',()=>{
  assert.match(rowDetail(ROWS[3],{modelsEnabled:false}),/waits$/);
  assert.match(rowDetail(ROWS[3],{modelsEnabled:true}),/load here/);
});

test('a free-tier Gemini key says the vendor may train on the text',()=>{
  const gemini=ROWS.find(item=>item.id==='endpoint:gemini');
  assert.match(protectedCopy(gemini,{includeProtected:true}),/may read and train/i);
  assert.match(protectedCopy(gemini,{includeProtected:false}),/stays on this Mac/);
  assert.equal(protectedCopy(ROWS[3]),'Nothing leaves this Mac.');
  assert.match(protectedCopy(ROWS[0],{includeProtected:true}),/only when a conversation allows/);
});

test('presets already configured are not offered twice',()=>{
  const presets=[{id:'openrouter',label:'OpenRouter'},{id:'gemini',label:'Google Gemini'},{id:'other',label:'Other'}];
  assert.deepEqual(addablePresets(presets,ROWS).map(item=>item.id),['other']);
});

test('an unconfigured responder cannot be picked',()=>{
  assert.equal(isPickable({configured:false}),false);
  assert.equal(isPickable(ROWS[0]),true);
});

const BRIDGE={id:'endpoint:cliproxy',name:'CLIProxyAPI bridge',group:'bridge',billing:'bridge',state:'untested',
  configured:true,host:'127.0.0.1',port:8317,base_url:'http://127.0.0.1:8317/v1',key_required:false,
  key_configured:false,loopback:true,data_policy:'bridge',
  summary:'Your own proxy on this Mac, in front of the accounts you logged it into.'};

test('a bridge reads as machinery on this Mac, not as a fourth vendor',()=>{
  const groups=rosterGroups([...ROWS,BRIDGE],[]);
  assert.deepEqual(groups.map(group=>group.id),['plan','metered','bridge','local']);
  assert.deepEqual(groups[2].rows.map(row=>row.id),['endpoint:cliproxy']);
  assert.equal(presetGroup(BRIDGE),'bridge');
  assert.equal(presetGroup({id:'openrouter',billing:'metered'}),'metered');
});

test('a bridge preset is added under its own section, never among the vendors',()=>{
  const presets=[{id:'other',label:'Another host',billing:'metered'},{id:'cliproxy',label:'CLIProxyAPI bridge',billing:'bridge'}];
  const groups=rosterGroups(ROWS,addablePresets(presets,ROWS));
  assert.deepEqual(groups.find(group=>group.id==='metered').presets.map(preset=>preset.id),['other']);
  assert.deepEqual(groups.find(group=>group.id==='bridge').presets.map(preset=>preset.id),['cliproxy']);
});

test('an empty bridge section says AIDA never starts the proxy itself',()=>{
  const groups=rosterGroups(ROWS,[]);
  assert.equal(groups.some(group=>group.id==='bridge'),false);
  const withBridge=rosterGroups([...ROWS,BRIDGE],[]).find(group=>group.id==='bridge');
  assert.match(withBridge.empty,/never downloads or starts/i);
});

test('an unchecked bridge reports that it has not been checked rather than failed',()=>{
  assert.equal(stateWord(BRIDGE),'Not checked');
  assert.equal(stateTone(BRIDGE),'wait');
  assert.match(rowDetail(BRIDGE),/not checked yet/);
});

test('a silent bridge names the address that did not answer',()=>{
  const down={...BRIDGE,state:'unreachable'};
  assert.match(rowDetail(down),/Nothing is answering on 127\.0\.0\.1:8317/);
  assert.equal(stateTone(down),'warn');
  assert.equal(stateWord(down),'Not reachable');
});

test('a bridge that needs no key is never held waiting for one',()=>{
  assert.equal(rowDetail(BRIDGE).includes('add your API key'),false);
  assert.equal(stateWord({...BRIDGE,state:'ready'}),'Ready');
  assert.equal(stateTone({...BRIDGE,state:'ready'}),'ok');
});

test('protected memory through a bridge stops at the hop AIDA can actually see',()=>{
  assert.match(protectedCopy(BRIDGE,{includeProtected:true}),/your bridge on this Mac/);
  assert.match(protectedCopy(BRIDGE,{includeProtected:false}),/stays on this Mac/);
});

test('a bridge is addressed with its port and a vendor is not',()=>{
  assert.equal(address(BRIDGE),'127.0.0.1:8317');
  assert.equal(address(ROWS[1]),'openrouter.ai');
});

const modelPower = readFileSync(new URL('./ModelPowerControl.jsx', import.meta.url), 'utf8');

test('a plan row names the isolated home its answers came from',()=>{
  assert.equal(homeLine({home:'/Users/you Support/AIDA/codex-homes/plan-a',home_mode:'0o600'}),
    'Answers come from codex-homes/plan-a · credential readable only by you');
  assert.equal(homeLine({home:''}),'', 'an unprobed row may not point at a directory nobody checked');
  assert.equal(homeLine({home:null}),'');
  assert.equal(homeLine({home:'/tmp/aida/codex/plan-b'}),'Answers come from codex/plan-b',
    'the credential mode is absent rather than invented when the probe never reported one');
  // A sheet this narrow shows the tail, so the absolute path and the raw mode stay reachable on the row.
  assert.equal(homeTitle({home:'/private/tmp/aida/codex-homes/plan-a',home_mode:'0o600'}),
    '/private/tmp/aida/codex-homes/plan-a · credential 0o600');
  assert.equal(homeTitle({home:'/tmp/aida/codex-homes/plan-a'}),'/tmp/aida/codex-homes/plan-a');
  assert.match(modelPower, /title=\{homeTitle\(row\)\}>\{homeLine\(row\)\}/);
  // rowDetail() already prints the notice as the row's own subtitle, so the detail block must not say it twice.
  assert.match(modelPower, /selected&&row\.group==='plan'&&row\.home&&<div className="responder-detail">/,
    'a plan row opens its detail for the home alone, and never repeats its notice');
  assert.doesNotMatch(modelPower, /\{row\.notice&&<p className="responder-disclosure">\{row\.notice\}/,
    'the notice belongs to the subtitle, not a second paragraph under the row');
});

test('the Google plan row speaks for Google and never borrows the ChatGPT sentence',()=>{
  const gemini={id:'gemini',name:'Gemini',group:'plan',billing:'plan',state:'ready',configured:true,notice:'',home:''};
  assert.equal(rowDetail(gemini),'Answers from your Google plan; sign in is the CLI’s own');
  assert.doesNotMatch(rowDetail(gemini),/ChatGPT/,'a second plan row may not wear the first one’s wording');
  assert.equal(rowDetail({id:'codex',group:'plan',state:'available'}),
    'Answers from your ChatGPT plan; nothing loads here');
  // The CLI's own sentence outranks the generic line: an absent `agy` is a fact, not a brand.
  assert.equal(rowDetail({...gemini,state:'missing',notice:'The Antigravity CLI is not on this Mac, so nothing was sent.'}),
    'The Antigravity CLI is not on this Mac, so nothing was sent.');
  assert.equal(stateWord({state:'missing'}),'Not installed');
  assert.equal(stateWord({state:'needs-signin'}),'Sign in needed');
  assert.equal(homeLine({home:'',home_mode:'cli-managed'}),'',
    'AIDA claims no credential directory it neither owns nor reads');
});

test('the home line says what AIDA will do with that credential, not what chmod calls it',()=>{
  // `0o400` is private under has_credential() in backend/codex_home.py: the rule is "no group or other
  // bits", not "equals 0600". A check spelled against one literal would tell the operator a read-only key was
  // refused, and he would go looking for a defect in a home that is working.
  assert.equal(homeLine({home:'/x/codex-homes/plan-a',home_mode:'0o400'}),
    'Answers come from codex-homes/plan-a · credential readable only by you');
  assert.equal(homeLine({home:'/x/codex-homes/plan-a',home_mode:'0o644'}),
    'Answers come from codex-homes/plan-a · credential shared, so AIDA will not use it');
  // A missing key is a different fact from an unusable one, and neither may read as "answering".
  assert.equal(homeLine({home:'/x/codex-homes/plan-a',home_mode:'absent'}),
    'Answers wait for a sign-in in codex-homes/plan-a');
  // An unexpected value is not a warning: it says nothing rather than inventing a refusal.
  assert.equal(homeLine({home:'/x/codex-homes/plan-a',home_mode:'isolated'}),
    'Answers come from codex-homes/plan-a');
  assert.equal(homeLine({home:'/x/codex-homes/plan-a',home_mode:'not-a-mode'}),
    'Answers come from codex-homes/plan-a');
});

test('the Models sheet reads only roster keys the backend can send',()=>{
  // Same class as "open models does nothing": a field the sheet reads that no responder row emits is a
  // control that can never resolve, and no test of the JSX alone would notice.
  const server = readFileSync(new URL('../../backend/server.py', import.meta.url), 'utf8');
  const start = server.indexOf('def responders(self');
  const end = server.indexOf('def responder_info', start);
  const body = start < 0 || end < 0 ? '' : server.slice(start, end);
  assert.ok(body.length > 1000, 'the roster builder has a body to read');
  const sent = new Set([...body.matchAll(/"([a-z_]+)":/g)].map(match=>match[1]));
  for(const [,key] of (modelPower+readFileSync(new URL('./responderRoster.mjs', import.meta.url),'utf8'))
    .matchAll(/\brow\??\.([a-z_][a-z_]*)/g)){
    assert.ok(sent.has(key), `the sheet reads row.${key}, which no responder row can send`);
  }
});
