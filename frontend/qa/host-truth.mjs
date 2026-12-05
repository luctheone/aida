// Does the hosted interface say what the deployment is?
//
// Every surface a visitor can reach is opened with real pointer events, its visible text is
// scanned for claims about the visitor's own machine, and the controls a container cannot
// honour are asserted absent. A phrase found on screen is a failure even if the route behind
// it would also refuse.
//
// usage: open a Chrome with --remote-debugging-port=9555, then
//        node frontend/qa/host-truth.mjs <https url>
import { readFile, writeFile } from 'node:fs/promises';

const CDP_PORT = 9555;
const APP = process.argv[2] || 'https://aida-3jvpjn2qna-as.a.run.app/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const raw = await readFile(new URL('../../.local/demo-access.txt', import.meta.url), 'utf8');
const PASS = (raw.match(/^passphrase:\s*(.+)$/m) || [])[1]?.trim();
if (!PASS) throw new Error('no passphrase in .local/demo-access.txt');

const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
const socket = new WebSocket(list.find(t => t.type === 'page').webSocketDebuggerUrl);
await new Promise(r => socket.addEventListener('open', r));
let next = 1;
const waits = new Map();
const exceptions = [];
socket.addEventListener('message', e => {
  const m = JSON.parse(e.data);
  if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
});
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = next++;
  waits.set(id, m => m.error ? rej(new Error(m.error.message)) : res(m.result));
  socket.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expression => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('page: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
};
async function click(x, y) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  await sleep(700);
}
// A label can match a hidden duplicate of a pane as well as the control on screen, so every
// candidate is measured and the first one a pointer can actually land on wins.
const LOOKUP = `(()=>{const all=[].concat(__FIND__||[]); if(!all.length)return 'null';
  const seen=all.map(e=>{const r=e.getBoundingClientRect();
    const x=Math.round(r.left+r.width/2), y=Math.round(r.top+r.height/2);
    const top=document.elementFromPoint(x,y);
    return {e,r,x,y,box:r.width>1&&r.height>1,
      on:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight,
      reach:!!top&&(top===e||e.contains(top)||top.contains(e)),
      label:(e.innerText||e.getAttribute('aria-label')||'').replace(/\s+/g,' ').trim().slice(0,26)}});
  const hit=seen.find(s=>s.box&&s.on&&s.reach)||seen.find(s=>s.box&&s.on)||seen[0];
  if(!hit.box||!hit.on)return 'offscreen';
  if(!hit.reach)return JSON.stringify({painted:true,label:hit.label});
  return JSON.stringify({x:hit.x,y:hit.y,reach:true,label:hit.label})})()`;
const byText = label => LOOKUP.replace('__FIND__',
  `[...document.querySelectorAll('button,[role=tab],[role=button],[aria-label]')]
   .filter(x=>((x.innerText||'').trim().startsWith(${JSON.stringify(label)})||(x.getAttribute('aria-label')||'')===${JSON.stringify(label)}))`);
const bySelector = sel => LOOKUP.replace('__FIND__', `[...document.querySelectorAll(${JSON.stringify(sel)})]`);

const BAD = [
  [/this Mac/i, 'claims the visitor has a Mac in front of them'],
  [/native app/i, 'points at a desktop app a browser visitor does not have'],
  [/on this machine/i, 'claims the browser is the machine running AIDA'],
  [/this screen/i, 'describes the visitor display as AIDA\'s own'],
];
const findings = [];
const checks = [];
let failures = 0;

function record(name, ok, detail) {
  checks.push({ name, ok, detail });
  if (!ok) { failures += 1; console.log(`FAIL ${name.padEnd(44)} ${detail}`); }
  else console.log(`pass ${name.padEnd(44)} ${detail}`);
}

