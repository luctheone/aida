import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync,mkdtempSync,rmSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {transformSync} from 'esbuild';
import * as sceneModel from './boardSceneModel.mjs';
import * as richText from './sceneRichText.mjs';
import {makeSceneItem,sceneHierarchy} from './boardSceneModel.mjs';
import {createInterchangeCodec,interchangeCodec as c,validateSceneInterchange,exportSceneJSON,importSceneJSON,exportSceneSVG} from './boardSceneInterchange.mjs';

const pluginPath=new URL('../../tools/figma-board-plugin/code.js',import.meta.url);
const pluginSource=readFileSync(pluginPath,'utf8');
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXtQAAAAASUVORK5CYII=';
const fresh=()=>{let i=0;return ()=>`fresh_${++i}`;};
const item=(id,kind='rect',fields={})=>makeSceneItem(kind,{...fields},()=>id);
const wire=(id,kind='rect',fields={})=>{const source=item(id,kind,fields);return Object.fromEntries(c.fields.map(key=>[key,source[key]]));};
const doc=(items=[wire('one')],assets=[],losses=[])=>c.envelope(items,assets,losses);
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-7,`${a} != ${b}`);
const matrixNear=(a,b)=>a.forEach((row,i)=>row.forEach((n,j)=>near(n,b[i][j])));
function plugin(extra={}){const context=vm.createContext({module:{exports:{}},...extra});vm.runInContext(pluginSource,context,{timeout:1000});return {api:context.module.exports,context};}

// Small behavioral double for documented Figma node, font, vector and image APIs.
// It verifies invocation order and transforms, not the Figma renderer's fidelity.
function figmaStub(){
  const log=[],loaded=new Set(),created=[],imageBytes=new Map();let serial=0;
  const api=plugin().api;
  const page={type:'PAGE',id:'0:1',children:[],selection:[],absoluteTransform:[[1,0,0],[0,1,0]],appendChild(node){if(node.parent){const list=node.parent.children;list.splice(list.indexOf(node),1);}node.parent=this;this.children.push(node);}};
  function make(type){
    let relative=[[1,0,0],[0,1,0]],font={family:'Inter',style:'Regular'},characters='',paths=[];
    const node={type,id:`1:${++serial}`,name:'Visible layer label',parent:null,children:[],removed:false,width:100,height:100,visible:true,locked:false,opacity:1,fills:[],strokes:[],strokeWeight:0,strokeAlign:'CENTER',cornerRadius:0,clipsContent:false,appendChild:page.appendChild,
      resizeWithoutConstraints(w,h){log.push(['resize',this.id]);this.width=w;this.height=h;},
      remove(){if(this.removed)return;for(const child of [...this.children])child.remove();if(this.parent){const list=this.parent.children;list.splice(list.indexOf(this),1);}this.removed=true;},
      get relativeTransform(){return relative;},set relativeTransform(value){relative=value;},
      get absoluteTransform(){return this.parent?api.multiply(this.parent.absoluteTransform,relative):relative;},
      get x(){return relative[0][2];},set x(value){relative[0][2]=value;},get y(){return relative[1][2];},set y(value){relative[1][2]=value;},
      get fontName(){return font;},set fontName(value){assert(loaded.has(JSON.stringify(value)),'font must load before assigning');font=value;},
      get characters(){return characters;},set characters(value){assert(loaded.has(JSON.stringify(font)),'font must load before characters');log.push(['characters',this.id]);characters=value;},
      get vectorPaths(){return paths;},set vectorPaths(value){log.push(['paths',this.id]);paths=value;},
    };
    for(const method of ['FontName','FontSize','Fills','TextDecoration','LetterSpacing','LineHeight'])node[`setRange${method}`]=(start,end,value)=>{assert(loaded.has(JSON.stringify(font)));if(method==='FontName')assert(loaded.has(JSON.stringify(value)));assert(!(start===2&&characters==='A\u{1D11E}B'),'must not split the surrogate');log.push([`range${method}`,start,end,value]);};
    page.appendChild(node);created.push(node);return node;
  }
  const figma={currentPage:page,mixed:Symbol('mixed'),viewport:{scrollAndZoomIntoView(nodes){log.push(['zoom',nodes.length]);}},ui:{postMessage(message){log.push(['message',message]);}},showUI(){log.push(['showUI']);},
    createFrame:()=>make('FRAME'),createRectangle:()=>make('RECTANGLE'),createEllipse:()=>make('ELLIPSE'),createText:()=>make('TEXT'),createVector:()=>make('VECTOR'),
    async listAvailableFontsAsync(){return [{fontName:{family:'Inter',style:'Regular'}},{fontName:{family:'Inter',style:'Bold Italic'}},{fontName:{family:'Instrument Sans',style:'Regular'}}];},
    async loadFontAsync(font){loaded.add(JSON.stringify(font));log.push(['font',font]);},
    getImageByHash(hash){log.push(['getImage',hash]);return imageBytes.has(hash)?{getBytesAsync:async()=>imageBytes.get(hash)}:null;},
    createImage(bytes){const hash=`hash-${imageBytes.size}`;imageBytes.set(hash,bytes);log.push(['createImage',bytes.length]);return {hash};},
    group(nodes,parent,index){
      const worlds=nodes.map(node=>node.absoluteTransform),group=make('GROUP');
      parent.appendChild(group);parent.children.splice(parent.children.indexOf(group),1);parent.children.splice(index,0,group);
      group.relativeTransform=[[1,0,0],[0,1,0]];
      for(let i=0;i<nodes.length;i++){group.appendChild(nodes[i]);nodes[i].relativeTransform=api.multiply(api.inverse(group.absoluteTransform),worlds[i]);}
      return group;
    },
  };
  return {figma,page,log,loaded,created,imageBytes,make,api};
}

 test('wire version is strict and arbitrary metadata/prototype/HTML fields are rejected',()=>{
  assert.equal(validateSceneInterchange(JSON.stringify(doc())).version,1);
  for(const input of ['<svg onload="alert(1)"/>','<!DOCTYPE svg>','not json',JSON.stringify({...doc(),version:2}),JSON.stringify({...doc(),coordinateSpace:'parent-local'}),JSON.stringify({...doc(),auth:'secret'}),JSON.stringify({...doc(),items:[{...wire('x'),html:'<script/>'}]}),JSON.stringify(doc()).replace('"id":"one"','"__proto__":{},"id":"one"')])assert.throws(()=>validateSceneInterchange(input));
  const accessor=doc();Object.defineProperty(accessor,'assets',{get(){throw Error('getter invoked');}});assert.throws(()=>validateSceneInterchange(accessor),/unsafe JSON field/);
  assert.throws(()=>validateSceneInterchange(doc([wire('constructor')])));
});

