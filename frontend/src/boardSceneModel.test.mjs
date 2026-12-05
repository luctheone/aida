import test from 'node:test';
import assert from 'node:assert/strict';
import {FIGMA_NATIVE_LINES,FIGMA_REFERENCE_FILE} from './figmaBoardReference.mjs';
import {figmaOriginalLineSegments} from './figmaBoardLayout.mjs';
import {sceneImageGeometry,sceneTransform,sceneCornerRadius,resizeSelection,reparentSelection,reorderSelection,makeSceneItem,projectBoardScene,sceneContent,sceneHierarchy,descendants,selectionRoots,itemCorners,isFarPaint,FAR_PAINT_ZOOM,boundsOf,selectionBounds,hitScene,marqueeSelection,transformSelection,alignSelection,distributeSelection,groupSelection,ungroupSelection,deleteSelection,duplicateSelection,snapTranslation,sceneItemChanges,applyCommand,fitScene,zoomSceneAt,sceneTextRuns,initialBoardView,sceneEdgeGeometry,sceneEdgeConnections} from './boardSceneModel.mjs';
const item=(id,fields={})=>makeSceneItem('rect',{width:100,height:50,...fields},()=>id);
const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-8,`${actual} != ${expected}`);
const source=(id,fields={})=>({id,revision:3,title:'Fictional original',body:'Verbatim words\nSecond line',x:9000,y:8000,type:'note',sensitivity:'sensitive',presentation:{form:'paper',width:140,height:80},figma_provenance:{file_key:FIGMA_REFERENCE_FILE,node_id:'1:297',raw_type:'text',text_method:'native-figma-text',raw_geometry:{x:-2230,y:-2636,w:201.125,h:6}},...fields});

test('layer names override display titles without revising canonical text or facts',()=>{
  const node={id:'n',title:'Canonical fact',body:'Evidence unchanged',type:'fact'},before=structuredClone(node),nodes=new Map([['n',node]]);
  const plain=makeSceneItem('text',{node_id:'n',revision:1},()=> 'label');
  assert.equal(plain.name,'');assert.equal(sceneContent(plain,nodes).title,node.title);
  const named={...plain,name:'Visual caption'};
  assert.equal(sceneContent(named,nodes).title,'Visual caption');assert.equal(sceneContent(named,nodes).text,node.body);assert.deepEqual(node,before);
  assert.deepEqual(sceneItemChanges([plain],[named]),[{id:'label',expected_revision:1,name:'Visual caption'}]);
  assert.equal(sceneContent({...named,node_id:null},nodes).title,'Visual caption');
});

