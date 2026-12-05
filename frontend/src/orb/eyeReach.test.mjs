import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {buildNucleus} from './nucleus.js';

function release(object){
  const geometries=new Set(),materials=new Set();
  object.traverse(child=>{if(child.geometry)geometries.add(child.geometry);if(child.material)materials.add(child.material)});
  geometries.forEach(geometry=>geometry.dispose());materials.forEach(material=>material.dispose());
}

test('curiosity stretches the entire optical assembly toward the sampled bearing and releases cleanly',()=>{
  const heart=buildNucleus(),eye=heart.getObjectByName('nucleus-mechanical-eye');
  const mount=heart.getObjectByName('eye-elastic-reach'),lens=heart.getObjectByName('eye-smoked-optical-aperture');
  const pupil=heart.getObjectByName('eye-recessed-pupil');
  const facing=new THREE.Quaternion().setFromEuler(new THREE.Euler(.2,-.3,.17));
  const neutral={x:0,y:0,pupilX:0,pupilY:0,bodyX:0,bodyY:0,reach:0,stretchX:1,stretchY:0};
  const worldPoint=point=>eye.localToWorld(point.clone());
  try{
    heart.userData.update(0,false,0,{gaze:neutral,eyeFacing:facing});heart.updateMatrixWorld(true);
    const restPosition=eye.position.clone(),restMatrix=lens.matrixWorld.clone();
    const axis=point=>mount.localToWorld(point.clone()).sub(mount.localToWorld(new THREE.Vector3()));
    for(const angle of[0,Math.PI/2,.72,-1.3]){
      const direction=new THREE.Vector3(Math.cos(angle),Math.sin(angle),0).applyQuaternion(facing);
      heart.userData.update(0,false,0,{gaze:{...neutral,reach:1,stretchX:Math.cos(angle),stretchY:Math.sin(angle)},eyeFacing:facing});
      heart.updateMatrixWorld(true);
      const long=axis(new THREE.Vector3(1,0,0)),short=axis(new THREE.Vector3(0,1,0));
      assert.ok(long.length()>1.2&&short.length()<.95);
      assert.ok(long.normalize().dot(direction)>.999999,'The extension must follow the look, including vertical and diagonal looks');
      assert.ok(Math.abs(eye.position.clone().sub(restPosition).dot(new THREE.Vector3(0,0,1).applyQuaternion(facing))-.045)<1e-10);
      assert.ok(lens.parent&&pupil.parent&&eye.getObjectByName('eye-diaphragm-blade-12'));
    }
    heart.userData.update(0,false,0,{gaze:neutral,eyeFacing:facing});heart.updateMatrixWorld(true);
    assert.ok(eye.position.distanceTo(restPosition)<1e-12);
    assert.ok(lens.matrixWorld.elements.every((value,index)=>Math.abs(value-restMatrix.elements[index])<1e-12));
    assert.ok(worldPoint(new THREE.Vector3()).toArray().every(Number.isFinite));
  }finally{release(heart)}
});

test('directional reach keeps pupil geometry inside its shared lens across extreme gaze and malformed input',()=>{
  const heart=buildNucleus(),lens=heart.getObjectByName('eye-smoked-optical-aperture');
  const optic=heart.getObjectByName('eye-inner-optic-carriage'),reticle=heart.getObjectByName('eye-inner-optic-reticle');
  const coordinates=new THREE.Vector3();
  try{
    for(const x of[-1,0,1])for(const y of[-1,0,1])for(const reach of[0,1,Infinity,NaN,-3]){
      heart.userData.update(0,false,0,{gaze:{x,y,pupilX:x,pupilY:y,reach,stretchX:x,stretchY:y}});
      heart.updateMatrixWorld(true);
      for(const child of[optic.getObjectByName('eye-recessed-pupil'),reticle]){
        const position=child.geometry.getAttribute('position');
        for(let index=0;index<position.count;index++){
          coordinates.fromBufferAttribute(position,index);
          lens.worldToLocal(child.localToWorld(coordinates));
          assert.ok(Number.isFinite(coordinates.x)&&Number.isFinite(coordinates.y));
          assert.ok(Math.hypot(coordinates.x,coordinates.y)<.137,'Stretch must not detach the pupil from its lens');
        }
      }
      assert.ok(heart.userData.eyeState.reach>=0&&heart.userData.eyeState.reach<=1);
    }
  }finally{release(heart)}
});