test('validates duplicate IDs, asset references, parent kinds, cycles, depth and geometry',()=>{
  for(const items of [[wire('x'),wire('x')],[wire('x','rect',{parent_id:'missing'})],[wire('x','rect',{parent_id:'p'}),wire('p')],[wire('a','group',{parent_id:'b'}),wire('b','group',{parent_id:'a'})]])assert.throws(()=>validateSceneInterchange(doc(items)));
  for(const fields of [{id:'source:123'},{x:NaN},{y:Infinity},{x:10000001},{width:0},{height:-1},{rotation:Infinity},{opacity:1.1},{visible:'true'},{locked:1},{sensitivity:'secret'},{order:null}])assert.throws(()=>validateSceneInterchange(doc([wire('x','rect',fields)])));
  const chain=Array.from({length:258},(_,i)=>wire(`g${i}`,'group',{parent_id:i?`g${i-1}`:null}));assert.throws(()=>validateSceneInterchange(doc(chain)),/nesting/);
  assert.throws(()=>validateSceneInterchange(doc([wire('x','image',{asset_id:'not-present'})])));
});

test('styles cannot smuggle CSS, URLs, markup, functions or run-only escapes',()=>{
  const bad=[{fill:'url(https://example.invalid)'},{fill:'red'},{fill:'NONE'},{stroke:'javascript:alert(1)'},{fontFamily:'A; background:url(https://example.invalid)'},{fontFamily:'A\\00003b'},{fontFamily:'"A", serif'},{fontFamily:'A</style><script>'},{fontFamily:'A\nB'},{filter:'url(#x)'},{backgroundImage:'data:x'},{fontSize:'24px'},{fontWeight:1000},{letterSpacing:101},{lineHeight:0},{strokeWidth:-1},{textAlign:'expression(x)'},{fit:'url(x)'}];
  for(const style of bad)assert.throws(()=>validateSceneInterchange(doc([wire('x','text',{text:'plain',style})])));
  assert.throws(()=>validateSceneInterchange(doc([wire('x','text',{text:'a',runs:[{start:0,end:1,style:{strokeWidth:2}}]})])));
  assert.doesNotThrow(()=>validateSceneInterchange(doc([wire('x','text',{style:{fontFamily:'思源 Sans',fill:'#1234',fontSize:1000}})])));
});

test('SVG path grammar validates arity, finite numbers, arc flags and safe commands',()=>{
  for(const path of ['M0 0L5-5z','M.5 .6 C1 2 3 4 5 6 S1 2 3 4 Q1 2 3 4 T5 6 H7 V8','M0 0 A1 2 0 0110 20','m0 0 a1 1 0 0 1 2 3'])assert.equal(c.path(path),path);
  for(const path of ['<svg/>','M0 0" onload="x','M0 0 L1','L0 0','M0 0 NaN','M0 0 LInfinity 2','M0 0 L1e999 2','M0 0 A-1 2 0 0 1 2 3','M0 0 A1 2 0 2 1 2 3','M0,','M,0 0','M0 0L1 2,','M0 0 L1 2 url(x)','M0 0 R1 2','M0 0 Z1','M0 0 A1 2 0 1.0 1 2 3'])assert.throws(()=>c.path(path),path);
});

test('assets require canonical base64, matching PNG/JPEG/WebP signatures and 2 MiB budget',()=>{
  for(const mime of ['png','jpeg','webp']){
    const bytes=mime==='png'?[137,80,78,71,13,10,26,10]:mime==='jpeg'?[255,216,255,0]:[82,73,70,70,4,0,0,0,87,69,66,80];
    const data=`data:image/${mime};base64,${c.encodeBase64(Uint8Array.from(bytes))}`;assert.deepEqual(Array.from(c.bitmap(data).bytes),bytes);
  }
  for(const data of ['https://example.invalid/image.png','file:///private/image.png','data:image/svg+xml;base64,PHN2Zy8+','data:image/png;base64,PGh0bWw+','data:image/png;base64,iVBORw0KGgo=\n',png.replace('image/png','image/jpeg'),'data:image/png;base64,AA=A','data:image/jpeg;base64,/9j/AB=='])assert.throws(()=>c.bitmap(data));
  const bytes=new Uint8Array(2*1024*1024+1);bytes.set([137,80,78,71,13,10,26,10]);assert.throws(()=>c.bitmap(`data:image/png;base64,${c.encodeBase64(bytes)}`),/2 MiB/);
  assert.throws(()=>validateSceneInterchange(doc([],[{id:'unused',data:png}])),/Unreferenced/);
  assert.throws(()=>validateSceneInterchange(doc([wire('i','image',{asset_id:'a'})],[{id:'a',data:png},{id:'a',data:png}])),/Duplicate asset/);
});

test('code-point ranges preserve astral Unicode, combining characters and reject invalid ranges',()=>{
  const text='A\u{1D11E}e\u0301中';
  const source=wire('text','text',{text,runs:[{start:1,end:2,style:{fontWeight:700}},{start:2,end:5,style:{fontStyle:'italic'}}]});
  assert.equal(validateSceneInterchange(doc([source])).items[0].runs[1].end,5);
  for(const runs of [[{start:0,end:6,style:{}}],[{start:1,end:1,style:{}}],[{start:1.1,end:2,style:{}}],[{start:2,end:3,style:{}},{start:1,end:2,style:{}}],[{start:1,end:3,style:{}},{start:2,end:4,style:{}}]])assert.throws(()=>validateSceneInterchange(doc([{...source,runs}])));
  for(const invalid of ['\ud800','\udc00','a\u0000b','\uffff'])assert.throws(()=>validateSceneInterchange(doc([wire('x','text',{text:invalid})])));
});