async function scan(surface) {
  const text = await evaluate(`document.body.innerText.replace(/\\s+/g,' ')`);
  for (const [re, why] of BAD) {
    const hit = text.match(re);
    if (hit) {
      findings.push(`${surface}: ${hit[0]} — ${why}`);
      console.log(`BAD  ${surface.padEnd(20)} "${hit[0]}" ${why}`);
    }
  }
  return text;
}
async function expect(surface, phrases) {
  const text = await scan(surface);
  for (const phrase of phrases) record(`${surface}: ${phrase.slice(0, 30)}`, text.includes(phrase), text.includes(phrase) ? 'shown' : 'missing');
}
async function absent(surface, find, label) {
  const box = await evaluate(find);
  record(`${surface}: no ${label}`, box === 'null' || box === 'offscreen', box === 'null' || box === 'offscreen' ? 'not offered' : `present (${box.label || box})`);
}
async function open(find, label, { optional = false } = {}) {
  const box = await evaluate(find);
  if (box === 'null' || box === 'offscreen') {
    if (optional) return false;
    record(`open ${label}`, false, `unreachable (${box})`); return false;
  }
  const found = JSON.parse(box);
  if (found.painted) { record(`open ${label}`, false, 'painted over'); return false; }
  await click(found.x, found.y);
  return true;
}
async function present(find) {
  const box = await evaluate(find);
  return box !== 'null' && box !== 'offscreen' && !JSON.parse(box).painted;
}
async function count(sel) { return evaluate(`document.querySelectorAll(${JSON.stringify(sel)}).length`); }

await send('Page.enable'); await send('Runtime.enable');
// A remembered session skips the gate, and a pass that quietly loses two checks is not a pass.
await send('Network.enable');
await send('Network.clearBrowserCookies');
await send('Network.clearBrowserCache');
await send('Network.setCacheDisabled', { cacheDisabled: true });
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send('Emulation.setFocusEmulationEnabled', { enabled: true });
await send('Page.navigate', { url: `${APP}?t=${Date.now()}` });
await sleep(4500);

console.log(`target ${APP}\n`);
const status = await evaluate(`fetch('/api/status',{credentials:'same-origin'}).then(r=>r.json())`);
record('status reports a deployment', status.hosted === true, `hosted=${status.hosted} models_enabled=${status.models_enabled}`);

