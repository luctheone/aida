'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createStartupProgress } = require('../startup-progress.cjs');

function fixture() {
  const published = [], tasks = new Map();
  let id = 0;
  const progress = createStartupProgress(phase => published.push(phase), {
    schedule(fn, ms) { const handle = ++id; tasks.set(handle, { fn, ms }); return handle; },
    cancel(handle) { tasks.delete(handle); }
  });
  const tick = () => { const queued = [...tasks.values()]; tasks.clear(); queued.forEach(task => task.fn()); };
  return { progress, published, tasks, tick };
}

test('a prolonged Keychain operation changes the splash without claiming a visible prompt', () => {
  const { progress, published, tasks, tick } = fixture();
  progress.set('opening-keychain');
  assert.deepEqual(published, ['opening-keychain']);
  assert.equal([...tasks.values()][0].ms, 8000);
  tick();
  assert.deepEqual(published, ['opening-keychain', 'waiting-keychain']);
});

test('successful progress or shutdown cancels the delayed Keychain label', () => {
  const { progress, published, tasks, tick } = fixture();
  progress.set('opening-keychain');
  progress.set('starting-memory');
  assert.equal(tasks.size, 0);
  tick();
  assert.deepEqual(published, ['opening-keychain', 'starting-memory']);
  progress.set('opening-keychain');
  progress.dispose();
  tick();
  progress.set('opening-workspace');
  assert.deepEqual(published, ['opening-keychain', 'starting-memory', 'opening-keychain']);
  assert.throws(() => progress.set('any backend text'), /Unknown startup phase/);
});

test('startup preload exposes only a validated read-only phase subscription', () => {
  let api, listener;
  const electron = {
    contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'aidaStartup'); api = value; } },
    ipcRenderer: { on(channel, callback) { assert.equal(channel, 'aida:startup-phase'); listener = callback; } }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../startup-preload.cjs'), 'utf8'), {
    require(name) { assert.equal(name, 'electron'); return electron; }
  });
  assert.deepEqual(Object.keys(api), ['onPhase']);
  assert.equal(Object.isFrozen(api), true);
  const phases = [];
  api.onPhase(phase => phases.push(phase));
  listener({ secret: 'not exposed' }, 'waiting-keychain');
  listener({}, 'private raw payload');
  listener({}, { phase: 'starting-memory' });
  assert.deepEqual(phases, ['waiting-keychain']);
});

test('splash renders fixed plain text and conditional OS guidance, without a password field', () => {
  let update;
  const elements = Object.fromEntries(['phase-title', 'phase-detail', 'phase-note'].map(id => [id, { textContent: '' }]));
  const document = { documentElement: { dataset: {} }, getElementById(id) { return elements[id]; } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../splash.js'), 'utf8'), {
    window: { aidaStartup: { onPhase(callback) { update = callback; } } }, document
  });
  update('waiting-keychain');
  assert.equal(elements['phase-title'].textContent, 'Finishing a one-time upgrade');
  assert.match(elements['phase-note'].textContent, /Keychain prompt directly on your Mac/);
  assert.match(elements['phase-note'].textContent, /Never enter your Mac password in AIDA or a chat/);
  update('__proto__');
  assert.equal(elements['phase-title'].textContent, 'Finishing a one-time upgrade');
  update('starting-memory');
  assert.equal(elements['phase-title'].textContent, 'Opening your memory');
  const html = fs.readFileSync(path.join(__dirname, '../splash.html'), 'utf8');
  assert.doesNotMatch(html, /<input|<form/i);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /script-src 'self'/);
});
