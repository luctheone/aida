import {sourceImageMatte} from './sourceImageMatte.mjs';

const DEFAULTS={maxEntries:192,maxBytes:24*1024*1024,maxSourceCharacters:32*1024*1024,maxSourceLength:4*1024*1024,maxConcurrent:2,maxEdge:224,maxDecodedPixels:32*1024*1024};
const rasterData=/^data:image\/(?:png|jpe?g|webp|gif|avif);base64,/i;
const rasterPath=/\.(?:png|jpe?g|webp|gif|avif)$/i;

function integer(value,fallback,min=0){return Number.isFinite(value)?Math.max(min,Math.floor(value)):fallback}

// The overview derives pixels only from embedded raster data or the app's own
// local image assets. It never starts a new request to an external image host.
export function overviewImageSource(source,baseURL,{maxSourceLength=DEFAULTS.maxSourceLength}={}){
  if(typeof source!=='string'||!source||source.length>maxSourceLength||source.trim()!==source)return null;
  if(rasterData.test(source))return source;
  try{
    const base=new URL(baseURL),url=new URL(source,base);
    if(!['http:','https:'].includes(base.protocol)||!['127.0.0.1','localhost','[::1]'].includes(base.hostname))return null;
    if(url.origin!==base.origin||url.username||url.password||!rasterPath.test(url.pathname))return null;
    return url.href;
  }catch{return null}
}

// Construct one per mounted board. No original pixels, data URLs, canvases or
// thumbnails are retained in module state or written to browser/file storage.
// get/ensure return a ready canvas or null. onReady runs only for an asynchronous
// miss (with a canvas, or null on failure), never synchronously on a cache hit.
export function createBoardOverviewImageCache(options={}){
  const config=Object.fromEntries(Object.entries(DEFAULTS).map(([key,value])=>[key,integer(options[key],value)]));
  config.maxConcurrent=Math.max(1,config.maxConcurrent);config.maxEdge=Math.max(1,config.maxEdge);
  const baseURL=options.baseURL??globalThis.document?.baseURI;
  const createImage=options.createImage||(()=>new Image());
  const createCanvas=options.createCanvas||(()=>document.createElement('canvas'));
  const entries=new Map();
  let bytes=0,sourceCharacters=0,active=0,generation=0;

  function touch(source,entry){entries.delete(source);entries.set(source,entry)}

  function releaseImage(entry){
    const image=entry.image;entry.image=null;
    if(image){image.onload=null;image.onerror=null;image.removeAttribute?.('src')}
    if(entry.active){entry.active=false;active--}
  }

  function remove(source){
    const entry=entries.get(source);if(!entry)return;
    entries.delete(source);sourceCharacters-=source.length;
    releaseImage(entry);entry.callbacks.clear();
    if(entry.canvas){bytes-=entry.bytes;entry.canvas.width=0;entry.canvas.height=0;entry.canvas=null}
    // A canceled decoder can settle later. Its callback closes over only this
    // emptied record, rather than keeping a private source URL alive itself.
    entry.source=null;entry.url=null;entry.matte=null;
  }

  function bound(){
    while(entries.size>config.maxEntries||bytes>config.maxBytes||sourceCharacters>config.maxSourceCharacters)remove(entries.keys().next().value);
  }

  function current(entry){return entry.generation===generation&&entries.get(entry.source)===entry&&entry.state==='loading'}

  function sampleMatte(image){
    let sample=null;
    try{
      sample=createCanvas();sample.width=32;sample.height=32;
      const context=sample.getContext('2d',{willReadFrequently:true});
      if(context){context.drawImage(image,0,0,32,32);return sourceImageMatte(context.getImageData(0,0,32,32).data)}
    }catch{/* A missing pixel reader must not prevent use of the actual image. */}
    finally{if(sample){sample.width=0;sample.height=0}}
    return null;
  }

  function finish(entry,loaded){
    if(!current(entry))return;
    const source=entry.source;
    let canvas=null,matte=null;
    if(loaded){
      const image=entry.image,width=image.naturalWidth,height=image.naturalHeight;
      if(Number.isFinite(width)&&Number.isFinite(height)&&width>0&&height>0&&width*height<=config.maxDecodedPixels){
        try{
          const edge=Math.min(config.maxEdge,Math.max(1,Math.floor(Math.sqrt(config.maxBytes/4))));
          const scale=Math.min(1,edge/Math.max(width,height));
          const next=createCanvas();next.width=Math.max(1,Math.round(width*scale));next.height=Math.max(1,Math.round(height*scale));
          const context=next.getContext('2d');
          if(context){context.drawImage(image,0,0,next.width,next.height);canvas=next;matte=sampleMatte(image)}
          else{next.width=0;next.height=0}
        }catch{/* Unavailable/tainted source pixels remain a neutral placeholder. */}
      }
    }
    releaseImage(entry);
    entry.state=canvas?'ready':'failed';entry.canvas=canvas;entry.matte=matte;
    entry.bytes=canvas?canvas.width*canvas.height*4:0;bytes+=entry.bytes;
    touch(source,entry);bound();
    const callbacks=[...entry.callbacks];entry.callbacks.clear();
    const completedGeneration=generation;
    pump();
    for(const callback of callbacks){
      if(generation!==completedGeneration||entries.get(source)!==entry)break;
      callback(entry.canvas);
    }
  }

  function pump(){
    if(active>=config.maxConcurrent)return;
    for(const entry of entries.values()){
      if(active>=config.maxConcurrent)break;
      if(entry.state!=='queued')continue;
      entry.state='loading';entry.active=true;active++;
      try{
        const image=createImage();entry.image=image;image.decoding='async';
        image.onload=()=>finish(entry,true);image.onerror=()=>finish(entry,false);
        image.src=entry.url;
        // decode() makes the eventual canvas draw use an already decoded source.
        // onload remains the fallback for implementations without decode().
        if(typeof image.decode==='function')image.decode().then(()=>finish(entry,true),()=>finish(entry,false));
      }catch{finish(entry,false)}
    }
  }

  function get(source){
    const entry=entries.get(source);
    if(!entry||entry.state!=='ready')return null;
    touch(source,entry);return entry.canvas;
  }

  return Object.freeze({
    get,
    matte(source){return entries.get(source)?.matte||null},
    ensure(source,onReady){
      const existing=entries.get(source);
      if(existing){
        touch(source,existing);
        if((existing.state==='queued'||existing.state==='loading')&&typeof onReady==='function')existing.callbacks.add(onReady);
        return existing.canvas;
      }
      if(!config.maxEntries||config.maxBytes<4||!config.maxSourceCharacters||typeof source!=='string'||source.length>config.maxSourceCharacters)return null;
      const url=overviewImageSource(source,baseURL,{maxSourceLength:config.maxSourceLength});if(!url)return null;
      const entry={source,url,state:'queued',image:null,canvas:null,matte:null,bytes:0,active:false,callbacks:new Set(typeof onReady==='function'?[onReady]:[]),generation};
      entries.set(source,entry);sourceCharacters+=source.length;bound();pump();return entry.canvas;
    },
    clear(){
      generation++;
      for(const source of [...entries.keys()])remove(source);
      bytes=0;sourceCharacters=0;
    },
    get size(){return entries.size},
    get bytes(){return bytes},
    get sourceCharacters(){return sourceCharacters},
    get pending(){return [...entries.values()].filter(entry=>entry.state==='queued'||entry.state==='loading').length},
    get active(){return active},
  });
}

