import test from 'node:test';
import assert from 'node:assert/strict';
import {keyAction, allowsGlobalKey, recallLast, fieldClaims} from './codexKeys.mjs';
import {readFileSync} from 'node:fs';

const key = (k, modifiers = {}) => ({key: k, ...modifiers, preventDefault(){ this.defaultPrevented = true }});

test('Enter sends and Shift+Enter is only a newline', () => {
  assert.equal(keyAction(key('Enter'), {}), 'send');
  assert.equal(keyAction(key('Enter', {shiftKey: true}), {}), 'newline');
  assert.equal(keyAction(key('Enter'), {busy: true}), 'send');
});

test('Cmd+Enter steers a live turn and sends an idle one', () => {
  assert.equal(keyAction(key('Enter', {metaKey: true}), {busy: true}), 'steer');
  assert.equal(keyAction(key('Enter', {metaKey: true}), {busy: false}), 'send');
  // Ctrl counts on a Mac keyboard with no Cmd, so the chord is not unreachable on another layout.
  assert.equal(keyAction(key('Enter', {ctrlKey: true}), {busy: true}), 'steer');
  // Mid-composition the IME owns the chord, so ⌘Enter cannot send half a word.
  assert.equal(keyAction(key('Enter', {metaKey: true}), {busy: true, composing: true}), '');
  assert.equal(keyAction({key: 'Enter', metaKey: true, isComposing: true}, {busy: true}), '');
});

test('Escape stops a run and claims nothing while idle', () => {
  assert.equal(keyAction(key('Escape'), {busy: true}), 'stop');
  assert.equal(keyAction(key('Escape'), {busy: false}), '');
});

test('the bare Cmd chords belong to the app and the shifted ones belong to nobody here', () => {
  assert.equal(keyAction(key('k', {metaKey: true}), {}), 'models');
  assert.equal(keyAction(key('b', {metaKey: true}), {}), 'sidebar');
  assert.equal(keyAction(key('n', {metaKey: true}), {busy: false}), 'new');
  // A new chat cannot be opened onto a running turn, so the key says nothing rather than splitting
  // the conversation out from under it.
  assert.equal(keyAction(key('n', {metaKey: true}), {busy: true}), '');
  assert.equal(keyAction(key('K', {metaKey: true, shiftKey: true}), {}), '');
  assert.equal(keyAction(key('t', {metaKey: true}), {}), '');
});

test('an unhandled Cmd chord never reaches the plain-key rules', () => {
  // Cmd+Escape is macOS' own; reading it as "stop" would interrupt a run while the user did something
  // else entirely.
  assert.equal(keyAction(key('Escape', {metaKey: true}), {busy: true}), '');
});

test('composing text owns Enter until the IME is done with it', () => {
  assert.equal(keyAction(key('Enter'), {composing: true}), '');
  assert.equal(keyAction({key: 'Enter', isComposing: true}, {}), '');
});

test('ArrowUp recalls the last prompt only from an untouched field', () => {
  assert.equal(keyAction(key('ArrowUp'), {hasText: false}), 'history');
  assert.equal(keyAction(key('ArrowUp'), {hasText: true}), '');
  assert.deepEqual(recallLast('', ['patch the config', 'run the tests']), 'patch the config');
  assert.equal(recallLast('mid-sentence', ['older prompt']), null);
  assert.equal(recallLast('   ', ['  ', 'real prompt']), 'real prompt');
  assert.equal(recallLast('', []), null);
});

test('a modal sheet lets only Escape through to the app keys', () => {
  assert.equal(allowsGlobalKey(key('n', {metaKey: true}), {modalOpen: true}), false);
  assert.equal(allowsGlobalKey(key('k', {metaKey: true}), {modalOpen: true}), false);
  assert.equal(allowsGlobalKey(key('Escape'), {modalOpen: true}), true);
  assert.equal(allowsGlobalKey(key('n', {metaKey: true}), {modalOpen: false}), true);
  assert.equal(allowsGlobalKey(undefined, {modalOpen: true}), false);
});

test('a keydown someone else already handled is not run twice', () => {
  const handled = key('Enter');
  handled.defaultPrevented = true;
  assert.equal(keyAction(handled, {}), '');
  assert.equal(keyAction(null, {}), '');
});

test('the field claims only the keys it answers, so a window chord still arrives', () => {
  // AgentView's order: the textarea's keydown runs first, then the window's. Whatever the field claims
  // it prevents, and a prevented key reads as nothing below — which is how ⌘K opened no picker.
  const press = event => {
    if (fieldClaims(keyAction(event, {busy: false, hasText: true}))) event.preventDefault();
    return {action: keyAction(event, {busy: false}), prevented: event.defaultPrevented === true};
  };
  for (const [k, action] of [['k', 'models'], ['b', 'sidebar'], ['n', 'new']]) {
    const seen = press(key(k, {metaKey: true}));
    assert.equal(seen.prevented, false, `Cmd+${k.toUpperCase()} must not be prevented above the window`);
    assert.equal(seen.action, action);
  }
  // Enter is the field's own: it prevents, and the window must not send a second time.
  const sent = press(key('Enter'));
  assert.equal(sent.prevented, true);
  assert.equal(sent.action, '');
  // Shift+Enter is the textarea's default behaviour, so nobody may claim it.
  assert.equal(fieldClaims('newline'), false);
  assert.equal(fieldClaims(''), false);
  assert.equal(fieldClaims('send'), true);
});

// The chords have two owners on one `document`, and `keyAction` reads an already-prevented key as
// nothing. So registration order decides the winner — which is how ⌘K ended up dead in the harness
// while WorkspaceShell's search sheet stole it. This pins the resolution, not the prose: the harness
// listens on capture and stops propagation, and the shell keeps answering search from the bubble
// phase so Desk and Board still get their ⌘K.
test('the harness answers window chords on capture, ahead of the shell search sheet', () => {
  const view = readFileSync(new URL('./AgentView.jsx', import.meta.url), 'utf8');
  const shell = readFileSync(new URL('./WorkspaceShell.jsx', import.meta.url), 'utf8');
  const start = view.indexOf("closest?.('.agent-harness'))return;");
  assert.ok(start > 0, 'the harness effect must gate on its own surface');
  const effect = view.slice(start, view.indexOf('document.addEventListener', start) + 400);
  assert.match(effect, /addEventListener\('keydown',key,true\)/, 'the harness chord listener must be capture-phase');
  assert.match(effect, /stopPropagation\(\)/, 'the harness must stop a chord it answered');
  const from = shell.indexOf("toLowerCase()==='k'"), to = shell.indexOf('},[searchContent]);');
  // A missing anchor would otherwise slice to -1 and silently read the whole file.
  assert.ok(from > 0 && to > from, 'the shell must still own a search chord effect');
  const search = shell.slice(from, to);
  assert.match(search, /addEventListener\('keydown',key\);/, 'the shell search chord must stay a bubble listener');
  assert.doesNotMatch(search, /addEventListener\('keydown',key,true\)/, 'the shell must not take the capture phase');
  assert.doesNotMatch(search, /stopPropagation/, 'the shell must not interrupt the capture listener');
});