test('nested frame clips constrain picking and marquee selection to visible geometry',()=>{
  const frame=item('frame',{kind:'frame',width:100,height:100,style:{clipContent:true,cornerRadius:20}}),child=item('child',{parent_id:'frame',x:80,y:30,width:80,height:40}),outside=item('outside',{parent_id:'frame',x:200,y:200}),corner=item('corner',{parent_id:'frame',x:0,y:0,width:2,height:2});
  const rows=[frame,child,outside,corner];
  assert.equal(hitScene(rows,{x:110,y:40}),null);assert.equal(hitScene(rows,{x:90,y:40}).id,'child');assert.notEqual(hitScene(rows,{x:1,y:1})?.id,'corner');
  assert.deepEqual(marqueeSelection(rows,{x:110,y:30,width:20,height:20}),[]);
  assert(!marqueeSelection(rows,{x:-1,y:-1,width:4,height:4}).includes('corner'));
  assert(marqueeSelection(rows,{x:79,y:29,width:22,height:42},{contain:true}).includes('child'));
  assert(!marqueeSelection(rows,{x:190,y:190,width:150,height:100}).includes('outside'));
  const rotated=[item('outer',{kind:'frame',x:-50,y:-50,width:200,height:200,rotation:35,style:{clipContent:true}}),{...frame,parent_id:'outer',rotation:90},child];
  assert(!marqueeSelection(rotated,{x:110,y:35,width:20,height:20}).includes('child'));
});
test('frame resizing changes the aperture without scaling or moving its children',()=>{
  const frame=item('frame',{kind:'frame',width:100,height:80,rotation:90}),child=item('child',{parent_id:'frame',x:20,y:10}),rows=[frame,child];
  const resized=resizeSelection(rows,['frame'],{handle:'e',dx:0,dy:50});
  near(resized[0].width,150);near(resized[0].height,80);assert.deepEqual(resized[1],child);
});
test('image crop windows use normalized source coordinates without modifying pixels or fit',()=>{
  const image=item('i',{kind:'image',width:200,height:100,style:{fit:'contain',cropX:.25,cropY:.1,cropWidth:.5,cropHeight:.8}}),before=structuredClone(image);
  assert.deepEqual(sceneImageGeometry(image),{viewBox:'0.25 0.1 0.5 0.8',width:1,height:1,preserveAspectRatio:'none'});assert.deepEqual(image,before);
  for(const [fit,expected] of [['contain','xMidYMid meet'],['cover','xMidYMid slice'],['stretch','none']]){
    assert.deepEqual(sceneImageGeometry({...image,style:{fit}}),{viewBox:undefined,width:200,height:100,preserveAspectRatio:expected});
    assert.equal(sceneImageGeometry({...image,style:{fit,cropX:0,cropY:0,cropWidth:1,cropHeight:1}}).preserveAspectRatio,expected);
  }
  assert.equal(sceneImageGeometry({...image,style:{cropWidth:Number.MIN_VALUE}}).viewBox,`0 0 ${Number.MIN_VALUE} 1`);
  assert.equal(sceneTransform(item('f',{x:10,y:20,rotation:90})),'translate(60 45) rotate(90) translate(-50 -25)');
  assert.equal(sceneCornerRadius({...image,style:{cornerRadius:1000}}),50);
});

test('source projection preserves exact geometry, canonical text, source provenance and Working positions',()=>{
  const original=source('one'),before=structuredClone(original),projection=projectBoardScene([original],[],{id:()=> 'placement'}),entry=projection.items[0];
  assert.deepEqual([entry.x,entry.y,entry.width,entry.height],[-2230,-2636,201.125,6]);
  assert.equal(entry.node_id,'one');assert.equal(entry.text,'');assert.equal(entry.style.fontFamily,'Instrument Serif');
  assert.equal(sceneContent(entry,new Map([['one',original]])).text,original.body);
  assert.equal(entry.sensitivity,'sensitive');assert.equal(entry.content_revision,3);
  assert.deepEqual(original,before);assert.equal(projection.sourceObjects,1);
});

test('source projection excludes non-source objects and never fabricates missing photos',()=>{
  const ordinary={id:'plain',title:'No portrait',type:'person',x:45,y:90,body:'Actual record'};
  assert.equal(projectBoardScene([ordinary]).items.length,0);
  const working=projectBoardScene([ordinary],[],{basis:'working',id:()=> 'p'});
  assert.equal(working.items[0].kind,'text');assert.equal(working.items[0].x,45);assert.equal(working.items[0].asset_id,null);
});

test('source image placements reuse actual canonical pixels rather than embedding a generated copy',()=>{
  const image=source('image',{image_data:'data:image/png;base64,fixture-pixels'}),scene=projectBoardScene([image],[],{id:()=> 'p'});
  assert.equal(scene.items[0].kind,'image');assert.equal(scene.items[0].style.fit,'stretch');
  assert.equal(sceneContent(scene.items[0],new Map([['image',image]])).image,image.image_data);
  assert.equal(sceneContent(scene.items[0],new Map()).missing,true);
  assert.equal(sceneContent(scene.items[0],new Map()).image,'');
});

