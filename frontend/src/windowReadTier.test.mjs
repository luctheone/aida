import test from 'node:test';
import assert from 'node:assert/strict';
import {windowReadLine} from './windowReadTier.mjs';

// The sheet's one line about macOS consent. Each state must say what AIDA can do now, and a build or a
// permission that cannot read controls must never be described as if it could.

test('a build without the helper says so instead of offering a window', () => {
  const line = windowReadLine({installed: false, read: 'tree', permission: 'granted'});
  assert.match(line, /no window helper/);
  assert.match(line, /cannot read or control/);
});

test('the control tier states text reading and treats a picture as the exception', () => {
  const line = windowReadLine({installed: true, read: 'tree', permission: 'granted'});
  assert.match(line, /names, roles and positions/);
  assert.match(line, /only when a control list cannot show something/);
  assert.doesNotMatch(line, /settings → privacy/i, 'a working grant needs no repair steps');
});

test('a withheld window with readable menus is its own tier', () => {
  const line = windowReadLine({installed: true, read: 'menu', permission: 'granted'});
  assert.match(line, /read this app’s menus as text/);
  assert.match(line, /not the contents of its window/);
  assert.doesNotMatch(line, /reads the controls of a shared window/);
});

test('the picture tier names its own cost', () => {
  const line = windowReadLine({installed: true, read: 'pixels', permission: 'granted'});
  assert.match(line, /more tokens/);
  assert.match(line, /look again after every action/);
});

test('accessibility and screen recording each get their own refusal', () => {
  const denied = windowReadLine({installed: true, read: 'blocked', permission: 'denied'});
  const restricted = windowReadLine({installed: true, read: 'blocked', permission: 'restricted'});
  assert.match(denied, /not allowed in macOS Accessibility/);
  assert.match(restricted, /not granted screen capture/);
  assert.notEqual(denied, restricted, 'one refusal is absent, the other is narrowed');
  for (const line of [denied, restricted]) {
    assert.match(line, /separate permission needed only for screenshots/);
    assert.doesNotMatch(line, /grant made for an earlier build/, 'a permission refusal does not diagnose its cause');
    assert.doesNotMatch(line, /reads the controls|as a picture but not/, 'a refusal cannot claim a read tier');
  }
});

test('an unchecked state reports its own error or admits it has not looked', () => {
  assert.equal(windowReadLine({installed: true, read: 'blocked', permission: 'unknown', error: 'The helper timed out.'}), 'The helper timed out.');
  assert.match(windowReadLine({installed: true, read: 'blocked', permission: 'unknown'}), /has not checked/);
  assert.match(windowReadLine(undefined), /has not checked/);
});

test('no tier sentence is reused for another', () => {
  const lines = [
    windowReadLine({installed: false}),
    windowReadLine({installed: true, read: 'tree', permission: 'granted'}),
    windowReadLine({installed: true, read: 'menu', permission: 'granted'}),
    windowReadLine({installed: true, read: 'pixels', permission: 'granted'}),
    windowReadLine({installed: true, read: 'blocked', permission: 'denied'}),
    windowReadLine({installed: true, read: 'blocked', permission: 'restricted'}),
    windowReadLine({installed: true, read: 'blocked', permission: 'unknown'}),
  ];
  assert.equal(new Set(lines).size, lines.length);
});

test('accessibility alone allows a control read without promising every app exposes one',()=>{
 const line=windowReadLine({installed:true,read:'unread',permission:'granted'});
 assert.match(line,/Share a window to read/);assert.match(line,/only needed for screenshots/);
});
