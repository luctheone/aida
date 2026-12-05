// Explicit microphone gestures only. Audio and transcripts are never persisted.
const MAX_SECONDS=60;
const TARGET_RATE=16000;

export function supportsVoiceCapture(){
  return Boolean(globalThis.navigator?.mediaDevices?.getUserMedia&&(globalThis.AudioContext||globalThis.webkitAudioContext));
}

/** Pure mono PCM encoder. The WAV header is the authority for the backend. */
export function encodeVoiceWav(chunks,inputRate){
  if(!Number.isFinite(inputRate)||inputRate<8000||inputRate>192000)throw new Error('Unsupported microphone sample rate.');
  const length=Math.min(chunks.reduce((n,chunk)=>n+chunk.length,0),Math.floor(inputRate*MAX_SECONDS));
  if(length<inputRate*.25)throw new Error('Record at least a quarter second of speech.');
  const input=new Float32Array(length);
  let cursor=0;
  for(const chunk of chunks){const remaining=Math.min(chunk.length,length-cursor);if(remaining<=0)break;input.set(chunk.subarray(0,remaining),cursor);cursor+=remaining;}
  const frames=Math.floor(length*TARGET_RATE/inputRate),ratio=inputRate/TARGET_RATE;
  const bytes=new ArrayBuffer(44+frames*2),view=new DataView(bytes);
  const word=(at,value)=>{for(let i=0;i<value.length;i++)view.setUint8(at+i,value.charCodeAt(i));};
  word(0,'RIFF');view.setUint32(4,36+frames*2,true);word(8,'WAVE');word(12,'fmt ');
  view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);
  view.setUint32(24,TARGET_RATE,true);view.setUint32(28,TARGET_RATE*2,true);view.setUint16(32,2,true);view.setUint16(34,16,true);
  word(36,'data');view.setUint32(40,frames*2,true);
  for(let i=0;i<frames;i++){
    const start=Math.floor(i*ratio),end=Math.min(length,Math.max(start+1,Math.floor((i+1)*ratio)));
    let sample=0;for(let j=start;j<end;j++)sample+=input[j];
    sample=Math.max(-1,Math.min(1,sample/(end-start)));
    view.setInt16(44+i*2,sample<0?sample*32768:sample*32767,true);
  }
  return new Uint8Array(bytes);
}

function base64(bytes){
  let binary='';
  for(let i=0;i<bytes.length;i+=16384)binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return btoa(binary);
}

