import test from 'node:test';
import assert from 'node:assert/strict';
import {Group,Vector3} from 'three';
import {memoryLayout,buildInstrument,relationshipPath,semanticProgress,aidaState,activityLabel,pairedActivity} from './instrument.js';

const nodes=[
  {id:'reflex',title:'Reflex',type:'initiative',tags:['Reflex'],revision:3},
  {id:'arnaud',title:'Arnaud',type:'person',tags:[],revision:1},
  {id:'mycroft',title:'Mycroft',type:'initiative',tags:['Mycroft'],revision:2},
  {id:'gary',title:'Gary',type:'person',tags:['Mycroft'],revision:1},
  {id:'independent',title:'Independent person',type:'person',tags:[],revision:1},
];
const edges=[{id:'one',from_id:'reflex',to_id:'arnaud'},{id:'two',from_id:'mycroft',to_id:'gary'},{id:'missing',from_id:'outside',to_id:'gary'}];

test('visual clusters follow real tags and relationships without mutating source records',()=>{
  const before=JSON.stringify(nodes),layout=memoryLayout(nodes,edges);
  const reflex=layout.clusters.find(c=>c.label==='Reflex');
  assert.deepEqual(new Set(reflex.ids),new Set(['reflex','arnaud']));
  assert.equal(layout.clusterFor.get('reflex'),layout.clusterFor.get('arnaud'));
  assert.notEqual(layout.clusterFor.get('gary'),layout.clusterFor.get('independent'));
  assert.equal(JSON.stringify(nodes),before);
  assert.equal(layout.clusters.reduce((sum,c)=>sum+c.count,0),nodes.length);
});

test('all supplied memories have finite, stable positions independent of input order',()=>{
  const first=memoryLayout(nodes,edges),second=memoryLayout([...nodes].reverse(),[...edges].reverse());
  for(const node of nodes){
    const a=first.positions.get(node.id),b=second.positions.get(node.id);
    assert.ok(Number.isFinite(a.x+a.y+a.z));
    assert.ok(a.distanceTo(b)<1e-10);
  }
  assert.deepEqual(memoryLayout([],[]).clusters,[]);
});

test('relationship routing joins the actual endpoints through bounded inner buses',()=>{
  const layout=memoryLayout(nodes,edges),a=layout.positions.get('reflex'),b=layout.positions.get('arnaud');
  const path=relationshipPath(a,b,0,0);
  assert.ok(path[0].distanceTo(a)<1e-10);
  assert.ok(path.at(-1).distanceTo(b)<1e-10);
  assert.ok(path.every(p=>Number.isFinite(p.x+p.y+p.z)&&p.length()<=2.5));
});

test('instrument construction uses actual revision totals and finite geometry',()=>{
  const model=buildInstrument(nodes,[{id:'one'},{id:'two'}]);
  assert.equal(model.revisionCount,3);
  model.shell.traverse(object=>{
    // Wide-line quads keep real route ends in instanceStart/End rather than
    // position; validate those too so malformed microtraces cannot be hidden.
    for(const attribute of ['position','instanceStart','instanceEnd']){
      const positions=object.geometry?.attributes[attribute]?.array;
      if(positions)assert.ok([...positions].every(Number.isFinite));
    }
    object.geometry?.dispose();object.material?.dispose();
  });
});

test('front and rear lighting share the orb centre after translated and rotated parent placement',()=>{
  const model=buildInstrument(nodes,[]),parent=new Group();
  parent.position.set(2.5,-.7,1.2);parent.rotation.set(.21,-.47,.12);parent.add(model.shell);
  const idle={active:false,agentMode:null},center=new Vector3();
  try{
    for(const shift of[0,.8,-1.3]){
      model.shell.position.set(shift,.15,-.23);parent.updateMatrixWorld(true);
      model.update(0,idle,true);model.shell.getWorldPosition(center);
      let materials=0;
      model.shell.traverse(object=>{
        const origin=object.material?.uniforms?.orbCenterWorld?.value;
        if(!origin)return;
        materials++;
        assert.ok(origin.distanceTo(center)<1e-12,'A hinge pivot must not become its own lighting centre');
      });
      assert.ok(materials>40,'The depth origin must reach thin rails, wide rails and attached lights');
      assert.equal(model.transfers.children.at(-1).visible,false);
    }
  }finally{model.shell.traverse(object=>{if(object.isInstancedMesh)object.dispose();object.geometry?.dispose();object.material?.dispose()});}
});

test('pausing geometry cannot preserve expired activity or hide a new report',()=>{
  const model=buildInstrument(nodes,[]);
  const packets=model.transfers.children.at(-1);
  model.update(.1,{active:true,agentMode:'reading'},false);
  const angle=model.sourceLayer.rotation.z;
  assert.equal(packets.visible,true);
  model.update(.1,{active:false,agentMode:null},true);
  assert.equal(model.sourceLayer.rotation.z,angle);
  assert.equal(packets.visible,false);
  assert.equal(model.sourceLayer.userData.traces.material.uniforms.energy.value,1.55);
  model.update(.1,{active:true,agentMode:'reading'},true);
  assert.equal(model.sourceLayer.rotation.z,angle);
  assert.equal(packets.visible,true);
  model.shell.traverse(object=>{object.geometry?.dispose();object.material?.dispose()});
});

