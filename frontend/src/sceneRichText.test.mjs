import test from 'node:test';
import assert from 'node:assert/strict';
import {createTextHistory,moveTextHistory,recordTextEdit,normalizeTextRuns,textSegments,formatTextRange,replaceTextRange,reconcileTextRuns,selectedTextStyle,textCss,toggleTextRange} from './sceneRichText.mjs';

const text='A\u{1f680}BCDE';
test('rich-text offsets count Unicode code points rather than UTF-16 units',()=>{
  const runs=formatTextRange(text,[],1,3,{fontWeight:700});
  assert.deepEqual(textSegments(text,runs).map(segment=>segment.text),['A','\u{1f680}B','CDE']);
  assert.equal(textSegments(text,runs).map(segment=>segment.text).join(''),text);
});
test('overlapping formatting composes then merges adjacent identical styles',()=>{
  const bold=formatTextRange('abcdef',[],0,6,{fontWeight:700});
  const mixed=formatTextRange('abcdef',bold,2,4,{fontStyle:'italic'});
  assert.deepEqual(mixed,[{start:0,end:2,style:{fontWeight:700}},{start:2,end:4,style:{fontWeight:700,fontStyle:'italic'}},{start:4,end:6,style:{fontWeight:700}}]);
  assert.deepEqual(normalizeTextRuns('ab',[{start:0,end:1,style:{fill:'#fff'}},{start:1,end:2,style:{fill:'#fff'}}]),[{start:0,end:2,style:{fill:'#fff'}}]);
});
test('replacing styled text retains surrounding ranges and inherits insertion formatting',()=>{
  const replaced=replaceTextRange('abcdef',[{start:1,end:5,style:{fontWeight:700}}],2,4,'XYZ');
  assert.equal(replaced.text,'abXYZef');assert.deepEqual(replaced.runs,[{start:1,end:6,style:{fontWeight:700}}]);
  assert.deepEqual(replaceTextRange('abc',[{start:0,end:3,style:{fill:'#fff'}}],0,3,''),{text:'',runs:[]});
});
test('plain input changes shift formatted suffixes without formatting unrelated words',()=>{
  // Insertion continues the preceding plain character, not the styled suffix.
  assert.deepEqual(reconcileTextRuns('one two','one new two',[{start:4,end:7,style:{fontStyle:'italic'}}]),[{start:8,end:11,style:{fontStyle:'italic'}}]);
  assert.deepEqual(reconcileTextRuns('abc','abc',[{start:1,end:2,style:{fontWeight:700}}]),[{start:1,end:2,style:{fontWeight:700}}]);
});
test('all emphasis styles toggle, including inherited and mixed selections',()=>{
  for(const [key,on,off] of [['fontWeight',700,400],['fontStyle','italic','normal'],['textDecoration','underline','none']]){
    const runs=toggleTextRange('abc',[],0,2,key);
    assert.equal(selectedTextStyle('abc',runs,0,2)[key],on);
    assert.equal(selectedTextStyle('abc',runs,0,3)[key],null);
    const mixed=toggleTextRange('abc',runs,0,3,key);
    assert.deepEqual(mixed,[{start:0,end:3,style:{[key]:on}}]);
    assert.deepEqual(toggleTextRange('abc',mixed,0,3,key),[{start:0,end:3,style:{[key]:off}}]);
    assert.deepEqual(toggleTextRange('abc',[],0,3,key,{[key]:on}),[{start:0,end:3,style:{[key]:off}}]);
  }
  assert.deepEqual(toggleTextRange('a',[],0,1,'fontWeight',{fontWeight:800}),[{start:0,end:1,style:{fontWeight:400}}]);
  assert.throws(()=>toggleTextRange('abc',[],1,1,'fontWeight'),/Select/);
});
test('selected font and size preserve unrelated formatting and Unicode boundaries',()=>{
  const initial=formatTextRange(text,[],0,6,{fontStyle:'italic'});
  const runs=formatTextRange(text,initial,1,3,{fontFamily:'Georgia',fontSize:37.5});
  assert.equal(selectedTextStyle(text,runs,1,3).fontSize,37.5);
  assert.equal(selectedTextStyle(text,runs,0,6).fontFamily,null);
  assert.equal(selectedTextStyle(text,runs,0,6).fontStyle,'italic');
  assert.deepEqual(textSegments(text,runs).map(segment=>segment.text),['A','\u{1f680}B','CDE']);
});
test('typing at a run boundary continues the preceding character, replacement uses the selected one',()=>{
  const runs=[{start:0,end:2,style:{fontWeight:700}}];
  assert.deepEqual(replaceTextRange('ab',runs,2,2,'\u{1f680}').runs,[{start:0,end:3,style:{fontWeight:700}}]);
  assert.deepEqual(replaceTextRange('abc',runs,2,2,'!').runs,[{start:0,end:3,style:{fontWeight:700}}]);
  assert.deepEqual(replaceTextRange('abc',runs,2,3,'!').runs,runs);
});
test('known browser ranges disambiguate insertion and deletion among repeated code points',()=>{
  const runs=[{start:1,end:2,style:{fontStyle:'italic'}}];
  assert.deepEqual(reconcileTextRuns('aaa','aaaa',runs,{start:0,end:0}),[{start:2,end:3,style:{fontStyle:'italic'}}]);
  assert.deepEqual(reconcileTextRuns('aaa','aa',runs,{start:0,end:1}),[{start:0,end:1,style:{fontStyle:'italic'}}]);
  assert.deepEqual(reconcileTextRuns('aaa','aa',runs,{start:1,end:2}),[]);
});
test('history restores text, runs and directional selection across formatting and typing',()=>{
  let history=createTextHistory({text:'A\u{1f680}B',runs:[]});
  const selected={start:1,end:2,backward:true};
  history=recordTextEdit(history,{text:'A\u{1f680}B',runs:formatTextRange('A\u{1f680}B',[],1,2,{fontWeight:700}),selection:selected},selected);
  const formatted=history.present;
  history=recordTextEdit(history,{...replaceTextRange(formatted.text,formatted.runs,1,2,'hello\n\n'),selection:{start:8,end:8}},selected);
  const typed=history.present;
  history=moveTextHistory(history,'undo');assert.deepEqual(history.present,formatted);
  history=moveTextHistory(history,'undo');assert.deepEqual(history.present,{text:'A\u{1f680}B',runs:[],selection:selected});
  history=moveTextHistory(history,'redo');assert.deepEqual(history.present,formatted);
  history=moveTextHistory(history,'redo');assert.deepEqual(history.present,typed);
});
test('history branches clear redo, no-ops keep redo and navigation uses the current selection',()=>{
  let history=createTextHistory({text:'abc',runs:[]});
  history=recordTextEdit(history,{text:'abcd',runs:[],selection:{start:4,end:4}},{start:3,end:3});
  history=moveTextHistory(history,'undo',{start:0,end:2,backward:true});
  history=recordTextEdit(history,{...history.present,selection:{start:1,end:1}});
  assert.equal(history.future.length,1);
  history=moveTextHistory(history,'redo');assert.deepEqual(history.present.selection,{start:0,end:2,backward:true});
  history=moveTextHistory(history,'undo');
  history=recordTextEdit(history,{text:'Xabc',runs:[],selection:{start:1,end:1}},{start:0,end:0});
  assert.equal(history.future.length,0);
  assert.equal(moveTextHistory(history,'redo'),history);
});
test('history is deterministically bounded by both count and storage units',()=>{
  let history=createTextHistory({text:'',runs:[]},{limit:3,maxUnits:1000});
  for(let i=1;i<=8;i++)history=recordTextEdit(history,{text:'a'.repeat(i),runs:[]});
  assert.equal(history.past.length,3);
  for(let i=0;i<4;i++)history=moveTextHistory(history,'undo');
  assert.equal(history.present.text,'aaaaa');assert.equal(history.future.length,3);
  history=createTextHistory({text:'a'.repeat(50),runs:[]},{limit:100,maxUnits:20});
  history=recordTextEdit(history,{text:'b'.repeat(50),runs:[]});
  assert.equal(history.past.length,0);assert.equal(history.present.text.length,50);
});
test('canonical style keys merge after a toggle even if input key order differed',()=>{
  assert.deepEqual(normalizeTextRuns('ab',[{start:0,end:1,style:{fill:'#fff',fontWeight:700}},{start:1,end:2,style:{fontWeight:700,fill:'#fff'}}]),[{start:0,end:2,style:{fontWeight:700,fill:'#fff'}}]);
});
test('invalid ranges and unrelated CSS cannot become rich-text runs',()=>{
  for(const run of [{start:-1,end:1},{start:0,end:8},{start:1,end:1},{start:.1,end:2}])assert.throws(()=>normalizeTextRuns('abc',[{...run,style:{fontWeight:700}}]));
  assert.deepEqual(formatTextRange('abc',[],0,2,{fontWeight:700,backgroundImage:'url(file:///private)',position:'fixed'}),[{start:0,end:2,style:{fontWeight:700}}]);
  assert.deepEqual(textCss({fill:'#abc',verticalAlign:'center',position:'fixed'}),{color:'#abc',whiteSpace:'pre-wrap',overflowWrap:'anywhere'});
});