export class LocalVoiceRecorder{
  constructor({onState=()=>{},onLevel=()=>{},onLimit=()=>{}}={}){
    this.onState=onState;this.onLevel=onLevel;this.onLimit=onLimit;this.epoch=0;this.chunks=[];this.samples=0;
  }
  async start(){
    if(!supportsVoiceCapture())throw new Error('Microphone capture is unavailable in this window.');
    this.cancel(false);
    const epoch=this.epoch;
    this.requestId=crypto.randomUUID();this.onState('requesting');
    let stream,context;
    try{
      stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true},video:false});
      if(epoch!==this.epoch){stream.getTracks().forEach(track=>track.stop());return;}
      this.stream=stream;
      const Audio=globalThis.AudioContext||globalThis.webkitAudioContext;
      context=new Audio({sampleRate:TARGET_RATE});this.context=context;this.inputRate=context.sampleRate;
      await context.resume();
      if(epoch!==this.epoch){stream.getTracks().forEach(track=>track.stop());if(context.state!=='closed')context.close().catch(()=>{});return;}
      this.source=this.context.createMediaStreamSource(stream);
      // ScriptProcessor is used for broad Electron/WebKit availability. Capture
      // is bounded, and its silent output is never played back to the speaker.
      this.processor=this.context.createScriptProcessor(2048,1,1);
      this.mute=this.context.createGain();this.mute.gain.value=0;
      this.processor.onaudioprocess=event=>{
        if(epoch!==this.epoch)return;
        const input=event.inputBuffer.getChannelData(0),remaining=Math.floor(this.inputRate*MAX_SECONDS)-this.samples;
        const copy=new Float32Array(input.subarray(0,Math.max(0,Math.min(input.length,remaining))));
        this.chunks.push(copy);this.samples+=copy.length;
        let power=0;for(const sample of copy)power+=sample*sample;
        this.onLevel(Math.min(1,Math.sqrt(power/Math.max(1,copy.length))*4));
        if(this.samples>=this.inputRate*MAX_SECONDS)this.limit();
      };
      this.source.connect(this.processor);this.processor.connect(this.mute);this.mute.connect(this.context.destination);
      this.timer=setTimeout(()=>this.limit(),MAX_SECONDS*1000);
      this.onState('recording');
      return this.requestId;
    }catch(error){
      if(epoch!==this.epoch){stream?.getTracks().forEach(track=>track.stop());if(context&&context.state!=='closed')context.close().catch(()=>{});return;}
      if(stream&&!this.stream)stream.getTracks().forEach(track=>track.stop());
      this.release();this.onState('idle');
      const denied=error?.name==='NotAllowedError'||error?.name==='PermissionDeniedError';
      throw new Error(denied?'Microphone access was not granted. Allow AIDA in macOS Privacy & Security → Microphone.':error?.message||'The microphone could not start.');
    }
  }
  limit(){
    if(!this.stream)return;
    this.release();this.onState('limit');this.onLimit();
  }
  async stop(){
    this.release();
    const request_id=this.requestId;
    const chunks=this.chunks;this.chunks=[];this.samples=0;
    this.epoch+=1;this.onState('stopped');
    if(!request_id)throw new Error('No microphone recording is available.');
    const bytes=encodeVoiceWav(chunks,this.inputRate);
    return {audio_base64:base64(bytes),request_id,locale:'en-US'};
  }
  cancel(notify=true){
    this.epoch+=1;this.release();this.chunks=[];this.samples=0;this.requestId=null;
    if(notify)this.onState('cancelled');
  }
  release(){
    clearTimeout(this.timer);this.timer=null;
    if(this.processor){this.processor.onaudioprocess=null;this.processor.disconnect();this.processor=null;}
    this.source?.disconnect();this.source=null;this.mute?.disconnect();this.mute=null;
    this.stream?.getTracks().forEach(track=>track.stop());this.stream=null;
    if(this.context){this.context.close().catch(()=>{});this.context=null;}
    this.onLevel(0);
  }
}

let endSpeech=null,speechEpoch=0,cancelExpressive=null;
export function stopSpeaking(){
  speechEpoch+=1;
  cancelExpressive?.();cancelExpressive=null;
  endSpeech?.();endSpeech=null;
  globalThis.speechSynthesis?.cancel();
}