test('fresh visual-only import remaps parents and assets, never binds or overwrites canonical memory',()=>{
  const input=doc([wire('g','group'),wire('t','text',{parent_id:'g',text:'Unconfirmed imported claim'}),wire('i','image',{parent_id:'g',asset_id:'a'})],[{id:'a',data:png}]);
  const original=JSON.stringify(input),result=importSceneJSON(input,{id:fresh(),existingIds:['canonical-secret']});
  assert.equal(JSON.stringify(input),original);assert.deepEqual(result.nodes,[]);assert.equal(result.operationCount,3);
  assert.equal(result.items[1].parent_id,result.items[0].id);assert.equal(result.items[2].asset_id,result.assets[0].id);
  assert(result.items.every(item=>item.node_id===null&&item.content_revision===null&&item.revision===0));
  assert(result.items.every(item=>!['g','t','i'].includes(item.id)));assert(result.losses.some(loss=>loss.code==='visual-only-import'));
  assert.throws(()=>importSceneJSON(input,{id:()=> 'canonical-secret',existingIds:['canonical-secret']}),/collided/);
  assert.throws(()=>importSceneJSON(input,{id:()=> 'g'}),/collided/);
  assert.throws(()=>importSceneJSON(input,{id:()=> 'same'}),/collided/);
});

test('transaction and total-scene limits refuse oversized imports before generating any IDs',()=>{
  let calls=0;const id=()=>{calls++;return `new${calls}`;};
  const many=doc(Array.from({length:1001},(_,i)=>wire(`i${i}`)));
  assert.throws(()=>importSceneJSON(many,{id}),/1000-item/);assert.equal(calls,0);
  assert.throws(()=>importSceneJSON(doc(),{id,existingItemCount:5000}),/5000-item/);assert.equal(calls,0);
  assert.throws(()=>importSceneJSON(doc(),{id,pendingItemOperations:1000}),/transactional/);assert.equal(calls,0);
  assert.throws(()=>importSceneJSON(' '.repeat(8*1024*1024+1)),/8 MiB/);
  const huge=doc(Array.from({length:42},(_,i)=>wire(`t${i}`,'text',{text:'a'.repeat(200000)})));
  assert.throws(()=>importSceneJSON(huge,{id}),/8 MiB/);assert.equal(calls,0);
});

test('exports resolve only canonical body/image pixels and scrub private opaque metadata',()=>{
  const node={id:'opaque-memory',revision:7,body:'Actual visible source words',title:'TITLE-MUST-NOT-LEAK',sensitivity:'private',auth:'AUTH-MUST-NOT-LEAK',source_ids:['SOURCE-MUST-NOT-LEAK'],prompt:'PROMPT-MUST-NOT-LEAK',audit:'AUDIT-MUST-NOT-LEAK',image_data:png};
  const nodes=new Map([[node.id,node]]),items=[item('placement-secret','text',{node_id:node.id,content_revision:7,runs:[{start:0,end:6,style:{fontWeight:700}}],text:'SHADOW-MUST-NOT-LEAK',source:'SOURCE-MUST-NOT-LEAK'}),item('image-secret','image',{node_id:node.id})];
  const {json,document}=exportSceneJSON(items,{nodes});assert.equal(document.items[0].text,node.body);assert.equal(document.assets[0].data,png);
  for(const secret of ['opaque-memory','placement-secret','image-secret','MUST-NOT-LEAK','source_ids','content_revision','node_id','auth','audit:','prompt:'])assert(!json.includes(secret),secret);
  assert.equal(document.items[0].runs[0].end,6);assert.equal(document.items[0].id,'item_1');
  assert.throws(()=>exportSceneJSON(items),/missing/);
  node.image_url='https://example.invalid/private.png';assert.throws(()=>exportSceneJSON(items,{nodes}),/embedded/);
});

test('sensitive export gates hidden layers and canonical or asset sensitivity explicitly',()=>{
  for(const visible of [true,false]){
    const items=[item('s','text',{visible,text:'protected',sensitivity:'sensitive'})];
    assert.throws(()=>exportSceneJSON(items),/confirmation/);assert.throws(()=>exportSceneSVG(items),/confirmation/);
    assert.throws(()=>exportSceneJSON(items,{confirmSensitive:'yes'}),/confirmation/);
    assert.equal(exportSceneJSON(items,{confirmSensitive:true}).document.items[0].text,'protected');
  }
  assert.throws(()=>exportSceneJSON([item('s')],{sensitivity:'restricted'}),/confirmation/);
  assert.throws(()=>exportSceneJSON([item('s','text',{node_id:'n'})],{nodes:new Map([['n',{body:'protected',sensitivity:'restricted'}]])}),/confirmation/);
  assert.throws(()=>exportSceneJSON([item('s','image',{asset_id:'a'})],{assets:new Map([['a',{data:png,sensitivity:'sensitive'}]])}),/confirmation/);
});

test('parent sensitivity is retained by exported child layers and invalid tiers fail closed',()=>{
  const items=[item('parent','frame',{sensitivity:'restricted'}),item('child','text',{parent_id:'parent',sensitivity:'private',text:'Protected fictional wording'})];
  assert.throws(()=>exportSceneJSON(items),/confirmation/);
  const result=exportSceneJSON(items,{confirmSensitive:true});assert.equal(result.document.items.find(row=>row.text).sensitivity,'restricted');
  assert.throws(()=>exportSceneJSON([item('bad','text',{sensitivity:'unexpected'})]),/sensitivity/i);
});
test('stale formatting is dropped truthfully and exports never mutate source objects',()=>{
  const source=item('s','text',{node_id:'n',content_revision:1,runs:[{start:0,end:999,style:{fontWeight:700}}]});
  const before=structuredClone(source),result=exportSceneJSON([source],{nodes:new Map([['n',{body:'New words',revision:2}]])});
  assert.deepEqual(source,before);assert.deepEqual(result.document.items[0].runs,[]);assert(result.losses.some(loss=>loss.code==='stale-text-runs'));
});

