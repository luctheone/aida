import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createEyeGazeController} from './gaze.js';
import {buildNucleus} from './nucleus.js';

const close=(actual,expected,tolerance=1e-10)=>assert.ok(Math.abs(actual-expected)<tolerance,`${actual} differs from ${expected}`);
const finitePose=pose=>{
  for(const name of ['x','y','pupilX','pupilY','bodyX','bodyY','engagement','blink','ambientPhase','curiosity','reach','stretchX','stretchY'])assert.ok(Number.isFinite(pose[name]),`${name} must be finite`);
  assert.ok(Math.abs(pose.x)<=1&&Math.abs(pose.y)<=1);
  assert.ok(Math.abs(pose.pupilX)<=1&&Math.abs(pose.pupilY)<=1);
  assert.ok(pose.engagement>=0&&pose.engagement<=1&&pose.blink>=0&&pose.blink<=1);
  assert.ok(pose.curiosity>=0&&pose.curiosity<=1&&pose.reach>=0&&pose.reach<=1);
  assert.ok(Math.hypot(pose.bodyX,pose.bodyY)<=1+1e-12);
};
const advance=(gaze,start,duration,input={},rate=120)=>{
  const frames=Math.round(duration*rate);let pose;
  for(let i=0;i<frames;i++)pose=gaze.update(duration/frames,{...input,elapsed:start+(i+1)*duration/frames});
  return pose;
};
const release=object=>{
  const geometries=new Set(),materials=new Set();
  object.traverse(child=>{if(child.geometry)geometries.add(child.geometry);if(child.material)materials.add(child.material)});
  geometries.forEach(geometry=>geometry.dispose());materials.forEach(material=>material.dispose());
};

test('ambient gaze makes discrete unequal glances with real dwells and returns',()=>{
  const gaze=createEyeGazeController();
  const early=gaze.update(0,{elapsed:1}),held=gaze.update(0,{elapsed:4.4});
  close(early.x,held.x);close(early.y,held.y);
  const glance=gaze.update(0,{elapsed:5.9}),dwell=gaze.update(0,{elapsed:5.99});
  close(glance.x,dwell.x);close(glance.y,dwell.y);
  assert.ok(Math.hypot(glance.x-early.x,glance.y-early.y)>.4);
  const readjusted=gaze.update(0,{elapsed:6.4});
  assert.ok(Math.hypot(readjusted.x-glance.x,readjusted.y-glance.y)>.02);
  assert.ok(Math.hypot(readjusted.x-glance.x,readjusted.y-glance.y)<.08);
  const secondDwell=gaze.update(0,{elapsed:6.5});
  close(readjusted.x,secondDwell.x);close(readjusted.y,secondDwell.y);
  const returned=gaze.update(0,{elapsed:8.1});
  close(returned.x,early.x);close(returned.y,early.y);
  const later=gaze.update(0,{elapsed:23.5});
  assert.ok(later.x<0&&glance.x>0);
  assert.equal(glance.focusKind,'ambient');
  assert.equal(Object.hasOwn(glance,'active'),false);
});

test('the cursor gets an occasional glance on the ambient clock, never attention just for entering',()=>{
  const gaze=createEyeGazeController(),cursor={x:.8,y:.35,active:true};
  const first=gaze.update(.3,{elapsed:.3,cursor});
  assert.equal(first.focusKind,'ambient');assert.equal(first.curiosity,0);assert.equal(first.bodyX,0);
  gaze.update(.2,{elapsed:.5});
  const reentered=gaze.update(.2,{elapsed:.7,cursor:{...cursor,x:-.8}});
  assert.equal(reentered.focusKind,'ambient');assert.equal(reentered.curiosity,0);
  const second=advance(gaze,.7,8.2,{cursor});
  assert.equal(second.focusKind,'cursor');assert.ok(second.engagement>.6&&second.reach>.7);
  const focused=gaze.update(.6,{elapsed:9.5,cursor,focus:{x:-.7,y:.2,kind:'record'}});
  assert.equal(focused.focusKind,'record');assert.ok(focused.x<-.45&&focused.y>.1);
  assert.equal(focused.curiosity,0);
});

test('cursor motion and reentry cannot steer or prolong a sampled glance',()=>{
  const a=createEyeGazeController(),b=createEyeGazeController(),right={x:.8,y:.35,active:true};
  advance(a,0,8.9,{cursor:right});advance(b,0,8.9,{cursor:right});
  for(let i=0;i<480;i++){
    const elapsed=8.9+(i+1)/120;
    const original=a.update(1/120,{elapsed,cursor:right});
    const moved=b.update(1/120,{elapsed,cursor:{x:i%2?-1:1,y:i%3?-1:1,active:i%4!==0}});
    assert.deepEqual(moved,original,'A sampled look must not track later mouse positions or entry events');
  }
  const released=a.update(0,{elapsed:13});
  assert.equal(released.focusKind,'ambient');assert.equal(released.curiosity,0);assert.equal(released.reach,0);
  assert.ok(released.x<0,'The eye resumes its own next ambient glance');
});

