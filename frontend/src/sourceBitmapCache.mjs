// A board-lifetime cache of backing-surface decisions, not image pixels. Keep
// this instance in the mounted board, never a module singleton: source strings
// may contain private data and must leave with that board/session.
export function createSourceBitmapMatteCache({maxEntries=256,maxSourceCharacters=32*1024*1024}={}){
  const capacity=Number.isFinite(maxEntries)?Math.max(0,Math.floor(maxEntries)):256;
  const sourceBudget=Number.isFinite(maxSourceCharacters)?Math.max(0,Math.floor(maxSourceCharacters)):32*1024*1024;
  const entries=new Map();
  let sourceCharacters=0;

  function remove(source){
    if(entries.delete(source))sourceCharacters-=source.length;
  }

  function peek(source){return entries.get(source)}

  function read(source,width,height){
    const entry=entries.get(source);
    if(!entry)return undefined;
    if(entry.width!==width||entry.height!==height){remove(source);return undefined}
    // Off-screen remounts count as use, so frequently visited pictures survive
    // eviction without decoding or sampling another canvas.
    entries.delete(source);entries.set(source,entry);
    return entry;
  }

  function write(source,width,height,matte){
    remove(source);
    const entry=Object.freeze({width,height,matte:matte==='light'||matte==='dark'?matte:null});
    if(typeof source!=='string'||!source||!capacity||source.length>sourceBudget)return entry;
    entries.set(source,entry);sourceCharacters+=source.length;
    while(entries.size>capacity||sourceCharacters>sourceBudget)remove(entries.keys().next().value);
    return entry;
  }

  return Object.freeze({
    peek,read,write,
    getOrCompute(source,width,height,compute){
      const hit=read(source,width,height);
      return hit||write(source,width,height,compute());
    },
    clear(){entries.clear();sourceCharacters=0},
    get size(){return entries.size},
    get sourceCharacters(){return sourceCharacters},
  });
}