test('all core kinds, geometry, hierarchy, typography, paths and image pixels round-trip',()=>{
  const source=[item('g','group',{rotation:23,opacity:.5,locked:true}),item('f','frame',{parent_id:'g',x:40,y:-60,rotation:70,style:{fill:'#123456',cornerRadius:10,stroke:'#aabbcc',strokeWidth:2}}),item('t','text',{parent_id:'f',x:100,y:40,text:'A\u{1D11E}B\nمرحبا',style:{fontFamily:'Inter',fontSize:23,fontWeight:500,fontStyle:'italic',lineHeight:1.8,letterSpacing:2,textAlign:'right',verticalAlign:'bottom',fill:'#fff'},runs:[{start:1,end:2,style:{fontSize:40,textDecoration:'underline',fill:'#1234'}}]}),item('r','rect',{order:3,visible:false}),item('e','ellipse',{order:4,rotation:-90}),item('p','path',{order:5,path:'M 0 0 C 10 20 30 40 50 60 Z'}),item('i','image',{order:6,asset_id:'img',style:{fit:'stretch',stroke:'#fff',strokeWidth:2}})];
  const exported=exportSceneJSON(source,{assets:new Map([['img',{data:png}]])}),imported=importSceneJSON(exported.json,{id:fresh()}),again=exportSceneJSON(imported.items,{assets:new Map(imported.assets.map(asset=>[asset.id,asset]))});
  assert.deepEqual(again.document.items,exported.document.items);assert.deepEqual(again.document.assets,exported.document.assets);
  assert.deepEqual(new Set(imported.items.map(item=>item.kind)),new Set(['group','frame','text','rect','ellipse','path','image']));
  assert.equal(imported.items[2].text,'A\u{1D11E}B\nمرحبا');assert.equal(imported.items[2].style.letterSpacing,2);
});

test('equal-order stacking survives ID scrubbing and fresh random import IDs',()=>{
  const source=[item('z','rect',{order:8}),item('a','ellipse',{order:8}),item('b','path',{order:1,path:'M0 0 L1 1'})];
  const before=sceneHierarchy(source).ordered.map(item=>item.kind),result=importSceneJSON(exportSceneJSON(source).json,{id:fresh()});
  assert.deepEqual(sceneHierarchy(result.items).ordered.map(item=>item.kind),before);
});

test('wire array tie order survives newly assigned reverse-sorted IDs',()=>{
  const input=doc([wire('one','rect'),wire('two','ellipse'),wire('three','path',{path:'M0 0 L1 1'})]);
  let index=9;const result=importSceneJSON(input,{id:()=>`new_${index--}`});
  assert.deepEqual(sceneHierarchy(result.items).ordered.map(item=>item.kind),['rect','ellipse','path']);
});

test('SVG uses escaped text, numeric paths and embedded pixels, never HTML or external requests',()=>{
  const source=[item('g','group',{rotation:90,opacity:.3}),item('t','text',{parent_id:'g',x:10,y:20,width:100,height:40,rotation:30,text:'<script>alert("x")</script> & \u{1D11E}',style:{fontFamily:'Inter',fontSize:16,fill:'#fff'},runs:[{start:0,end:8,style:{fontWeight:700}}]}),item('h','rect',{visible:false}),item('i','image',{asset_id:'img',x:30,style:{fit:'cover'}})];
  const {svg,losses}=exportSceneSVG(source,{assets:new Map([['img',{data:png}]])});
  assert(!/<script|foreignObject|onload=|<style|https:|file:/.test(svg));assert(svg.includes('&lt;script&gt;'));assert(svg.includes('&amp;'));assert(svg.includes('\u{1D11E}'));assert(svg.includes('font-weight="700"'));assert(svg.includes('display="none"'));assert(svg.includes('xMidYMid slice'));assert(svg.includes(png));
  assert(svg.includes('translate(60 40) rotate(30) translate(-50 -20)'));assert(!svg.includes('rotate(90)'),'group geometry must not rotate absolute children again');
  assert(losses.some(loss=>loss.code==='svg-text-layout'));assert(losses.some(loss=>loss.code==='svg-static'));
  assert.throws(()=>exportSceneSVG([item('x','path',{path:'M0 0"/><script/>'})]));
});

