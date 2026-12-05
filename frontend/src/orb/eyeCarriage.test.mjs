import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createEyeCarriage} from './eyeCarriage.js';
import {createEyeGazeController} from './gaze.js';
import {buildInstrument,aidaState} from './instrument.js';

const close=(actual,expected,tolerance=1e-9)=>assert.ok(Math.abs(actual-expected)<=tolerance,`${actual} differs from ${expected}`);
const safe=pose=>{
  assert.ok(Number.isFinite(pose.bodyX)&&Number.isFinite(pose.bodyY));
  assert.ok(Math.hypot(pose.bodyX,pose.bodyY)<=1+1e-12,'The rendered carriage must stay inside its travel boundary');
};
const cursor=(x,y)=>({cursor:{x,y,active:true}});
const release={cursor:null,focus:null};

function advance(carriage,duration,input,rate=60){
  const frames=Math.round(duration*rate);let pose;
  for(let i=0;i<frames;i++){pose=carriage.update(duration/frames,input);safe(pose);}
  return pose;
}

test('the carriage starts exactly centred and has no autonomous or implied-work motion',()=>{
  const carriage=createEyeCarriage();
  for(const delta of[0,.1,1,1000]){
    const pose=carriage.update(delta,release);safe(pose);
    assert.equal(pose.bodyX,0);assert.equal(pose.bodyY,0);
    assert.equal(Object.hasOwn(pose,'active'),false);
    assert.equal(Object.hasOwn(pose,'operation'),false);
  }
});

test('each cardinal input moves the whole carriage and release crosses centre before settling',()=>{
  for(const[x,y]of[[1,0],[-1,0],[0,1],[0,-1]]){
    const carriage=createEyeCarriage();
    const held=advance(carriage,1.5,cursor(x,y));
    assert.ok(held.bodyX*x+held.bodyY*y>.7,'Held input should visibly displace the carriage');
    let minimum=0;
    for(let i=0;i<100;i++){
      const pose=carriage.update(.01,release);safe(pose);
      minimum=Math.min(minimum,pose.bodyX*x+pose.bodyY*y);
    }
    assert.ok(minimum<-.025,'Spring return should visibly cross the centre');
    assert.ok(minimum>-.17,'Return overshoot should remain restrained');
    const settled=advance(carriage,3,release);
    assert.equal(settled.bodyX,0);assert.equal(settled.bodyY,0);
    const snapshot=carriage.snapshotMotion();
    assert.equal(snapshot.vx,0);assert.equal(snapshot.vy,0);
  }
});

test('explicit focus takes priority and releasing both inputs returns to the middle',()=>{
  const carriage=createEyeCarriage();
  const focused=advance(carriage,1.2,{...cursor(1,0),focus:{x:-1,y:0,kind:'record'}});
  assert.ok(focused.bodyX<-.7);
  const handoff=advance(carriage,1.2,cursor(1,0));
  assert.ok(handoff.bodyX>.7);
  const settled=advance(carriage,4,release);
  assert.equal(settled.bodyX,0);assert.equal(settled.bodyY,0);
});

test('constant held input and release are independent of the frame partition',()=>{
  const single=createEyeCarriage(),many=createEyeCarriage();
  const heldA=single.update(.6,cursor(.8,-.35));
  const heldB=advance(many,.6,cursor(.8,-.35),100);
  for(const key of['bodyX','bodyY'])close(heldA[key],heldB[key]);
  for(const key of['x','y','vx','vy'])close(single.snapshotMotion()[key],many.snapshotMotion()[key]);
  const returnA=single.update(.71,release),returnB=advance(many,.71,release,100);
  for(const key of['bodyX','bodyY'])close(returnA[key],returnB[key]);
  for(const key of['x','y','vx','vy'])close(single.snapshotMotion()[key],many.snapshotMotion()[key]);
});

