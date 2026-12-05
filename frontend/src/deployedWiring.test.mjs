import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// A prop a component reads but no caller passes is invisible in a unit test: the component
// renders its default and the screen quietly keeps the wrong sentences. This checks that every
// component declaring `deployed` is given it at every call site in the tree.

// Attributes of a JSX opening tag, read past newlines and brace expressions. A tag's own
// terminator is the first `>`, `/` or child `<` at depth 0: attributes cannot hold a bare `<`
// outside an expression, so stopping there keeps a descendant from standing in for the caller.
export function tagAttributes(text, start) {
  let depth = 0;
  for (let i = text.indexOf('<', start) + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') { i = skipString(text, i, ch); continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    else if (depth === 0 && (ch === '>' || ch === '/' || ch === '<')) return text.slice(start, i);
  }
  return text.slice(start);
}
function skipString(text, i, quote) {
  for (let j = i + 1; j < text.length; j += 1) {
    if (text[j] === '\\') { j += 1; continue; }
    if (text[j] === quote) return j;
  }
  return text.length;
}

// Only the names written on the tag itself. A child element inside `overlays={<Panel …/>}` is
// still attribute text of its caller, and its `deployed=` would hide a caller that forgot one.
export function attributeNames(attrs) {
  const names = [];
  let depth = 0, quote = null, word = null;
  for (let i = 0; i < attrs.length; i += 1) {
    const ch = attrs[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    if (depth !== 0) continue;
    if (/[A-Za-z_$]/.test(ch)) { if (word === null) word = i; }
    else if (word !== null) { names.push(attrs.slice(word, i)); word = null; }
  }
  if (word !== null) names.push(attrs.slice(word));
  return names;
}

export function missingDeployedWiring(files) {
  const declares = new Set();
  for (const { text } of files) {
    for (const match of text.matchAll(/(?:function|const)\s+([A-Z]\w*)\s*(?:\()?\s*\{([^}]{0,900}?)\}/g)) {
      if (/\bdeployed\b/.test(match[2])) declares.add(match[1]);
    }
  }
  const gaps = [];
  for (const { name, text } of files) {
    for (const match of text.matchAll(/<([A-Z]\w+)/g)) {
      if (!declares.has(match[1])) continue;
      const attrs = tagAttributes(text, match.index);
      if (/\{\s*\.\.\./.test(attrs)) continue;  // a spread caller may carry the flag already
      if (!attributeNames(attrs).includes('deployed')) gaps.push(`${name}: <${match[1]}>`);
    }
  }
  return gaps;
}

function sourceFiles(dir) {
  return readdirSync(dir)
    .filter(file => file.endsWith('.jsx'))
    .map(file => ({ name: file, text: readFileSync(join(dir, file), 'utf8') }));
}

test('a component that reads `deployed` is always handed it', () => {
  const gaps = missingDeployedWiring(sourceFiles(new URL('.', import.meta.url).pathname));
  assert.deepEqual(gaps, [], `these call sites leave the deployment flag at its default: ${gaps.join(', ')}`);
});

// Prove the checker is not vacuous: the same scan over a tree that forgot one prop must name it.
test('the wiring scan fails on a caller that drops the flag', () => {
  const files = [
    { name: 'Desk.jsx', text: 'export default function Desk({deployed=false,api}){return <Chat deployed={deployed}/>}' },
    { name: 'Chat.jsx', text: 'function Chat({deployed=false,api}){return <Models deployed={deployed}/>}' },
    { name: 'Models.jsx', text: 'function Models({deployed=false}){return null}' },
  ];
  assert.deepEqual(missingDeployedWiring(files), []);
  const broken = files.map(f => (f.name === 'Desk.jsx'
    ? { ...f, text: f.text.replace('<Chat deployed={deployed}/>', '<Chat api={api}/>') }
    : f));
  assert.deepEqual(missingDeployedWiring(broken), ['Desk.jsx: <Chat>']);
});

// The hole that hid a real defect: the flag reached a child written inside the caller's own
// attribute expression, so the caller itself never had to name it.
test('a flag on a child inside an expression does not clear its caller', () => {
  const files = [
    { name: 'Shell.jsx', text: 'function Shell({deployed=false}){return null}' },
    { name: 'Desk.jsx', text: 'function Desk({deployed}){return <Shell overlays={<Other deployed={deployed}/>}>x</Shell>}' },
    { name: 'Other.jsx', text: 'function Other({deployed=false}){return null}' },
  ];
  assert.deepEqual(missingDeployedWiring(files), ['Desk.jsx: <Shell>']);
});
