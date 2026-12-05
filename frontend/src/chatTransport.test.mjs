import test from 'node:test';
import assert from 'node:assert/strict';
import {readLocalChat} from './chatTransport.mjs';

const encode=value=>new TextEncoder().encode(value);
function streamed(chunks,{close=true}={}) {
  let cancelled=0,control;
  const response=new Response(new ReadableStream({start(controller){control=controller;chunks.forEach(chunk=>controller.enqueue(typeof chunk==='string'?encode(chunk):chunk));if(close)controller.close()},cancel(){cancelled++}}));
  return {response,get cancelled(){return cancelled},control};
}

test('NDJSON handles network chunks split inside UTF-8 and JSON tokens',async()=>{
  const bytes=encode('{"type":"meta","request_id":"fixture"}\n{"type":"delta","text":"Hello 🌐 你好"}\n{"type":"done"}\n');
  const fixture=streamed(Array.from(bytes,byte=>new Uint8Array([byte]))),events=[];
  await readLocalChat(fixture.response,event=>events.push(event));
  assert.deepEqual(events.map(event=>event.type),['meta','delta','done']);
  assert.equal(events[1].text,'Hello 🌐 你好');
  assert.equal(fixture.response.body.locked,false);
});

test('terminal completion releases a still-open response without waiting for EOF',async()=>{
  const fixture=streamed(['{"type":"delta","text":"Done"}\n{"type":"done"}\n'],{close:false});
  await readLocalChat(fixture.response);
  assert.equal(fixture.cancelled,1);
  assert.equal(fixture.response.body.locked,false);
});

test('the fragment budget applies per line, not a whole coalesced network chunk',async()=>{
  const line=JSON.stringify({type:'delta',text:'x'.repeat(1000)})+'\n';
  const fixture=streamed([line.repeat(160)+'{"type":"done"}\n']);let count=0;
  await readLocalChat(fixture.response,event=>{if(event.type==='delta')count++});
  assert.equal(count,160);
});

test('an incomplete response cannot masquerade as a completed answer',async()=>{
  const fixture=streamed(['{"type":"delta","text":"Partial answer"}\n']);
  await assert.rejects(readLocalChat(fixture.response),/stopped before completion/);
  assert.equal(fixture.response.body.locked,false);
});

test('malformed, unknown and non-text events are rejected and never published',async()=>{
  for(const raw of ['not-json','null','[]','{"type":"other"}','{"type":"delta","text":42}']){
    const fixture=streamed([raw+'\n'],{close:false}),events=[];
    await assert.rejects(readLocalChat(fixture.response,event=>events.push(event)));
    assert.deepEqual(events,[]);
    assert.equal(fixture.cancelled,1);
    assert.equal(fixture.response.body.locked,false);
  }
});

test('backend errors are surfaced while reader ownership is released',async()=>{
  const fixture=streamed(['{"type":"error","error":"Fixture unavailable"}\n'],{close:false});
  await assert.rejects(readLocalChat(fixture.response),/Fixture unavailable/);
  assert.equal(fixture.cancelled,1);
  await assert.rejects(readLocalChat(new Response('{"error":"Locked"}',{status:401})),/Locked/);
  await assert.rejects(readLocalChat(new Response('not-json',{status:503})),/503/);
});

test('invalid UTF-8 and unfinished multibyte input are rejected',async()=>{
  for(const bytes of [new Uint8Array([0xff]),new Uint8Array([0xe2,0x82])]){
    const fixture=streamed([bytes]);
    await assert.rejects(readLocalChat(fixture.response),/invalid UTF-8/);
  }
});

test('line and cumulative byte budgets reject unbounded responses',async()=>{
  const giant=streamed(['{"type":"delta","text":"'+'x'.repeat(128*1024)+'"}\n']);
  await assert.rejects(readLocalChat(giant.response),/fragment is too large/);
  const large=streamed(['\n'.repeat(160*1024),'\n'.repeat(160*1024)]);
  await assert.rejects(readLocalChat(large.response),/size limit/);
});

test('abort cancels a pending read and suppresses further events',async()=>{
  const fixture=streamed([],{close:false}),abort=new AbortController(),events=[];
  const reading=readLocalChat(fixture.response,event=>events.push(event),{signal:abort.signal});
  abort.abort();
  await assert.rejects(reading,{name:'AbortError'});
  assert.equal(fixture.cancelled,1);
  assert.equal(fixture.response.body.locked,false);
  assert.deepEqual(events,[]);
});

test('an already aborted request never consumes or publishes an answer',async()=>{
  const fixture=streamed(['{"type":"done"}\n'],{close:false}),abort=new AbortController();abort.abort();
  await assert.rejects(readLocalChat(fixture.response,()=>assert.fail('Published after abort'),{signal:abort.signal}),{name:'AbortError'});
  assert.equal(fixture.cancelled,1);
});

test('a consumer exception also cancels and releases the underlying reader',async()=>{
  const fixture=streamed(['{"type":"delta","text":"One"}\n'],{close:false});
  await assert.rejects(readLocalChat(fixture.response,()=>{throw Error('Consumer stopped')}),/Consumer stopped/);
  assert.equal(fixture.cancelled,1);
  assert.equal(fixture.response.body.locked,false);
});

test('data after the terminal event cannot append to the finished answer',async()=>{
  const fixture=streamed(['{"type":"done"}\n{"type":"delta","text":"Unexpected"}\n']),events=[];
  await assert.rejects(readLocalChat(fixture.response,event=>events.push(event)),/after completion/);
  assert.deepEqual(events.map(event=>event.type),['done']);
});
