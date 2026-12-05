/**
 * The Codex rail's wiring, checked where the defects actually live.
 *
 * "Open models does nothing" and a permanently disabled attach button were both a prop that existed on
 * one side and not the other: the child called it, the parent never passed it. A render-free contract
 * test catches that because the parent's call site and the child's signature are both in the text.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createCodexStore} from './codexStore.mjs';

const rail = readFileSync(new URL('./CodexRail.jsx', import.meta.url), 'utf8');
const view = readFileSync(new URL('./AgentView.jsx', import.meta.url), 'utf8');

test('the rail forwards the thread and the attach handler its files panel calls', () => {
  // AgentView once passed `path=>void attachFile(path)`. The rail awaits its attach handler and then
  // reloads, so discarding the promise made that reload fire before the POST finished: the notice said
  // the file was attached while the list still read "Nothing attached to this thread".
  assert.match(view, /<CodexRail[\s\S]{0,400}threadId=\{codexThreadId\} onAttach=\{attachFile\}/);
  assert.match(rail, /export default function CodexRail\(\{[^}]*\bthreadId\b[^}]*\bonAttach\b[^}]*\}\)/,
    'the rail accepts what the conversation hands it');
  assert.match(rail, /<FilesSection store=\{store\}[^/]*threadId=\{threadId\} onAttach=\{onAttach\}/);
  assert.match(rail, /disabled=\{!threadId\} onClick=\{\(\)=>void onAttach\?\.\(path\)\}/,
    'the clip is enabled exactly when a thread exists to receive the file');
  assert.match(rail, /onAttach=\{async name=>\{await onAttach\?\.\(name\);reload\(\)\}\}/,
    'the attachment list reloads after the attach settles, not before');
  assert.match(view, /const attachFile=useCallback\(async path=>\{/,
    'the handler is a promise, which is what makes that await mean anything');
});

test('the isolation line reads keys the backend actually sends', () => {
  const home = readFileSync(new URL('../../backend/codex_home.py', import.meta.url), 'utf8');
  const claim = home.match(/def claim_isolation[\s\S]*?\n\n/)?.[0] || '';
  const sent = [...claim.matchAll(/"(\w+)":/g)].map(match => match[1]);
  assert.ok(claim, 'the isolation payload has a body to read');
  assert.deepEqual(sent.sort(), ['fallback', 'foreign', 'mode', 'root']);
  for (const key of [...rail.matchAll(/isolation\.([A-Za-z_]\w*)/g)].map(match => match[1])) {
    assert.ok(sent.includes(key), `the rail reads isolation.${key}, which claim_isolation never sends`);
  }
  assert.equal(rail.includes('isolation.foreign_home'), false,
    'a key nothing ever sent, so the refusal line could never appear');
  assert.match(rail, /isolation\.foreign\?\.present/, 'the Mac-owned home is reported from the nested field');
  assert.doesNotMatch(rail, /isolation\.fallback\s*\?\s*' · fallback in use'/,
    'fallback is a refusal sentence, so a truthy test on it claimed a fallback that never happened');
  assert.match(rail, /· fallback: \$\{isolation\.fallback/, 'the line quotes the store\'s own claim');
});

test('a goal action reports its outcome, not the shape of the reply', () => {
  // Live pass, 4 December: setting and clearing a goal both reached the child, and the block said
  // "The set call returned no sentence." because the only fallback assumed a `notice` field the CLI
  // never sends. An action that worked must read as having worked.
  assert.doesNotMatch(rail, /The \$\{action\} call returned no sentence/,
    'no goal control may describe the response instead of the result');
  assert.match(rail, /action==='clear'\?'Goal cleared for this thread\.'/);
  assert.match(rail, /`Goal set\$\{draft\.objective\.trim\(\)/);
});

test('the goal belongs to the live thread and never invents one', () => {
  assert.match(rail, /<ThreadsSection store=\{store\}[^/]*threadId=\{threadId\}/);
  assert.match(rail, /<GoalBlock store=\{store\} accountId=\{accountId\} threadId=\{threadId\}/);
  // No thread is the honest empty case, and it says what to do about it instead of showing a form.
  assert.match(rail, /if\(!threadId\)return <section className="account-add codex-goal">/);
  assert.match(rail, /This conversation has no live Codex thread, so there is no goal to/);
  assert.match(rail, /disabled=\{Boolean\(busy\)\|\|!draft\.objective\.trim\(\)\}/,
    'an empty objective cannot reach the route that requires one');
  assert.match(rail, /void section\.reload\(\)/, 'the answer is re-read from the child, not painted locally');
});

test('the thread binding is re-read from the server, not remembered by the page', () => {
  // Reloading the window used to darken the goal block, the clip and steering even though AIDA still
  // held a live child for the conversation: `codexThreadId` only existed on the in-memory turn. The
  // route now answers the binding it can verify right now, so the id is read from that payload.
  assert.match(view, /const codexThreadId=liveTurn\?\.codexThreadId\|\|state\.thread\?\.codex_thread\|\|''/);
  const server = readFileSync(new URL('../../backend/server.py', import.meta.url), 'utf8');
  // Bounded by the route that follows, not a character budget: the explanatory comments above the
  // binding read pushed the body past a fixed window and the test mistook prose for missing logic.
  const start = server.indexOf('if method == "GET" and path == "/api/agent/threads":');
  const end = start < 0 ? -1 : server.indexOf('if method == "DELETE" and path == "/api/agent/threads"', start);
  const route = start < 0 || end < 0 ? '' : server.slice(start, end);
  assert.ok(route, 'the single-thread route has a body to read');
  assert.match(route, /server\.codex\.live_thread\(thread_id\)/,
    'the payload comes from the harness, which checks the child and the epoch');
  assert.doesNotMatch(route, /thread\.get\("codex_thread"\)|row\.get\("codex_thread"\)/,
    'a stored id would outlive the child that made it and claim a dead thread');
  const harness = readFileSync(new URL('../../backend/codex_harness.py', import.meta.url), 'utf8');
  const live = harness.match(/def live_thread[\s\S]*?\n\n    def /)?.[0] || '';
  assert.match(live, /if epoch != self\._epoch:\n\s+return ""/);
  assert.match(live, /return thread_id if \(child is not None and child\.alive\) else ""/);
});

test('the rail is bound to the row the run reported', () => {
  // The account, model and usage sections all key off `accountId`, which used to be set only by a manual
  // pick, so a reopened conversation showed "Codex returned no model list for this account" for an
  // account that had never been named. The row now comes from the run's own claim.
  assert.match(view, /const railAccount=liveTurn\?\.codexAccountId\|\|state\.thread\?\.account_id\|\|accountId\|\|''/,
    'the saved/live account wins over a different picker selection');
  assert.match(view, /accountId=\{railAccount\} model=/);
  assert.match(view, /codex:responderPreferred==='codex'\?\{\.\.\.\(railAccount\?\{account_id:railAccount\}:\{\}\)/,
    'a continuing turn stays on the row that answered it');
  assert.equal((view.match(/accountId:railAccount/g) || []).length, 3,
    'interrupt, steer and attach each name the bound row');
  assert.match(rail, /'Codex returned no model list for this account\.'\s*\n?\s*:'Choose an account above/,
    'an unchosen account and an empty answer from a chosen one are different sentences');
});

const calls = [];
const store = createCodexStore({
  apiClient: async (path, payload) => { calls.push({path, payload}); return {workspace_generation: 'scope-1'}; },
  workspaceGeneration: 'scope-1',
});

test('a goal read names its row and thread and carries the scope the route compares', async () => {
  await store.goal('get', {account_id: 'plan-a', thread_id: 'thread-9'});
  assert.deepEqual(calls[0], {path: '/codex/goal',
    payload: {action: 'get', account_id: 'plan-a', thread_id: 'thread-9', workspace_generation: 'scope-1'}});
  assert.equal(calls[0].payload.workspaceGeneration, undefined, 'the route reads workspace_generation');
});

test('an optional budget is sent as a number or not at all', async () => {
  await store.goal('set', {account_id: 'plan-a', thread_id: 'thread-9', objective: 'Ship the rail'});
  assert.equal('token_budget' in calls[1].payload, false, 'a blank budget is not sent as empty');
  await store.goal('set', {account_id: 'plan-a', thread_id: 'thread-9', objective: 'Ship the rail', token_budget: 40000});
  assert.equal(calls[2].payload.token_budget, 40000);
  assert.equal(calls[2].payload.objective, 'Ship the rail');
});

test('clearing a goal sends no objective field for the route to validate', async () => {
  await store.goal('clear', {account_id: 'plan-a', thread_id: 'thread-9', objective: ''});
  assert.deepEqual(Object.keys(calls[3].payload).sort(),
    ['account_id', 'action', 'thread_id', 'workspace_generation']);
});

test('a steer that did not land keeps its prompt and cannot fire twice', () => {
  const queue = readFileSync(new URL('./CodexQueue.jsx', import.meta.url), 'utf8');
  const head = view.indexOf('const steerRow=useCallback(async(row,settle,refuse)=>{');
  const steer = head < 0 ? '' : view.slice(head, head + 1400);
  assert.ok(head >= 0, 'the steer handler is readable in the conversation view');
  // Settling before the request answered deleted the row whenever the route said `ok:false`: the
  // prompt left the list, a notice line was the only trace of it, and nothing could send it again.
  assert.doesNotMatch(steer, /settle\?\.\(\);\s*try\{/, 'the row is not settled before the child answers');
  assert.match(steer, /if\(done\?\.ok===false\)\{refuse\?\.\(done\.notice/, 'a refused steer gives the prompt back');
  assert.match(steer, /settle\?\.\(\);\s*if\(done\?\.notice\)setNotice/, 'only a landed steer leaves the list');
  // Both entry points mark the row in flight first, so a held ⌘Enter cannot put the same text into
  // the running turn twice while the first request is still open.
  assert.equal((queue.match(/dispatch\(\{type:'sent',id:row\.id\}\)/g) || []).length, 2,
    'the keyboard steer and the row button both mark the prompt as in flight');
  assert.match(queue, /disabled=\{!busy\|\|!canSteer\|\|row\.status==='sent'\}/,
    'an in-flight row cannot be steered a second time');
});

test('each Codex route is sent the id kind it resolves', () => {
  // `steer`/`interrupt` are conversation-scoped on the server (`_live` is keyed by AIDA's thread id and
  // the harness looks the child up from it), while goal/attach/thread actions are child-scoped. The rail
  // once sent the child id to the turn routes, so both failed with "nothing is running" on a turn that
  // genuinely was — a control that can never resolve is worse than a missing one.
  const turn = view.match(/const stopTurn=useCallback[\s\S]*?\n {2}const steerRow=useCallback[\s\S]*?\n {2}\/\*\* Hand/)?.[0] || '';
  assert.ok(turn, 'both turn handlers are readable in the conversation view');
  assert.match(turn, /thread_id:conversationId/, 'steer and interrupt name the conversation');
  assert.equal((turn.match(/thread_id:conversationId/g) || []).length, 2);
  assert.doesNotMatch(turn, /thread_id:codexThreadId/,
    'the child id cannot be a route key for a conversation-scoped action');
  assert.match(view, /const conversationId=state\.thread\?\.id\|\|''/);
  assert.match(view, /const done=await codex\.attach\(\{accountId:railAccount,thread_id:codexThreadId,/,
    'the child-scoped attach keeps the child id');

  const harness = readFileSync(new URL('../../backend/codex_harness.py', import.meta.url), 'utf8');
  const bound = harness.match(/def _bound_turn[\s\S]*?\n\n    def steer/)?.[0] || '';
  assert.match(bound, /self\._live\.get\(str\(vault_thread_id or ""\)\)/,
    'the turn routes resolve through AIDA thread id, not a caller-supplied child thread');
  assert.match(bound, /if account_id and bound\[1\] != account_id/,
    'a conversation bound to another Codex row is left alone');
  assert.match(harness, /The turn has not reached Codex yet, so the prompt stays queued\./,
    'a steer into a turn the child has not taken is reported, never retried');
});

test('the steer gate asks the conversation, not the child id', () => {
  // Live pass, 4 December: a rebuilt thread's first turn has a live binding but no child id surfaced to
  // the row yet, so `canSteer={Boolean(codexThreadId)}` rendered a disabled Steer button over a turn
  // that was running. The route resolves the child itself, so the gate is the conversation.
  assert.match(view, /busy=\{busy\} canSteer=\{engine==='codex'&&Boolean\(conversationId\)\}/);
  assert.doesNotMatch(view, /canSteer=\{Boolean\(codexThreadId\)\}/);
  const steer = view.slice(view.indexOf('const steerRow=useCallback'), view.indexOf('/** Hand'));
  assert.match(steer, /if\(engine!=='codex'\)\{\s*refuse\?\.\('Only a Codex turn can be steered/);
  assert.doesNotMatch(steer, /if\(!codexThreadId\)/, 'no child id may gate a conversation-scoped steer');
  assert.match(steer, /thread_id:conversationId,text:row\.text/);
  // Stop is the same shape: interrupt goes to a saved Codex conversation, whatever the child id is.
  assert.match(view, /if\(engine==='codex'&&conversationId\)\{[\s\S]{0,160}codex\.turn\('interrupt',\{accountId:railAccount,thread_id:conversationId\}\)/);
  const harness = readFileSync(new URL('../../backend/codex_harness.py', import.meta.url), 'utf8');
  const stop = harness.match(/def interrupt[\s\S]*?\n\n    def /)?.[0] || '';
  assert.ok(stop, 'interrupt has a body to read');
  assert.match(stop, /if not turn_id:/, 'a binding whose turn never reached the child is reported, not claimed');
  assert.match(stop, /had not reached Codex yet, so AIDA stopped it here/);
  assert.doesNotMatch(stop, /if not turn_id:[\s\S]{0,120}turn\._interrupt\(\)/,
    'the child is never sent an interrupt for a turn it has not taken');
});

test('the report rows read only keys the child actually sends', async () => {
  // The Report tab said every pooled child was `active`, never named one and never printed a death
  // reason, because poolRows whitelisted `idle`, `thread_id`, `dead_reason` and `spawned_at` — four keys
  // `CodexChild.report()` has never emitted. The whole visible body of that tab was absent by shape, the
  // same class of defect as "open models does nothing". The loop below makes that class unrepeatable.
  const {poolRows} = await import('./codexStore.mjs');
  const server = readFileSync(new URL('../../backend/codex_app_server.py', import.meta.url), 'utf8');
  const sent = server.match(/def report\(self\)[\s\S]*?\n\n    def /)?.[0] || '';
  assert.ok(sent, 'the child report has a body to read');
  const emitted = [...sent.matchAll(/"(\w+)":/g)].map(match => match[1]);
  assert.deepEqual(emitted.sort(), ['account_id', 'alive', 'cwd', 'dead', 'diagnostics_pruned',
    'home', 'idle_seconds', 'label', 'pid', 'rpc', 'sandboxed', 'server'].sort());

  const store = readFileSync(new URL('./codexStore.mjs', import.meta.url), 'utf8');
  const body = store.match(/export function poolRows[\s\S]*?\n\}/)?.[0] || '';
  for (const key of [...body.matchAll(/row\?\.([A-Za-z_]\w*)/g)].map(match => match[1])) {
    assert.ok(emitted.includes(key), `poolRows reads row.${key}, which no child report can send`);
  }
  assert.equal(rail.includes('row.diagnostics_pruned'), false,
    'the rail reads the mapped count, so an unswept child prints nothing rather than undefined text');

  const rows = poolRows({pool: {children: [
    {pid: 12, alive: true, account_id: 'plan-a', idle_seconds: 3.4, diagnostics_pruned: ['a.log', 'b.log']},
    {pid: 13, alive: false, dead: 'exit 1: the app-server died', idle_seconds: 0}]}});
  assert.deepEqual(rows[0], {pid: 12, alive: true, account_id: 'plan-a',
    idle_seconds: 3.4, dead_reason: '', logs_pruned: 2});
  assert.deepEqual(rows[1], {pid: 13, alive: false, account_id: '',
    idle_seconds: 0, dead_reason: 'exit 1: the app-server died', logs_pruned: 0},
    'a dead child must carry its reason, which is the only explanation this tab can offer');
  assert.ok(rail.includes("row.alive?`last used ${row.idle_seconds??'?'}s ago`:'stopped'"),
    'the row quotes the child\'s own last-use clock instead of an `idle` flag nobody sends');
  assert.ok(rail.includes("row.logs_pruned?`${row.logs_pruned} diagnostic ${row.logs_pruned===1?'log':'logs'} pruned`"),
    'the sweep is stated per child, which is the scope the count belongs to');
});

test('Enter while a turn runs queues instead of starting a second run', () => {
  // The key table maps a bare Enter to `send` whether or not the conversation is busy, so the decision
  // lives in the composer handler. Reading only the POST window (`state.loading`) let a streaming turn
  // take a fresh run, which on the Codex path spends a turn nobody asked for.
  const send = view.match(/async function send\(\{steer=false\}=\{\}\)\{[\s\S]*?\n {4}const nativeTargets/)?.[0] || '';
  assert.ok(send, 'the composer send path is readable in the conversation view');
  assert.match(send, /if\(\(busy\|\|state\.loading\)&&!steer\)\{queuePrompt\(/,
    'a live turn takes a typed Enter onto the queue');
  assert.match(send, /if\(state\.loading\)return;/, '⌘Enter while the POST is open starts nothing');
});


test('device login and cancellation carry the chosen account and attempt in the current workspace',async()=>{
  const calls=[];
  const store=createCodexStore({workspaceGeneration:'device-workspace',apiClient:async(path,body)=>{calls.push({path,body});return {workspace_generation:'device-workspace'};}});
  await store.accountAction('sign-in',{account_id:'plan-b',login_method:'device'});
  await store.accountAction('cancel-sign-in',{account_id:'plan-b',login_id:'fixture-login'});
  assert.deepEqual(calls,[{path:'/codex/accounts',body:{action:'sign-in',account_id:'plan-b',login_method:'device',workspace_generation:'device-workspace'}},
    {path:'/codex/accounts',body:{action:'cancel-sign-in',account_id:'plan-b',login_id:'fixture-login',workspace_generation:'device-workspace'}}]);
});
