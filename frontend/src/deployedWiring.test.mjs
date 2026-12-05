import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// A prop a component reads but no caller passes is invisible in a unit test: the component
// renders its default and the screen quietly keeps the wrong sentences. This checks that every
// component declaring `deployed` is given it at every call site in the tree.
// Attributes of a JSX opening tag, read past newlines, braces and quoted strings.
export function tagAttributes(text, start) {
  let depth = 0;
  for (let i = text.indexOf('<', start); i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') { i = skipString(text, i, ch); continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    else if (ch === '>' && depth === 0) return text.slice(start, i);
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
      if (/\bdistributed\b|\{\s*\.\.\./.test(attrs)) continue;
      if (!/\bdeployed=/.test(attrs)) gaps.push(`${name}: <${match[1]}>`);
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
