import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {FIGMA_REFERENCE_FILE} from './figmaBoardReference.mjs';
import {canAuthorNode,canArchiveNode,authoringDraft,draftFields,editorPatch,duplicatePayload,requireSavedNode,emptyAuthoringHistory,rememberAuthoring,planAuthoringHistory,completeAuthoringHistory,readBoardImage,boardShortcut,MAX_IMAGE_BYTES} from './boardAuthoringModel.mjs';

const node=(overrides={})=>({id:'note-a',revision:4,type:'note',status:'draft',title:'A working note',body:'Before',color:'amber',source_ids:['source-a'],...overrides});
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject};};

const figma_provenance={file_key:FIGMA_REFERENCE_FILE,node_id:'1:2',raw_geometry:{x:0,y:0,w:200,h:300},raw_type:'TEXT',text_method:'native-text'};

test('Working source-backed text/images can be authored but not archived',()=>{
  assert(canAuthorNode(node()));assert(canArchiveNode(node()));
  for(const unavailable of [node({type:'source'}),node({status:'archived'}),null]){
    assert(!canAuthorNode(unavailable));assert(!canArchiveNode(unavailable));
  }
  for(const source of [node({figma_provenance}),node({figma_provenance:{...figma_provenance,raw_type:'RECTANGLE'},image_data:'data:image/png;base64,AA=='}),
    node({figma_provenance:{...figma_provenance,raw_type:'RECTANGLE'},image_data:'',figma_original:{title:'Original image',body:'',image_url:null,image_data:'data:image/png;base64,AA=='}})]){
    assert(canAuthorNode(source));assert(!canArchiveNode(source));
    assert(canArchiveNode({...duplicatePayload(source,{x:0,y:0}),id:'copy'}));
  }
});

test('text edits use a small patch, replacing stale visual summary without promoting assertion authorship',()=>{
  const before=node({display_summary:'Old curated summary',asserted_by:'assistant',figma_provenance:{source_note:'retained'}});
  const draft=authoringDraft(before);draft.body='<script>just text</script>\nChanged';
  assert.deepEqual(editorPatch(before,draft),{body:draft.body,display_summary:''});
  assert.equal(before.asserted_by,'assistant');assert.equal(before.display_summary,'Old curated summary');
  draft.body=before.body;draft.title='New heading';
  assert.deepEqual(editorPatch(before,draft),{title:'New heading'});
  assert.deepEqual(editorPatch(before,authoringDraft(before)),{});
});

test('presentation fields are whitelisted; dimensions reset and fractional bounds are supported',()=>{
  const draft=authoringDraft(node({presentation:{form:'paper',width:360.5,height:400,fit:'contain',unsupported:'ignored'}}));
  assert.deepEqual(draftFields(draft).presentation,{form:'paper',fit:'contain',width:360.5,height:400});
  draft.width='';draft.height='';
  assert.deepEqual(draftFields(draft).presentation,{form:'paper',fit:'contain'});
  for(const bad of ['NaN','Infinity',139,1001])assert.throws(()=>draftFields({...draft,width:bad}),/Width/);
  for(const bad of [79,1601])assert.throws(()=>draftFields({...draft,height:bad}),/Height/);
  assert.throws(()=>draftFields({...draft,form:'sticky'}),/existing board form/);
  assert.throws(()=>draftFields({...draft,fit:'stretch'}),/supported image fit/);
  assert.throws(()=>draftFields({...draft,title:'  '}),/title/);
});

