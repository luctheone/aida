import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeStatusLine} from './nativeStatusLine.mjs';

test('a window action names the window, not the AIDA app', () => {
  assert.equal(nativeStatusLine({tool: 'computer_inspect', title: 'Read window controls'}),
    'Doing “Read window controls” in the shared Mac window.');
  assert.match(nativeStatusLine({tool: 'computer_write', title: 'Type in window field'}), /shared Mac window/);
});

test('a tab action names the tab', () => {
  assert.equal(nativeStatusLine({tool: 'browser_click', title: 'Click browser control'}),
    'Doing “Click browser control” in the shared browser tab.');
});

test('a parked count with no tool row yet still says who is working', () => {
  // /api/agent/status reports a count; the run's own event names the tool. Between the two, the line
  // must not claim a window or a tab the record has not identified.
  assert.equal(nativeStatusLine(null), 'Waiting for the AIDA app on this Mac to finish a window or tab action.');
  assert.equal(nativeStatusLine(undefined), 'Waiting for the AIDA app on this Mac to finish a window or tab action.');
});
