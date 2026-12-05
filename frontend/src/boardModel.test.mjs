import test from 'node:test';
import assert from 'node:assert/strict';
import {getViewportForBounds} from '@xyflow/system';
import {
  cardKind, cardWidth, boardForm, cardHeight, presentationSize, canvasMinimumZoom, shortDate, dateInputValue, timingCue, cardSummary,
  connectedIds, spaceThread, matchesLens, vacantPosition,
} from './boardModel.mjs';

const beforeSingaporeMidnight = Date.parse('2026-10-26T15:59:59Z');
const afterSingaporeMidnight = Date.parse('2026-10-26T16:00:01Z');
const now = Date.parse('2026-10-27T04:00:00Z');

test('date-only commitments change days at Singapore midnight, not the machine timezone', () => {
  const due = {type:'commitment',status:'active',due_at:'2026-10-27'};
  assert.equal(timingCue(due,beforeSingaporeMidnight).label,'Due tomorrow');
  assert.equal(timingCue(due,beforeSingaporeMidnight).days,1);
  assert.equal(timingCue(due,afterSingaporeMidnight).label,'Due today');
  assert.equal(timingCue(due,afterSingaporeMidnight).today,true);
  assert.equal(timingCue(due,afterSingaporeMidnight).overdue,false);
  assert.equal(timingCue({...due,due_at:'2026-10-26'},afterSingaporeMidnight).overdue,true);
  assert.equal(timingCue({...due,due_at:'2026-10-26'},afterSingaporeMidnight).days,-1);
  assert.equal(shortDate('2026-10-26T16:30:00Z'),'27 Oct');
});

test('review dates remain reviews; a valid due date takes precedence without inventing urgency', () => {
  const review = {type:'strategy',status:'proposed',review_at:'2026-10-28'};
  assert.deepEqual(timingCue(review,now),{
    field:'review_at',value:'2026-10-28',label:'Review tomorrow',
    overdue:false,today:false,days:1,
  });
  assert.equal(timingCue({...review,due_at:'2026-10-30'},now).field,'due_at');
  assert.equal(timingCue({...review,due_at:'invalid'},now).field,'review_at');
  assert.equal(timingCue({...review,review_at:'2026-11-03'},now).label,'Review 3 Nov');
});

test('date inputs preserve the same Singapore calendar day shown on cards', () => {
  assert.equal(dateInputValue('2026-10-26T15:59:59Z'),'2026-10-26');
  assert.equal(dateInputValue('2026-10-26T16:30:00Z'),'2026-10-27');
  assert.equal(dateInputValue('2026-12-31T16:00:00Z'),'2027-01-01');
  assert.equal(dateInputValue('2026-10-27'),'2026-10-27');
  assert.equal(dateInputValue('2028-02-29'),'2028-02-29');
  for (const value of [undefined,null,'','not a date','2026-02-30']) {
    assert.equal(dateInputValue(value),'',String(value));
  }
});

test('closed records never acquire a due or review urgency cue', () => {
  for (const status of ['completed','archived','superseded']) {
    const node={type:'task',status,due_at:'2026-10-01',review_at:'2026-10-27'};
    assert.equal(timingCue(node,now),null,status);
    assert.equal(matchesLens(node,'dated',now),false,status);
  }
});

test('missing, malformed and impossible dates cannot create calendar labels or urgency', () => {
  for (const value of [undefined,null,'','not a date','2026-13-02','2026-02-30','2026-04-31']) {
    assert.equal(shortDate(value),null,String(value));
    assert.equal(timingCue({due_at:value,review_at:value},now),null,String(value));
  }
  assert.equal(shortDate('2028-02-29'),'29 Feb','a real leap day is valid');
  assert.equal(timingCue({due_at:'2026-10-27'},NaN),null);
  assert.equal(timingCue({review_at:'2026-10-27'},'not a date'),null);
});

test('dated, waiting and strategy lenses express different saved evidence', () => {
  const dated={type:'task',status:'active',due_at:'2026-10-28'};
  const waiting={type:'person',status:'waiting'};
  const strategic={type:'strategy',status:'proposed'};
  assert.equal(matchesLens(dated,'dated',now),true);
  assert.equal(matchesLens(dated,'waiting',now),false);
  assert.equal(matchesLens(dated,'strategy',now),false);
  assert.equal(matchesLens(waiting,'waiting',now),true);
  assert.equal(matchesLens(waiting,'dated',now),false);
  assert.equal(matchesLens(strategic,'strategy',now),true);
  assert.equal(matchesLens(strategic,'dated',now),false);
  for (const type of ['goal','hypothesis','decision','question']) {
    assert.equal(matchesLens({type},'strategy',now),true,type);
  }
  assert.equal(matchesLens({type:'note'},'strategy',now),false);
  assert.equal(matchesLens({},'all',now),true);
});

