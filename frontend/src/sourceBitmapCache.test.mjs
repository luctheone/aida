import test from 'node:test';
import assert from 'node:assert/strict';
import {createSourceBitmapMatteCache} from './sourceBitmapCache.mjs';
import {sourceImageMatte} from './sourceImageMatte.mjs';

function pixels(...rgba){return new Uint8ClampedArray(rgba.flat())}

test('remounting one source samples once, including an opaque/no-matte result',()=>{
  const cache=createSourceBitmapMatteCache();
  let calls=0;
  const compute=()=>{calls++;return null};
  assert.equal(cache.getOrCompute('local:first',640,480,compute).matte,null);
  assert.equal(cache.getOrCompute('local:first',640,480,compute).matte,null);
  assert.equal(calls,1);
  assert.equal(cache.size,1);
});

test('changed source or intrinsic size cannot reuse another image’s matte',()=>{
  const cache=createSourceBitmapMatteCache();
  cache.write('local:first',640,480,'light');
  assert.equal(cache.read('local:second',640,480),undefined);
  assert.equal(cache.read('local:first',480,640),undefined);
  assert.equal(cache.size,0);
  assert.equal(cache.getOrCompute('local:first',480,640,()=>'dark').matte,'dark');
});

test('least recently used source is evicted at the entry limit',()=>{
  const cache=createSourceBitmapMatteCache({maxEntries:2});
  cache.write('first',1,1,'light');cache.write('second',1,1,'dark');
  cache.read('first',1,1);cache.write('third',1,1,null);
  assert.equal(cache.size,2);
  assert.equal(cache.peek('second'),undefined);
  assert.equal(cache.peek('first').matte,'light');
});

test('large inline source references are bounded by a character budget as well as count',()=>{
  const cache=createSourceBitmapMatteCache({maxEntries:256,maxSourceCharacters:10});
  cache.write('123456',1,1,'light');cache.write('abcdef',1,1,'dark');
  assert.equal(cache.size,1);
  assert.equal(cache.sourceCharacters,6);
  assert.equal(cache.peek('123456'),undefined);
  const large=cache.getOrCompute('too-long-to-cache',1,1,()=>'light');
  assert.equal(large.matte,'light');
  assert.equal(cache.size,1);
  assert.equal(cache.sourceCharacters,6);
});

test('clear releases every source reference and decisions are board-instance local',()=>{
  const first=createSourceBitmapMatteCache(),second=createSourceBitmapMatteCache();
  first.write('private-inline-source',3,2,'dark');
  assert.equal(second.peek('private-inline-source'),undefined);
  first.clear();
  assert.equal(first.size,0);assert.equal(first.sourceCharacters,0);
  assert.equal(first.peek('private-inline-source'),undefined);
});

test('opaque images remain untouched, while transparent ink receives only a backing surface',()=>{
  assert.equal(sourceImageMatte(pixels([0,0,0,255],[255,255,255,255])),null);
  assert.equal(sourceImageMatte(pixels([0,0,0,255],[0,0,0,0])),'light');
  assert.equal(sourceImageMatte(pixels([255,255,255,255],[0,0,0,0])),'dark');
  assert.equal(sourceImageMatte(pixels([135,135,135,255],[0,0,0,0])),null);
  assert.equal(sourceImageMatte(pixels([0,0,0,0],[255,255,255,0])),null);
});