test('free cursor movement has no steering effect between curiosity episodes',()=>{
  const ambient=createEyeGazeController(),withCursor=createEyeGazeController();
  for(let i=0;i<960;i++){
    const elapsed=(i+1)/120;
    const expected=ambient.update(1/120,{elapsed});
    const actual=withCursor.update(1/120,{elapsed,cursor:{x:Math.sin(i*.14),y:Math.cos(i*.09),active:i%19!==0}});
    assert.deepEqual(actual,expected);
  }
});

test('an absent cursor misses the current curiosity window instead of triggering a look on arrival',()=>{
  const gaze=createEyeGazeController(),baseline=createEyeGazeController();
  advance(gaze,0,8.8);advance(baseline,0,8.8);
  const missed=advance(gaze,8.8,.4,{cursor:{x:.9,y:-.5,active:true}});
  const expected=advance(baseline,8.8,.4);
  assert.equal(missed.curiosity,0);assert.equal(missed.focusKind,'ambient');assert.deepEqual(missed,expected);
  const next=advance(gaze,9.2,22,{cursor:{x:.9,y:-.5,active:true}});
  assert.equal(next.focusKind,'cursor');assert.ok(next.curiosity>.8&&next.reach>.7);
});

test('pause holds autonomous motion even mid-glance; explicit selected context still responds',()=>{
  const gaze=createEyeGazeController();
  advance(gaze,0,8.9,{cursor:{x:.8,y:.35,active:true}});
  const before=gaze.update(0,{paused:true});
  const restored=createEyeGazeController(gaze.snapshotMotion());
  const frozen=gaze.update(3,{elapsed:90,paused:true,cursor:{x:-.9,y:-.5,active:true}});
  assert.deepEqual(frozen,before);
  assert.deepEqual(restored.update(3,{elapsed:90,paused:true,cursor:{x:-.9,y:-.5,active:true}}),before);
  const selected=gaze.update(.5,{elapsed:100,paused:true,focus:{x:-.6,y:-.5,kind:'module'}});
  assert.ok(selected.x<-.4&&selected.y<-.3);
  assert.equal(selected.ambientPhase,before.ambientPhase);
  assert.equal(selected.focusKind,'module');
});

test('constant user inputs ease independently of frame count and restore without a jump',()=>{
  const options={paused:true,focus:{x:.54,y:-.35,kind:'module'}};
  const single=createEyeGazeController(),many=createEyeGazeController();
  const once=single.update(.6,options);let repeated;
  for(let i=0;i<60;i++)repeated=many.update(.01,options);
  for(const key of ['x','y','pupilX','pupilY','engagement','blink','ambientPhase'])close(once[key],repeated[key]);
  const restored=createEyeGazeController(single.snapshotMotion());
  const expected=single.update(0,options),actual=restored.update(0,options);
  assert.deepEqual(actual,expected);
  assert.deepEqual(restored.snapshotMotion(),single.snapshotMotion());
});

test('the independent optic leads the heavier housing and settles without continued jitter',()=>{
  const gaze=createEyeGazeController(),options={paused:true,focus:{x:.95,y:-.6,kind:'record'}};
  const leading=gaze.update(.08,options);
  assert.ok(leading.pupilX-leading.x>.15);
  assert.ok(leading.y-leading.pupilY>.10);
  for(let i=0;i<120;i++)gaze.update(.1,options);
  const held=gaze.update(0,options);
  close(held.x,held.pupilX);close(held.y,held.pupilY);
  assert.deepEqual(gaze.update(5,options),held);
  const moved=gaze.update(.08,{...options,focus:{x:-.8,y:.5,kind:'record'}});
  assert.ok(moved.pupilX<moved.x-.2&&moved.pupilY>moved.y+.1);
  assert.equal(moved.ambientPhase,held.ambientPhase);
});

test('ambient whole-eye motion is stable across ordinary display frame rates',()=>{
  const slow=createEyeGazeController(),fast=createEyeGazeController();
  for(const [start,duration]of[[0,5.9],[5.9,.5],[6.4,1.5],[7.9,4.4],[12.3,2]]){
    const a=advance(slow,start,duration,{},30),b=advance(fast,start,duration,{},120);
    for(const key of['x','y','pupilX','pupilY','bodyX','bodyY','reach'])close(a[key],b[key],.025);
  }
});