test('layer hierarchy preserves paint order and inherits hidden, locked and sensitivity states',()=>{
  const group=item('group',{kind:'group',visible:false,locked:true,sensitivity:'restricted'}),a=item('a',{parent_id:'group',order:2}),b=item('b',{parent_id:'group',order:1});
  const hierarchy=sceneHierarchy([a,b,group]);
  assert.deepEqual(hierarchy.ordered.map(entry=>entry.id),['group','b','a']);
  assert.deepEqual(hierarchy.effective.get('a'),{visible:false,locked:true,sensitivity:'restricted'});
  assert.deepEqual([...descendants([a,b,group],['group'])],['group','b','a']);
  assert.deepEqual(selectionRoots([a,b,group],['group','a']),['group']);
});

test('orphaned parents and cycles cannot silently produce incomplete scenes',()=>{
  assert.throws(()=>sceneHierarchy([item('a',{parent_id:'missing'})]),/parent is missing/);
  assert.throws(()=>sceneHierarchy([item('a',{parent_id:'b'}),item('b',{parent_id:'a'})]),/cycles/);
});

test('rotated bounds and picking share the same center-origin transform',()=>{
  const a=item('a',{x:100,y:100,width:100,height:50,rotation:90});
  const box=boundsOf([a]);near(box.x,125);near(box.y,75);near(box.width,50);near(box.height,100);
  assert.equal(itemCorners(a).length,4);assert.equal(hitScene([a],{x:150,y:80})?.id,'a');
  assert.equal(hitScene([a],{x:105,y:110}),null);
  assert.equal(hitScene([a,{...a,id:'top',order:2}],{x:150,y:100})?.id,'top');
});

test('locked and hidden descendants are not picked or marquee selected',()=>{
  const a=item('a'),b=item('b',{x:200,locked:true}),c=item('c',{x:400,visible:false});
  assert.deepEqual(marqueeSelection([a,b,c],{x:-1,y:-1,width:600,height:100}),['a']);
  assert.equal(hitScene([b],{x:220,y:10}),null);assert.equal(hitScene([b],{x:220,y:10},{includeLocked:true}).id,'b');
  assert.deepEqual(marqueeSelection([a],{x:0,y:0,width:50,height:50},{contain:true}),[]);
});

test('group transforms move each nested descendant exactly once without changing source records',()=>{
  const {items,group}=groupSelection([item('a'),item('b',{x:200})],['a','b'],()=> 'group');
  const next=transformSelection(items,[group.id,'a'],{dx:30,dy:-5});
  assert.equal(next.find(entry=>entry.id==='a').x,30);assert.equal(next.find(entry=>entry.id==='b').x,230);
  assert.equal(items.find(entry=>entry.id==='a').x,0);
  const rotated=transformSelection(items,[group.id],{rotation:90});
  near(rotated.find(entry=>entry.id==='a').x,100);near(rotated.find(entry=>entry.id==='a').y,-100);
  assert.equal(rotated.find(entry=>entry.id==='a').rotation,90);
});

test('transforms refuse locked children and invalid numbers before changing anything',()=>{
  const items=[item('g',{kind:'group'}),item('a',{parent_id:'g',locked:true})];
  assert.throws(()=>transformSelection(items,['g'],{dx:10}),/Unlock/);
  for(const patch of [{dx:NaN},{rotation:Infinity},{scale:0}])assert.throws(()=>transformSelection([item('a')],['a'],patch),/finite/);
});

test('uniform resizing scales text metrics and object geometry around a common pivot',()=>{
  const a=makeSceneItem('text',{x:10,y:20,width:100,height:40},()=> 'a');
  const resized=transformSelection([a],['a'],{scale:2,pivot:{x:0,y:0}})[0];
  assert.deepEqual([resized.x,resized.y,resized.width,resized.height],[20,40,200,80]);
  assert.equal(resized.style.fontSize,48);
});

