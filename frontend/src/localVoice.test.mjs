import {test} from 'node:test';
import assert from 'node:assert/strict';
import {encodeVoiceWav,expressiveText,LocalVoiceRecorder,speakExpressive,speakLocal,stopSpeaking} from './localVoice.mjs';

test('44.1 kHz recording is downsampled into bounded mono16k PCM WAV',()=>{
  const bytes=encodeVoiceWav([new Float32Array(44100).fill(.25)],44100),view=new DataView(bytes.buffer);
  assert.equal(new TextDecoder().decode(bytes.slice(0,4)),'RIFF');
  assert.equal(view.getUint32(24,true),16000);assert.equal(view.getUint16(22,true),1);assert.equal(view.getUint16(34,true),16);
  assert.equal(bytes.length,44+32000);assert.equal(view.getInt16(44,true),8191);
});
test('capture exceeds neither60s nor PCM amplitude and rejects unusablyshortinput',()=>{
  const bytes=encodeVoiceWav([new Float32Array(16000*61).fill(-2)],16000),view=new DataView(bytes.buffer);
  assert.equal(bytes.length,44+16000*60*2);assert.equal(view.getInt16(44,true),-32768);
  assert.throws(()=>encodeVoiceWav([new Float32Array(100)],16000),/quarter second/);
  assert.throws(()=>encodeVoiceWav([],NaN),/sample rate/);
});
test('cancelling while microphone consent is pending closes a later-grantedstream',async()=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'navigator'),originalAudio=globalThis.AudioContext;
  let grant,stops=0;const stream={getTracks:()=>[{stop:()=>stops++}]};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:()=>new Promise(resolve=>grant=resolve)}}});
  globalThis.AudioContext=class{};
  try{
    const recorder=new LocalVoiceRecorder();const pending=recorder.start();recorder.cancel();grant(stream);await pending;
    assert.equal(stops,1);assert.equal(recorder.stream,null);assert.equal(recorder.chunks.length,0);
  }finally{if(original)Object.defineProperty(globalThis,'navigator',original);else delete globalThis.navigator;globalThis.AudioContext=originalAudio;}
});
test('a completed clip returns only PCM/request metadata and releases all tracks',async()=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'navigator'),originalAudio=globalThis.AudioContext;
  let processor,stops=0,closed=0;
  const stream={getTracks:()=>[{stop:()=>stops++}]};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>stream}}});
  globalThis.AudioContext=class{
    sampleRate=16000;state='running';destination={};
    resume(){return Promise.resolve()}
    close(){closed++;this.state='closed';return Promise.resolve()}
    createMediaStreamSource(){return {connect(){},disconnect(){}}}
    createScriptProcessor(){processor={connect(){},disconnect(){}};return processor}
    createGain(){return {gain:{value:1},connect(){},disconnect(){}}}
  };
  try{
    const recorder=new LocalVoiceRecorder();await recorder.start();
    processor.onaudioprocess({inputBuffer:{getChannelData:()=>new Float32Array(8000).fill(.2)}});
    const payload=await recorder.stop();
    assert.deepEqual(Object.keys(payload).sort(),['audio_base64','locale','request_id']);assert.equal(payload.locale,'en-US');assert.equal(stops,1);assert.equal(closed,1);assert.equal(recorder.chunks.length,0);
    assert.equal(Buffer.from(payload.audio_base64,'base64').length,16044);
  }finally{if(original)Object.defineProperty(globalThis,'navigator',original);else delete globalThis.navigator;globalThis.AudioContext=originalAudio;}
});
test('Stop during local voice enumeration prevents a later utterance',async()=>{
  const oldSynth=globalThis.speechSynthesis,oldUtterance=globalThis.SpeechSynthesisUtterance;
  let voices=[],listener,speaks=0;
  globalThis.speechSynthesis={getVoices:()=>voices,cancel(){},speak(){speaks++},addEventListener(_name,callback){listener=callback},removeEventListener(){}};
  globalThis.SpeechSynthesisUtterance=class{constructor(text){this.text=text}};
  try{
    const pending=speakLocal('A fictional reply.');stopSpeaking();
    voices=[{localService:true,lang:'en-US'}];listener();
    assert.deepEqual(await pending,{cancelled:true});assert.equal(speaks,0);
  }finally{stopSpeaking();globalThis.speechSynthesis=oldSynth;globalThis.SpeechSynthesisUtterance=oldUtterance;}
});