test('the controller keeps only bounded direction and presentation state, never supplied context text',()=>{
  const gaze=createEyeGazeController({phase:NaN,x:Infinity,y:-Infinity,focus:{x:NaN,y:Infinity,kind:'secret'},unexpected:'private body'});
  for(const [delta,options]of [[NaN,null],[Infinity,{}],[-3,{elapsed:-4}],[.2,{cursor:{x:Infinity,y:NaN,active:true},focus:{x:-10,y:12,kind:'record',id:'private-id',text:'private body'}}],[1e308,{elapsed:1e308}]])finitePose(gaze.update(delta,options));
  const saved=JSON.stringify(gaze.snapshotMotion());
  assert.ok(!saved.includes('private body')&&!saved.includes('private-id')&&!saved.includes('unexpected'));
});

test('the mechanical eye has finite physical geometry and input-driven lens/diaphragm motion',()=>{
  const nucleus=buildNucleus(),gaze=createEyeGazeController();
  try{
    const eye=nucleus.getObjectByName('nucleus-mechanical-eye'),lens=nucleus.getObjectByName('eye-smoked-optical-aperture');
    const gimbal=nucleus.getObjectByName('eye-lens-gimbal'),blade=nucleus.getObjectByName('eye-diaphragm-blade-1');
    assert.ok(eye&&lens&&gimbal&&blade);assert.equal(eye.userData.notACamera,true);
    const facing=new THREE.Quaternion().setFromEuler(new THREE.Euler(.23,-.35,.1));
    const pose=gaze.update(1,{paused:true,focus:{x:.7,y:-.3,kind:'record'}});
    nucleus.userData.update(3,false,0,{gaze:pose,eyeFacing:facing});
    assert.ok(gimbal.rotation.x>.03&&gimbal.rotation.y>.05);
    close(1-Math.abs(eye.quaternion.dot(facing)),0);
    const open=lens.scale.x;
    nucleus.userData.update(3,false,0,{gaze:{...pose,blink:1},eyeFacing:facing});
    assert.ok(lens.scale.x<open*.1&&blade.position.x<-.1);
    const frozen=[];nucleus.updateMatrixWorld(true);nucleus.traverse(object=>frozen.push(...object.matrixWorld.elements));
    nucleus.userData.update(3,false,0,{gaze:{...pose,blink:1},eyeFacing:facing});
    const again=[];nucleus.updateMatrixWorld(true);nucleus.traverse(object=>again.push(...object.matrixWorld.elements));
    assert.deepEqual(again,frozen);
    nucleus.traverse(object=>{
      for(const name of ['position','instanceStart','instanceEnd']){
        const values=object.geometry?.attributes[name]?.array;
        if(values)assert.ok([...values].every(Number.isFinite));
      }
    });
    assert.equal(nucleus.userData.eyeState.focusKind,'record');
  }finally{release(nucleus)}
});

test('larger yaw/pitch and independent pupil excursion remain inside the physical lens and housing',()=>{
  const nucleus=buildNucleus();
  try{
    const gimbal=nucleus.getObjectByName('eye-lens-gimbal'),lens=nucleus.getObjectByName('eye-smoked-optical-aperture');
    const optic=nucleus.getObjectByName('eye-inner-optic-carriage'),housing=nucleus.getObjectByName('eye-dark-aperture-housing');
    assert.ok(optic);
    let maximumTravel=0;
    for(const x of[-1,-.5,0,.5,1])for(const y of[-1,-.5,0,.5,1]){
      nucleus.userData.update(3,false,0,{gaze:{x,y,pupilX:x,pupilY:y,engagement:1,blink:0}});
      nucleus.updateMatrixWorld(true);
      maximumTravel=Math.max(maximumTravel,Math.hypot(optic.position.x,optic.position.y));
      // Check the rendered optic's vertices in lens coordinates rather than
      // trusting descriptive travel metadata or only its centre point.
      optic.traverse(object=>{
        const positions=object.geometry?.getAttribute('position');
        if(!positions)return;
        for(let i=0;i<positions.count;i++){
          const vertex=new THREE.Vector3().fromBufferAttribute(positions,i);
          object.localToWorld(vertex);lens.worldToLocal(vertex);
          assert.ok(Math.hypot(vertex.x,vertex.y)<lens.geometry.parameters.radius-.002);
        }
      });
      const lensExtent=Math.hypot(lens.position.x,lens.position.y)+lens.geometry.parameters.radius;
      assert.ok(lensExtent<housing.geometry.parameters.radius-.025);
    }
    assert.ok(maximumTravel>.05&&maximumTravel<.055);
    nucleus.userData.update(3,false,0,{gaze:{x:1,y:1,pupilX:1,pupilY:1,blink:0}});
    assert.ok(gimbal.rotation.y>.4&&Math.abs(gimbal.rotation.x)>.35);
    assert.ok(Math.hypot(lens.position.x,lens.position.y)>.03);
  }finally{release(nucleus)}
});