test('recording or citing a conversation does not fabricate a deadline or last-contact event', () => {
  const node=Object.freeze({
    type:'person',status:'active',body:'Waiting for the requested notes.',
    recorded_at:'2026-10-01T01:00:00Z',last_evidence_at:'2026-10-26T01:00:00Z',
    updated_at:'2026-10-27T01:00:00Z',
  });
  assert.equal(timingCue(node,now),null);
  assert.equal(matchesLens(node,'dated',now),false);
  assert.equal(cardSummary(node),'Waiting for the requested notes.');
  assert.equal(Object.hasOwn(node,'last_contact_at'),false);
  assert.equal(spaceThread([node],now),null);
});

test('connection highlighting includes the selected record and direct neighbours, never their neighbours', () => {
  const edges=Object.freeze([
    Object.freeze({from_id:'a',to_id:'b'}),Object.freeze({from_id:'b',to_id:'c'}),
    Object.freeze({from_id:'c',to_id:'d'}),Object.freeze({from_id:'z',to_id:'a'}),
    Object.freeze({from_id:'a',to_id:'b'}),Object.freeze({from_id:'a',to_id:'a'}),
  ]);
  assert.deepEqual([...connectedIds('a',edges)].sort(),['a','b','z']);
  assert.deepEqual([...connectedIds('b',edges)].sort(),['a','b','c']);
  assert.deepEqual([...connectedIds('isolated',edges)],['isolated']);
  assert.deepEqual([...connectedIds(null,edges)],[]);
  assert.deepEqual([...connectedIds('',edges)],[]);
});

test('connection highlighting does not manufacture neighbours from incomplete edge endpoints', () => {
  const malformed=[{from_id:'a'},{to_id:'a'},{from_id:'a',to_id:null},{from_id:null,to_id:'b'}];
  assert.deepEqual([...connectedIds('a',malformed)],['a']);
  assert.deepEqual([...connectedIds(null,malformed)],[]);
});

test('card summaries preserve the saved working summary and never pull in original source bodies', () => {
  const node=Object.freeze({
    display_summary:'A working interpretation.  Keep its uncertainty.',
    body:'A longer curated memory body.',
    sources:Object.freeze([Object.freeze({body:'PRIVATE ORIGINAL TRANSCRIPT'})]),
    source_body:'A SECOND ORIGINAL TRANSCRIPT',
  });
  assert.equal(cardSummary(node),'A working interpretation. Keep its uncertainty.');
  assert.equal(cardSummary({body:'First paragraph.\n\nSecond paragraph remains available in the record.'}),'First paragraph.');
  assert.equal(cardSummary({sources:node.sources,source_body:node.source_body}),'');
  assert.equal(cardSummary({}), '');
});

test('summary shortening marks omissions without splitting Unicode code points', () => {
  const original='🚀'.repeat(250);
  const result=cardSummary({body:original});
  assert.equal(Array.from(result).length,225);
  assert.equal(result,'🚀'.repeat(224)+'…');
  assert.equal(result.includes('\ufffd'),false);
  assert.equal(cardSummary({body:'exact'},5),'exact');
  assert.equal(cardSummary({body:'longer'},5),'long…');
  assert.equal(cardSummary({body:'word  break'},8),'word br…');
});

test('card kinds give identity and commitments stable readable widths without mutating records', () => {
  const samples=[
    [{type:'org',image_url:'local-logo'},'anchor'],[{type:'organization'},'anchor'],
    [{type:'initiative'},'anchor'],[{type:'project'},'anchor'],
    [{type:'person',image_data:'local-portrait'},'person'],
    [{type:'task',image_url:'local-evidence'},'commitment'],[{type:'commitment'},'commitment'],
    [{type:'fact',image_url:'local-evidence'},'evidence'],
    [{type:'question'},'annotation'],[{type:'strategy'},'annotation'],[{type:'note'},'annotation'],
    [{type:'fact'},'record'],[{},'record'],
  ];
  for (const [value,expected] of samples) {
    const node=Object.freeze({...value,tags:Object.freeze(['saved']),x:125,y:-40});
    const original=structuredClone(node);
    assert.equal(cardKind(node),expected);
    assert.ok(Number.isFinite(cardWidth(node))&&cardWidth(node)>=220&&cardWidth(node)<=340);
    assert.deepEqual(node,original);
  }
  assert.ok(cardWidth({type:'org'})>cardWidth({type:'person'}),'company anchors should remain visually stronger than a person card');
});

