import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {CATALOG} from './appearanceModel.mjs';
import {createAccessoryModel,disposeAccessoryModel,createAccessoryAssembly,getAccessoryId,accessoryMountPosition,solveAccessoryPlacement} from './AccessoryAssembly.mjs';

test('every collection piece has finite volumetric geometry and an independently lit material surface',()=>{
  for(const item of CATALOG){
    const model=createAccessoryModel(item.id),box=new THREE.Box3().setFromObject(model),size=box.getSize(new THREE.Vector3());
    assert.ok(Math.abs(size.x-1)<1e-6,`${item.id} uses normalized width`);
    assert.ok(size.y>.03&&size.z>.035,`${item.id} has real depth`);
    let triangles=0,solid=0;
    model.traverse(object=>{if(!object.isMesh)return;solid++;
      assert.ok(object.material.isMeshStandardMaterial,`${item.id} is rendered with lighting, not an image`);
      const positions=object.geometry.getAttribute('position');for(const attribute of [positions,object.geometry.getAttribute('normal')])if(attribute)for(const coordinate of attribute.array)assert.ok(Number.isFinite(coordinate));
      triangles+=(object.geometry.index?.count||positions.count)/3;
      assert.equal(getAccessoryId(object),item.id);
    });
    assert.ok(solid>=3,`${item.id} includes body and mechanical detail`);
    assert.ok(triangles>100&&triangles<18000,`${item.id} geometry has a bounded detail budget: ${triangles}`);
    disposeAccessoryModel(model);
  }
  assert.throws(()=>createAccessoryModel('external-model'),RangeError);
});

test('appearance updates reuse meshes, preserve tilt semantics and seat pieces on the curved front shell',()=>{
  const assembly=createAccessoryAssembly();
  assembly.syncAppearance({items:[{id:'monocle',x:.12,y:.04,rotation:20,scale:1}]},{diameter:6});
  const model=assembly.models.get('monocle');
  assert.equal(model.position.x,.72);assert.equal(model.position.y,-.24);
  assert.ok(Math.abs(model.position.z-(Math.sqrt(9-.72**2-.24**2)+.12))<1e-10);
  assert.ok(Math.abs(model.rotation.z+THREE.MathUtils.degToRad(20))<1e-10);
  assembly.syncAppearance({items:[{id:'monocle',x:.4,y:.2,rotation:-15,scale:.8}]},{diameter:6,selected:'monocle'});
  assert.equal(assembly.models.get('monocle'),model);
  assert.equal(model.userData.selected,true);assert.equal(model.userData.palette.amber.emissiveIntensity,.95);
  assembly.dispose();assert.equal(assembly.models.size,0);
});

test('projected hit regions track world transforms and removal disposes owned resources exactly once',()=>{
  const scene=new THREE.Scene(),assembly=createAccessoryAssembly();scene.add(assembly.group);
  assembly.syncAppearance({items:[{id:'fedora',x:0,y:0,scale:1,rotation:0}]},{diameter:2});
  const camera=new THREE.PerspectiveCamera(40,1,.1,50);camera.position.set(0,0,8);camera.lookAt(0,0,0);camera.updateMatrixWorld();
  const first=assembly.project(camera,{width:600,height:600})[0];
  assert.equal(first.id,'fedora');assert.ok(first.width>10&&first.height>10);assert.ok(first.x>250&&first.x<350);
  assembly.group.position.x=1;const moved=assembly.project(camera,{width:600,height:600})[0];assert.ok(moved.x>first.x+50);
  const model=assembly.models.get('fedora'),geometries=new Set(),materials=new Set();
  model.traverse(object=>{if(object.geometry)geometries.add(object.geometry);if(object.material)materials.add(object.material)});
  Object.values(model.userData.palette).forEach(material=>materials.add(material));
  const disposedGeometry=new Map(),disposedMaterial=new Map();
  for(const geometry of geometries)geometry.addEventListener('dispose',()=>disposedGeometry.set(geometry,(disposedGeometry.get(geometry)||0)+1));
  for(const material of materials)material.addEventListener('dispose',()=>disposedMaterial.set(material,(disposedMaterial.get(material)||0)+1));
  assembly.syncAppearance({items:[]});assembly.dispose();assembly.dispose();
  assert.equal(disposedGeometry.size,geometries.size);assert.equal(disposedMaterial.size,materials.size);
  assert.ok([...disposedGeometry.values(),...disposedMaterial.values()].every(count=>count===1));
});

test('a curved-surface drag follows the projected destination under an oblique camera without snapping',()=>{
  const root=new THREE.Group();root.rotation.set(.12,-.28,-.08);root.position.set(.2,-.04,0);root.scale.setScalar(1.015);root.updateMatrixWorld();
  const camera=new THREE.PerspectiveCamera(39,1.6,.1,50);camera.position.set(1,.7,11);camera.lookAt(0,0,0);camera.updateMatrixWorld();
  for(const destination of [{x:.18,y:.09},{x:-.31,y:-.29},{x:.64,y:-.28}]){
    const projected=accessoryMountPosition(destination.x,destination.y).applyMatrix4(root.matrixWorld).project(camera);
    const actual=solveAccessoryPlacement({x:.1,y:.04},projected,root,camera);
    assert.ok(Math.abs(actual.x-destination.x)<1e-4);assert.ok(Math.abs(actual.y-destination.y)<1e-4);
  }
  const clamped=solveAccessoryPlacement({x:0,y:0},{x:40,y:-40},root,camera);assert.ok(Math.abs(clamped.x)<=1.2&&Math.abs(clamped.y)<=1.2);
});
