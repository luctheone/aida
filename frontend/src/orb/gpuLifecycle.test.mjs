import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {documentIsVisible,observeDocumentVisibility,disposeOrbScene,releaseOrbGraphics} from './gpuLifecycle.mjs';

test('visibility subscription closes the initial render gap and stops reporting after cleanup', () => {
  const document = new EventTarget(), values = [];
  document.hidden = true;
  const stop = observeDocumentVisibility(document, value => values.push(value));
  assert.equal(documentIsVisible(document),false);
  document.hidden = false; document.dispatchEvent(new Event('visibilitychange'));
  document.dispatchEvent(new Event('visibilitychange'));
  document.hidden = true; document.dispatchEvent(new Event('visibilitychange'));
  stop(); document.hidden = false; document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(values,[false,true,false]);
});

test('scene disposal includes shared maps, alpha/env maps, shader texture arrays and instancing', () => {
  const scene = new THREE.Scene(), geometry = new THREE.BoxGeometry();
  const textures = Array.from({length:5},()=>new THREE.Texture({width:32,height:32}));
  const material = new THREE.MeshStandardMaterial({map:textures[0],alphaMap:textures[1],envMap:textures[2]});
  const shader = new THREE.ShaderMaterial({uniforms:{layers:{value:[textures[3],{nested:textures[0]}]}}});
  const instanced = new THREE.InstancedMesh(geometry,material,2);
  scene.add(instanced,new THREE.Mesh(geometry,[material,shader]));
  scene.background=textures[4];scene.environment=textures[2];
  const counts = new Map();
  for (const resource of [geometry,material,shader,instanced,...textures]) resource.addEventListener('dispose',()=>counts.set(resource,(counts.get(resource)||0)+1));
  disposeOrbScene(scene);
  assert.equal(scene.children.length,0);
  for (const resource of [geometry,material,shader,instanced,...textures]) assert.equal(counts.get(resource),1);
  for (const texture of textures) { assert.equal(texture.image,null);assert.equal(texture.source.data,null); }
});

test('obsolete renderer frees its pass targets, loses its context and detaches exactly once', () => {
  const events = [], canvas = {width:2000,height:1600,parentNode:{removeChild:node=>{assert.equal(node,canvas);events.push('detach');canvas.parentNode=null;}}};
  const renderer = {domElement:canvas,dispose:()=>events.push('renderer'),forceContextLoss:()=>events.push('context')};
  const resources = {
    renderer,scene:new THREE.Scene(),
    layers:[{dispose:()=>events.push('words')}],
    composer:{dispose:()=>events.push('composer')},
    passes:[{dispose:()=>events.push('bloom'),materialHighPassFilter:{dispose:()=>events.push('high-pass')}},{dispose:()=>events.push('output')},null],
  };
  releaseOrbGraphics(resources);releaseOrbGraphics(resources);
  assert.deepEqual(events,['words','bloom','high-pass','output','composer','renderer','context','detach']);
  assert.equal(canvas.width,1);assert.equal(canvas.height,1);
});
