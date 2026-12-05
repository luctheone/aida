import test from 'node:test';
import assert from 'node:assert/strict';
import {archiveIndexScrollTop,filterFigmaArchive,parseFigmaArchive,safeFigmaObjectUrl} from './figmaArchiveModel.mjs';

function fixture(){return {schemaVersion:1,importer:'private-figma-board',captured_at:'2026-10-26T14:00:00+08:00',statement_time:null,
  manifest:{file_key:'synthetic-file',page_id:'0:1',nodes:[
    {id:'1:1',type:'text',name:'A short node label',x:5,y:10,w:300,h:150,capture_path:'/private/synthetic/original.png'},
    {id:'1:2',type:'rounded-rectangle',name:'Synthetic portrait',source_node_url:'https://www.figma.com/design/synthetic-file?node-id=1-2'},
    {id:'1:3',type:'line',name:'Line 3'},
  ]},curation:{'1:1':{title:'A precise source title',body:'First source paragraph.\n\nSecond paragraph preserves <literal> text.',text_method:'native-figma-text',asset_path:null,space:'Synthetic research'},
    '1:3':{board_role:'omit'}},asset_assessments:[{raw_id:'1:2',status:'embedded',path:'/private/synthetic/portrait.png'}],coverage:[
    {id:'1:1',role:'content',visual:true,image_status:'not-required-native-text',text_method:'native-figma-text'},
    {id:'1:2',role:'content',visual:true,image_status:'embedded',text_method:'none'},
    {id:'1:3',role:'omit',visual:false,image_status:'explicitly-omitted',text_method:'none'},
  ]};}

test('reads actual archive shape with exact curated text, IDs and separate capture/statement dates',()=>{
  const raw=fixture(),parsed=parseFigmaArchive(JSON.stringify(raw));
  assert.equal(parsed.error,null);assert.equal(parsed.objects.length,3);
  assert.equal(parsed.objects[0].title,raw.curation['1:1'].title);
  assert.equal(parsed.objects[0].body,raw.curation['1:1'].body);
  assert.equal(parsed.objects[0].nativeText,true);
  assert.equal(parsed.objects[0].imageLabel,'Native text · no image needed');
  assert.equal(parsed.capturedAt,'2026-10-26T14:00:00+08:00');assert.equal(parsed.statementAt,null);
  assert.equal(parsed.objects[2].archiveOnly,true);assert.equal(parsed.objects[2].roleLabel,'Archive only');
});

test('exposes no asset paths, data images or raw metadata through the reading model',()=>{
  const parsed=parseFigmaArchive(JSON.stringify(fixture()));
  assert.ok(!JSON.stringify(parsed).includes('/private/'));
  assert.ok(!JSON.stringify(parsed).includes('capture_path'));
  assert.equal(parsed.objects[1].imageLabel,'Image preserved on the board');
});

test('metadata-only text remains a node label, never fabricated full source text',()=>{
  const raw=fixture();raw.curation={};
  const parsed=parseFigmaArchive(JSON.stringify(raw));
  assert.equal(parsed.objects[0].title,'A short node label');assert.equal(parsed.objects[0].body,'');
  assert.equal(parsed.objects[0].hasBody,false);
  assert.equal(parsed.objects[0].methodLabel,'Native Figma text'); // archive records declared method separately
  raw.coverage=[];
  assert.equal(parseFigmaArchive(JSON.stringify(raw)).objects[0].methodLabel,'Node label · possibly truncated');
});

test('search finds exact native object IDs and phrases throughout full bodies without mutation',()=>{
  const parsed=parseFigmaArchive(JSON.stringify(fixture())),before=JSON.stringify(parsed);
  assert.equal(filterFigmaArchive(parsed.objects,'1:2')[0].title,'Synthetic portrait');
  assert.equal(filterFigmaArchive(parsed.objects,'SECOND literal')[0].id,'1:1');
  assert.equal(filterFigmaArchive(parsed.objects,'unavailable phrase').length,0);
  assert.equal(filterFigmaArchive(parsed.objects,'').length,3);
  assert.equal(JSON.stringify(parsed),before);
});

test('links allow only safe HTTPS Figma origins and construct a node URL from safe identifiers',()=>{
  assert.equal(safeFigmaObjectUrl('javascript:alert(1)','','1:1'),null);
  assert.equal(safeFigmaObjectUrl('https://figma.com.example.org/x','','1:1'),null);
  assert.equal(safeFigmaObjectUrl('file:///private/secret','','1:1'),null);
  assert.equal(safeFigmaObjectUrl('https://user:secret@figma.com/x','','1:1'),null);
  assert.equal(safeFigmaObjectUrl(null,'synthetic-file','1:1'),'https://www.figma.com/design/synthetic-file?node-id=1-1');
  assert.equal(safeFigmaObjectUrl('https://www.figma.com/design/example?node-id=1-2','','1:1'),'https://www.figma.com/design/example?node-id=1-2');
});

