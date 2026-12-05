import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {transformSync} from 'esbuild';
import {FIGMA_REFERENCE_FILE,FIGMA_NATIVE_LINES} from './figmaBoardReference.mjs';
import {figmaSourceGeometry,figmaSourceRecord,figmaSourceText,isFigmaSourceObject,figmaSourceTextStyle,figmaSourceFlowGeometry,figmaOriginalEdges,figmaOriginalLineSegments,figmaOriginalDrawingSegments} from './figmaBoardLayout.mjs';
import {overviewEdgeSegment} from './boardOverviewModel.mjs';

function record(id,raw='1:297',box={x:1497,y:364,w:401,h:220}){
  return {id,type:'note',title:'Fictional source title',body:'Original sentence\n\n# Literal heading\nAnother sentence.',x:9000,y:8000,
    presentation:{form:'annotation',width:140,height:80},
    figma_provenance:{file_key:FIGMA_REFERENCE_FILE,node_id:raw,raw_type:'text',text_method:'native-figma-text',raw_geometry:box}};
}

test('original placement keeps precise source bounds instead of editable-card clamps or island coordinates',()=>{
  const source=record('tiny','1:17',{x:-2230,y:-2636,w:201.125,h:6});
  const before=structuredClone(source);Object.freeze(source);
  assert.deepEqual(figmaSourceFlowGeometry(source),{position:{x:-2230,y:-2636},style:{width:201.125,height:6}});
  assert.deepEqual(figmaSourceGeometry(record('wide','1:120',{x:4112,y:-1478,w:2443,h:200})),{x:4112,y:-1478,width:2443,height:200});
  assert.deepEqual(source,before,'source text, working arrangement and presentation are untouched');
});

test('non-source and malformed bounds cannot enter the original layout',()=>{
  const source=record('one');
  for(const node of [{id:'working',x:1,y:2}, {...source,figma_provenance:{...source.figma_provenance,file_key:'different-file'}},
    ...[NaN,Infinity,-1,0,'20'].map(w=>({...source,figma_provenance:{...source.figma_provenance,raw_geometry:{x:0,y:0,w,h:20}}}))]){
    assert.equal(figmaSourceGeometry(node),null);assert.equal(isFigmaSourceObject(node),false);
  }
});

test('native source words remain verbatim and unverified labels never replace them',()=>{
  const source=record('one');
  assert.equal(figmaSourceText(source),source.body);
  const unverified={...source,figma_provenance:{...source.figma_provenance,text_method:'figma-name-prefix-unverified'}};
  assert.equal(figmaSourceText(unverified),null);assert.equal(isFigmaSourceObject(unverified),false);
  assert.equal(isFigmaSourceObject({...unverified,image_data:'data:image/png;base64,actual-fixture'}),true,'a real supplied source image is eligible without invented text');
});

const originalPixels='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1kAAAAASUVORK5CYII=';
const editedPixels='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const snapshot=node=>Object.fromEntries(['title','body','image_url','image_data'].map(key=>[key,node[key]??null]));
const imageOf=node=>node.image_url||node.image_data;

test('successive Working edits and image removal never alter original text, title, pixels or eligibility',()=>{
  const text=record('text'),image={...record('image'),image_data:originalPixels,figma_provenance:{...record('image').figma_provenance,raw_type:'RECTANGLE'}};
  for(const original of [text,image]){
    const savedSnapshot=snapshot(original),before=structuredClone(original);
    for(const patch of [{title:'Working heading',body:'Working words',image_url:editedPixels,image_data:''},{title:'Another heading',body:'Another revision',image_url:'',image_data:''}]){
      const working=Object.freeze({...original,...patch,figma_original:Object.freeze(savedSnapshot)}),projected=figmaSourceRecord(working);
      assert.equal(projected.title,original.title);assert.equal(projected.body,original.body);
      assert.equal(imageOf(projected),imageOf(original)??null);
      assert.equal(isFigmaSourceObject(working),true,'clearing Working images must not drop an Original object');
      assert.deepEqual(figmaSourceFlowGeometry(projected),figmaSourceFlowGeometry(original));
      assert.equal(projected.figma_provenance,working.figma_provenance);assert.equal(projected.source_ids,working.source_ids);
      assert.equal(working.body,patch.body);assert.equal(working.image_url,patch.image_url);
      if(original===text)assert.equal(figmaSourceText(working),original.body);
    }
    assert.deepEqual(original,before);assert.deepEqual(savedSnapshot,snapshot(original));
  }
});

