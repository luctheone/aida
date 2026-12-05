import test from 'node:test';
import assert from 'node:assert/strict';
import {decisionButtons, decisionLabel, approvalHeading, approvalCommands, approvalFiles,
  approvalPayload, questionPayload, answersPayload, questionsAnswered, isSecretQuestion,
  emptyDecisionNotice, expirySeconds, expiryLabel} from './codexApproval.mjs';

const command={kind:'command',method:'item/commandExecution/requestApproval',approval_id:'ap-1',
  run_id:'run-aaaa',title:'Run this command',decisions:['accept','acceptForSession','decline','cancel'],
  params:{command:['npm','test'],cwd:'/tmp/project'},expires_in:240};

test('the four decisions a command card lists get the app\'s own words', ()=>{
  assert.deepEqual(decisionButtons(command).map(row=>row.label),
    ['Allow once','Allow for this session','Deny','Deny & stop turn']);
  assert.deepEqual(decisionButtons(command).map(row=>row.approved),[true,true,false,false]);
  // Only the last one also ends the turn, and its tone says so.
  assert.equal(decisionButtons(command).at(-1).tone,'is-danger');
});

test('a decision the card never listed is not labelled into existence', ()=>{
  const rows=decisionButtons({...command,decisions:['accept','decline']});
  assert.deepEqual(rows.map(row=>row.decision),['accept','decline']);
  assert.equal(decisionLabel('acceptForSession'),'Allow for this session');
  // An unknown verb keeps the CLI's spelling rather than being renamed to something nearby.
  assert.equal(decisionLabel('acceptWithWeirdThing'),'acceptWithWeirdThing');
});

test('an empty decisions list explains itself instead of offering a dead control', ()=>{
  const notice=emptyDecisionNotice({kind:'elicitation',decisions:[],method:'mcpServer/elicitation/request'});
  assert.match(notice,/did not list any decision/);
  assert.match(notice,/mcpServer\/elicitation\/request/);
  // A question card has no decisions because its answers are the choices — it must not be refused.
  assert.equal(emptyDecisionNotice({kind:'question',questions:[{id:'q1'}]}),'');
  assert.equal(emptyDecisionNotice(null),'There is no request waiting on you right now.');
});

test('a heading uses the card\'s own title before falling back to its kind', ()=>{
  assert.equal(approvalHeading({...command,title:'Apply these file changes'}),'Apply these file changes');
  assert.equal(approvalHeading({kind:'permissions'}),'Grant extra permissions');
  assert.equal(approvalHeading({}),'Permission request');
});

test('commands render as exact lines whatever shape the child sent them in', ()=>{
  assert.deepEqual(approvalCommands(command),['npm test']);
  assert.deepEqual(approvalCommands({params:{command:'git status\ngit diff'}}),['git status','git diff']);
  assert.deepEqual(approvalCommands({params:{}}),[]);
  assert.deepEqual(approvalCommands({}),[]);
});

test('file cards list the paths they would write', ()=>{
  const files=approvalFiles({kind:'fileChange',params:{changes:[
    {path:'src/a.py',kind:'update'},{path:'src/b.py'},{nope:true}]}});
  assert.deepEqual(files,[{path:'src/a.py',kind:'update'},{path:'src/b.py',kind:''}]);
});

test('a listed decision sends its exact verb plus the legacy boolean', ()=>{
  assert.deepEqual(approvalPayload(command,'acceptForSession'),
    {run_id:'run-aaaa',approval_id:'ap-1',approved:true,decision:'acceptForSession'});
  assert.deepEqual(approvalPayload(command,'cancel'),
    {run_id:'run-aaaa',approval_id:'ap-1',approved:false,decision:'cancel'});
});

test('a card without decisions keeps today\'s approve/deny body byte-for-byte', ()=>{
  assert.deepEqual(approvalPayload({approval_id:'ap-9',run_id:'run-b'},'approve'),
    {run_id:'run-b',approval_id:'ap-9',approved:true});
  assert.deepEqual(approvalPayload({approval_id:'ap-9',run_id:'run-b'},'deny'),
    {run_id:'run-b',approval_id:'ap-9',approved:false});
  // A verb nobody offered is refused rather than silently mapped onto approve.
  assert.throws(()=>approvalPayload({approval_id:'ap-9'},'acceptForSession'),/not one this card offered/);
});

test('answers travel keyed by the question\'s own id, with nothing empty', ()=>{
  const questions=[{id:'target',question:'Which env?'},{id:'skip',question:'Anything else?'}];
  assert.deepEqual(answersPayload(questions,{target:['staging'],skip:[]}),
    {target:{answers:['staging']}});
  assert.equal(questionsAnswered(questions,{target:['staging']}),false);
  assert.equal(questionsAnswered(questions,{target:['staging'],skip:['no']}),true);
  assert.equal(questionsAnswered([],{}),false,'no questions is not an answered question set');
});

test('a question payload carries answers and refuses to send an empty one', ()=>{
  const card={kind:'question',approval_id:'ap-2',run_id:'run-c',questions:[{id:'env'}]};
  assert.equal(questionPayload(card,{env:[]}),null);
  assert.deepEqual(questionPayload(card,{env:['prod']}),
    {run_id:'run-c',approval_id:'ap-2',approved:true,answers:{env:{answers:['prod']}}});
});

test('a secret question is typed, never offered as a choice', ()=>{
  assert.equal(isSecretQuestion({isSecret:true}),true);
  assert.equal(isSecretQuestion({isSecret:'true'}),true);
  assert.equal(isSecretQuestion({isSecret:false}),false);
  assert.equal(isSecretQuestion({}),false);
});

test('the countdown floors at zero and stops claiming time it does not have', ()=>{
  assert.equal(expirySeconds(60,0),60);
  assert.equal(expirySeconds(60,90),0);
  assert.equal(expirySeconds(0,0),null,'no reported expiry is not an expired card');
  assert.equal(expirySeconds(undefined,0),null);
  assert.equal(expiryLabel(59),'59s');
  assert.equal(expiryLabel(252),'4:12');
  assert.equal(expiryLabel(0),'0s');
  assert.equal(expiryLabel(null),'');
});