test('idle heart has linked mechanical motion without reporting an active operation',()=>{
  const model=buildInstrument([],[]);
  const chamber=model.evidenceCore.getObjectByName('heart-inner-chamber');
  model.update(.1,{active:false,agentMode:null},false);
  const first=chamber.rotation.toArray();
  model.update(.2,{active:false,agentMode:null},false);
  assert.notDeepEqual(chamber.rotation.toArray(),first);
  assert.equal(model.transfers.children.at(-1).visible,false);
  assert.equal(aidaState({}).active,false);
  const frozen=chamber.rotation.toArray();
  model.update(10,{active:false,agentMode:null},true);
  assert.deepEqual(chamber.rotation.toArray(),frozen);
  model.shell.traverse(object=>{if(object.isInstancedMesh)object.dispose();object.geometry?.dispose();object.material?.dispose()});
});

test('a graph refresh preserves the living mechanism phase and carrier positions',()=>{
  const first=buildInstrument([],[]);
  first.update(.37,{active:false,agentMode:null},false);
  const motion=first.snapshotMotion();
  const refreshed=buildInstrument(nodes,[{id:'new-source'}],motion);
  refreshed.update(0,{active:false,agentMode:null},false);
  assert.deepEqual(refreshed.snapshotMotion(),motion);
  assert.equal(refreshed.evidenceCore.userData.pulse,first.evidenceCore.userData.pulse);
  for(const model of [first,refreshed])model.shell.traverse(object=>{if(object.isInstancedMesh)object.dispose();object.geometry?.dispose();object.material?.dispose()});
});

test('a carrier acknowledges nearby cursor input without creeping at frozen time',()=>{
  const model=buildInstrument([],[]),idle={active:false,agentMode:null};
  const rest=model.sourceLayer.rotation.toArray();
  const contact={strength:1,worldPoint:new Vector3(1.075,0,0)};
  model.update(0,idle,true,contact);
  const loaded=model.sourceLayer.rotation.toArray();
  assert.notDeepEqual(loaded,rest);
  for(let i=0;i<10;i++)model.update(0,idle,true,contact);
  assert.deepEqual(model.sourceLayer.rotation.toArray(),loaded);
  model.update(0,idle,true,{strength:0});
  assert.deepEqual(model.sourceLayer.rotation.toArray(),rest);
  model.shell.traverse(object=>{if(object.isInstancedMesh)object.dispose();object.geometry?.dispose();object.material?.dispose()});
});

test('semantic progress uses only reported counts and preserves unavailable states',()=>{
  const progress=semanticProgress({state:'warming',indexed:30,total:50,pending:20});
  assert.equal(progress.ratio,.6);assert.equal(progress.pending,20);assert.equal(progress.state,'warming');
  assert.equal(semanticProgress(null).state,'unknown');
  assert.equal(semanticProgress({state:'disabled',indexed:0,total:50,pending:50}).ratio,0);
  assert.equal(semanticProgress({state:'ready',indexed:999,total:50,pending:0}).indexed,50);
});

test('AIDA stays idle without a reported operation and never fabricates agent thought',()=>{
  const idle=aidaState({semantic:{state:'ready',indexed:50,total:50,pending:0}});
  assert.equal(idle.active,false);assert.equal(idle.label,'Ready for your next conversation');
  assert.equal(aidaState({busy:true}).label,'Updating context');
  assert.equal(aidaState({semantic:{state:'warming',indexed:30,total:50,pending:20}}).label,'Organising memory');
  assert.equal(aidaState({semantic:{state:'unavailable',indexed:0,total:50,pending:50}}).active,false);
  assert.equal(aidaState({semantic:{state:'locked'}}).key,'locked');
  assert.equal(activityLabel('node.revised'),'Context updated');
});

const reportNow=Date.parse('2026-10-25T01:00:00.000Z');
const report={mode:'researching',message:'Reviewing the current relationship context',focus_ids:['reflex','reflex','arnaud'],updated_at:'2026-10-25T00:59:59.000Z',expires_at:'2026-10-25T01:01:59.000Z'};

test('an authenticated activity shape drives the actual user-facing state and focus',()=>{
  const activity=pairedActivity(report,reportNow);
  assert.equal(activity.active,true);assert.deepEqual(activity.focusIds,['reflex','arnaud']);
  const current=aidaState({activity:report,now:reportNow});
  assert.equal(current.label,report.message);assert.equal(current.key,'researching');
  assert.equal(current.source,'paired-agent');assert.equal(current.agentReported,true);
  assert.deepEqual(current.focusIds,['reflex','arnaud']);
});

test('expired, missing, unsupported and overlong activity cannot keep AIDA active',()=>{
  const expired=aidaState({activity:report,now:Date.parse(report.expires_at)});
  assert.equal(expired.active,false);assert.equal(expired.agentReported,false);assert.deepEqual(expired.focusIds,[]);
  assert.equal(pairedActivity({...report,expires_at:null},reportNow),null);
  assert.equal(pairedActivity({...report,mode:'thinking'},reportNow),null);
  assert.equal(pairedActivity({...report,expires_at:'2026-10-25T02:00:00Z'},reportNow),null);
  assert.equal(pairedActivity({...report,updated_at:'2026-10-25T01:01:00Z'},reportNow),null);
  assert.equal(aidaState({activity:{mode:'idle',message:'',focus_ids:[],updated_at:null,expires_at:null},now:reportNow}).active,false);
});

test('locking clears report context while expired reports retain only real index work',()=>{
  const locked=aidaState({activity:report,semantic:{state:'locked'},now:reportNow});
  assert.equal(locked.key,'locked');assert.deepEqual(locked.focusIds,[]);assert.equal(locked.agentMessage,'');
  const index=aidaState({activity:report,semantic:{state:'warming',indexed:30,total:50,pending:20},now:Date.parse(report.expires_at)});
  assert.equal(index.key,'organising');assert.equal(index.source,'index');assert.equal(index.agentReported,false);
});