test('duplicate preserves source references, pixels and form but never source identity or confirmation',()=>{
  const before=node({type:'fact',status:'confirmed',asserted_by:'assistant',created_by:'assistant',supersedes:'other',board_id:'old-board',figma_provenance,figma_original:{title:'Original',body:'Original words',image_url:null,image_data:null},image_url:'data:image/png;base64,AA==',citations:[{source_id:'source-a',message_id:'m'}],presentation:{form:'annotation',width:330}});
  const copy=duplicatePayload(before,{x:123,y:456});
  assert.deepEqual(copy.source_ids,['source-a']);assert.deepEqual(copy.citations,before.citations);assert.notEqual(copy.source_ids,before.source_ids);
  assert.equal(copy.type,'fact');assert.equal(copy.status,'draft');assert.equal(copy.image_url,before.image_url);
  assert.equal(copy.asserted_by,'assistant');assert.equal(copy.body,before.body);
  assert.deepEqual(copy.presentation,before.presentation);assert.equal(copy.x,123);assert.equal(copy.y,456);
  for(const key of ['id','revision','created_by','supersedes','board_id','figma_provenance','figma_original'])assert(!Object.hasOwn(copy,key),key);
  for(const actor of ['user','assistant','unknown'])assert.equal(duplicatePayload({...before,asserted_by:actor},{x:0,y:0}).asserted_by,actor);
  assert.equal(duplicatePayload(node(),{x:0,y:0}).asserted_by,'unknown','unknown legacy actors cannot inherit the new-node user default');
});

test('saved callbacks must return a newer revision and the same identity for updates',()=>{
  for(const saved of [null,{},node({revision:4}),node({revision:3}),node({id:'other',revision:5})])assert.throws(()=>requireSavedNode(saved,node()),/valid saved revision/);
  assert.equal(requireSavedNode(node({revision:5}),node()).revision,5);
});

test('multi-edit undo/redo always uses the last acknowledged server revision',()=>{
  const initial=node(),first=node({revision:5,body:'First'}),second=node({revision:6,body:'Second'});
  let history=rememberAuthoring(emptyAuthoringHistory(),'edit',initial,first,['body']);
  history=rememberAuthoring(history,'edit',first,second,['body']);
  let plan=planAuthoringHistory(history,'undo',[second]);assert.deepEqual(plan.payload,{id:initial.id,revision:6,body:'First'});
  history=completeAuthoringHistory(history,'undo',plan,node({revision:7,body:'First'}));
  plan=planAuthoringHistory(history,'undo',[second]);assert.equal(plan.payload.revision,7);assert.equal(plan.payload.body,'Before');
  history=completeAuthoringHistory(history,'undo',plan,node({revision:8}));
  plan=planAuthoringHistory(history,'redo',[second]);assert.equal(plan.payload.revision,8);assert.equal(plan.payload.body,'First');
  history=completeAuthoringHistory(history,'redo',plan,node({revision:9,body:'First'}));
  plan=planAuthoringHistory(history,'redo',[second]);assert.equal(plan.payload.revision,9);assert.equal(plan.payload.body,'Second');
});

test('create undo archives; redo restores the same identity instead of creating a fake duplicate',()=>{
  const created=node({revision:1,status:'draft'});
  let history=rememberAuthoring(emptyAuthoringHistory(),'create',null,created);
  let plan=planAuthoringHistory(history,'undo',[created]);assert.equal(plan.action,'archive');assert.equal(plan.payload,created);
  history=completeAuthoringHistory(history,'undo',plan,node({revision:2,status:'archived'}));
  plan=planAuthoringHistory(history,'redo',[]);
  assert.equal(plan.action,'update');assert.deepEqual(plan.payload,{id:created.id,revision:2,status:'draft'});
});

test('archive undo restores exactly the previous status, without rewriting content/provenance/geometry',()=>{
  const before=node({status:'waiting',x:77}),saved=node({status:'archived',revision:5,x:77});
  let history=rememberAuthoring(emptyAuthoringHistory(),'archive',before,saved);
  let plan=planAuthoringHistory(history,'undo',[]);
  assert.deepEqual(plan.payload,{id:before.id,revision:5,status:'waiting'});
  history=completeAuthoringHistory(history,'undo',plan,node({status:'waiting',revision:6,x:77}));
  plan=planAuthoringHistory(history,'redo',[]);assert.equal(plan.action,'archive');assert.equal(plan.payload.revision,6);
});

