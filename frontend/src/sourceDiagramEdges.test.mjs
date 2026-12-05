import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceDiagramAnnotation,sourceDiagramConnection,sourceDiagramEdgePresentation} from './sourceDiagramEdges.mjs';

test('only explicit native diagram provenance changes an edge into an untyped source line',()=>{
  for(const value of [undefined,{}, {label:'source diagram'}, {source_diagram:{}}, {source_diagram:[]}, {source_diagram:{native_node_id:false}}]){
    assert.equal(sourceDiagramConnection(value),null);
    assert.equal(sourceDiagramEdgePresentation(value),null);
  }
});

test('default source labels stay off-canvas while accessible meaning remains explicitly untyped',()=>{
  const edge=Object.freeze({id:'line-1',label:'source diagram',status:'confirmed',source_ids:Object.freeze(['archive-1']),
    source_diagram:Object.freeze({native_node_id:'1:55',arrowhead_end:'TRIANGLE_ARROW'})});
  const before=structuredClone(edge),view=sourceDiagramEdgePresentation(edge,{linked:true,selected:true});
  assert.equal(view.label,undefined);
  assert.equal(view.className,'relationship-source-diagram');
  assert.match(view.ariaLabel,/Source diagram connection; meaning untyped;/);
  assert.match(view.ariaLabel,/native Figma object 1:55/);
  assert.ok(!view.ariaLabel.includes('Confirmed'));
  assert.equal(view.style.stroke,'#a9abad');assert.equal(view.style.strokeDasharray,'2 5');
  assert.equal(view.markerEnd.type,'arrowclosed');
  assert.deepEqual(edge,before);
});

test('a human-edited diagram label remains visible without promoting it to an asserted relationship',()=>{
  for(const label of ['Possible introduction','Source diagram','source diagram: context']){
    const view=sourceDiagramEdgePresentation({label,status:'active',source_diagram:{raw_id:'1:8'}});
    assert.equal(view.label,label);assert.match(view.ariaLabel,/meaning untyped/);
    assert.match(view.ariaLabel,new RegExp(`label: ${label}`));
    assert.equal(view.className,'relationship-source-diagram');
  }
});

test('native arrowheads and source object ID survive through the source-reader adapter',()=>{
  const edge={source_ids:['archive-fallback'],source_diagram:{raw_id:'4:5',archive_source_id:'archive-explicit',marker_start:'Arrow',marker_end:'NONE'}};
  assert.deepEqual(sourceDiagramConnection(edge),{rawId:'4:5',rawIds:['4:5'],annotationRawIds:[],annotationText:'',sourceId:'archive-explicit',markerStart:'arrow',markerEnd:null});
  const view=sourceDiagramEdgePresentation(edge);
  assert.equal(view.markerStart.type,'arrow');assert.equal(view.markerEnd,undefined);
  assert.equal(sourceDiagramConnection({source_ids:['archive-fallback'],source_diagram:{native_node_id:'1:1',end_arrowhead:'LINE_ARROW'}}).sourceId,'archive-fallback');
  assert.equal(sourceDiagramEdgePresentation({source_diagram:{native_node_id:'1:1',end_arrowhead:'LINE_ARROW'}}).markerEnd.type,'arrow');
});

test('native X and question annotations remain uninterpreted source text, including composite source IDs',()=>{
  const edge=Object.freeze({label:'source diagram',source_ids:Object.freeze(['archive']),source_diagram:Object.freeze({native_node_id:'1:125',
    native_node_ids:Object.freeze(['1:125','1:126']),annotation_raw_ids:Object.freeze(['1:132']),annotation_text:Object.freeze(['X','?']),uninterpreted_annotations:true})});
  const before=structuredClone(edge),diagram=sourceDiagramConnection(edge),view=sourceDiagramEdgePresentation(edge);
  assert.equal(diagram.annotationText,'X · ?');assert.equal(view.annotationText,'X · ?');
  assert.match(view.ariaLabel,/Source annotation, uninterpreted: X · \?/);
  assert.ok(!/rejected|blocked|accepted|confirmed/i.test(view.ariaLabel));
  assert.deepEqual(diagram.rawIds,['1:125','1:126']);assert.deepEqual(diagram.annotationRawIds,['1:132']);
  assert.deepEqual(edge,before);
});

test('annotation rendering rejects nontext values and marks bounded Unicode-safe excerpts',()=>{
  assert.equal(sourceDiagramAnnotation({source_diagram:{annotation_text:'X'}}),'X');
  assert.equal(sourceDiagramAnnotation({source_diagram:{annotation_text:[null,4,{},'?',false]}}),'?');
  assert.equal(sourceDiagramAnnotation({source_diagram:{annotation_text:{html:'unsafe'}}}),'');
  const value=sourceDiagramAnnotation({source_diagram:{annotation_text:'🧭'.repeat(100)}},12);
  assert.equal(Array.from(value).length,12);assert.equal(value,'🧭'.repeat(11)+'…');
});
