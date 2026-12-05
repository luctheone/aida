import test from 'node:test';
import assert from 'node:assert/strict';
import {toolBlockReason, toolSwitchState, resumedSwitchOn, resumedToolsOn} from './agentToolSwitch.mjs';

const record = (overrides = {}) => ({state: {tools_enabled: true, selected_folder: '/work/repo', ...overrides}});

test('an unread permission record is never reported as a refusal', () => {
  assert.equal(toolBlockReason({permissions: undefined}), 'reading');
  assert.equal(toolBlockReason({permissions: {state: null}}), 'reading');
  const first = toolSwitchState({permissions: {state: null}, supportsTools: true});
  assert.equal(first.block, 'reading');
  assert.equal(first.allowed, false);
  assert.equal(first.line, '');
  assert.match(first.title, /Reading your agent tool settings/);
});

test('permissions and folder each name their own fix', () => {
  assert.equal(toolBlockReason({permissions: record({tools_enabled: false})}), 'permissions');
  assert.equal(toolBlockReason({permissions: record({selected_folder: null})}), 'folder');
  assert.match(toolSwitchState({permissions: record({tools_enabled: false})}).title, /in Permissions first/);
  assert.match(toolSwitchState({permissions: record({selected_folder: null})}).title, /coding folder or share a tab\/window in Permissions/);
});

test('a responder that carries no tools blocks the switch and routes to Models', () => {
  const blocked = toolSwitchState({permissions: record(), supportsTools: false});
  assert.equal(blocked.block, 'responder');
  assert.equal(blocked.route, 'models');
  assert.equal(blocked.allowed, false);
  assert.match(blocked.line, /carries no AIDA tools/);
});

test('an unknown capability waits instead of refusing', () => {
  assert.equal(toolBlockReason({permissions: record(), supportsTools: undefined}), 'available');
  assert.equal(toolSwitchState({permissions: record()}).block, '');
});

test('the off switch describes the run, not Permissions', () => {
  const off = toolSwitchState({permissions: record(), supportsTools: true, toolsOn: false});
  assert.equal(off.allowed, true);
  assert.equal(off.line, '');
  assert.equal(off.title, 'Off for this run — click to let it use AIDA tools on this Mac.');
  assert.match(toolSwitchState({permissions: record(), supportsTools: true, toolsOn: true}).title, /may use AIDA tools/);
});

test('a reopened thread reads the way its last run actually ran', () => {
  const turn = toolsOn => ({role: 'assistant', toolsOn});
  assert.equal(resumedToolsOn([turn(true)]), true);
  assert.equal(resumedToolsOn([turn(false), turn(true)]), true, 'the last run wins, not an older one');
  assert.equal(resumedToolsOn([turn(false)]), false);
  assert.equal(resumedToolsOn([], null), false, 'a fresh thread starts off');
  assert.equal(resumedToolsOn([{role: 'user', toolsOn: true}], null), false, 'only run records count');
  assert.equal(resumedToolsOn([turn(false)], true), true, 'an explicit choice wins over the record');
  assert.equal(resumedToolsOn([turn(true)], false), false, 'an explicit choice wins over the record');
});

test('every composer switch restores from its own record', () => {
  const run = memory => ({role: 'assistant', memoryOn: memory});
  assert.equal(resumedSwitchOn([run(true)], null, 'memoryOn'), true);
  assert.equal(resumedSwitchOn([run(false)], null, 'memoryOn'), false);
  assert.equal(resumedSwitchOn([], null, 'memoryOn'), false, 'a fresh thread starts every switch off');
  assert.equal(resumedSwitchOn([run(false)], true, 'memoryOn'), true, 'an explicit choice wins over the record');
  // The record key is named, never guessed: one switch's field cannot leak into another's.
  assert.equal(resumedSwitchOn([{role: 'assistant', protectedOn: true}], null, 'memoryOn'), false);
  assert.equal(resumedSwitchOn([{role: 'assistant', memoryOn: true}], null, 'protectedOn'), false);
  assert.equal(resumedToolsOn([{role: 'assistant', memoryOn: true}], null), false,
    'the Tools wrapper still reads toolsOn, not memory');
});


test('a shared native surface needs its capability, but no coding folder',()=>{
  const permissions=record({selected_folder:null,computer_use:true,browser_use:false});
  assert.equal(toolSwitchState({permissions,shared:{computer:'window-1'},supportsTools:true}).allowed,true);
  assert.equal(toolSwitchState({permissions,shared:{browser:'tab-1'},supportsTools:true}).allowed,false);
  assert.equal(toolSwitchState({permissions,shared:{computer:'window-1'},supportsTools:false}).route,'models');
  assert.equal(toolSwitchState({permissions:record({selected_folder:null,browser_use:true}),shared:{browser:'tab-1'}}).allowed,true);
  assert.equal(toolSwitchState({permissions:record({tools_enabled:false,selected_folder:null,computer_use:true}),shared:{computer:'win'}}).allowed,false);
});