const gateShown = await evaluate(`!!document.querySelector('input[aria-label="Demonstration passphrase"]')`);
if (gateShown) {
  await scan('gate');
  await expect('gate', ['Hosted demonstration', 'Cloud Run']);
  await evaluate(`(()=>{const i=document.querySelector('input[aria-label="Demonstration passphrase"]');
    const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    set.call(i, ${JSON.stringify(PASS)}); i.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`);
  await open(bySelector('.aida-gate__primary'), 'Open the workspace');
  await sleep(2500);
} else {
  record('gate: Hosted demonstration', false, 'the gate never rendered, so a remembered session hid it');
  record('gate: Cloud Run', false, 'the gate never rendered, so a remembered session hid it');
}
const unlocked = await evaluate(`fetch('/api/status',{credentials:'same-origin'}).then(r=>r.json())`);
record('workspace opened', unlocked.unlocked === true, `unlocked=${unlocked.unlocked}`);
await writeFile(new URL('./host-truth-gate.png', import.meta.url), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

// A visitor lands wherever the last session left the stage; the desk sheets only exist there.
// A saved session can reopen in the agent view; the sheets under test belong to the desk,
// so the rig leaves the agent view when it finds it rather than calling that a defect.
const wasAgent = await present(bySelector('[aria-label="Return to the desk"]'));
await open(bySelector('[aria-label="Return to the desk"]'), 'return to the desk', { optional: true });
record('desk stage', wasAgent ? !(await present(bySelector('[aria-label="Return to the desk"]'))) : true,
  wasAgent ? 'returned from the agent view' : 'already on the desk');
const deskHeads = await evaluate(`[...document.querySelectorAll('h1,h2')].map(e=>e.innerText.trim()).join(' | ')`);
record('desk stage rendered', /on your mind|ready|board/i.test(deskHeads) || (await count('.desk-core')) > 0, deskHeads.slice(0, 60));
await scan('desk');
const pill = await evaluate(`(()=>{const e=document.querySelector('.aida-shell__local');return e?e.innerText.trim():'none'})()`);
record('rail pill names the deployment', pill === 'Hosted', `pill reads "${pill}"`);

// Left sheet: memory, you, settings.
if (await open(byText('Restore tools panel'), 'restore left', { optional: true })) record('left sheet was retracted', true, 'restored');
record('left sheet on screen', await present(byText('Pin tools panel')), 'the tabs a visitor clicks sit in this sheet');
await open(byText('Memory'), 'Memory tab');
await expect('memory sheet', ['Encrypted · in this deployment']);
await open(byText('You'), 'You tab');
await scan('you sheet');
await open(byText('Settings'), 'Settings tab');
const settings = await scan('settings sheet');
record('settings: no local-models switch', !settings.includes('Local models'), settings.includes('Local models') ? 'switch copy shown' : 'absent');
record('settings: no backup row', !/Back up/.test(settings), 'a hosted POST to /api/backup is refused');
await expect('settings sheet', ['Memory stays encrypted in this deployment']);
await open(byText('Unattended work'), 'Unattended work');
await expect('unattended sheet', ['Reported by this deployment', 'This session is open']);
await scan('unattended sheet');
await writeFile(new URL('./host-truth-settings.png', import.meta.url), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

// Right sheet: chat and models.
if (await open(byText('Restore chat panel'), 'restore chat', { optional: true })) record('chat sheet was retracted', true, 'restored');
const chat = await scan('chat panel');
record('chat: no dictation control', !(await evaluate(
  `[...document.querySelectorAll('[aria-label]')].some(e=>/ictate/i.test(e.getAttribute('aria-label')))`)), 'mic hidden when the container has no microphone');
record('chat: no voice chooser', !(await evaluate(`!!document.querySelector('#aida-output-voice')`)), 'hidden with the mic');
await expect('chat panel', ['Answering needs a responder in this deployment']);
const chip = await evaluate(`(()=>{const e=[...document.querySelectorAll('.chat-dock *,.agent-composer *')].find(x=>/No responder|Local model|^Local$/.test(x.innerText||'')&&x.children.length<3);return e?e.innerText.replace(/\s+/g,' ').trim().slice(0,40):'none'})()`);
record('composer never claims a local model', !/Local/i.test(chip), `chip reads "${chip}"`);
const modelsTab = LOOKUP.replace('__FIND__', `[...document.querySelectorAll('.aida-chat-panel button')].filter(b=>b.innerText.trim()==='Models')`);
await open(modelsTab, 'Models tab');
await expect('models sheet', ['This deployment', 'AIDA arranges and searches records here']);
record('models: no local-models switch', (await count('[role=switch]')) === 0, `${await count('[role=switch]')} switches found`);
await scan('models sheet');
await writeFile(new URL('./host-truth-models.png', import.meta.url), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

// Agent surface: profile menu and composer.
await open(byText('Return to the desk'), 'return to desk', { optional: true });
await open(byText('Agent'), 'Agent view');
await scan('agent view');
const composer = await evaluate(`(()=>{const b=[...document.querySelectorAll('.composer-chip,.composer-send,[title]')]
  .map(e=>(e.getAttribute('title')||e.innerText||'').replace(/\\s+/g,' ').trim()).filter(Boolean);
  return JSON.stringify(b.slice(0,14))})()`);
console.log(`composer chips: ${composer}`);
record('agent: no folder chip', !/Choose a coding folder/.test(composer), 'container has no folder to choose');
record('agent: no tools chip reason naming a Mac', !/this Mac/.test(composer), 'tools are not offered');
const avatar = await open(bySelector('.profile-btn'), 'profile menu');
if (avatar) {
  const menu = await scan('profile menu');
  record('profile menu: no add account', !/Add account/.test(menu), 'a hosted POST to /api/accounts cannot sign anyone in');
  record('profile menu: no permissions row', !/Permissions/.test(menu), 'permission writes are refused hosted');
  await writeFile(new URL('./host-truth-profile.png', import.meta.url), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
}

console.log(`\n${checks.length - failures}/${checks.length} checks passed`);
if (findings.length) console.log('machine claims on screen:\n  ' + findings.join('\n  '));
if (exceptions.length) console.log(`page exceptions: ${exceptions.slice(0, 3).join(' | ')}`);
socket.close();
process.exit(failures || findings.length ? 1 : 0);
