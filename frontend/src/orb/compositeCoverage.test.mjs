import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {UnrealBloomPass} from 'three/addons/postprocessing/UnrealBloomPass.js';
import {preserveBloomCoverage} from './compositeCoverage.mjs';

test('compact bloom adds RGB but keeps the real scene alpha of solid accessory surfaces',()=>{
  const bloom=new UnrealBloomPass(new THREE.Vector2(16,16));preserveBloomCoverage(bloom);
  const material=bloom.blendMaterial;
  // Alpha: source*0 + existing*1. RGB: source*1 + existing*1.
  assert.equal(material.blending,THREE.CustomBlending);assert.equal(material.blendEquationAlpha,THREE.AddEquation);
  assert.equal(material.blendSrcAlpha,THREE.ZeroFactor);assert.equal(material.blendDstAlpha,THREE.OneFactor);
  assert.equal(material.blendSrc,THREE.OneFactor);assert.equal(material.blendDst,THREE.OneFactor);
  bloom.dispose();
});