test('plugin embeds the identical validated codec and has zero allowed network domains',()=>{
  const embedded=pluginSource.split('// BEGIN SHARED CODEC (verbatim portable factory; parity tested)\n')[1].split('\n// END SHARED CODEC')[0];
  assert.equal(embedded,createInterchangeCodec.toString());
  const manifest=JSON.parse(readFileSync(new URL('../../tools/figma-board-plugin/manifest.json',import.meta.url),'utf8'));
  assert.deepEqual(manifest.networkAccess.allowedDomains,['none']);assert.equal(manifest.documentAccess,'dynamic-page');
  assert(!/\bfetch\s*\(|XMLHttpRequest|createImageAsync|\.exportAsync\s*\(|getPluginData|setPluginData|clientStorage/.test(pluginSource));
  const ui=readFileSync(new URL('../../tools/figma-board-plugin/ui.html',import.meta.url),'utf8');assert(ui.includes('type="file"'));assert(ui.includes('Import selected file into Figma'));assert(ui.includes('leaves AIDA'));assert(!/innerHTML|\.click\(\)|https:\/\//.test(ui));
  assert.throws(()=>plugin().api.codec.document(JSON.stringify(doc([wire('x','rect',{style:{fill:'url(x)'}})]))));
});

test('plugin startup and unconfirmed messages neither read the page nor import content',async()=>{
  const stub=figmaStub();plugin({figma:stub.figma,__html__:'fixture'});
  assert.deepEqual(stub.log,[['showUI']]);
  await stub.figma.ui.onmessage({type:'import',json:JSON.stringify(doc()),confirmed:false});assert.equal(stub.created.length,0);
  await stub.figma.ui.onmessage({type:'export',scope:'page',confirmed:false});assert.equal(stub.created.length,0);assert.equal(stub.log.filter(entry=>entry[0]==='message'&&entry[1].type==='export-ready').length,0);
});

test('plugin exports current source paths, images, styled UTF-16 segments and stacking',async()=>{
  const stub=figmaStub(),frame=stub.make('FRAME');frame.width=400;frame.height=300;frame.relativeTransform=[[0,-1,500],[1,0,100]];frame.clipsContent=true;frame.effects=[{type:'DROP_SHADOW'}];
  const text=stub.make('TEXT');frame.appendChild(text);text.width=150;text.height=40;text.relativeTransform=[[Math.cos(.2),-Math.sin(.2),20],[Math.sin(.2),Math.cos(.2),30]];
  // Source fixture bypasses setters because these are already-existing host nodes.
  Object.defineProperty(text,'characters',{value:'A\u{1D11E}B'});text.fontSize=18;text.fontWeight=400;text.textAlignHorizontal='LEFT';text.textAlignVertical='TOP';
  text.getRangeFontWeight=(start)=>start?700:400;
  text.getStyledTextSegments=fields=>{assert(fields.includes('fontName'));return [{start:0,end:1,characters:'A',fontName:{family:'Inter',style:'Regular'},fontSize:18,lineHeight:{unit:'PIXELS',value:27},letterSpacing:{unit:'PIXELS',value:1},textDecoration:'NONE',fills:[{type:'SOLID',color:{r:1,g:1,b:1}}]},{start:1,end:4,characters:'\u{1D11E}B',fontName:{family:'Inter',style:'Bold Italic'},fontSize:22,lineHeight:{unit:'PERCENT',value:150},letterSpacing:{unit:'PERCENT',value:10},textDecoration:'UNDERLINE',fills:[{type:'SOLID',color:{r:1,g:0,b:0}}]}];};
  const vector=stub.make('VECTOR');frame.appendChild(vector);vector.vectorPaths=[{windingRule:'EVENODD',data:'M0 0 L20 0 L20 20 Z'}];vector.constraints={horizontal:'MIN',vertical:'MIN'};vector.isMask=true;
  const image=stub.make('RECTANGLE');frame.appendChild(image);image.fills=[{type:'IMAGE',imageHash:'original-hash',scaleMode:'FIT'}];stub.imageBytes.set('original-hash',c.bitmap(png).bytes);
  stub.page.selection=[image,frame,text];const count=stub.created.length;
  const exported=await stub.api.exportFigma(stub.figma,'selection'),validated=validateSceneInterchange(JSON.stringify(exported));
  assert.equal(stub.created.length,count);assert.deepEqual(validated.items.map(item=>item.kind),['frame','text','path','image']);assert.equal(validated.items[1].parent_id,'item_1');assert.equal(validated.items[1].runs[1].start,1);assert.equal(validated.items[1].runs[1].end,3);assert.equal(validated.items[1].runs[1].style.fontWeight,700);near(validated.items[1].runs[1].style.letterSpacing,2.2);
  matrixNear(stub.api.itemTransform(validated.items[1]),text.absoluteTransform);
  assert.equal(validated.assets[0].data,png);assert.equal(validated.items[2].path,vector.vectorPaths[0].data);
  for(const code of ['effects','constraints','mask','path-winding'])assert(validated.losses.some(loss=>loss.code===code),code);
  assert.equal(validated.items[0].style.clipContent,true);assert(!validated.losses.some(loss=>loss.code==='frame-clipping'));
  assert(validated.items.every(item=>item.name==='Visible layer label'));
  const serialized=JSON.stringify(exported);for(const forbidden of ['original-hash','1:1','pluginData'])assert(!serialized.includes(forbidden));
});

test('plugin refuses missing or oversized image bytes and reports unsupported subtree transforms',async()=>{
  const stub=figmaStub(),image=stub.make('RECTANGLE');image.fills=[{type:'IMAGE',imageHash:'missing',scaleMode:'FILL'}];
  await assert.rejects(()=>stub.api.exportFigma(stub.figma,'page'),/bytes unavailable/);
  stub.imageBytes.set('missing',new Uint8Array(2*1024*1024+1));await assert.rejects(()=>stub.api.exportFigma(stub.figma,'page'),/2 MiB/);
  image.fills=[];image.relativeTransform=[[-1,0,0],[0,1,0]];
  const exported=await stub.api.exportFigma(stub.figma,'page');assert.equal(exported.items.length,0);assert(exported.losses.some(loss=>loss.code==='unsupported-transform'));
});

test('plugin import preflights confirmation, validation, fonts and command limits before mutation',async()=>{
  const stub=figmaStub();await assert.rejects(()=>stub.api.importFigma(stub.figma,JSON.stringify(doc()),false),/privacy boundary/);assert.equal(stub.created.length,0);
  await assert.rejects(()=>stub.api.importFigma(stub.figma,JSON.stringify(doc([wire('x','rect',{style:{fill:'url(https://bad.invalid)'}})])),true));assert.equal(stub.created.length,0);
  await assert.rejects(()=>stub.api.importFigma(stub.figma,JSON.stringify(doc(Array.from({length:1001},(_,i)=>wire(`x${i}`)))),true),/transactional/);assert.equal(stub.created.length,0);
  stub.figma.loadFontAsync=async()=>{throw Error('font unavailable');};await assert.rejects(()=>stub.api.importFigma(stub.figma,JSON.stringify(doc([wire('t','text',{text:'Hello'})])),true),/font unavailable/);assert.equal(stub.created.length,0);
});

test('plugin binds the explicitly chosen destination across asynchronous font loading',async()=>{
  const stub=figmaStub();stub.figma.listAvailableFontsAsync=async()=>{stub.figma.currentPage={type:'PAGE',children:[]};return [{fontName:{family:'Inter',style:'Regular'}}];};
  await assert.rejects(()=>stub.api.importFigma(stub.figma,JSON.stringify(doc([wire('t','text',{text:'public fixture'})])),true),/destination page changed/);
  assert.equal(stub.created.length,0);
});

test('plugin imports rotated child geometry once, loads fonts before text/ranges and creates images',async()=>{
  const stub=figmaStub(),existing=stub.make('RECTANGLE');existing.name='existing untouched';const before=JSON.stringify(existing.relativeTransform);
  const input=doc([wire('g','group',{x:100,y:200,rotation:30,opacity:.5,locked:true}),wire('f','frame',{parent_id:'g',x:50,y:80,width:350,height:230,rotation:60,style:{fill:'#1234',cornerRadius:9}}),wire('t','text',{parent_id:'f',text:'A\u{1D11E}B',x:150,y:220,rotation:75,style:{fontFamily:'Inter',fontSize:18,fill:'#fff'},runs:[{start:1,end:2,style:{fontWeight:700,fontStyle:'italic'}}]}),wire('p','path',{parent_id:'f',x:20,y:50,path:'M 0 0 L 10 20',style:{stroke:'#abc',strokeWidth:2,fill:'none'}}),wire('i','image',{x:100,y:100,asset_id:'a',visible:false,style:{fit:'stretch'}})],[{id:'a',data:png}]);
  const result=await stub.api.importFigma(stub.figma,JSON.stringify(input),true);assert.equal(result.count,5);assert.equal(existing.removed,false);assert.equal(JSON.stringify(existing.relativeTransform),before);
  const group=stub.page.children.find(node=>node.type==='GROUP'),frame=group.children[0],text=frame.children[0],vector=frame.children[1],image=stub.page.children.find(node=>node!==existing&&node.type==='RECTANGLE');
  assert.equal(group.locked,true);assert.equal(group.opacity,.5);assert.equal(image.visible,false);assert.equal(text.characters,'A\u{1D11E}B');assert.equal(vector.vectorPaths[0].data,input.items[3].path);
  matrixNear(text.absoluteTransform,stub.api.itemTransform(input.items[2]));matrixNear(frame.absoluteTransform,stub.api.itemTransform(input.items[1]));matrixNear(vector.absoluteTransform,stub.api.itemTransform(input.items[3]));
  const range=stub.log.find(entry=>entry[0]==='rangeFontName');assert.deepEqual(range.slice(1,3),[1,3]);assert.equal(range[3].style,'Bold Italic');
  assert(stub.log.findIndex(entry=>entry[0]==='font')<stub.log.findIndex(entry=>entry[0]==='characters'));
  assert(stub.log.findIndex(entry=>entry[0]==='resize'&&entry[1]===vector.id)<stub.log.findIndex(entry=>entry[0]==='paths'&&entry[1]===vector.id));
  assert(stub.log.some(entry=>entry[0]==='createImage'));assert(result.losses.some(loss=>loss.code==='figma-boundary'));assert(!stub.page.children.some(node=>node.name==='AIDA import staging'));
});

test('plugin cleans up only newly created nodes after host failure without claiming cache erasure',async()=>{
  const stub=figmaStub(),existing=stub.make('RECTANGLE');stub.figma.createEllipse=()=>{throw Error('host failure');};
  await assert.rejects(()=>stub.api.importFigma(stub.figma,JSON.stringify(doc([wire('r'),wire('e','ellipse')])),true),/host cache/);
  assert.deepEqual(stub.page.children,[existing]);assert.equal(existing.removed,false);
});

test('version 1 accepts optional bounded visual names, clips and normalized image windows only',()=>{
  const legacy=wire('old');delete legacy.name;assert.equal(validateSceneInterchange(doc([legacy])).items[0].name,'');
  for(const name of ['', 'Layer & <caption>', '中'.repeat(120), '\u{1D11E}'.repeat(120)])assert.equal(validateSceneInterchange(doc([wire('n','rect',{name})])).items[0].name,name);
  for(const name of [null,7,true,{},'a'.repeat(121),'a\nb','a\rb','a\tb','a\u2028b','a\u2029b','a\u200bb','a\u202eb','\ud800'])assert.throws(()=>validateSceneInterchange(doc([wire('n','rect',{name})])));
  for(const clipContent of [0,1,'true',null,{}])assert.throws(()=>validateSceneInterchange(doc([wire('f','frame',{style:{clipContent}})])));
  for(const clipContent of [false,true]){
    assert.equal(validateSceneInterchange(doc([wire('f','frame',{style:{clipContent}})])).items[0].style.clipContent,clipContent);
    assert.throws(()=>validateSceneInterchange(doc([wire('g','group',{style:{clipContent}})])));
  }
  const image=style=>doc([wire('i','image',{asset_id:'a',style})],[{id:'a',data:png}]);
  for(const key of ['cropX','cropY','cropWidth','cropHeight']){
    for(const value of [true,false,null,'0.2',NaN,Infinity,-.001,1.001])assert.throws(()=>validateSceneInterchange(image({[key]:value})));
    assert.throws(()=>validateSceneInterchange(doc([wire('r','rect',{style:{[key]:.5}})])));
  }
  for(const style of [{cropWidth:0},{cropHeight:0},{cropX:.01},{cropY:.01},{cropX:.8,cropWidth:.3},{cropY:.8,cropHeight:.3}])assert.throws(()=>validateSceneInterchange(image(style)));
  for(const style of [{},{cropWidth:Number.MIN_VALUE},{cropWidth:1,cropHeight:1,cropX:0,cropY:0},{cropX:.5,cropY:.25,cropWidth:.5,cropHeight:.75}])assert.doesNotThrow(()=>validateSceneInterchange(image(style)));
  for(const style of [{clipContent:true},{cropWidth:.5}])assert.throws(()=>validateSceneInterchange(doc([wire('t','text',{text:'a',runs:[{start:0,end:1,style}]})])));
});

test('names and non-destructive crops round-trip without canonical titles or metadata',()=>{
  const nodes=new Map([['opaque-node',{title:'CANONICAL-NOT-A-LABEL',body:'Visible body',image_data:png,revision:1}]]);
  const source=[item('private-frame','frame',{name:'A <research> & board',style:{clipContent:true,cornerRadius:12},rotation:35}),item('private-image','image',{name:'Source window',parent_id:'private-frame',node_id:'opaque-node',style:{fit:'contain',cropX:.2,cropY:.25,cropWidth:.4,cropHeight:.5,cornerRadius:9,stroke:'#ff0000',strokeWidth:3}})];
  const before=structuredClone(source),exported=exportSceneJSON(source,{nodes}),imported=importSceneJSON(exported.json,{id:fresh()}),again=exportSceneJSON(imported.items,{assets:new Map(imported.assets.map(asset=>[asset.id,asset]))});
  assert.deepEqual(again.document.items,exported.document.items);assert.deepEqual(again.document.assets,exported.document.assets);assert.equal(imported.assets[0].data,png);assert.deepEqual(source,before);
  for(const token of ['opaque-node','private-image','private-frame','CANONICAL-NOT-A-LABEL','node_id','content_revision'])assert(!exported.json.includes(token));
  const {svg}=exportSceneSVG(source,{nodes});assert(svg.includes('<title>A &lt;research&gt; &amp; board</title>'));assert(svg.includes('viewBox="0.2 0.25 0.4 0.5"'));assert(svg.includes('<image width="1" height="1"'));assert(svg.includes('clipPathUnits="userSpaceOnUse"'));assert(svg.includes('stroke="#ff0000" stroke-width="3"'));assert(svg.includes(png));
});

test('plugin preserves names, nested rotated clips and supported image transforms without baking pixels',async()=>{
  const stub=figmaStub(),input=doc([wire('outer','frame',{name:'Outer label',x:50,y:50,width:100,height:100,rotation:45,style:{clipContent:true,cornerRadius:10}}),wire('inner','frame',{name:'Inner label',parent_id:'outer',x:75,y:50,width:100,height:100,rotation:-25,style:{clipContent:true,cornerRadius:5}}),wire('image','image',{name:'Exact source window',parent_id:'inner',asset_id:'a',x:25,y:25,width:200,height:100,rotation:15,style:{fit:'cover',cropX:.25,cropY:.1,cropWidth:.5,cropHeight:.8,cornerRadius:6}})],[{id:'a',data:png}]);
  const imported=await stub.api.importFigma(stub.figma,JSON.stringify(input),true);
  assert(imported.losses.some(loss=>loss.code==='crop-reset-fit'));
  const outer=stub.page.children[0],inner=outer.children[0],image=inner.children[0];
  assert.equal(outer.name,'Outer label');assert.equal(inner.name,'Inner label');assert.equal(image.name,'Exact source window');assert.equal(outer.clipsContent,true);assert.equal(inner.clipsContent,true);assert.equal(image.cornerRadius,6);
  matrixNear(image.absoluteTransform,stub.api.itemTransform(input.items[2]));matrixNear(image.fills[0].imageTransform,[[.5,0,.25],[0,.8,.1]]);assert.equal(image.fills[0].scaleMode,'CROP');
  const exported=validateSceneInterchange(JSON.stringify(await stub.api.exportFigma(stub.figma,'page')));
  assert.deepEqual(exported.items.map(item=>item.name),input.items.map(item=>item.name));assert.equal(exported.items[0].style.clipContent,true);assert.equal(exported.items[1].style.clipContent,true);assert.equal(exported.assets[0].data,png);
  for(const key of ['cropX','cropY','cropWidth','cropHeight'])near(exported.items[2].style[key],input.items[2].style[key]);
  assert(!exported.losses.some(loss=>/image-crop|frame-clipping/.test(loss.code)));
});

test('plugin truthfully reports unsupported crop transforms and bounded source names',async()=>{
  const stub=figmaStub(),image=stub.make('RECTANGLE');image.name='bad\n'+ 'x'.repeat(125);stub.imageBytes.set('raw',c.bitmap(png).bytes);
  for(const imageTransform of [undefined,[[1,.1,0],[0,1,0]],[[-.5,0,.5],[0,.5,0]],[[.5,0,-.1],[0,1,0]],[[.5,0,.6],[0,1,0]]]){
    image.fills=[{type:'IMAGE',imageHash:'raw',scaleMode:'CROP',imageTransform,rotation:20,filters:{contrast:.2}}];
    const exported=validateSceneInterchange(JSON.stringify(await stub.api.exportFigma(stub.figma,'page')));
    for(const code of ['image-crop-transform','image-rotation','image-filters','layer-name'])assert(exported.losses.some(loss=>loss.code===code),code);
    assert.equal(exported.items[0].style.fit,'stretch');assert.equal(exported.items[0].style.cropWidth,undefined);assert.equal(exported.items[0].name.length,120);assert(!exported.items[0].name.includes('\n'));assert.equal(exported.assets[0].data,png);
  }
});

const rendererModule={exports:{}};
const rendererCode=transformSync(readFileSync(new URL('./SceneObjects.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
new Function('require','module','exports',rendererCode)(name=>({'react':React,'./boardSceneModel.mjs':sceneModel,'./sceneRichText.mjs':richText}[name]),rendererModule,rendererModule.exports);
const renderObjects=(items,assets=new Map())=>renderToStaticMarkup(React.createElement('svg',{xmlns:'http://www.w3.org/2000/svg',width:320,height:240,viewBox:'0 0 320 240'},React.createElement(rendererModule.exports.default,{items,nodes:new Map(),assets})));

async function isolatedRenderer(run){
  const executable=process.env.AIDA_TEST_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  assert(existsSync(executable),'Set AIDA_TEST_CHROME to an installed Chromium executable for renderer tests.');
  const profile=mkdtempSync(fileURLToPath(new URL('../.scene-render-test-',import.meta.url)));
  const chrome=spawn(executable,['--headless=new','--remote-debugging-pipe',`--user-data-dir=${profile}`,'--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-sync','--disable-extensions','--host-resolver-rules=MAP * ~NOTFOUND','--window-size=640,480','about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
  let serial=0,buffer='';const pending=new Map();
  chrome.stdio[4].on('data',data=>{buffer+=data.toString();for(let end;(end=buffer.indexOf('\0'))>=0;){const message=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);const handler=pending.get(message.id);if(handler){pending.delete(message.id);clearTimeout(handler.timer);message.error?handler.reject(Error(message.error.message)):handler.resolve(message.result);}}});
  const call=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const id=++serial,timer=setTimeout(()=>{pending.delete(id);reject(Error(`Renderer timeout: ${method}`));},10000);pending.set(id,{resolve,reject,timer});chrome.stdio[3].write(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})})+'\0');});
  try{
    const {targetId}=await call('Target.createTarget',{url:'about:blank'}),{sessionId}=await call('Target.attachToTarget',{targetId,flatten:true});
    const evaluate=async expression=>{const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);return result.result.value;};
    await evaluate(`document.body.style.margin='0'`);
    await run(evaluate);
  }finally{
    const closed=once(chrome,'close');
    chrome.stdio[3].write(JSON.stringify({id:++serial,method:'Browser.close'})+'\0');await closed;
    for(const handler of pending.values()){clearTimeout(handler.timer);handler.reject(Error('Renderer closed'));}
    rmSync(profile,{recursive:true,force:true,maxRetries:3,retryDelay:50});
  }
}