test('outside revisions block undo, failed responses leave history intact, and explicit later edits stop at the boundary',()=>{
  const before=node(),saved=node({revision:5,body:'Edited'});
  const history=rememberAuthoring(emptyAuthoringHistory(),'edit',before,saved,['body']);
  assert.throws(()=>planAuthoringHistory(history,'undo',[node({revision:6})]),/outside the board editor/);
  const plan=planAuthoringHistory(history,'undo',[saved]);
  assert.throws(()=>completeAuthoringHistory(history,'undo',plan,node({revision:5})),/valid saved revision/);
  assert.equal(history.undo.length,1);assert.equal(history.redo.length,0);
  const next=rememberAuthoring(history,'edit',node({revision:6}),node({revision:7}),['title']);
  assert.equal(next.undo.length,1);
});

test('history is bounded and a fresh edit drops redo',()=>{
  let history=emptyAuthoringHistory();
  for(let i=0;i<25;i++)history=rememberAuthoring(history,'create',null,node({id:`new-${i}`,revision:1}));
  assert.equal(history.undo.length,20);
  const plan=planAuthoringHistory(history,'undo',[]);
  history=completeAuthoringHistory(history,'undo',plan,node({id:'new-24',revision:2,status:'archived'}));
  assert.equal(history.redo.length,1);
  history=rememberAuthoring(history,'create',null,node({id:'another',revision:1}));assert.equal(history.redo.length,0);
});

class ImageReader{
  static instances=[];
  constructor(){ImageReader.instances.push(this);}
  readAsDataURL(file){this.file=file;this.readyState=1;}
  abort(){this.readyState=2;this.onabort?.();}
  succeed(value='data:image/png;base64,AA=='){this.readyState=2;this.result=value;this.onload?.();}
}
const image={name:'picture.png',type:'image/png',size:100};
test('image validation refuses unsupported, empty or oversized files before starting a reader',async()=>{
  const count=ImageReader.instances.length;
  for(const file of [{...image,type:'image/svg+xml'},{...image,size:0},{...image,size:MAX_IMAGE_BYTES+1}])await assert.rejects(readBoardImage(file,{Reader:ImageReader}));
  assert.equal(ImageReader.instances.length,count);
  const reading=readBoardImage({...image,size:MAX_IMAGE_BYTES},{Reader:ImageReader});ImageReader.instances.at(-1).succeed();assert.match(await reading,/^data:image\/png/);
});
test('FileReader failures and malformed output reject visibly instead of claiming an image was added',async()=>{
  let reading=readBoardImage(image,{Reader:ImageReader});ImageReader.instances.at(-1).onerror();await assert.rejects(reading,/could not be read/);
  reading=readBoardImage(image,{Reader:ImageReader});ImageReader.instances.at(-1).succeed('data:image/svg+xml;base64,AA==');await assert.rejects(reading,/supported image/);
  await assert.rejects(readBoardImage(image,{Reader:class{readAsDataURL(){throw Error('No file')}}}),/could not be read/);
});
test('image read abort detaches handlers so late old-board completion cannot publish',async()=>{
  const controller=new AbortController(),reading=readBoardImage(image,{Reader:ImageReader,signal:controller.signal}),reader=ImageReader.instances.at(-1);
  controller.abort();await assert.rejects(reading,/cancelled/);assert.equal(reader.onload,null);assert.equal(reader.onerror,null);
  reader.succeed();
});

test('keyboard shortcuts are scoped to focused board and leave typing/composition/modifiers alone',()=>{
  const target={closest:()=>null},outside={},surface={contains:element=>element===target,ownerDocument:{activeElement:target}};
  const event={key:'z',ctrlKey:true,target};
  assert.equal(boardShortcut(event,surface),'undo');assert.equal(boardShortcut({...event,shiftKey:true},surface),'redo');
  assert.equal(boardShortcut({...event,key:'d'},surface),'duplicate');assert.equal(boardShortcut({...event,ctrlKey:false,key:'F2'},surface),'edit');
  for(const change of [{isComposing:true},{repeat:true},{altKey:true},{defaultPrevented:true},{target:outside}])assert.equal(boardShortcut({...event,...change},surface),null);
  target.closest=()=>true;assert.equal(boardShortcut(event,surface),null);target.closest=()=>null;
  target.isContentEditable=true;assert.equal(boardShortcut(event,surface),null);target.isContentEditable=false;
  surface.ownerDocument.activeElement=outside;assert.equal(boardShortcut(event,surface),null);
});

