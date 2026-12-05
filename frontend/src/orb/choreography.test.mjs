import test from 'node:test';
import assert from 'node:assert/strict';
import {createOrbChoreography} from './choreography.js';

const close = (a,b,tolerance=1e-12) => assert.ok(Math.abs(a-b)<=tolerance,`${a} differs from ${b}`);
const assertFinitePose = pose => {
  for (const key of ['amount','focusAngle','spread','twist','breathing','phase','returnPulse']) {
    assert.ok(Number.isFinite(pose[key]),`${key} must be finite`);
  }
  for (const key of ['amount','spread','returnPulse']) assert.ok(pose[key]>=0&&pose[key]<=1,`${key} is normalized`);
  assert.ok(pose.breathing>=-1&&pose.breathing<=1);
  assert.ok(Math.abs(pose.twist)<=.22);
};

test('resting choreography is a visual clock, without an implied inspection or operation',()=>{
  const controller=createOrbChoreography();
  const first=controller.update(.1,{elapsed:2});
  const second=controller.update(.1,{elapsed:2.1});
  assert.equal(first.phase,2);
  assert.equal(second.phase,2.1);
  assert.notEqual(first.breathing,second.breathing);
  for(const pose of [first,second]){
    assertFinitePose(pose);
    assert.equal(pose.amount,0);
    assert.equal(pose.spread,0);
    assert.equal(pose.returnPulse,0);
    assert.equal(pose.selectedModule,null);
    assert.equal(pose.selectedRecord,null);
    assert.equal(Object.hasOwn(pose,'active'),false);
    assert.equal(Object.hasOwn(pose,'operation'),false);
  }
});

test('ambient pause freezes phase and breathing while explicit inspection can unfold',()=>{
  const controller=createOrbChoreography();
  const rest=controller.update(.1,{elapsed:4.25});
  const frozen=controller.update(5,{elapsed:99,paused:true});
  assert.deepEqual(frozen,rest);
  const opening=controller.update(.12,{elapsed:100,paused:true,openModule:'sources'});
  assert.equal(opening.phase,rest.phase);
  assert.equal(opening.breathing,rest.breathing);
  assert.ok(opening.amount>0&&opening.amount<1);
  assert.ok(opening.spread>0&&opening.spread<1);
  assert.equal(opening.selectedModule,'sources');
  const opened=controller.update(.6,{elapsed:101,paused:true,openModule:'sources'});
  assert.ok(opened.amount>opening.amount);
  assert.ok(opened.spread>opening.spread);
  const returning=controller.update(.12,{paused:true});
  assert.ok(returning.amount<opened.amount);
  assert.equal(returning.selectedModule,null);
  assert.equal(returning.phase,rest.phase);
});

test('inspection stages and focus movement depend on elapsed duration, not frame count',()=>{
  const single=createOrbChoreography();
  const multiple=createOrbChoreography();
  const options={paused:true,openModule:'revisions',hoverKey:'module:revisions'};
  const first=single.update(.6,options);
  let second;
  for(let i=0;i<60;i++) second=multiple.update(.01,options);
  for(const key of ['amount','focusAngle','spread','twist','breathing','phase','returnPulse']) close(first[key],second[key]);
  assert.equal(first.selectedModule,second.selectedModule);

  const returnedA=single.update(.59,{paused:true});
  let returnedB;
  for(let i=0;i<59;i++) returnedB=multiple.update(.01,{paused:true});
  for(const key of ['amount','focusAngle','spread','twist','breathing','phase','returnPulse']) close(returnedA[key],returnedB[key]);
});

test('the focus crosses the ±PI seam by the shortest angular path',()=>{
  const controller=createOrbChoreography({amount:1,focusAngle:3.24,selectedModule:'open_loops'});
  const first=controller.update(.08,{paused:true,openModule:'context'});
  // -.16 is equivalent to 6.123...; reaching it requires less than PI in the
  // positive direction from 3.24, rather than a negative 3.4-radian sweep.
  assert.ok(first.focusAngle>3.24);
  assert.ok(first.focusAngle<Math.PI*2-.16);
  const end=controller.update(10,{paused:true,openModule:'context'});
  close(end.focusAngle,Math.PI*2-.16);
  assert.equal(end.selectedModule,'context');
});

test('record-only inspection uses the front focus and valid modules take angle priority',()=>{
  const recordController=createOrbChoreography();
  const record=recordController.update(1,{selectedRecord:{id:'memory-17'},paused:true});
  assert.equal(record.selectedRecord,'memory-17');
  assert.equal(record.selectedModule,null);
  assert.equal(record.focusAngle,-.25);
  const module=recordController.update(10,{selectedRecord:'memory-17',openModule:'index',paused:true});
  assert.equal(module.selectedRecord,'memory-17');
  assert.equal(module.selectedModule,'index');
  close(module.focusAngle,1.86);
});

test('deselection has a bounded closing pulse that does not repeat at idle',()=>{
  const controller=createOrbChoreography();
  controller.update(2,{openModule:'activity',paused:true});
  const start=controller.update(0,{paused:true});
  assert.equal(start.returnPulse,0);
  assert.equal(start.selectedModule,null);
  const arrival=controller.update(.59,{paused:true});
  close(arrival.returnPulse,1);
  assert.ok(arrival.amount<.1);
  const settled=controller.update(1,{paused:true});
  assert.equal(settled.returnPulse,0);
  assert.equal(controller.update(100,{paused:true}).returnPulse,0);
  const reopened=controller.update(.3,{openModule:'activity',paused:true});
  assert.equal(reopened.returnPulse,0);
});

