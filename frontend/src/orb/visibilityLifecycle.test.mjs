import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {transform} from 'esbuild';
import * as THREE from 'three';
import * as lifecycle from './gpuLifecycle.mjs';
import * as appearance from './appearanceModel.mjs';
import * as coverage from './compositeCoverage.mjs';

// Execute the actual OrbCanvas and its React-effect ordering against owned,
// tracked graphics doubles. No browser, real WebGL or native/private app is used.
class TrackedTarget {
  listeners = new Map();
  addEventListener(type,callback){if(!this.listeners.has(type))this.listeners.set(type,new Set());this.listeners.get(type).add(callback);}
  removeEventListener(type,callback){this.listeners.get(type)?.delete(callback);}
  emit(type){for(const callback of this.listeners.get(type)||[])callback({type});}
  setAttribute(){}
  getBoundingClientRect(){return {width:640,height:640,left:0,top:0};}
}

function hookHarness(host){
  let cursor=0,pending=[];
  const cells=[];
  const React={
    createElement:(type,props)=>({type,props}),
    useRef:value=>{const index=cursor++;return cells[index]??=( {current:value} );},
    useState:initial=>{const index=cursor++;const cell=cells[index]??=( {value:typeof initial==='function'?initial():initial} );return [cell.value,value=>{cell.value=typeof value==='function'?value(cell.value):value;}];},
    useEffect:(create,deps)=>{const index=cursor++,previous=cells[index];if(!previous||deps.some((value,i)=>!Object.is(value,previous.deps[i]))){pending.push(()=>{previous?.cleanup?.();cells[index]={deps,cleanup:create()};});}},
  };
  return {React,render:component=>{cursor=0;pending=[];const element=component();element.props.ref.current=host;for(const commit of pending)commit();},unmount:()=>{for(const cell of cells)cell?.cleanup?.();}};
}

async function createHarness({hidden=false}={}){
  const document=new TrackedTarget(),window=new TrackedTarget(),host=new TrackedTarget();
  document.hidden=hidden;document.fonts=null;window.devicePixelRatio=2;
  const instances=[],controls=[],models=[],seeds=[],frames=new Set();let nextFrame=0;
  document.createElement=()=>({width:0,height:0,getContext:()=>({createRadialGradient:()=>({addColorStop(){}}),fillRect(){}})});
  host.appendChild=canvas=>{canvas.parentNode=host;host.canvas=canvas;};
  host.removeChild=canvas=>{assert.equal(host.canvas,canvas);canvas.parentNode=null;host.canvas=null;};
  class Renderer {
    constructor(){this.domElement=Object.assign(new TrackedTarget(),{dataset:{},width:1,height:1});this.calls=[];instances.push(this);}
    setPixelRatio(value){this.pixelRatio=value;}
    getPixelRatio(){return this.pixelRatio;}
    setClearColor(){}
    setSize(width,height){this.domElement.width=width*this.pixelRatio;this.domElement.height=height*this.pixelRatio;}
    dispose(){this.calls.push('dispose');}
    forceContextLoss(){this.calls.push('context-lost');}
  }
  class Controls extends THREE.EventDispatcher {
    constructor(camera){super();this.object=camera;this.target=new THREE.Vector3();this.mouseButtons={};this.touches={};controls.push(this);}
    update(){}
    dispose(){this.disposed=true;}
  }
  class Composer {
    constructor(){this.passes=[];}
    addPass(pass){this.passes.push(pass);}
    setSize(){}
    dispose(){this.disposed=true;}
  }
  class Pass {dispose(){this.disposed=true;}}
  const buildInstrument=(_nodes,_sources,motion)=>{
    seeds.push(motion);
    const model={shell:new THREE.Group(),evidenceCore:new THREE.Group(),auditLayer:new THREE.Group(),revisionLayer:new THREE.Group(),sourceLayer:new THREE.Group(),phase:motion?.phase||0};
    model.revisionLayer.userData={span:3,start:0};model.sourceLayer.userData={span:3,start:0};
    model.shell.add(model.evidenceCore,model.auditLayer,model.revisionLayer,model.sourceLayer);
    model.snapshotMotion=()=>({phase:model.phase});models.push(model);return model;
  };
  const controller=motion=>({snapshotMotion:()=>motion||{phase:.5}});
  const harness=hookHarness(host);
  const modules={
    react:{__esModule:true,default:harness.React,...harness.React},
    three:{...THREE,WebGLRenderer:Renderer},
    'three/addons/controls/OrbitControls.js':{OrbitControls:Controls},
    'three/addons/postprocessing/EffectComposer.js':{EffectComposer:Composer},
    'three/addons/postprocessing/RenderPass.js':{RenderPass:Pass},
    'three/addons/postprocessing/UnrealBloomPass.js':{UnrealBloomPass:Pass},
    'three/addons/postprocessing/OutputPass.js':{OutputPass:Pass},
    'three/addons/postprocessing/ShaderPass.js':{ShaderPass:Pass},
    './orb/instrument':{buildInstrument,ringArc:()=>[new THREE.Vector3(),new THREE.Vector3(1,0,0)]},
    './orb/semanticLayers.js':{buildSemanticLayers:()=>({group:new THREE.Group(),hits:[],snapshotMotion:()=>({ambient:3}),dispose(){this.group.clear();}})},
    './orb/choreography.js':{createOrbChoreography:controller},
    './orb/gaze.js':{createEyeGazeController:controller},
    './orb/viewState.mjs':{createOrbViewReporter:initial=>({snapshot:()=>({zoomed:!!initial?.initialZoomed})})},
    './orb/AccessoryAssembly.mjs':{createAccessoryAssembly:()=>({group:new THREE.Group(),models:new Map(),syncAppearance(){},dispose(){this.group.removeFromParent();this.group.clear();}}),createAccessoryLighting:()=>new THREE.Group()},
    './orb/appearanceModel.mjs':appearance,
    './orb/compositeCoverage.mjs':coverage,
    './orb/gpuLifecycle.mjs':lifecycle,
    './OrbAccessories':{},'./orb/meaning.js':{},'./orb.css':{},'lucide-react':{},
  };
  const source=await readFile(new URL('../AidaOrb.jsx',import.meta.url),'utf8');
  const compiled=await transform(source+'\nexport {OrbCanvas};',{loader:'jsx',format:'cjs'});
  const mod={exports:{}};
  const context={module:mod,exports:mod.exports,require:name=>{assert.ok(name in modules,`Unexpected import ${name}`);return modules[name];},document,window,performance,ResizeObserver:class{observe(){}disconnect(){}},requestAnimationFrame:()=>{const id=++nextFrame;frames.add(id);return id;},cancelAnimationFrame:id=>frames.delete(id)};
  vm.runInNewContext(compiled.code,context,{filename:'AidaOrb.test.cjs'});
  const props={nodes:[],edges:[],groups:[],sourceRecords:[],layout:{positions:new Map()},meaning:{records:[],modules:[]},controlsRef:{current:null},onHover(){},onFailure(){}};
  const render=()=>harness.render(()=>mod.exports.OrbCanvas(props));
  const visibility=value=>{document.hidden=!value;document.emit('visibilitychange');render();};
  return {document,window,host,instances,controls,models,seeds,frames,props,render,visibility,unmount:harness.unmount};
}

