import test from 'node:test';
import assert from 'node:assert/strict';
import {describePresence,PRESENCE_POLICY} from './presenceModel.mjs';

test('a missing wrapper report stays unreported instead of inventing a screen state',()=>{
  const at=describePresence({attended:true,reason:'You are at this Mac.'});
  assert.equal(at.attended,true);
  assert.equal(at.label,'At this Mac');
  assert.equal(at.screen,'Not reported');
  assert.equal(at.lid,'Not reported');
  assert.deepEqual(at.surfaces,[]);
});

test('each hard signal gets its own short chip label',()=>{
  assert.equal(describePresence({attended:false,screen:'locked'}).label,'Screen locked');
  assert.equal(describePresence({attended:false,screen:'asleep'}).label,'Asleep');
  assert.equal(describePresence({attended:false,lid:false}).label,'Lid closed');
  assert.equal(describePresence({attended:false}).label,'Unattended');
  assert.equal(describePresence({attended:false,screen:'locked',lid:false}).label,'Screen locked',
    'the screen signal is the one a lock produces while the lid stays open');
});

test('shared surfaces are listed only when the wrapper named a target',()=>{
  const status=describePresence({shared:{browser:'tab-1',computer:null}});
  assert.deepEqual(status.surfaces,['browser']);
});

test('the policy states tool withdrawal, parked approvals and no power changes',()=>{
  const copy=PRESENCE_POLICY.join(' ');
  assert.match(copy,/command, browser and window tools are withdrawn/);
  assert.match(copy,/expires/);
  assert.match(copy,/does not change sleep, display or power settings/);
  assert.match(copy,/Quitting AIDA stops every run/);
  assert.doesNotMatch(copy,/hypnagogia/, 'the copy is generic, not about one named app');
});

test('a deployment labels its own session instead of claiming a Mac',()=>{
  assert.equal(describePresence({attended:true},true).label,'This session is open');
  assert.equal(describePresence({attended:false},true).label,'Session idle');
  assert.equal(describePresence({attended:true,screen:'locked'},true).label,'This session is open',
    'a deployment never reports this browser visitor as asleep');
  assert.equal(describePresence({attended:true},false).label,'At this Mac');
});