const boardSource=readFileSync(new URL('./EvidenceBoard.jsx',import.meta.url),'utf8');
const sourceComponent=boardSource.slice(boardSource.indexOf('function FigmaSourceNode('),boardSource.indexOf('function FigmaSourceEdge('));
const compiled=transformSync(sourceComponent,{loader:'jsx'}).code;
const FigmaSourceNode=new Function('React','useContext','BoardDiagnostics','figmaSourceRecord','figmaSourceText','figmaSourceTextStyle','imageOf','Position','Handle','SourceBitmap',`${compiled};return FigmaSourceNode;`)(
  React,()=>null,null,figmaSourceRecord,figmaSourceText,figmaSourceTextStyle,imageOf,{Top:'top',Right:'right',Bottom:'bottom',Left:'left'},()=>null,props=>React.createElement('img',props));
const imageSelectors=boardSource.slice(boardSource.indexOf('  const imageRecord='),boardSource.indexOf('  const fullCanvas='));
const selectImage=new Function('state','imageId','original','figmaSourceRecord','imageOf',`${imageSelectors};return imageNode;`);

test('the real Original renderer and reference image viewer select source text and pixels, not edited fields',()=>{
  const original=record('one');
  const edited={...original,title:'Edited heading',body:'Edited body',image_url:editedPixels,figma_original:snapshot(original)};
  const textMarkup=renderToStaticMarkup(React.createElement(FigmaSourceNode,{data:{memory:edited},selected:false}));
  assert(textMarkup.includes(original.body));assert(!textMarkup.includes(edited.body));assert(!textMarkup.includes(editedPixels));
  const image={...original,image_url:originalPixels,figma_provenance:{...original.figma_provenance,raw_type:'RECTANGLE'}};
  for(const changed of [editedPixels,'']){
    const working={...image,title:'Working image',image_url:changed,image_data:'',figma_original:snapshot(image)};
    const markup=renderToStaticMarkup(React.createElement(FigmaSourceNode,{data:{memory:working},selected:true}));
    assert(markup.includes(`src="${originalPixels}"`));assert(!markup.includes('Working image'));
    const selected=selectImage({nodes:[working]},working.id,true,figmaSourceRecord,imageOf);
    assert.equal(imageOf(selected),originalPixels);assert.equal(selected.title,image.title);
    assert.equal(selectImage({nodes:[working]},working.id,false,figmaSourceRecord,imageOf),changed?working:null);
  }
  assert.equal(selectImage({nodes:[]},'missing',true,figmaSourceRecord,imageOf),null);
});