test('visual form is independent of memory meaning and saved evidence', () => {
  const node=Object.freeze({id:'s',type:'strategy',body:'A working assessment.',source_ids:Object.freeze(['original']),x:48,y:-20,presentation:Object.freeze({form:'paper',width:520,height:650,fit:'contain'})});
  const original=structuredClone(node);
  assert.equal(cardKind(node),'annotation');
  assert.equal(boardForm(node),'paper');
  assert.equal(cardWidth(node),520);
  assert.equal(cardHeight(node),650);
  assert.deepEqual(node,original);
  assert.equal(boardForm({type:'person'}),'portrait');
  assert.equal(boardForm({type:'org'}),'landmark');
  assert.equal(boardForm({type:'fact',image_url:'embedded'}),'image');
  assert.equal(boardForm({type:'strategy',presentation:{form:'not-a-form'}}),'annotation');
});

test('resizing preserves appearance choices without moving or rewriting the record', () => {
  const node={type:'person',x:123,y:456,revision:3,presentation:{form:'image',fit:'contain'}};
  assert.deepEqual(presentationSize(node,{width:433.8,height:299.2}),{form:'image',fit:'contain',width:434,height:299});
  assert.deepEqual(presentationSize(node,{width:20,height:5000}),{form:'image',fit:'contain',width:140,height:1600});
  assert.equal(node.x,123);assert.equal(node.y,456);assert.equal(node.revision,3);
  assert.equal(cardWidth({type:'person',presentation:{width:Infinity}}),242);
  assert.equal(cardHeight({presentation:{height:true}}),undefined);
  assert.deepEqual(presentationSize(node,{width:NaN,height:Infinity}),{form:'image',fit:'contain',width:242,height:200});
});

function assertContained(bounds,viewport,transform){
  const epsilon=1e-7;
  assert.ok(bounds.x*transform.zoom+transform.x>=-epsilon,'left edge is reachable');
  assert.ok(bounds.y*transform.zoom+transform.y>=-epsilon,'top edge is reachable');
  assert.ok((bounds.x+bounds.width)*transform.zoom+transform.x<=viewport.width+epsilon,'right edge is reachable');
  assert.ok((bounds.y+bounds.height)*transform.zoom+transform.y<=viewport.height+epsilon,'bottom edge is reachable');
}

test('Fit all contains the 299-object source-board extent in a normal pane without rewriting coordinates',()=>{
  const bounds=Object.freeze({x:-12360,y:-5960,width:20970,height:12223}),viewport=Object.freeze({width:741,height:650});
  const before=structuredClone(bounds);
  const old=getViewportForBounds(bounds,viewport.width,viewport.height,.1,1,.1);
  assert.ok(bounds.width*old.zoom>viewport.width,'the former fixed10% floor demonstrably clips the real board extent');
  const minimum=canvasMinimumZoom([bounds],viewport);
  assert.ok(minimum>0&&minimum<.04);
  const fit=getViewportForBounds(bounds,viewport.width,viewport.height,minimum,1,.1);
  assertContained(bounds,viewport,fit);
  assert.deepEqual(bounds,before);
});

test('entity and Read fits contain a 720×1000 source paper after the dossier leaves a 450×550 canvas',()=>{
  const bounds=Object.freeze({x:-6900,y:-3900,width:720,height:1000}),viewport=Object.freeze({width:450,height:550});
  const old=getViewportForBounds(bounds,viewport.width,viewport.height,.9,1,.18);
  assert.ok(bounds.height*old.zoom>viewport.height,'the former90% reading floor cuts off this source paper');
  const minimum=canvasMinimumZoom([bounds],viewport);
  for(const padding of [.18,.08]){
    const fit=getViewportForBounds(bounds,viewport.width,viewport.height,minimum,1,padding);
    assertContained(bounds,viewport,fit);
    assert.ok(fit.zoom<.9&&fit.zoom>minimum);
  }
});

