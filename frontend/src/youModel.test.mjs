import test from 'node:test';
import assert from 'node:assert/strict';
import {youFolders,boardViewContext,buildYouAtlas,searchYouAreas} from './youModel.mjs';

test('personal descendants remain separate from external boards and malformed cycles',()=>{
  const repository={folders:[{id:'personals',parent_id:null},{id:'you',parent_id:'personals'},{id:'eyes',parent_id:'face'},{id:'face',parent_id:'you'},{id:'external',parent_id:null},{id:'cycle-a',parent_id:'cycle-b'},{id:'cycle-b',parent_id:'cycle-a'}]};
  assert.deepEqual(youFolders(repository).map(row=>row.id),['you','eyes','face']);
});

test('current view reflects saved board only and personal scope stays protected',()=>{
  const repository={folders:[{id:'you',parent_id:'personals'},{id:'eyes',parent_id:'you'}],boards:[{id:'b1',folder_id:'eyes',name:'Eye area'},{id:'b2',folder_id:'externals',name:'Research'}]};
  assert.deepEqual(boardViewContext(repository,'b1'),{id:'b1',name:'Eye area',personal:true,protected:true});
  assert.equal(boardViewContext(repository,'b2').protected,false);
  assert.equal(boardViewContext(repository,'unknown'),null);
});

const catalog={folders:[
  {id:'you',name:'You',parent_id:'personals'},
  {id:'r2',name:'Detail',parent_id:'r1'},
  {id:'r0',name:'My practice',parent_id:'you'},
  {id:'r1',name:'Daily work',parent_id:'r0'},
  {id:'empty',name:'Unmapped',parent_id:'you'},
  {id:'other',name:'Outside',parent_id:'externals'},
],boards:[
  {id:'b1',folder_id:'r1',name:'Drafts'},
  {id:'b2',folder_id:'r1',name:'References'},
  {id:'b3',folder_id:'r2',name:'Details'},
  {id:'root-board',folder_id:'you',name:'Loose notes'},
  {id:'outside',folder_id:'other',name:'External'},
  {id:'orphan',folder_id:'gone',name:'Missing folder'},
]};

test('atlas projects arbitrary collections, full paths and multiple boards without modifying the catalog',()=>{
  const before=JSON.stringify(catalog),atlas=buildYouAtlas(catalog);
  assert.deepEqual(atlas.collections.map(item=>item.id),['r0','empty']);
  assert.deepEqual(atlas.paths.get('r2').map(item=>item.name),['My practice','Daily work','Detail']);
  assert.deepEqual(atlas.boardsByFolder.get('r1').map(item=>item.id),['b1','b2']);
  assert.equal(atlas.boards.length,4);
  assert.deepEqual(atlas.folderStats.get('r0'),{areaCount:2,boardCount:3,nodeCount:0,preview:''});
  assert.equal(atlas.folderStats.get('you').boardCount,4);
  assert.equal(atlas.folderStats.get('empty').boardCount,0);
  assert.equal(JSON.stringify(catalog),before);
});

test('counts include all non-archived items, but optional previews exclude protected and unknown sensitivity',()=>{
  const nodes=[
    {board_id:'b1',status:'archived',title:'Old title',sensitivity:'public'},
    {board_id:'b1',title:'Protected title',sensitivity:'sensitive'},
    {board_id:'b1',title:'Restricted title',sensitivity:'restricted'},
    {board_id:'b1',title:'Unclassified'},
    {board_id:'b1',title:'  Actual\n  title  ',sensitivity:'private'},
    {board_id:'b2',title:'Second board title',sensitivity:'public'},
    {board_id:'outside',title:'External',sensitivity:'public'},
    {title:'Unassigned',sensitivity:'public'},
    {board_id:'b3',title:'Child title',sensitivity:'private'},
  ];
  const atlas=buildYouAtlas(catalog,nodes);
  assert.deepEqual(atlas.boardStats.get('b1'),{nodeCount:4,preview:'Actual title'});
  assert.equal(atlas.folderStats.get('r1').nodeCount,6);
  assert.equal(atlas.folderStats.get('r1').preview,'Actual title');
  assert.equal(atlas.folderStats.get('r0').preview,'','parent does not pretend a descendant title belongs to it');
  assert.equal(atlas.boardStats.has('outside'),false);
  assert.equal(atlas.folderStats.get('you').nodeCount,6);
});

test('preview text is bounded, plain text and never synthesized from bodies or images',()=>{
  const title='x'.repeat(110),atlas=buildYouAtlas(catalog,[{board_id:'b1',sensitivity:'private',title},{board_id:'b2',sensitivity:'public',body:'Do not substitute source body',image_data:'not a preview'}]);
  assert.equal(atlas.boardStats.get('b1').preview,'x'.repeat(87)+'…');
  assert.equal(atlas.boardStats.get('b2').preview,'');
});

test('search finds nested names and multi-term paths without a fixed catalog or expansion state',()=>{
  const atlas=buildYouAtlas(catalog);
  assert.deepEqual(searchYouAreas(atlas,'  DAILY   detail ').map(item=>item.id),['r2']);
  assert.deepEqual(searchYouAreas(atlas,'unmapped').map(item=>item.id),['empty']);
  assert.deepEqual(searchYouAreas(atlas,'outside'),[]);
  assert.deepEqual(searchYouAreas(atlas,'not present'),[]);
  assert.deepEqual(searchYouAreas(atlas,'   '),[]);
  assert.equal(searchYouAreas(atlas,'practice').length,3);
});

test('empty and malformed catalogs terminate without fabricating boards',()=>{
  for(const value of [null,undefined,{}]){
    const atlas=buildYouAtlas(value);assert.equal(atlas.boards.length,0);assert.equal(atlas.collections.length,0);
  }
  const atlas=buildYouAtlas({folders:[{id:'you',parent_id:'loop',name:'You'},{id:'loop',parent_id:'you',name:'Loop'}]});
  assert.equal(atlas.folderStats.get('you').areaCount,1);
  assert.deepEqual(atlas.paths.get('loop').map(item=>item.id),['loop']);
});

