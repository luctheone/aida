import test from 'node:test';
import assert from 'node:assert/strict';
import {responderChip} from './responderChip.mjs';

test('an unread responder preference claims neither Local nor Codex',()=>{
  const chip=responderChip({preferred:null});
  assert.equal(chip.badge,'Checking');
  assert.equal(chip.name,'Model');
  assert.doesNotMatch(chip.name,/local/i,'a first paint must not read as a local answer');
});

test('the chip names the responder that actually answers',()=>{
  assert.deepEqual(responderChip({preferred:'codex'}),{badge:'Codex',name:'Codex default'});
  assert.deepEqual(responderChip({preferred:'local'}),{badge:'Local',name:'Local model'});
});

test('a saved model slug is shown under its own responder, not the other one',()=>{
  assert.deepEqual(responderChip({preferred:'local',inventory:{default_model:'huihui_ai/qwen3.5-abliterated:4b'}}),
    {badge:'Local',name:'qwen3.5-abliterated:4b'});
  assert.deepEqual(responderChip({preferred:'codex',selected:'gpt-6.2-sol'}),{badge:'Codex',name:'gpt-6.2-sol'});
});

test('a second plan responder earns its own badge instead of an endless Checking',()=>{
  // "hosted" used to mean "codex or endpoint:", which silently excluded the Google row and pinned the
  // chip on Checking for a responder that was answering.
  assert.deepEqual(responderChip({preferred:'gemini'}),{badge:'Gemini',name:'Gemini default'});
  assert.deepEqual(responderChip({preferred:'gemini',selected:'gemini-4-neon-xhigh'}),
    {badge:'Gemini',name:'gemini-4-neon-xhigh'});
  assert.deepEqual(responderChip({preferred:'gemini',responder:{responders:[{id:'gemini',name:'Gemini'}]}}),
    {badge:'Gemini',name:'Gemini default'});
});
test('a deployment with nothing wired says so instead of repeating a desktop preference',()=>{
  // The saved preference can still read "local" from the desktop's own models.json, and a
  // container runs no weights: a chip claiming Local would describe a responder that cannot answer.
  assert.deepEqual(responderChip({preferred:'',deployed:true}),{badge:'No responder',name:'Nothing answers here'});
  assert.deepEqual(responderChip({preferred:null}),{badge:'Checking',name:'Model'});
  // A deployment that ships an endpoint keeps the vendor name rather than the fallback line.
  assert.deepEqual(responderChip({preferred:'endpoint:vendor',deployed:true}),{badge:'Vendor',name:'Vendor default'});
});