test('switching explicit modules restages the shared mechanism without closing it',()=>{
  const controller=createOrbChoreography();
  const opened=controller.update(10,{openModule:'context',elapsed:8.25});
  const start=controller.update(0,{openModule:'activity',paused:true});
  close(start.spread,opened.spread);
  close(start.amount,opened.amount);
  assert.equal(start.selectedModule,'activity');
  const halfway=controller.update(.275,{openModule:'activity',paused:true});
  close(halfway.spread,.65);
  assert.ok(halfway.focusAngle>start.focusAngle);
  assert.ok(halfway.amount>=start.amount);
  assert.equal(halfway.returnPulse,0);
  assert.equal(halfway.phase,opened.phase);
  assert.equal(halfway.breathing,opened.breathing);
  const arrived=controller.update(.275,{openModule:'activity',paused:true});
  close(arrived.spread,1);
  close(arrived.amount,1);
  const still=controller.update(4,{openModule:'activity',paused:true});
  close(still.spread,1);
  assert.equal(controller.snapshotMotion().handoffAge,null);
});

test('record-to-record and cross-kind inspection handoffs use the same shared envelope',()=>{
  for(const [before,after] of [
    [{selectedRecord:'memory-a'},{selectedRecord:'memory-b'}],
    [{openModule:'sources'},{selectedRecord:'memory-a'}],
    [{selectedRecord:'memory-a'},{openModule:'revisions'}],
  ]){
    const controller=createOrbChoreography();
    controller.update(10,{...before,paused:true});
    const handoff=controller.update(.275,{...after,paused:true});
    close(handoff.spread,.65);
    close(handoff.amount,1);
    assert.equal(handoff.selectedRecord,after.selectedRecord||null);
    assert.equal(handoff.selectedModule,after.openModule||null);
  }
});

test('handoff duration is frame-step independent and survives a paused scene rebuild',()=>{
  const first=createOrbChoreography(),second=createOrbChoreography();
  const options={openModule:'sources',paused:true};
  first.update(10,{openModule:'context',elapsed:3.2});
  second.update(10,{openModule:'context',elapsed:3.2});
  const oneStep=first.update(.18,options);
  let manySteps;
  for(let i=0;i<18;i++)manySteps=second.update(.01,options);
  for(const key of ['amount','focusAngle','spread','twist','breathing','phase','returnPulse'])close(oneStep[key],manySteps[key]);
  const snapshot=first.snapshotMotion();
  const restored=createOrbChoreography(snapshot);
  assert.deepEqual(restored.update(0,options),oneStep);
  assert.deepEqual(restored.snapshotMotion(),snapshot);
  assert.deepEqual(restored.update(.19,options),first.update(.19,options));
  for(let i=0;i<19;i++)second.update(.01,options);
  const finalSingle=first.update(.18,options);
  let finalMany;
  for(let i=0;i<18;i++)finalMany=second.update(.01,options);
  for(const key of ['amount','focusAngle','spread','twist','breathing','phase','returnPulse'])close(finalSingle[key],finalMany[key]);
  close(finalSingle.spread,1);
});

test('interrupted handoffs and explicit closing do not snap the shared clearance',()=>{
  const controller=createOrbChoreography();
  controller.update(10,{openModule:'context',paused:true});
  const previous=controller.update(.20,{openModule:'sources',paused:true});
  const interrupted=controller.update(0,{openModule:'index',paused:true});
  close(interrupted.spread,previous.spread);
  close(interrupted.amount,previous.amount);
  const dipped=controller.update(.275,{openModule:'index',paused:true});
  close(dipped.spread,.65);
  const closing=controller.update(0,{paused:true});
  close(closing.spread,dipped.spread);
  close(closing.amount,dipped.amount);
  const closed=controller.update(10,{paused:true});
  assert.ok(closed.amount<1e-12);
  assert.equal(closed.spread,0);
});

test('snapshot restoration preserves an in-flight opening and closing without a pose jump',()=>{
  const controller=createOrbChoreography();
  const options={openModule:'sources',selectedRecord:'memory-4',hoverKey:'module:sources',elapsed:6.3};
  const pose=controller.update(.23,options);
  const saved=controller.snapshotMotion();
  assert.equal(saved.version,1);
  const clone=createOrbChoreography(saved);
  assert.deepEqual(clone.update(0,{...options,paused:true}),pose);
  assert.deepEqual(clone.snapshotMotion(),saved);
  assert.deepEqual(clone.update(.12,{...options,elapsed:6.42}),controller.update(.12,{...options,elapsed:6.42}));

  const returning=controller.update(.42,{paused:true});
  const closing=createOrbChoreography(controller.snapshotMotion());
  assert.deepEqual(closing.update(0,{paused:true}),returning);
  assert.deepEqual(closing.update(.17,{paused:true}),controller.update(.17,{paused:true}));
});

test('malformed snapshots and inputs cannot produce non-finite or out-of-range poses',()=>{
  for(const saved of [null,undefined,{}, {amount:Infinity,phase:NaN,focusAngle:-Infinity,hoverAmount:3,returnAge:NaN,selectedModule:'invalid',selectedRecord:99}, {phase:Number.MAX_VALUE}]){
    const controller=createOrbChoreography(saved);
    for(const [delta,options] of [[NaN,{}],[Infinity,null],[-4,{elapsed:-3,openModule:'unknown'}],[.3,{elapsed:Infinity,selectedRecord:''}],[.3,{elapsed:1e6,hoverKey:22}],[.3,{openModule:{id:'context'},selectedRecord:{id:'memory'}}]]){
      assertFinitePose(controller.update(delta,options));
    }
    assertFinitePose(controller.update(Number.MAX_VALUE,{}));
  }
});