// Exercise the real component's async handlers with local-only deferred doubles.
// No React renderer, backend, vault, browser or global shortcut listener is used.
const source=readFileSync(new URL('./BoardAuthoring.jsx',import.meta.url),'utf8');
const logic=source.slice(source.indexOf('  const active='),source.indexOf('  useLayoutEffect(()=>{\n    const controls='));
function fixture(options={}){
  const state={editor:null,confirmation:null,pending:'',error:'',notice:'',history:emptyAuthoringHistory(),calls:[],mutations:[]};
  const alive={current:true},run={current:null},historyRef={current:state.history};
  const latest={current:{nodes:[node()],selected:'note-a',disabled:false,editor:null,confirmation:null,getPlacement:()=>({x:20,y:40}),...options}};
  const env={alive,run,historyRef,latest,surface:{current:{focus(){}}},...{canAuthorNode,canArchiveNode,authoringDraft,draftFields,editorPatch,duplicatePayload,requireSavedNode,rememberAuthoring,planAuthoringHistory,completeAuthoringHistory,readBoardImage:options.readBoardImage||readBoardImage},historyLabel:entry=>entry.kind};
  for(const key of ['Editor','Confirmation','Pending','Error','Notice','History'])env[`set${key}`]=value=>{
    const field=key[0].toLowerCase()+key.slice(1);state[field]=typeof value==='function'?value(state[field]):value;state.mutations.push(field);
    if(['editor','confirmation'].includes(field))latest.current[field]=state[field];
  };
  const names=Object.keys(env);
  const methods=new Function(...names,`${logic}\nreturn {openNew,openEdit,closeEditor,chooseImage,save,duplicate,requestArchive,archive,travel,change};`)(...names.map(name=>env[name]));
  return {...methods,state,latest,run,unmount(){alive.current=false;const ticket=run.current;run.current=null;ticket?.abort.abort();}};
}

test('pending creation blocks repeated Save and late completion after board unmount cannot publish',async()=>{
  const done=deferred(),calls=[];
  const app=fixture({onCreateBoardNode:payload=>{calls.push(payload);return done.promise;}});
  app.openNew('annotation');const saving=app.save();await app.save();assert.equal(calls.length,1);
  assert.deepEqual({x:calls[0].x,y:calls[0].y},{x:20,y:40});
  app.unmount();const mutations=app.state.mutations.length;done.resolve(node({id:'new',revision:1}));await saving;
  assert.equal(app.state.mutations.length,mutations);assert.equal(app.state.history.undo.length,0);
});
test('failed save preserves draft and reports rejection without adding history',async()=>{
  const app=fixture({onUpdateBoardNode:async()=>{throw Error('Revision conflict');}});
  app.openEdit();app.change('body','My unsaved words');await app.save();
  assert.equal(app.state.editor.draft.body,'My unsaved words');assert.match(app.state.error,/Revision conflict/);
  assert.equal(app.state.pending,'');assert.equal(app.state.history.undo.length,0);assert.equal(app.state.notice,'');
});
test('changed revision is stopped before callback; stale editor text is not silently rebased',async()=>{
  let writes=0;const app=fixture({onUpdateBoardNode:async()=>{writes++;}});
  app.openEdit();app.change('body','My draft');app.latest.current.nodes=[node({revision:5})];await app.save();
  assert.equal(writes,0);assert.match(app.state.error,/record changed/);assert.equal(app.state.editor.draft.body,'My draft');
});
test('duplicate is single-flight, rejects reused identities and records no false success',async()=>{
  const done=deferred(),calls=[];const app=fixture({onCreateBoardNode:payload=>{calls.push(payload);return done.promise;}});
  const first=app.duplicate();await app.duplicate();assert.equal(calls.length,1);assert(!('id' in calls[0]));
  done.resolve(node({revision:5}));await first;
  assert.match(app.state.error,/new identity/);assert.equal(app.state.history.undo.length,0);
});
test('archive preserves the confirmed revision; undo submits returned archived revision even when absent from parent nodes',async()=>{
  const calls=[];const app=fixture({onUpdateBoardNode:async payload=>{calls.push(payload);return node({revision:6,status:payload.status});},onArchiveBoardNode:async payload=>{calls.push(payload);return node({revision:5,status:'archived'});}});
  app.requestArchive();await app.archive();assert.equal(calls[0].revision,4);assert.equal(app.state.confirmation,null);
  app.latest.current.nodes=[];await app.travel('undo');assert.deepEqual(calls[1],{id:'note-a',revision:5,status:'draft'});
  assert.equal(app.state.history.redo.length,1);
});
test('real Working handlers edit and duplicate a source record, but never archive its original',async()=>{
  const original=node({asserted_by:'assistant',figma_provenance}),calls=[];
  const app=fixture({nodes:[original],onUpdateBoardNode:async payload=>{
    calls.push(payload);return {...original,...payload,revision:5,figma_original:{title:original.title,body:original.body,image_url:null,image_data:null}};
  },onCreateBoardNode:async payload=>{calls.push(payload);return {...payload,id:'copy',revision:1};},onArchiveBoardNode:async()=>{throw Error('Source archive must not run');}});
  app.openEdit();assert.equal(app.state.editor.draft.body,original.body);
  app.change('body','Working revision');await app.save();
  assert.deepEqual(calls[0],{id:original.id,revision:4,body:'Working revision'});
  assert.equal(app.state.history.undo[0].current.figma_original.body,original.body);
  app.requestArchive();assert.equal(app.state.confirmation,null);await app.archive();assert.equal(calls.length,1);
  await app.duplicate();assert.equal(calls[1].asserted_by,'assistant');assert.deepEqual(calls[1].source_ids,original.source_ids);
  assert(!('figma_original' in calls[1]));assert(!('figma_provenance' in calls[1]));
  assert.match(source,/archive:archivable&&canArchive/,'keyboard archive uses the same source gate');
  assert.match(source,/disabled=\{locked\|\|occupied\|\|!archivable\|\|!canArchive\}/,'toolbar archive uses the same source gate');
  assert.match(source,/Source original retained; copy to archive independently/);
});

