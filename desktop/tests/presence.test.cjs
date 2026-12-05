'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createPresenceMonitor,idleStateToScreen}=require('../presence.cjs');

function fakePowerMonitor(state='active'){
  const handlers={};
  return {state,handlers,getSystemIdleState(){return this.state},
    on:(name,handler)=>{handlers[name]=handler},off:name=>{delete handlers[name]}};
}
function harness(state='active'){
  const monitor=fakePowerMonitor(state),seen=[];let poll=null;
  const presence=createPresenceMonitor({powerMonitor:monitor,report:next=>seen.push(next),
    setIntervalImpl:fn=>{poll=fn;return 7},clearIntervalImpl:()=>{poll=null}});
  return {monitor,seen,presence,poll:()=>poll?.()};
}
test('only a lock or an active session counts as a screen state',()=>{
  assert.equal(idleStateToScreen('locked'),'locked');
  assert.equal(idleStateToScreen('active'),'awake');
  for(const weak of ['idle','unknown',null,'suspended',''])assert.equal(idleStateToScreen(weak),null);
});
test('each change is reported once and a weak poll never undoes a hard event',()=>{
  const {monitor,seen,presence,poll}=harness('active');
  presence.start();
  assert.deepEqual(seen,['awake']);
  monitor.handlers['lock-screen']();
  monitor.handlers['lock-screen']();
  assert.deepEqual(seen,['awake','locked']);
  for(const weak of ['idle','unknown']){monitor.state=weak;poll();}
  assert.equal(presence.state(),'locked');
  monitor.handlers['unlock-screen']();
  assert.deepEqual(seen,['awake','locked','awake']);
  monitor.handlers['suspend']();
  assert.equal(presence.state(),'asleep');
  monitor.state='locked';poll();
  assert.equal(presence.state(),'locked');
});
test('teardown removes the listeners and silences anything still holding a handler',()=>{
  const {monitor,seen,presence}=harness('active');
  presence.start();
  const suspend=monitor.handlers['suspend'];
  presence.stop();
  assert.equal(monitor.handlers['suspend'],undefined);
  const before=seen.length;
  suspend();
  assert.equal(seen.length,before);
});
test('a machine or platform without the monitor stays unknown',()=>{
  const seen=[];
  createPresenceMonitor({powerMonitor:null,report:next=>seen.push(next)}).start();
  assert.deepEqual(seen,[]);
  const broken=fakePowerMonitor('active');
  broken.getSystemIdleState=()=>{throw new Error('app not ready')};
  const guarded=harness('active');
  guarded.monitor.getSystemIdleState=broken.getSystemIdleState;
  guarded.presence.start();
  assert.equal(guarded.presence.state(),null);
  assert.deepEqual(seen,[]);
});