test('adaptive navigation floor preserves ordinary zoom limits and tolerates unmeasured or malformed boxes',()=>{
  const ordinary=Object.freeze({x:45,y:-90,width:320,height:210});
  assert.equal(canvasMinimumZoom([ordinary],{width:741,height:650}),.1);
  assert.equal(canvasMinimumZoom([],{width:741,height:650}),.1);
  assert.equal(canvasMinimumZoom([ordinary],{width:0,height:650}),.1);
  assert.equal(canvasMinimumZoom([null,{}, {x:NaN,y:0,width:1,height:1}],{width:741,height:650}),.1);
  const huge=Object.freeze({x:-1000000,y:-1000000,width:2001000,height:2001000});
  const viewport={width:320,height:400},minimum=canvasMinimumZoom([huge],viewport);
  assert.ok(Number.isFinite(minimum)&&minimum>0);
  assertContained(huge,viewport,getViewportForBounds(huge,viewport.width,viewport.height,minimum,1,.1));
  assert.deepEqual(ordinary,{x:45,y:-90,width:320,height:210});
});

test('space threads use actual dates first and preserve saved records and input order', () => {
  const strategy=Object.freeze({id:'strategy',type:'strategy',status:'active'});
  const later=Object.freeze({id:'later',type:'task',status:'active',due_at:'2026-10-30'});
  const earlier=Object.freeze({id:'earlier',type:'note',status:'waiting',review_at:'2026-10-28'});
  const closed=Object.freeze({id:'closed',type:'task',status:'completed',due_at:'2026-10-01'});
  const nodes=Object.freeze([strategy,later,earlier,closed]);
  assert.equal(spaceThread(nodes,now),earlier);
  assert.deepEqual(nodes,[strategy,later,earlier,closed]);
  assert.equal(spaceThread([closed,strategy],now),strategy);
});

test('without a saved date, space threads use explicit strategic types rather than invented importance or recency', () => {
  const goal={id:'goal',type:'goal',status:'active'};
  const question={id:'question',type:'question',status:'active'};
  const strategy={id:'strategy',type:'strategy',status:'proposed'};
  const salient={id:'salient',type:'person',status:'active',importance:999,degree:100,last_evidence_at:'2026-10-27T03:59:00Z'};
  assert.equal(spaceThread([salient,goal,question,strategy],now),strategy);
  assert.equal(spaceThread([salient,goal,question],now),question);
  assert.equal(spaceThread([salient,goal],now),goal);
  assert.equal(spaceThread([salient],now),null);
  assert.equal(spaceThread([{type:'strategy',status:'archived'}],now),null);
  assert.equal(spaceThread([],now),null);
});

test('a new card finds nearby clear space in a dense board without moving any existing obstacle', () => {
  const occupied=Object.freeze([-140,0,140].flatMap(y=>[-160,0,160].map(x=>Object.freeze({x,y,width:120,height:100}))));
  const before=structuredClone(occupied),origin=Object.freeze({x:0,y:0}),size=Object.freeze({width:90,height:70}),gap=16;
  const result=vacantPosition(origin,size,occupied,gap);
  assert.ok(Number.isFinite(result.x)&&Number.isFinite(result.y));
  assert.ok(Math.hypot(result.x-origin.x,result.y-origin.y)<=296,'a known clear point is only296 units away; do not throw the new card arbitrarily far offscreen');
  assert.ok(occupied.every(box=>result.x+size.width+gap<=box.x||result.x>=box.x+box.width+gap||result.y+size.height+gap<=box.y||result.y>=box.y+box.height+gap),'the new card needs its own rectangle plus the requested separation');
  assert.deepEqual(occupied,before);
  assert.deepEqual(origin,{x:0,y:0});
  assert.deepEqual(size,{width:90,height:70});
});

test('invalid placement inputs and malformed obstacles cannot produce nonfinite or overlapping new cards', () => {
  assert.deepEqual(vacantPosition({x:Infinity,y:12},{width:NaN,height:-3},[]),{x:0,y:12});
  const valid=Object.freeze({x:0,y:0,width:100,height:80});
  const occupied=Object.freeze([
    null,undefined,Object.freeze({}),Object.freeze({x:NaN,y:0,width:90,height:70}),
    Object.freeze({x:0,y:0,width:-1,height:80}),valid,
  ]);
  const result=vacantPosition(null,null,occupied);
  assert.ok(Number.isFinite(result.x)&&Number.isFinite(result.y));
  assert.ok(result.x+264+32<=valid.x||result.x>=valid.x+valid.width+32||result.y+208+32<=valid.y||result.y>=valid.y+valid.height+32);
  assert.deepEqual(valid,{x:0,y:0,width:100,height:80});
});
