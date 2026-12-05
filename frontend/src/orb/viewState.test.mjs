import test from 'node:test';
import assert from 'node:assert/strict';
import {createOrbViewReporter,ORB_EDGE_MASK} from './viewState.mjs';

test('stationary camera does not report ambient movement as camera activity',()=>{
  const reporter=createOrbViewReporter({restDistance:12});
  assert.deepEqual(reporter.update(12,0,'initial'),{distance:12,zoomRatio:1,zoomed:false,reason:'initial'});
  for(let time=1;time<3000;time+=16)assert.equal(reporter.update(12,time),null);
});

test('continuous zoom reports at a bounded cadence but panel thresholds are immediate',()=>{
  const reporter=createOrbViewReporter({restDistance:12});
  reporter.update(12,0);
  assert.equal(reporter.update(11.9,16),null);
  assert.equal(reporter.update(11.8,119),null);
  assert.equal(reporter.update(11.7,120)?.zoomed,false);
  const entered=reporter.update(10.5,130,'gesture');
  assert.equal(entered.zoomed,true);
  assert.equal(entered.reason,'gesture');
  assert.equal(reporter.update(10.3,145),null);
  assert.equal(reporter.update(11.4,150,'reset')?.zoomed,false);
});

test('threshold hysteresis survives a renderer rebuild and a settling trackpad',()=>{
  let reporter=createOrbViewReporter({restDistance:12});
  assert.equal(reporter.update(10.5,0).zoomed,true);
  assert.equal(reporter.update(11,150).zoomed,true);
  reporter=createOrbViewReporter({restDistance:12,initialZoomed:reporter.snapshot().zoomed});
  assert.equal(reporter.update(11,0).zoomed,true);
  assert.equal(reporter.update(11.2,150).zoomed,true);
  assert.equal(reporter.update(11.4,170).zoomed,false);
  assert.equal(reporter.update(11.1,310).zoomed,false);
});

test('invalid readings never trigger panel motion or corrupt a valid snapshot',()=>{
  const reporter=createOrbViewReporter({restDistance:12});
  reporter.update(12,0);
  for(const value of[NaN,Infinity,0,-1,undefined])assert.equal(reporter.update(value,140),null);
  assert.equal(reporter.update(10,NaN),null);
  const snapshot=reporter.snapshot();snapshot.zoomed=true;
  assert.equal(reporter.snapshot().zoomed,false);
  assert.match(ORB_EDGE_MASK,/48px/);
});