export function expressiveText(text,maxChars=1100){
  const plain=String(text||'').replace(/```[\s\S]*?```/g,' Code omitted. ').replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/\[E\d+\]/g,'').replace(/[#*_`]/g,'').trim();
  const words=plain.match(/\S+/g)||[];
  if(plain.length<=maxChars&&words.length<=150)return {text:plain,truncated:false};
  const wordBounded=words.length>150?words.slice(0,150).join(' '):plain;
  const bounded=wordBounded.slice(0,maxChars),cut=Math.max(bounded.lastIndexOf('. '),bounded.lastIndexOf('! '),bounded.lastIndexOf('? '));
  return {text:cut>bounded.length*.5?bounded.slice(0,cut+1):bounded.replace(/\s+\S*$/,''),truncated:true};
}

/** Generate only after a user-enabled reply/preview; Stop cancels network, worker and playback. */
export async function speakExpressive(text,{apiClient,workspaceGeneration,engine='supertonic3',onState=()=>{},AudioClass=globalThis.Audio}={}){
  stopSpeaking();
  const epoch=speechEpoch,requestId=crypto.randomUUID(),controller=new AbortController();
  const content=expressiveText(text);
  if(!content.text)return {spoken:false};
  if(typeof apiClient!=='function'||typeof workspaceGeneration!=='string'||!workspaceGeneration)throw new Error('Reload AIDA before starting expressive voice.');
  const expectedEngine={supertonic3:'supertonic3-onnx',qwen3:'qwen3-tts-mlx'}[engine];
  if(!expectedEngine)throw new Error('Choose an installed local voice.');
  if(!AudioClass||!globalThis.URL?.createObjectURL)throw new Error('Audio playback is unavailable in this window.');
  let notifyCancel,audio=null,url=null;
  const cancelled=Symbol('cancelled'),cancelledPromise=new Promise(resolve=>notifyCancel=()=>resolve(cancelled));
  const cancel=()=>{
    controller.abort();audio?.pause();notifyCancel();
    void apiClient('/voice/output/cancel',{request_id:requestId,workspace_generation:workspaceGeneration}).catch(()=>{});
  };
  cancelExpressive=cancel;
  try{
    onState('preparing',content.truncated);
    const result=await Promise.race([apiClient('/voice/output/speak',{text:content.text,request_id:requestId,workspace_generation:workspaceGeneration,engine},'POST',{signal:controller.signal}),cancelledPromise]);
    if(result===cancelled||epoch!==speechEpoch)return {cancelled:true};
    if(result?.local_only!==true||result?.engine!==expectedEngine||result?.mime_type!=='audio/wav'||typeof result.audio_base64!=='string'||result.audio_base64.length>12_000_000)throw new Error('The expressive voice returned an invalid response.');
    const binary=atob(result.audio_base64),bytes=new Uint8Array(binary.length);
    for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
    if(epoch!==speechEpoch)return {cancelled:true};
    url=URL.createObjectURL(new Blob([bytes],{type:'audio/wav'}));
    audio=new AudioClass(url);
    const ended=new Promise((resolve,reject)=>{
      audio.onended=()=>resolve({spoken:true,truncated:content.truncated});
      audio.onerror=()=>reject(new Error('Expressive audio could not play. Try the voice preview button again.'));
    });
    // Media errors may arrive before play() settles; attach a rejection handler
    // immediately while retaining the original promise for the awaited result.
    void ended.catch(()=>{});
    await Promise.race([Promise.resolve(audio.play()),cancelledPromise]);
    if(epoch!==speechEpoch)return {cancelled:true};
    onState('speaking',content.truncated);
    const outcome=await Promise.race([ended,cancelledPromise]);
    return outcome===cancelled?{cancelled:true}:outcome;
  }catch(error){
    if(epoch!==speechEpoch||controller.signal.aborted)return {cancelled:true};
    throw error;
  }finally{
    if(cancelExpressive===cancel)cancelExpressive=null;
    if(audio){audio.pause();audio.onended=null;audio.onerror=null;audio.removeAttribute?.('src');audio.load?.();}
    if(url)URL.revokeObjectURL(url);
    if(epoch===speechEpoch)onState('idle',content.truncated);
  }
}

export async function speakLocal(text){
  stopSpeaking();
  const epoch=speechEpoch;
  const synthesis=globalThis.speechSynthesis;
  if(!synthesis||!globalThis.SpeechSynthesisUtterance)throw new Error('Local speech output is unavailable.');
  let voices=synthesis.getVoices().filter(voice=>voice.localService===true);
  if(!voices.length){
    await new Promise(resolve=>{
      const finish=()=>{clearTimeout(timer);synthesis.removeEventListener('voiceschanged',finish);resolve();};
      const timer=setTimeout(finish,1500);synthesis.addEventListener('voiceschanged',finish);
    });
    voices=synthesis.getVoices().filter(voice=>voice.localService===true);
  }
  if(epoch!==speechEpoch)return {cancelled:true};
  const voice=voices.find(voice=>/^en[-_]/i.test(voice.lang))||voices.find(voice=>voice.default);
  if(!voice)throw new Error('No installed local English voice is available. Add one in macOS Spoken Content settings.');
  const content=String(text||'').replace(/```[\s\S]*?```/g,' Code omitted. ').replace(/[#*_`]/g,'').trim().slice(0,6000);
  if(!content)return;
  return new Promise((resolve,reject)=>{
    const utterance=new SpeechSynthesisUtterance(content);utterance.voice=voice;utterance.lang=voice.lang;utterance.rate=1;
    const finish=()=>{if(endSpeech===finish)endSpeech=null;resolve({cancelled:true});};endSpeech=finish;
    utterance.onend=()=>{if(endSpeech===finish)endSpeech=null;resolve({spoken:true});};
    utterance.onerror=event=>{if(endSpeech===finish)endSpeech=null;if(['canceled','interrupted'].includes(event.error))resolve({cancelled:true});else reject(new Error('Local speech output could not complete.'));};
    synthesis.speak(utterance);
  });
}