test('edge and corner resizing fix the opposite anchor and preserve rotated object axes',()=>{
  const a=item('a',{x:10,y:20,width:100,height:50});
  const west=resizeSelection([a],['a'],{handle:'w',dx:-20})[0];
  assert.deepEqual([west.x,west.y,west.width,west.height],[-10,20,120,50]);
  const rotated={...a,rotation:90},east=resizeSelection([rotated],['a'],{handle:'e',dy:20})[0];
  near(east.width,120);near(east.height,50);near(east.x,0);near(east.y,30);
  const constrained=resizeSelection([a],['a'],{handle:'se',dx:100,dy:10,uniform:true})[0];
  assert.deepEqual([constrained.x,constrained.y,constrained.width,constrained.height],[10,20,200,100]);
  const path=makeSceneItem('path',{width:100,height:50,path:'M 0 0 L 100 50'},()=> 'path');
  assert.equal(resizeSelection([path],['path'],{handle:'e',dx:100})[0].path,'M 0 0 L 200 50');
  assert.throws(()=>resizeSelection([{...a,locked:true}],['a'],{dx:10}),/Unlock/);
});

test('assembly resizing stays uniform and transforms nested objects exactly once',()=>{
  const {items,group}=groupSelection([item('a'),item('b',{x:200})],['a','b'],()=> 'g');
  const next=resizeSelection(items,[group.id,'a'],{handle:'se',dx:300,dy:50});
  assert.deepEqual([next.find(row=>row.id==='a').width,next.find(row=>row.id==='b').x],[200,400]);
});

test('reparenting preserves absolute geometry and refuses cycles and locked destinations',()=>{
  const items=[item('g',{kind:'group'}),item('a',{x:10}),item('f',{kind:'frame',locked:true})];
  const next=reparentSelection(items,['a'],'g');
  assert.equal(next[1].parent_id,'g');assert.equal(next[1].x,10);
  assert.throws(()=>reparentSelection(next,['g'],'a'),/outside/);
  assert.throws(()=>reparentSelection(next,['g'],'g'),/outside/);
  assert.throws(()=>reparentSelection(next,['a'],'f'),/Unlock/);
  assert.equal(reparentSelection(next,['a'],null)[1].parent_id,null);
});

test('layer ordering moves selected blocks without changing hierarchy or relative order',()=>{
  const items=['a','b','c','d'].map((id,index)=>item(id,{order:index}));
  const order=rows=>sceneHierarchy(rows).ordered.map(row=>row.id);
  assert.deepEqual(order(reorderSelection(items,['a','b'],'forward')),['c','a','b','d']);
  assert.deepEqual(order(reorderSelection(items,['c','d'],'backward')),['a','c','d','b']);
  assert.deepEqual(order(reorderSelection(items,['a','c'],'front')),['b','d','a','c']);
  assert.deepEqual(order(reorderSelection(items,['b','d'],'back')),['b','d','a','c']);
});

test('alignment and distribution operate on group bounds, not individual children',()=>{
  const items=[item('a'),item('b',{x:150,y:20,width:50}),item('c',{x:400,y:70})];
  const aligned=alignSelection(items,['a','b','c'],'top');assert.deepEqual(aligned.map(entry=>entry.y),[0,0,0]);
  const spaced=distributeSelection(items,['a','b','c'],'x');assert.equal(spaced[1].x,225);assert.equal(spaced[0].x,0);assert.equal(spaced[2].x,400);
  const {items:grouped}=groupSelection(items,['a','b'],()=> 'g');
  const result=alignSelection(grouped,['g','c'],'right');
  near(selectionBounds(result,['g']).x+selectionBounds(result,['g']).width,500);
  assert.equal(result.find(entry=>entry.id==='b').x-result.find(entry=>entry.id==='a').x,150);
});