test('invalid or duplicate-object archives fail with a safe error instead of leaking JSON',()=>{
  for(const content of ['not JSON',JSON.stringify({manifest:{nodes:'wrong'}})]){
    const parsed=parseFigmaArchive(content);assert.equal(parsed.objects.length,0);assert.ok(parsed.error);
  }
  const raw=fixture();raw.manifest.nodes.push({...raw.manifest.nodes[0]});
  const parsed=parseFigmaArchive(JSON.stringify(raw));assert.equal(parsed.objects.length,0);assert.ok(parsed.error);
});

test('supports wrapped overrides, reference-only coverage and unknown capture dates',()=>{
  const raw=fixture();raw.curation={overrides:raw.curation};raw.captured_at='/private/not-a-date';
  raw.coverage[1]={...raw.coverage[1],role:'reference',visual:false};
  const parsed=parseFigmaArchive(JSON.stringify(raw));
  assert.equal(parsed.objects[0].hasBody,true);assert.equal(parsed.capturedAt,null);
  assert.equal(parsed.objects[1].archiveOnly,true);assert.equal(parsed.objects[1].roleLabel,'Archive only');
});

test('accepted recovered arrows are source diagrams, never native text or asserted relationships',()=>{
  const raw=fixture();
  raw.curation['1:3']={board_role:'omit',title:'Source drawing 1:3',body:'A reviewed geometric route. Exact source annotation: ?.',text_method:'assistant-curation'};
  raw.source_diagram_recovery={arrows:[{raw_id:'1:3',review:{accepted_for_source_diagram:true},working_edge_proposal:{id:'synthetic-edge',from_id:'synthetic-first',to_id:'synthetic-second',status:'proposed',label:'source diagram',source_diagram:{native_node_id:'1:3'}}}]};
  const parsed=parseFigmaArchive(JSON.stringify(raw)),arrow=parsed.objects[2];
  assert.equal(arrow.sourceDiagram,true);assert.equal(arrow.archiveOnly,false);
  assert.equal(arrow.roleLabel,'Working source diagram');assert.equal(arrow.nativeText,false);
  assert.equal(arrow.methodLabel,'Assistant curation');assert.equal(arrow.body,raw.curation['1:3'].body);
  assert.equal(filterFigmaArchive(parsed.objects,'working source diagram')[0].id,'1:3');
});

test('unaccepted, missing or mismatched arrow proposals remain archive-only',()=>{
  const raw=fixture();
  const accepted={raw_id:'1:3',review:{accepted_for_source_diagram:true},working_edge_proposal:{id:'synthetic-edge',from_id:'a',to_id:'b',source_diagram:{native_node_id:'1:3'}}};
  for(const candidate of [
    {...accepted,review:{accepted_for_source_diagram:false}},
    {...accepted,review:{accepted_for_source_diagram:'true'}},
    {...accepted,working_edge_proposal:null},
    {...accepted,working_edge_proposal:{...accepted.working_edge_proposal,source_diagram:{native_node_id:'1:4'}}},
  ]){
    raw.source_diagram_recovery={arrows:[candidate]};
    const arrow=parseFigmaArchive(JSON.stringify(raw)).objects[2];
    assert.equal(arrow.archiveOnly,true);assert.equal(arrow.sourceDiagram,false);assert.equal(arrow.roleLabel,'Archive only');
  }
});

test('selected object reveal uses the scroll viewport, independent of document offset parents',()=>{
  // The 125th row is already on screen; different ancestor offsets must not move it.
  assert.equal(archiveIndexScrollTop({scrollTop:5400,clientHeight:120,parentTop:380,itemTop:400,itemBottom:450}),5400);
  // A lower row needs exactly the clipped delta, rather than an unrelated offsetTop.
  assert.equal(archiveIndexScrollTop({scrollTop:5400,clientHeight:120,parentTop:380,itemTop:490,itemBottom:540}),5440);
  assert.equal(archiveIndexScrollTop({scrollTop:5400,clientHeight:120,parentTop:380,itemTop:350,itemBottom:400}),5370);
  // A collapsed narrow directory has no measurable height yet; opening will reveal it.
  assert.equal(archiveIndexScrollTop({scrollTop:5400,clientHeight:0,parentTop:0,itemTop:0,itemBottom:0}),5400);
});