test('source Working edit undo changes content only and retains the server snapshot',()=>{
  const before=node({figma_provenance}),saved={...before,revision:5,body:'Working edit',figma_original:{title:before.title,body:before.body,image_url:null,image_data:null}};
  const history=rememberAuthoring(emptyAuthoringHistory(),'edit',before,saved,['body']);
  const plan=planAuthoringHistory(history,'undo',[saved]);
  assert.equal(plan.action,'update');assert.deepEqual(plan.payload,{id:before.id,revision:5,body:before.body});
  assert(!('figma_original' in plan.payload));
});

test('failed undo retains its entry and exposes the conflict',async()=>{
  let failUndo=false;const app=fixture({onUpdateBoardNode:async payload=>{if(failUndo)throw Error('Undo revision conflict');return node({...payload,revision:5});},onArchiveBoardNode:async()=>node({revision:6,status:'archived'})});
  app.openEdit();app.change('body','Changed');await app.save();failUndo=true;await app.travel('undo');
  assert.match(app.state.error,/Undo revision conflict/);assert.equal(app.state.history.undo.length,1);assert.equal(app.state.history.redo.length,0);
});
test('file read is scoped to its old component and never creates a node automatically',async()=>{
  const done=deferred();let creates=0;const app=fixture({onCreateBoardNode:async()=>{creates++;},readBoardImage:()=>done.promise});
  const input={files:[image],value:'file'},reading=app.chooseImage({target:input});assert.equal(input.value,'');
  app.unmount();const count=app.state.mutations.length;done.resolve('data:image/png;base64,AA==');await reading;
  assert.equal(creates,0);assert.equal(app.state.mutations.length,count);assert.equal(app.state.editor,null);
});
test('image-read failure stays visible and leaves an existing editor draft intact',async()=>{
  const app=fixture({onUpdateBoardNode:async()=>{},readBoardImage:async()=>{throw Error('FileReader failed');}});
  app.openEdit();app.change('body','Keep this');await app.chooseImage({target:{files:[image],value:'file'}},true);
  assert.equal(app.state.editor.draft.body,'Keep this');assert.match(app.state.error,/FileReader failed/);assert.equal(app.state.pending,'');
});