test('expressive speech removes code/formatting and bounds a long spoken excerpt',()=>{
  assert.deepEqual(expressiveText('**Hello** [there](https://example.com). [E1]'),{text:'Hello there.',truncated:false});
  const bounded=expressiveText(('A complete sentence. ').repeat(180));
  assert.equal(bounded.truncated,true);assert.ok(bounded.text.length<=1100);assert.ok(bounded.text.split(/\s+/).length<=150);assert.ok(bounded.text.endsWith('.'));
});

test('Stop during expressive preparation aborts the request and suppresses late audio',async()=>{
  let finish,signal,plays=0;const calls=[];
  const apiClient=(path,body,_method,options)=>{
    calls.push({path,body});
    if(path.endsWith('/speak')){signal=options.signal;return new Promise(resolve=>finish=resolve)}
    return Promise.resolve({cancelled:true});
  };
  const task=speakExpressive('Fictional reply.',{apiClient,engine:'qwen3',workspaceGeneration:'private-scope',AudioClass:class{play(){plays++;return Promise.resolve()}}});
  stopSpeaking();assert.equal(signal.aborted,true);
  assert.deepEqual(await task,{cancelled:true});
  finish({local_only:true,engine:'qwen3-tts-mlx',mime_type:'audio/wav',audio_base64:btoa('RIFFfixture')});
  await Promise.resolve();assert.equal(plays,0);
  assert.equal(calls[0].body.workspace_generation,'private-scope');
  assert.equal(calls[1].path,'/voice/output/cancel');
  assert.equal(calls[1].body.request_id,calls[0].body.request_id);
});

test('expressive completion releases its audio object and Stop can interrupt playback',async()=>{
  const originalCreate=URL.createObjectURL,originalRevoke=URL.revokeObjectURL;
  let revoked=0,played=0,paused=0,instance;
  URL.createObjectURL=()=> 'blob:fixture';URL.revokeObjectURL=()=>revoked++;
  const apiClient=async()=>({local_only:true,engine:'qwen3-tts-mlx',mime_type:'audio/wav',audio_base64:btoa('RIFFfixture')});
  class AudioFixture{constructor(){instance=this}play(){played++;return Promise.resolve()}pause(){paused++}removeAttribute(){}load(){}}
  try{
    const task=speakExpressive('Fictional reply.',{apiClient,engine:'qwen3',workspaceGeneration:'fixture-scope',AudioClass:AudioFixture});
    while(!played)await Promise.resolve();
    stopSpeaking();assert.deepEqual(await task,{cancelled:true});
    assert.equal(revoked,1);assert.ok(paused>=1);assert.equal(instance.onended,null);
    const complete=speakExpressive('A second reply.',{apiClient,engine:'qwen3',workspaceGeneration:'fixture-scope',AudioClass:AudioFixture});
    while(played<2)await Promise.resolve();
    instance.onended();assert.deepEqual(await complete,{spoken:true,truncated:false});assert.equal(revoked,2);
  }finally{stopSpeaking();URL.createObjectURL=originalCreate;URL.revokeObjectURL=originalRevoke;}
});

test('the fast local voice is explicitly requested and accepts only its own engine',async()=>{
  const originalCreate=URL.createObjectURL,originalRevoke=URL.revokeObjectURL;
  const calls=[];let audio;
  URL.createObjectURL=()=> 'blob:fast-fixture';URL.revokeObjectURL=()=>{};
  class AudioFixture{constructor(){audio=this}play(){queueMicrotask(()=>this.onended?.());return Promise.resolve()}pause(){}removeAttribute(){}load(){}}
  try{
    const result=await speakExpressive('A quick reply.',{workspaceGeneration:'fixture-scope',AudioClass:AudioFixture,apiClient:async(path,body)=>{
      calls.push({path,body});return {local_only:true,engine:'supertonic3-onnx',mime_type:'audio/wav',audio_base64:btoa('RIFFfixture')};
    }});
    assert.equal(result.spoken,true);assert.equal(calls[0].body.engine,'supertonic3');
    assert.equal(calls[0].body.workspace_generation,'fixture-scope');assert.equal(audio.onended,null);
    await assert.rejects(speakExpressive('A reply.',{workspaceGeneration:'fixture-scope',AudioClass:AudioFixture,apiClient:async()=>({local_only:true,engine:'qwen3-tts-mlx',mime_type:'audio/wav',audio_base64:btoa('RIFFfixture')})}),/invalid response/);
  }finally{stopSpeaking();URL.createObjectURL=originalCreate;URL.revokeObjectURL=originalRevoke;}
});