test('Original search uses source text and source view remains non-authoring, non-draggable and non-connectable',()=>{
  const original=record('one'),working={...original,title:'Working title',body:'Working body',figma_original:snapshot(original)};
  const selectors=boardSource.slice(boardSource.indexOf('  const subset = useMemo('),boardSource.indexOf('  const originalDrawings='));
  const select=new Function('state','original','query','figmaSourceRecord','isFigmaSourceObject','useMemo',`const fullCanvas=true,overviewAvailable=false,focusedSpaces=null,filter='all',lens='all',matchesLens=()=>true;${selectors};return subset;`);
  assert.equal(select({nodes:[working]},true,'Original sentence',figmaSourceRecord,isFigmaSourceObject,fn=>fn()).length,1);
  assert.equal(select({nodes:[working]},true,'Working body',figmaSourceRecord,isFigmaSourceObject,fn=>fn()).length,0);
  assert.equal(select({nodes:[working]},false,'Working body',figmaSourceRecord,isFigmaSourceObject,fn=>fn())[0],working);
  assert.match(boardSource,/const authoringEnabled=fullCanvas&&!original&&!overview/);
  assert.match(boardSource,/\{authoringEnabled&&<BoardAuthoring/);
  assert.match(boardSource,/else if\(!interaction.current.original\)authoringRef.current\?\.openEdit/);
  const projection=boardSource.slice(boardSource.indexOf('    if(original){'),boardSource.indexOf('    const matching ='));
  assert.match(projection,/data:\{memory:node,open:openMemory\}/,'projected fields also feed the unchanged far-overview renderer and double-click picker');
  assert.match(projection,/draggable:false,connectable:false/);
  assert.match(sourceComponent,/isConnectable=\{false\}/);
});

test('source typography uses the inspected Figma sizes, alignment and nine percent tracking',()=>{
  const reference=figmaSourceTextStyle(record('strategy'));
  assert.equal(reference.fontFamily,'Instrument Serif');assert.equal(reference.fontSize,15);
  assert.equal(reference.textAlign,'left');assert.ok(Math.abs(reference.letterSpacing-1.35)<1e-10);
  const tiny=figmaSourceTextStyle(record('email','1:17'));
  assert.equal(tiny.fontSize,12);assert.equal(tiny.textAlign,'left');assert.ok(Math.abs(tiny.letterSpacing-1.08)<1e-10);
  assert.equal(figmaSourceTextStyle(record('italic','1:216')).fontStyle,'italic');
});

test('only recovered source diagrams with both visible source endpoints appear; all graph records survive',()=>{
  const a=record('a'),b=record('b'),working={id:'working',title:'Working context'};
  const edges=[{id:'native',from_id:'a',to_id:'b',source_diagram:{native_node_id:'1:98'}},
    {id:'semantic',from_id:'a',to_id:'b',label:'could introduce',status:'proposed'},
    {id:'missing',from_id:'a',to_id:'hidden',source_diagram:{native_node_id:'1:18'}},
    {id:'not-source',from_id:'a',to_id:'working',source_diagram:{native_node_id:'1:24'}},
    {id:'archived',status:'archived',from_id:'a',to_id:'b',source_diagram:{native_node_id:'1:25'}}];
  const before=structuredClone(edges);
  assert.deepEqual(figmaOriginalEdges([a,b,working],edges).map(edge=>edge.id),['native']);
  assert.deepEqual(figmaOriginalLineSegments([a,b,working],edges).map(line=>line.id),['1:98']);
  assert.deepEqual(edges,before);
});

test('recovered lines retain native line placement and rotation rather than nearest-card routing',()=>{
  const nodes=[record('a'),record('b')];
  const edges=[{id:'up',from_id:'a',to_id:'b',source_diagram:{native_node_id:'1:18',native_node_ids:['1:98']}}];
  const [vertical,horizontal]=figmaOriginalLineSegments(nodes,edges);
  assert.equal(vertical.sourceX,-2308);assert.equal(vertical.sourceY,-2623);
  assert.ok(Math.abs(vertical.targetX+2308)<1e-8);assert.ok(Math.abs(vertical.targetY+2591)<1e-8);
  assert.deepEqual([horizontal.sourceX,horizontal.sourceY,horizontal.targetX,horizontal.targetY],[764,-1666,912,-1666]);
  assert.equal(figmaOriginalLineSegments(nodes,[...edges,...edges]).length,2,'composite drawing paths are not painted twice');
});

test('far overview paints the same native endpoints, while missing/hidden endpoints suppress the drawing',()=>{
  const source={id:'a',position:{x:100,y:200},measured:{width:100,height:20}},target={id:'b',position:{x:400,y:250},measured:{width:120,height:30}};
  const segment={sourceX:764,sourceY:-1666,targetX:912,targetY:-1666};
  const edge={id:'native',source:'a',target:'b',type:'figmaSource',data:{segment}};
  assert.deepEqual(overviewEdgeSegment(edge,[source,target]),segment);
  assert.equal(overviewEdgeSegment(edge,[source]),null);
  assert.equal(overviewEdgeSegment(edge,[source,{...target,hidden:true}]),null);
  assert.equal(overviewEdgeSegment({...edge,data:{segment:{...segment,targetX:NaN}}},[source,target]),null);
});

test('the complete original view can recover every native stroke purely as drawings without creating semantic edges',()=>{
  const sources=Array.from({length:299},(_,index)=>record(`source-${index}`,`fixture:${index}`));
  const before=structuredClone(sources),drawings=figmaOriginalDrawingSegments(sources);
  assert.equal(drawings.length,59);
  assert.deepEqual(drawings.map(line=>line.id),FIGMA_NATIVE_LINES.map(line=>line.id));
  assert.ok(drawings.every(line=>!Object.hasOwn(line,'source')&&!Object.hasOwn(line,'target')&&!Object.hasOwn(line,'edgeId')),'strokes assert no relationship or endpoint identity');
  const upright=drawings.find(line=>line.id==='1:18');
  assert.ok(Math.abs(upright.targetX+2308)<1e-8);assert.ok(Math.abs(upright.targetY+2591)<1e-8);
  assert.deepEqual(sources,before);
});

test('partial, filtered, duplicate or non-source views never reveal unassociated original drawings',()=>{
  const sources=Array.from({length:299},(_,index)=>record(`source-${index}`,`fixture:${index}`));
  assert.deepEqual(figmaOriginalDrawingSegments(sources.slice(1)),[],'removing a protected object disables the complete drawing layer');
  assert.deepEqual(figmaOriginalDrawingSegments(sources,{filter:'person'}),[]);
  assert.deepEqual(figmaOriginalDrawingSegments(sources,{query:'something'}),[]);
  assert.deepEqual(figmaOriginalDrawingSegments([...sources.slice(1),sources[1]]),[]);
  assert.deepEqual(figmaOriginalDrawingSegments([...sources.slice(1),{id:'working'}]),[]);
});
