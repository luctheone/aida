import test from 'node:test';
import assert from 'node:assert/strict';
import {absolutePath,movePathHandle,parsePath,pathHandles,pointsPath,scalePath,serializePath,translatePath} from './scenePath.mjs';
import {makeSceneItem,transformSelection} from './boardSceneModel.mjs';

test('SVG path parser rejects executable text, malformed commands and nonfinite coordinates',()=>{
  for(const path of ['M 0 0<script>','javascript:alert(1)','L 1 2','M 0 0 L NaN 4','M 0 0 L 1e999 4','M 0 0 Z 2','M 0 0 A -2 3 0 0 1 4 5','M 0 0 A 2 3 0 2 1 4 5'])assert.throws(()=>parsePath(path),path);
  assert.equal(serializePath(parsePath('M.5-.2L1e2,3z')),'M 0.5 -0.2 L 100 3 z');
  assert.equal(serializePath(parsePath('M0 0A10 20 0 0110 30')),'M 0 0 A 10 20 0 0 1 10 30');
  for(const path of ['M 0,,0','M 0 0,','M 0 0 L','M 0 0 Z,','M 0 0 A 1 2 0 001 3,'])assert.throws(()=>parsePath(path));
});
test('relative and shorthand paths become editable absolute anchors and controls',()=>{
  assert.deepEqual(absolutePath('m 10 20 30 40 h 5 v -10 z'),[
    {command:'M',values:[10,20]},{command:'L',values:[40,60]},{command:'L',values:[45,60]},{command:'L',values:[45,50]},{command:'Z',values:[]}
  ]);
  assert.deepEqual(absolutePath('M 0 0 C 1 2 3 4 5 6 S 9 10 11 12').at(-1),{command:'C',values:[7,8,9,10,11,12]});
  assert.deepEqual(absolutePath('M 0 0 Q 2 4 6 8 T 10 12').at(-1),{command:'Q',values:[10,12,10,12]});
});
test('path scaling transforms coordinates and ellipse radii without changing arc flags',()=>{
  assert.equal(scalePath('M 0 0 C 1 2 3 4 5 6 Z',2),'M 0 0 C 2 4 6 8 10 12 Z');
  const arc=parsePath(scalePath('M 0 0 A 10 5 0 1 0 20 30',2,3)).at(-1);
  assert.deepEqual(arc.values,[20,15,0,1,0,40,90]);
  assert.throws(()=>scalePath('M 0 0',-1));
});
test('control editing changes only the chosen coordinate pair',()=>{
  const path='M 0 0 C 10 0 20 30 40 40',handles=pathHandles(path);
  assert.equal(handles.length,4);assert.equal(handles[1].type,'control');
  assert.equal(movePathHandle(path,handles[1],{x:12,y:3}),'M 0 0 C 12 3 20 30 40 40');
  assert.deepEqual(handles[2].anchor,{x:40,y:40});
});
test('moving a cubic anchor carries its attached controls without moving other anchors',()=>{
  const path='M 0 0 C 10 0 20 30 40 40 C 50 40 60 50 70 60';
  assert.equal(movePathHandle(path,{segment:1,offset:4},{x:44,y:46}),'M 0 0 C 10 0 24 36 44 46 C 54 46 60 50 70 60');
  assert.equal(movePathHandle(path,{segment:0,offset:0},{x:-3,y:2}),'M -3 2 C 7 2 20 30 40 40 C 50 40 60 50 70 60');
  assert.throws(()=>movePathHandle(path,{segment:1,offset:3},{x:1,y:2}));
});
test('normalizing path bounds translates anchors and controls but preserves ellipse arc geometry',()=>{
  assert.equal(translatePath('M -5 -10 C 1 2 3 4 5 6 A 10 20 30 0 1 7 8 Z',5,10),'M 0 0 C 6 12 8 14 10 16 A 10 20 30 0 1 12 18 Z');
  assert.throws(()=>translatePath('M 0 0',Infinity,0));
});
test('point drawing produces valid open, closed and curved editable paths',()=>{
  const points=[{x:0,y:0},{x:10,y:20},{x:30,y:10}];
  assert.equal(pointsPath(points,{closed:true}),'M 0 0 L 10 20 L 30 10 Z');
  assert.deepEqual(parsePath(pointsPath(points,{curve:true})).map(row=>row.command),['M','C','C']);
});
test('scaling an assembly scales strokes, vectors and per-range text sizes together',()=>{
  const path=makeSceneItem('path',{id:'drawing',path:'M 0 0 L 10 10',style:{strokeWidth:2}});
  const text=makeSceneItem('text',{id:'words',runs:[{start:0,end:2,style:{fontSize:30}}]});
  const scaled=transformSelection([path,text],['drawing','words'],{scale:2});
  assert.equal(scaled[0].path,'M 0 0 L 20 20');assert.equal(scaled[0].style.strokeWidth,4);
  assert.equal(scaled[1].runs[0].style.fontSize,60);assert.equal(text.runs[0].style.fontSize,30);
});