test('mid-return restoration preserves velocity as well as position',()=>{
  const original=createEyeCarriage();
  advance(original,.6,cursor(.7,.5));original.update(.13,release);
  const snapshot=original.snapshotMotion();
  assert.ok(Math.hypot(snapshot.vx,snapshot.vy)>.2);
  const restored=createEyeCarriage(snapshot);
  const before=original.update(0,release),copy=restored.update(0,release);
  assert.deepEqual(copy,before);
  assert.deepEqual(restored.snapshotMotion(),original.snapshotMotion());
  const next=original.update(.037,release),nextCopy=restored.update(.037,release);
  assert.deepEqual(nextCopy,next);
  assert.deepEqual(restored.snapshotMotion(),original.snapshotMotion());
});

test('interruptions, diagonal targets and malformed values stay finite and bounded',()=>{
  const carriage=createEyeCarriage({x:Infinity,y:-Infinity,vx:NaN,vy:1e300,unrelated:'private context'});
  for(let i=0;i<180;i++){
    const angle=i*2.1;
    safe(carriage.update(.035,cursor(Math.cos(angle)*5,Math.sin(angle)*5)));
  }
  const diagonal=advance(carriage,2,cursor(1,1));
  assert.ok(Math.hypot(diagonal.bodyX,diagonal.bodyY)<.81,'Held target must reserve space for spring overshoot');
  for(const[delta,input]of[[NaN,null],[Infinity,{}],[-5,release],[.2,{cursor:{x:NaN,y:Infinity,active:true}}],[.2,{focus:{x:-Infinity,y:NaN,kind:'module',id:'secret-id',text:'private context'}}],[1000,release]])safe(carriage.update(delta,input));
  const saved=carriage.snapshotMotion();
  for(const key of['x','y','vx','vy'])assert.ok(typeof saved[key]==='number'&&Number.isFinite(saved[key])&&Math.abs(saved[key])<100);
  assert.ok(!JSON.stringify(saved).includes('private context')&&!JSON.stringify(saved).includes('secret-id'));
});

test('ambient glances move the whole body; pause ignores the cursor and preserves spring restoration',()=>{
  const gaze=createEyeGazeController();
  let idle;
  for(let i=0;i<720;i++)idle=gaze.update(1/120,{elapsed:(i+1)/120});
  assert.ok(idle.x>.3&&idle.bodyX>.45&&idle.bodyY>.2,'The complete eye should make its own ambient look');
  const frozen=gaze.update(0,{paused:true});
  assert.deepEqual(gaze.update(2,{paused:true,...cursor(-.9,-.6)}),frozen,'A paused eye must not be dragged by cursor movement');
  for(let i=0;i<624;i++)gaze.update(1/120,{elapsed:6+(i+1)/120});
  const centred=gaze.update(0,{elapsed:11.2});
  assert.equal(centred.bodyX,0);assert.equal(centred.bodyY,0);
  const held=gaze.update(.7,{paused:true,focus:{x:.9,y:-.3,kind:'record'}});
  assert.ok(held.bodyX>.6&&held.bodyY<-.15,'Explicit context may still receive a deliberate focus');
  const returning=gaze.update(.13,{paused:true,...release});
  const saved=gaze.snapshotMotion();
  assert.ok(saved.carriage&&Math.hypot(saved.carriage.vx,saved.carriage.vy)>.2);
  assert.equal(returning.ambientPhase,centred.ambientPhase);
  const restored=createEyeGazeController(saved),options={paused:true,...release};
  assert.deepEqual(restored.update(0,options),gaze.update(0,options));
  assert.deepEqual(restored.update(.037,options),gaze.update(.037,options));
  const settled=gaze.update(4,options);
  assert.equal(settled.bodyX,0);assert.equal(settled.bodyY,0);
  assert.equal(settled.ambientPhase,centred.ambientPhase);
  assert.deepEqual(gaze.update(0,options),gaze.update(3,options));
});