const roundedDistance=(point,frame)=>{
  const angle=-frame.rotation*Math.PI/180,dx=point.x-frame.x-frame.width/2,dy=point.y-frame.y-frame.height/2,r=sceneModel.sceneCornerRadius(frame);
  const x=Math.abs(dx*Math.cos(angle)-dy*Math.sin(angle))-(frame.width/2-r),y=Math.abs(dx*Math.sin(angle)+dy*Math.cos(angle))-(frame.height/2-r);
  return Math.hypot(Math.max(x,0),Math.max(y,0))+Math.min(Math.max(x,y),0)-r;
};

test('actual SVG renderer intersects rotated rounded frame clips for pixels and pointer targets',{timeout:30000},async()=>{
  const outer=item('outer','frame',{x:60,y:60,width:160,height:120,rotation:30,opacity:.5,locked:true,style:{clipContent:true,cornerRadius:24}}),inner=item('inner','frame',{parent_id:'outer',x:100,y:60,width:120,height:120,rotation:-35,opacity:.5,style:{clipContent:true,cornerRadius:12}}),child=item('child','rect',{parent_id:'inner',width:320,height:240,opacity:.8,style:{fill:'#ff0000'}}),items=[outer,inner,child];
  const markup=renderObjects(items),samples=[];
  for(let y=10;y<230;y+=10)for(let x=10;x<310;x+=10){const a=roundedDistance({x,y},outer),b=roundedDistance({x,y},inner);if(Math.abs(a)>3&&Math.abs(b)>3)samples.push({x,y,inside:a<0&&b<0,category:`${a<0}-${b<0}`});}
  assert.equal(new Set(samples.map(sample=>sample.category)).size,4);
  await isolatedRenderer(async evaluate=>{
    await evaluate(`globalThis.raster=async markup=>{const svg=new DOMParser().parseFromString(markup,'image/svg+xml').documentElement;svg.setAttribute('width','320');svg.setAttribute('height','240');svg.setAttribute('viewBox','0 0 320 240');const image=new Image();image.src='data:image/svg+xml;base64,'+btoa(unescape(encodeURIComponent(new XMLSerializer().serializeToString(svg))));await image.decode();const canvas=document.createElement('canvas');canvas.width=320;canvas.height=240;const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);return ctx;}`);
    const check=async html=>evaluate(`(async()=>{document.body.innerHTML=${JSON.stringify(html)};const ctx=await raster(${JSON.stringify(html)});return ${JSON.stringify(samples)}.map(({x,y})=>({hit:document.elementFromPoint(x,y)?.closest('[data-scene-id]')?.dataset.sceneId||null,pixel:Array.from(ctx.getImageData(x,y,1,1).data)}));})()`);
    const actual=await check(markup);
    for(let index=0;index<samples.length;index++){const sample=samples[index],result=actual[index];assert.equal(result.hit,sample.inside?'child':null,JSON.stringify(sample));near(result.pixel[3],sample.inside?51:0);}
    assert(await evaluate(`document.querySelector('[data-scene-id="child"]').classList.contains('is-locked')`));
    const exported=await check(exportSceneSVG(items).svg);
    assert.deepEqual(exported.map(result=>result.pixel),actual.map(result=>result.pixel));
    const changed=[{...outer,style:{...outer.style,clipContent:false}},inner,child];
    await check(renderObjects(changed));
    const point=samples.find(sample=>sample.category==='false-true');
    assert.equal(await evaluate(`document.elementFromPoint(${point.x},${point.y})?.closest('[data-scene-id]')?.dataset.sceneId`),'child');
    const hidden=renderObjects([{...outer,visible:false},inner,child]);await check(hidden);assert.equal(await evaluate(`document.querySelector('[data-scene-id="child"]')`),null);
  });
});