test('actual orb effect frees its context on hide and restores camera/motion without stale handlers',async()=>{
  const h=await createHarness();
  h.render();
  assert.equal(h.instances.length,1);assert.equal(h.frames.size,1);
  h.controls[0].object.position.set(1,2,8);h.controls[0].target.set(.2,.4,.6);h.models[0].phase=7.3;
  h.visibility(false);
  assert.deepEqual(h.instances[0].calls,['dispose','context-lost']);
  assert.equal(h.host.canvas,null);assert.equal(h.props.controlsRef.current,null);assert.equal(h.frames.size,0);
  assert.equal(h.window.listeners.get('keydown').size,0);assert.equal(h.document.listeners.get('visibilitychange').size,1);
  // Polling/meaning updates while hidden cannot recreate a context.
  h.props.meaning={records:[],modules:[]};h.render();assert.equal(h.instances.length,1);
  h.visibility(true);
  assert.equal(h.instances.length,2);
  assert.deepEqual(h.controls[1].object.position.toArray(),[1,2,8]);
  assert.deepEqual(h.controls[1].target.toArray(),[.2,.4,.6]);
  assert.equal(h.seeds[1].phase,7.3);
  assert.equal(h.frames.size,1);assert.equal(h.window.listeners.get('keydown').size,1);
  h.unmount();assert.deepEqual(h.instances[1].calls,['dispose','context-lost']);assert.equal(h.frames.size,0);
  assert.equal(h.document.listeners.get('visibilitychange').size,0);
});

test('a hidden initial mount and a font completion allocate nothing until visible',async()=>{
  const h=await createHarness({hidden:true}),resolveFonts=[];
  h.document.fonts={load:()=>new Promise(resolve=>resolveFonts.push(resolve))};
  h.render();assert.equal(h.instances.length,0);
  resolveFonts.forEach(resolve=>resolve([]));await Promise.resolve();await Promise.resolve();
  h.render();assert.equal(h.instances.length,0);
  h.visibility(true);assert.equal(h.instances.length,1);
  h.visibility(false);h.visibility(true);assert.equal(h.instances.length,2);
  assert.deepEqual(h.instances[0].calls,['dispose','context-lost']);
  h.unmount();
});