test('the entire nucleus translates in the camera plane while surrounding evidence rings stay fixed',()=>{
  const instrument=buildInstrument([],[]),heart=instrument.evidenceCore;
  const parent=new THREE.Group();parent.position.set(.6,-.3,.2);parent.rotation.set(.34,-.47,.26);parent.scale.setScalar(1.03);parent.add(instrument.shell);
  // Exercise a non-identity heart rotation, even though the current renderer
  // normally leaves it identity. Translation must still use parent space.
  heart.rotation.set(.12,-.20,.06);
  const camera=new THREE.Quaternion().setFromEuler(new THREE.Euler(.23,.31,-.14));
  instrument.shell.updateWorldMatrix(true,true);
  const facing=heart.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(camera);
  const idle=aidaState({}),rest={x:0,y:0,pupilX:0,pupilY:0,bodyX:0,bodyY:0,engagement:0,blink:0};
  const position=object=>object.getWorldPosition(new THREE.Vector3());
  try{
    instrument.update(0,idle,true,{gaze:rest,eyeFacing:facing});
    instrument.shell.updateWorldMatrix(true,true);
    const surrounding=[instrument.bus,instrument.sourceLayer,instrument.revisionLayer,...instrument.gimbals.children,instrument.auditLayer];
    const fixed=surrounding.map(object=>[...object.matrixWorld.elements]);
    const markers=['heart-inner-chamber','nucleus-folded-rail-iris','nucleus-attached-emitters','nucleus-mechanical-eye'].map(name=>heart.getObjectByName(name));
    assert.ok(markers.every(Boolean));
    const centres=markers.map(position),origin=position(heart);
    const body={...rest,bodyX:.64,bodyY:-.42};
    instrument.update(0,idle,true,{gaze:body,eyeFacing:facing});
    instrument.shell.updateWorldMatrix(true,true);
    const displacement=position(heart).sub(origin);
    const right=new THREE.Vector3(1,0,0).applyQuaternion(camera),up=new THREE.Vector3(0,1,0).applyQuaternion(camera),forward=new THREE.Vector3(0,0,1).applyQuaternion(camera);
    close(displacement.dot(forward),0);
    assert.ok(displacement.dot(right)>.25&&displacement.dot(up)<-.13);
    markers.forEach((object,index)=>assert.ok(position(object).sub(centres[index]).distanceTo(displacement)<1e-10,'Coils, braces, emitters and eye must share the same body displacement'));
    surrounding.forEach((object,index)=>assert.deepEqual([...object.matrixWorld.elements],fixed[index]));
    const eye=heart.getObjectByName('nucleus-mechanical-eye');
    close(1-Math.abs(eye.getWorldQuaternion(new THREE.Quaternion()).dot(camera)),0);
    instrument.update(0,idle,true,{gaze:rest,eyeFacing:facing});
    assert.ok(position(heart).distanceTo(origin)<1e-10);
  }finally{
    const geometries=new Set(),materials=new Set();
    instrument.shell.traverse(object=>{if(object.isInstancedMesh)object.dispose();if(object.geometry)geometries.add(object.geometry);if(object.material)materials.add(object.material)});
    geometries.forEach(geometry=>geometry.dispose());materials.forEach(material=>material.dispose());
  }
});

test('camera-plane body travel is radially bounded at every cardinal and diagonal input',()=>{
  const instrument=buildInstrument([],[]),heart=instrument.evidenceCore,idle=aidaState({});
  try{
    for(const x of[-2,-1,0,1,2])for(const y of[-2,-1,0,1,2]){
      instrument.update(0,idle,true,{gaze:{bodyX:x,bodyY:y},eyeFacing:new THREE.Quaternion()});
      assert.ok(Math.hypot(heart.position.x/.42,heart.position.y/.34)<=1+1e-12);
      assert.equal(heart.position.z,0);
      assert.ok([...heart.position].every(Number.isFinite));
    }
    assert.equal(instrument.transfers.children.at(-1).visible,false);
  }finally{
    const geometries=new Set(),materials=new Set();
    instrument.shell.traverse(object=>{if(object.isInstancedMesh)object.dispose();if(object.geometry)geometries.add(object.geometry);if(object.material)materials.add(object.material)});
    geometries.forEach(geometry=>geometry.dispose());materials.forEach(material=>material.dispose());
  }
});