test('actual image renderer and SVG export match crop pixels, fit, rounded corners and borders',{timeout:30000},async()=>{
  await isolatedRenderer(async evaluate=>{
    const data=await evaluate(`(()=>{const c=document.createElement('canvas');c.width=80;c.height=40;const ctx=c.getContext('2d');for(const [colour,x,y] of [['#ff0000',0,0],['#00ff00',40,0],['#0000ff',0,20],['#ffff00',40,20]]){ctx.fillStyle=colour;ctx.fillRect(x,y,40,20);}return c.toDataURL('image/png');})()`);
    const image=item('image','image',{x:20,y:20,width:100,height:80,asset_id:'a',style:{fit:'contain',cropX:.5,cropY:0,cropWidth:.5,cropHeight:.5,cornerRadius:16,stroke:'#000000',strokeWidth:4}}),assets=new Map([['a',{id:'a',data}]]);
    await evaluate(`globalThis.samples=async markup=>{const svg=new DOMParser().parseFromString(markup,'image/svg+xml').documentElement;svg.setAttribute('width','320');svg.setAttribute('height','240');svg.setAttribute('viewBox','0 0 320 240');const im=new Image();im.src='data:image/svg+xml;base64,'+btoa(unescape(encodeURIComponent(new XMLSerializer().serializeToString(svg))));await im.decode();const c=document.createElement('canvas');c.width=320;c.height=240;const ctx=c.getContext('2d');ctx.drawImage(im,0,0);return [[50,50],[80,20],[20,20],[70,27],[70,93]].map(([x,y])=>Array.from(ctx.getImageData(x,y,1,1).data));}`);
    const sample=markup=>evaluate(`samples(${JSON.stringify(markup)})`);
    const actual=await sample(renderObjects([image],assets));
    assert.deepEqual(actual[0],[0,255,0,255]);assert.deepEqual(actual[1],[0,0,0,255]);assert.equal(actual[2][3],0);assert.deepEqual(actual,await sample(exportSceneSVG([image],{assets}).svg));
    for(const fit of ['contain','cover','stretch']){
      const uncropped={...image,style:{fit}},pixels=await sample(renderObjects([uncropped],assets));
      assert.deepEqual(pixels,await sample(exportSceneSVG([uncropped],{assets}).svg));
      assert.equal(pixels[3][3],fit==='contain'?0:255);assert.equal(pixels[4][3],fit==='contain'?0:255);
    }
    assert.equal(assets.get('a').data,data);
  });
});

test('plugin Unicode conversion explicitly refuses UTF-16 offsets inside a surrogate pair',()=>{
  const {api}=plugin();assert.equal(api.utf16ToPoint('A\u{1D11E}B',3),2);assert.equal(api.pointToUtf16('A\u{1D11E}B',2),3);assert.throws(()=>api.utf16ToPoint('A\u{1D11E}B',2),/splits/);
});
