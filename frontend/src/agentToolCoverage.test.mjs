import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {nativeStatusLine} from './nativeStatusLine.mjs';

// The step row's icon, label and waiting sentence all come from a tool name the backend chose. A name
// in only one of the three lists is the same defect class as "open models does nothing": a control that
// reads a field nothing emits. So this reads the real registries instead of restating them.
const run = readFileSync(new URL('../../backend/agent_run.py', import.meta.url), 'utf8');
const view = readFileSync(new URL('./AgentView.jsx', import.meta.url), 'utf8');

function block(marker) {
  const start = run.indexOf(marker);
  assert.notEqual(start, -1, `${marker} is gone from agent_run.py`);
  const finish = run.indexOf('\n}', start);
  assert.notEqual(finish, -1, `${marker} has no top-level close`);
  return run.slice(start, finish);
}

const TOOLS = [...block('_TOOLS = {').matchAll(/^ {4}"([a-z_]+)":/gm)].map(m => m[1]);
// Several titles share a line, so every pair in the block counts, not only one per line start.
const TITLES = Object.fromEntries([...block('_TOOL_TITLES = {').matchAll(/"([a-z_]+)": "([^"]+)"/g)].map(m => [m[1], m[2]]));
const tuple = name => [...run.match(new RegExp(`^${name} = \\(([^)]*)\\)`, 'm'))[1].matchAll(/"([a-z_]+)"/g)].map(m => m[1]);
const ICONS = [...view.match(/const TOOL_ICON=\{([\s\S]*?)\};/)[1].matchAll(/([a-z_]+):([A-Z]\w*)/g)].map(m => [m[1], m[2]]);
const IMPORTED = view.match(/import \{([^}]*)\} from 'lucide-react'/)[1].split(',');

test('the tool registry, its titles and its icon map are read from source', () => {
  assert.ok(TOOLS.length >= 10, `only ${TOOLS.length} tools parsed`);
  assert.ok(Object.keys(TITLES).length >= TOOLS.length);
  assert.ok(ICONS.length >= 10);
});

test('every tool the backend can emit has its own icon, not the generic fallback', () => {
  const mapped = ICONS.map(([name]) => name);
  assert.deepEqual(TOOLS.filter(name => !mapped.includes(name)), [],
    'an unmapped step row renders with the spinner fallback, so it looks unfinished forever');
});

test('the icon map names no tool the backend stopped emitting', () => {
  assert.deepEqual(ICONS.map(([name]) => name).filter(name => !TOOLS.includes(name)), []);
});

test('every emitted tool gets a title before its event, so no run posts a blank step', () => {
  assert.deepEqual(TOOLS.filter(name => !TITLES[name]), []);
});

test('an icon is a component the view actually imports', () => {
  assert.deepEqual(ICONS.filter(([, icon]) => !IMPORTED.includes(icon)).map(([name, icon]) => `${name}:${icon}`), []);
});

test('the control and pixel tiers are drawn from advertised tools', () => {
  for (const name of [...tuple('_CONTROL_TOOLS'), ...tuple('_PIXEL_TOOLS'), ...tuple('_CODING_TOOLS')]) {
    assert.ok(TOOLS.includes(name), `${name} is gated but never declared`);
  }
});

test('a step row renders the server title and keeps no second vocabulary', () => {
  assert.match(view, /<span>\{row\.title\}<\/span>/);
  assert.doesNotMatch(view, /TOOL_LABEL/);
});

test('a tool name reads as the surface it works on', () => {
  for (const [name, title] of Object.entries(TITLES)) {
    if (name.startsWith('computer_')) assert.match(title, /window/i, `${name} is a window tool titled "${title}"`);
    if (name.startsWith('browser_')) assert.match(title, /browser|tab/i, `${name} is a tab tool titled "${title}"`);
  }
});

test('every handoff tool resolves to a surface a person can look at', () => {
  const handoff = TOOLS.filter(name => /^(browser|computer)_/.test(name));
  assert.ok(handoff.length >= 8, `only ${handoff.length} handoff tools parsed`);
  for (const name of handoff) {
    assert.match(nativeStatusLine({tool: name, title: TITLES[name]}),
      /^Doing “[^”]+” in the shared (Mac window|browser tab)\.$/, `${name} got the wrong waiting line`);
  }
});

test('the only non-handoff tools are the coding tier', () => {
  // A new tool family needs its own sentence in nativeStatusLine; this fails so it cannot arrive as
  // "in the shared browser tab" for something that is not a tab.
  assert.deepEqual(TOOLS.filter(name => !/^(browser|computer)_/.test(name)).sort(),
    ['code_edit_propose', 'command_run', 'file_list', 'file_read', 'file_search']);
});