test('ungroup replaces nested group slots without changing sibling stacking or inherited flags',()=>{
  const before=[item('back',{order:0}),item('first',{kind:'group',order:8,opacity:.5,visible:false,sensitivity:'restricted'}),item('a',{parent_id:'first',order:3,opacity:.8}),item('nested',{kind:'group',parent_id:'first',order:9,opacity:.5}),item('b',{parent_id:'nested',order:-10}),item('between',{order:9}),item('second',{kind:'group',order:10}),item('c',{parent_id:'second',order:-20}),item('front',{order:11})];
  const result=ungroupSelection(before,['first','nested','second']),tree=sceneHierarchy(result);
  assert.deepEqual(tree.children.get(null).map(i=>i.id),['back','a','b','between','c','front']);
  assert.deepEqual(tree.children.get(null).map(i=>i.order),[0,1,2,3,4,5]);
  near(tree.byId.get('a').opacity,.4);near(tree.byId.get('b').opacity,.25);
  for(const id of ['a','b']){assert.equal(tree.byId.get(id).visible,false);assert.equal(tree.byId.get(id).sensitivity,'restricted');assert.equal(tree.byId.get(id).x,before.find(i=>i.id===id).x);}
  assert.throws(()=>ungroupSelection([item('g',{kind:'group'}),item('locked',{parent_id:'g',locked:true})],['g']),/Unlock/);
});

test('ungroup and ordering preserve unrelated locked layers and locked descendants',()=>{
  const before=[item('locked',{locked:true,order:21}),item('group',{kind:'group',order:30}),item('a',{parent_id:'group',order:-10}),item('b',{parent_id:'group',order:-5}),item('last',{order:31})];
  const after=ungroupSelection(before,['group']);
  assert.deepEqual(after.find(i=>i.id==='locked'),before[0]);
  assert.deepEqual(sceneHierarchy(after).ordered.map(i=>i.id),['locked','a','b','last']);
  const reordered=reorderSelection(after,['last'],'back');
  assert.deepEqual(reordered.find(i=>i.id==='locked'),before[0]);
  assert.deepEqual(sceneHierarchy(reordered).ordered.map(i=>i.id),['last','locked','a','b']);
  const nested=[item('pin',{kind:'group',order:10}),item('child',{parent_id:'pin',locked:true}),item('free',{order:20})];
  assert.deepEqual(reorderSelection(nested,['free'],'back').find(i=>i.id==='pin'),nested[0]);
  assert.throws(()=>reorderSelection(nested,['pin'],'front'),/Unlock/);
});

test('ungrouping preserves absolute geometry and deleting a placement never produces a node mutation',()=>{
  const initial=[item('a',{node_id:'memory'}),item('b',{x:200})],{items,group}=groupSelection(initial,['a','b'],()=> 'g');
  const ungrouped=ungroupSelection(items,[group.id]);
  assert.deepEqual(ungrouped.map(entry=>[entry.id,entry.x,entry.parent_id]),[['a',0,null],['b',200,null]]);
  const saved=items.map(entry=>({...entry,revision:1})),removed=deleteSelection(saved,['g']);
  const command=applyCommand({revision:1},saved,removed,'Remove group',{id:()=> 'cmd'});
  assert.equal(command.items.length,3);assert(command.items.every(entry=>entry.deleted));assert.deepEqual(command.nodes,[]);
});

test('duplication remaps group ownership but preserves canonical content references explicitly',()=>{
  let count=0;const {items}=groupSelection([item('a',{node_id:'memory'}),item('b',{x:200})],['a','b'],()=> 'g');
  const copy=duplicateSelection(items,['g'],{id:()=> `copy_${++count}`});
  assert.equal(copy.items.length,6);assert.equal(copy.ids.length,1);
  const copiedText=copy.items.find(entry=>entry.id==='copy_2');
  assert.equal(copiedText.node_id,'memory');assert.equal(copiedText.parent_id,'copy_1');assert.equal(copiedText.x,24);assert.equal(copiedText.revision,0);
});

test('smart guides choose nearby world anchors using screen-space tolerance',()=>{
  const items=[item('a'),item('b',{x:205})];
  const snap=snapTranslation(items,['a'],{dx:103,dy:0},{zoom:1});
  assert.equal(snap.dx,105);assert(snap.guides.some(guide=>guide.axis==='x'&&guide.value===205));
  assert.equal(snapTranslation(items,['a'],{dx:99,dy:0},{zoom:2}).dx,99);
});

test('first command materializes all unsaved baseline items; later writes contain only exact patches',()=>{
  const initial=[item('a'),item('b',{x:200})],moved=transformSelection(initial,['a'],{dx:10});
  const first=sceneItemChanges(initial,moved);assert.equal(first.length,2);assert.equal(first[0].expected_revision,0);assert.equal(first[1].kind,'rect');
  const saved=initial.map(entry=>({...entry,revision:5,recorded_at:'server'}));
  assert.deepEqual(sceneItemChanges(saved,transformSelection(saved,['a'],{dx:10})),[{id:'a',expected_revision:5,x:10}]);
  assert.deepEqual(sceneItemChanges(initial,[]),[],'uncommitted objects are not archived at the server');
  assert.deepEqual(sceneItemChanges(saved,saved),[]);
});

test('the first edit carries a separate starting composition so undo restores source placement',()=>{
  const initial=[item('a'),item('b',{x:200})],next=transformSelection(initial,['a'],{dx:10});
  const command=applyCommand({revision:0},initial,next,'Move objects',{id:()=> 'first'});
  assert.deepEqual(command.items,[{id:'a',expected_revision:1,x:10}]);
  assert.equal(command.initial_items.length,2);assert.equal(command.initial_items[0].x,0);
  assert.deepEqual(applyCommand({revision:0},initial,[],'Remove objects').items,[{id:'a',expected_revision:1,deleted:true},{id:'b',expected_revision:1,deleted:true}]);
  assert.equal(applyCommand({revision:1},initial.map(item=>({...item,revision:1})),next,'Move').initial_items,undefined);
});

test('fit and cursor-centered zoom support full-source scale without changing geometry',()=>{
  const items=[item('a',{x:-10000,y:-5000,width:20000,height:10000})],camera=fitScene(items,{width:1000,height:600});
  assert(camera.zoom<.1);const pointer={x:123,y:234},next=zoomSceneAt(camera,pointer,camera.zoom*2);
  near((pointer.x-camera.x)/camera.zoom,(pointer.x-next.x)/next.zoom);near((pointer.y-camera.y)/camera.zoom,(pointer.y-next.y)/next.zoom);
  assert.equal(items[0].x,-10000);
});

test('rich formatting is not applied to a different canonical content revision',()=>{
  const runs=[{start:0,end:3,style:{fontWeight:700}}],entry=makeSceneItem('text',{node_id:'n',content_revision:3,runs},()=> 'a');
  assert.deepEqual(sceneTextRuns(entry,{revision:3}),runs);assert.deepEqual(sceneTextRuns(entry,{revision:4}),[]);
  assert.deepEqual(sceneTextRuns({...entry,node_id:null},null),runs);
});

test('the editable canvas owns the board surface and the card views stay explicit choices',()=>{
  assert.equal(initialBoardView({editable:true,hasOriginal:true}),'canvas');
  assert.equal(initialBoardView({editable:true,hasOriginal:false}),'canvas');
  assert.equal(initialBoardView({editable:false,hasOriginal:true}),'source');
  assert.equal(initialBoardView({editable:false,hasOriginal:false}),'full');
  assert.equal(initialBoardView(),'full');
});

test('a saved relationship is drawn once, between the objects that place its records',()=>{
  const placed=[item('a',{node_id:'n1',x:0,y:0}),item('b',{node_id:'n2',x:500,y:300})];
  const rows=sceneEdgeConnections([{id:'e1',from_id:'n1',to_id:'n2',label:'leads to'}],placed);
  assert.equal(rows.length,1);
  const {geometry}=rows[0];
  assert.ok(geometry.d.startsWith('M 108 25 C'),'the line leaves just outside the first object');
  assert.ok(geometry.d.endsWith(', 492 325'),'the line enters just outside the second object');
  assert.ok(geometry.mid.x>108&&geometry.mid.x<492&&geometry.mid.y>25&&geometry.mid.y<325,'the label sits inside the span');
  assert.deepEqual(sceneEdgeConnections([{id:'e2',from_id:'n1',to_id:'missing'}],placed),[],'a relationship needs both objects on the board');
  assert.deepEqual(sceneEdgeConnections([{id:'e3',from_id:'n1',to_id:'n1'}],placed),[],'an object never connects to itself');
  assert.deepEqual(sceneEdgeConnections([{id:'e4',from_id:'n1',to_id:'n2',status:'archived'}],placed),[],'an archived relationship is not drawn');
  assert.deepEqual(sceneEdgeConnections([{id:'e5',from_id:'n1',to_id:'n2'}],[placed[0],{...placed[1],visible:false}]),[],'hiding an object hides its line');
});

test('revised relationship rows draw one line, using the newest revision',()=>{
  const placed=[item('a',{node_id:'n1'}),item('b',{node_id:'n2',x:400,y:200})];
  const rows=sceneEdgeConnections([{id:'e',from_id:'n1',to_id:'n2',label:'older',revision:1},{id:'e',from_id:'n1',to_id:'n2',label:'newest',revision:3},{id:'e',from_id:'n1',to_id:'n2',label:'middle',revision:2}],placed);
  assert.equal(rows.length,1,'one relationship is one line');
  assert.equal(rows[0].edge.label,'newest','the latest revision carries the relationship');
});

test('a relationship already carried by the board artwork does not become a second line',()=>{
  const line=FIGMA_NATIVE_LINES[0];
  const edge={id:'diagram',from_id:'n1',to_id:'n2',label:'flow',source_diagram:{native_node_id:line.id}};
  const nodes=[source('n1'),source('n2',{figma_provenance:{...source('n1').figma_provenance,node_id:'1:298'}})];
  const connectors=new Map(figmaOriginalLineSegments(nodes,[edge]).map(row=>[row.edgeId,row]));
  assert.equal(connectors.size,1,'the original connector stroke is found for its relationship');
  const projection=projectBoardScene(nodes,[edge],{basis:'source',id:()=>`p${Math.random()}`});
  assert.equal(sceneEdgeConnections([edge],projection.items,{connectors}).length,0,'the source stroke draws the relationship');
  assert.equal(sceneEdgeConnections([edge],projection.items).length,1,'without the artwork the line is drawn');
  const moved=projection.items.map(entry=>entry.kind==='path'?{...entry,x:entry.x+400}:entry);
  assert.equal(sceneEdgeConnections([edge],moved,{connectors}).length,1,'moving the original stroke reveals the live relationship line');
  const hidden=projection.items.map(entry=>entry.kind==='path'?{...entry,visible:false}:entry);
  assert.equal(sceneEdgeConnections([edge],hidden,{connectors}).length,1,'hiding the original stroke reveals the live relationship line');
  const created={id:'fresh',from_id:'n1',to_id:'n2'};
  assert.equal(sceneEdgeConnections([created],projection.items,{connectors}).length,1,'a relationship made on the canvas is always drawn');
});

test('the canvas stops laying out words at overview zoom and brings them back for reading',()=>{
  const wide=[makeSceneItem('text',{x:0,y:0,width:320,height:180},()=>'a'),makeSceneItem('text',{x:42000,y:24000,width:320,height:180},()=>'b')];
  const fitted=fitScene(wide,{width:1512,height:982},{padding:70});
  assert.equal(FAR_PAINT_ZOOM,.14,'the overview limit is the measured board contract');
  assert(isFarPaint(fitted.zoom),'a board fitted into the window is an overview, not a reading surface');
  assert(!isFarPaint(1)&&!isFarPaint(.14),'words are laid out again at reading zoom');
  assert.equal(Number(fitScene([wide[0]],{width:1512,height:982},{padding:70}).zoom.toFixed(3)),1,'a single object fits at reading scale');
});
