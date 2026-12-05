import {sceneContent,sceneTextRuns,makeSceneItem,sceneId,boundsOf,sceneImageGeometry,sceneTransform,sceneCornerRadius,DEFAULT_TEXT_STYLE} from './boardSceneModel.mjs';

// Portable wire contract, also embedded verbatim in the offline Figma plugin.
// Geometry is ABSOLUTE world x/y with rotation about each item's centre. Parents
// supply hierarchy/stacking/opacity, not another geometry transform. Ranges count
// Unicode code points, NOT Figma/DOM UTF-16 offsets. No canonical memory IDs cross
// this boundary. All public functions are pure: no fetch, storage or downloads.
export function createInterchangeCodec(){
  const FORMAT='aida-board-scene',VERSION=1,MAX_BYTES=8*1024*1024,MAX_ITEMS=5000,MAX_OPERATIONS=1000,MAX_IMAGE_BYTES=2*1024*1024;
  const reserved=new Set(['__proto__','prototype','constructor',...Object.getOwnPropertyNames(Object.prototype)]);
  const kinds=['text','image','rect','ellipse','path','group','frame'];
  const tiers=['public','private','sensitive','restricted'];
  const fields=['id','kind','name','parent_id','x','y','width','height','rotation','opacity','visible','locked','order','sensitivity','style','runs','text','asset_id','path'];
  const numbers={fontSize:[1,1000],fontWeight:[100,900],lineHeight:[.5,5],letterSpacing:[-100,100],strokeWidth:[0,1000],cornerRadius:[0,10000],cropX:[0,1],cropY:[0,1],cropWidth:[0,1],cropHeight:[0,1]};
  const enums={fontStyle:['normal','italic'],textDecoration:['none','underline','line-through'],textAlign:['left','center','right','justify'],verticalAlign:['top','center','bottom'],fit:['contain','cover','stretch']};
  const textKeys=['fontFamily','fontSize','fontWeight','fontStyle','textDecoration','textAlign','verticalAlign','lineHeight','letterSpacing','fill'];
  const styleKeys=[...Object.keys(numbers),...Object.keys(enums),'fontFamily','fill','stroke','clipContent'];
  const fail=message=>{throw new Error(message);};
  const has=(value,key)=>Object.prototype.hasOwnProperty.call(value,key);
  function object(value,allowed,required=allowed){
    if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))fail('Expected a plain JSON object.');
    for(const key of Reflect.ownKeys(value))if(typeof key!=='string'||reserved.has(key)||!allowed.includes(key)||!has(Object.getOwnPropertyDescriptor(value,key),'value'))fail('Unknown or unsafe JSON field.');
    for(const key of required)if(!has(value,key))fail('Missing required JSON field.');
  }
  function id(value){if(typeof value!=='string'||! /^[A-Za-z0-9_-]{1,128}$/.test(value)||reserved.has(value))fail('Invalid identifier.');return value;}
  function number(value,min,max){if(typeof value!=='number'||!Number.isFinite(value)||value<min||value>max)fail('Invalid finite numeric value.');return value;}
  function text(value,max){if(typeof value!=='string'||value.length>max*2||Array.from(value).length>max||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff\ufffe\uffff]/u.test(value))fail('Invalid or oversized Unicode text.');return value;}
  function name(value){text(value,120);if(/[\p{C}\p{Zl}\p{Zp}]/u.test(value))fail('Layer name must be printable on one line.');return value;}
  function byteLength(value){let size=0;for(const char of value){const n=char.codePointAt(0);size+=n<128?1:n<2048?2:n<65536?3:4;}return size;}
  function style(value,run=false){
    object(value,run?textKeys:styleKeys,[]);
    for(const [key,entry] of Object.entries(value)){
      if(has(numbers,key))number(entry,...numbers[key]);
      else if(has(enums,key)){if(!enums[key].includes(entry))fail('Invalid style enumeration.');}
      else if(key==='clipContent'){if(typeof entry!=='boolean')fail('clipContent must be boolean.');}
      else if(key==='fontFamily'){
        text(entry,120);
        // No CSS lists, quotes, escapes, functions, URLs, or control characters.
        if(!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(entry)||/url/i.test(entry))fail('Unsafe font family.');
      }else if(typeof entry!=='string'||!(entry==='none'||/^#(?:[a-f0-9]{3}|[a-f0-9]{4}|[a-f0-9]{6}|[a-f0-9]{8})$/i.test(entry)))fail('Colours must be hex or none.');
    }
    return {...value};
  }
  function path(value){
    text(value,100000);if(!value.trim())return value;
    const arity={M:2,L:2,H:1,V:1,C:6,S:4,Q:4,T:2,A:7,Z:0};
    const numeric=/[-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?/y;
    let pos=0,command=null,count=0,previousFlag=false;
    while(pos<value.length){
      const start=pos;while(/[ \t\r\n]/.test(value[pos]||'!'))pos++;
      const spaced=pos!==start,comma=value[pos]===',';
      if(comma){if(!count)fail('Invalid path comma.');pos++;while(/[ \t\r\n]/.test(value[pos]||'!'))pos++;}
      if(pos===value.length){if(comma)fail('Trailing path comma.');break;}
      const char=value[pos],upper=char.toUpperCase();
      if(has(arity,upper)){
        if(comma||(command&&arity[command]&&(!count||count%arity[command])))fail('Invalid path arguments.');
        if(command===null&&upper!=='M')fail('Path must start with moveto.');
        command=upper;count=0;previousFlag=false;pos++;continue;
      }
      if(!command||!arity[command])fail('Expected numeric SVG path, not markup.');
      const parameter=count%arity[command],flag=command==='A'&&(parameter===3||parameter===4);
      if(count&&!spaced&&!comma&&!previousFlag&&!'+-.'.includes(char))fail('Invalid path separator.');
      let n;
      if(flag){if(!'01'.includes(char))fail('Invalid arc flag.');n=Number(char);pos++;}
      else{numeric.lastIndex=pos;const match=numeric.exec(value);if(!match)fail('Invalid SVG path number.');n=number(Number(match[0]),-10000000,10000000);pos=numeric.lastIndex;}
      if(command==='A'&&parameter<2&&n<0)fail('Invalid arc radius.');
      count++;previousFlag=flag;
    }
    if(!command||(arity[command]&&(!count||count%arity[command])))fail('Invalid path arguments.');
    return value;
  }
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function encodeBase64(bytes){
    let out='';for(let i=0;i<bytes.length;i+=3){const a=bytes[i],b=bytes[i+1]||0,c=bytes[i+2]||0;out+=alphabet[a>>2]+alphabet[((a&3)<<4)|(b>>4)]+(i+1<bytes.length?alphabet[((b&15)<<2)|(c>>6)]:'=')+(i+2<bytes.length?alphabet[c&63]:'=');}return out;
  }
  function bitmap(data){
    if(typeof data!=='string'||data.length>2800000)fail('Image exceeds the 2 MiB limit.');
    const match=/^data:image\/(png|jpeg|webp);base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/.exec(data);
    if(!match||!match[2])fail('Only embedded base64 PNG, JPEG or WebP images are allowed.');
    const base=match[2],padding=base.endsWith('==')?2:base.endsWith('=')?1:0,length=base.length/4*3-padding;
    if(length>MAX_IMAGE_BYTES)fail('Image exceeds the 2 MiB limit.');
    const bytes=new Uint8Array(length);let cursor=0;
    for(let i=0;i<base.length;i+=4){const a=alphabet.indexOf(base[i]),b=alphabet.indexOf(base[i+1]),c=alphabet.indexOf(base[i+2]),d=alphabet.indexOf(base[i+3]);bytes[cursor++]=(a<<2)|(b>>4);if(cursor<length)bytes[cursor++]=((b&15)<<4)|(Math.max(0,c)>>2);if(cursor<length)bytes[cursor++]=((c&3)<<6)|Math.max(0,d);}
    if((padding===2&&(alphabet.indexOf(base[base.length-3])&15))||(padding===1&&(alphabet.indexOf(base[base.length-2])&3)))fail('Noncanonical base64 padding.');
    const starts=values=>values.every((v,i)=>bytes[i]===v);
    const valid=match[1]==='png'?starts([137,80,78,71,13,10,26,10]):match[1]==='jpeg'?starts([255,216,255]):starts([82,73,70,70])&&bytes[8]===87&&bytes[9]===69&&bytes[10]===66&&bytes[11]===80;
    if(!valid)fail('Image signature does not match its MIME type.');
    return {mime:`image/${match[1]}`,bytes};
  }
  function hierarchy(items){
    const byId=new Map(items.map(item=>[item.id,item])),children=new Map(),ordered=[],effective=new Map();
    for(const item of items){
      if(item.parent_id!==null&&(!byId.has(item.parent_id)||!['frame','group'].includes(byId.get(item.parent_id).kind)))fail('Parent must be an included frame or group.');
      const list=children.get(item.parent_id)||[];list.push(item);children.set(item.parent_id,list);
    }
    // Stable wire array order breaks equal order ties; export makes order unique.
    for(const list of children.values())list.sort((a,b)=>a.order-b.order);
    const stack=[...(children.get(null)||[])].reverse().map(item=>({item,depth:0,parent:{visible:true,locked:false,sensitivity:'public'}}));
    while(stack.length){const {item,depth,parent}=stack.pop();if(depth>256)fail('Scene nesting exceeds 256 levels.');
      const flags={visible:parent.visible&&item.visible,locked:parent.locked||item.locked,sensitivity:tiers[Math.max(tiers.indexOf(parent.sensitivity),tiers.indexOf(item.sensitivity))]};
      effective.set(item.id,flags);ordered.push(item);
      for(const child of [...(children.get(item.id)||[])].reverse())stack.push({item:child,depth:depth+1,parent:flags});
    }
    if(ordered.length!==items.length)fail('Parent graph contains a cycle.');
    return {byId,children,ordered,effective};
  }
  function document(input){
    let value=input;
    if(typeof input==='string'){if(input.length>MAX_BYTES||byteLength(input)>MAX_BYTES)fail('Interchange exceeds 8 MiB.');try{value=JSON.parse(input);}catch{fail('Invalid interchange JSON; SVG and .fig files are not importable.');}}
    object(value,['format','version','coordinateSpace','textOffsets','items','assets','losses']);
    if(value.format!==FORMAT||value.version!==VERSION||value.coordinateSpace!=='absolute-center-rotation'||value.textOffsets!=='unicode-code-points')fail('Unsupported interchange version or coordinate contract.');
    if(!Array.isArray(value.items)||value.items.length>MAX_ITEMS||!Array.isArray(value.assets)||value.assets.length>MAX_ITEMS||!Array.isArray(value.losses)||value.losses.length>10000)fail('Invalid scene collection or scene limit exceeded.');
    const ids=new Set(),assetIds=new Set();let contentBytes=0;
    function budget(content){if(typeof content==='string'){contentBytes+=byteLength(content);if(contentBytes>MAX_BYTES)fail('Interchange exceeds 8 MiB.');}}
    const assets=value.assets.map(asset=>{object(asset,['id','data']);id(asset.id);if(assetIds.has(asset.id))fail('Duplicate asset ID.');assetIds.add(asset.id);budget(asset.data);bitmap(asset.data);return {id:asset.id,data:asset.data};});
    const items=value.items.map(item=>{
      object(item,fields,fields.filter(key=>key!=='name'));id(item.id);if(ids.has(item.id))fail('Duplicate item ID.');ids.add(item.id);
      const label=name(has(item,'name')?item.name:'');budget(label);
      if(!kinds.includes(item.kind)||!tiers.includes(item.sensitivity))fail('Invalid kind or sensitivity.');
      if(item.parent_id!==null)id(item.parent_id);
      for(const key of ['x','y'])number(item[key],-10000000,10000000);
      for(const key of ['width','height'])number(item[key],.01,1000000);
      number(item.rotation,-360000,360000);number(item.order,-1000000,1000000);number(item.opacity,0,1);
      if(typeof item.visible!=='boolean'||typeof item.locked!=='boolean')fail('Visibility and lock must be boolean.');
      budget(item.text);budget(item.path);
      const cleanStyle=style(item.style);text(item.text,200000);path(item.path);
      if(has(cleanStyle,'clipContent')&&item.kind!=='frame')fail('Only frames can specify clipContent.');
      const crop={cropX:0,cropY:0,cropWidth:1,cropHeight:1};
      for(const key of Object.keys(crop))if(has(cleanStyle,key)){if(item.kind!=='image')fail('Only images can specify a crop window.');crop[key]=cleanStyle[key];}
      if(crop.cropWidth<=0||crop.cropHeight<=0||crop.cropX+crop.cropWidth>1||crop.cropY+crop.cropHeight>1)fail('Positive crop window must fit inside the normalized source image.');
      if(!Array.isArray(item.runs)||item.runs.length>10000)fail('Invalid text runs.');
      let end=0;const length=Array.from(item.text).length;
      budget(JSON.stringify(cleanStyle));
      const runs=item.runs.map(run=>{object(run,['start','end','style']);if(!Number.isSafeInteger(run.start)||!Number.isSafeInteger(run.end)||run.start<end||run.end<=run.start||run.end>length)fail('Runs must be ordered, nonoverlapping code-point ranges.');end=run.end;const result={start:run.start,end:run.end,style:style(run.style,true)};budget(JSON.stringify(result));return result;});
      if(item.kind!=='text'&&(item.text||runs.length))fail('Only text objects contain text/runs.');
      if(item.kind!=='path'&&item.path)fail('Only paths contain SVG path data.');
      if(item.asset_id!==null){id(item.asset_id);if(item.kind!=='image'||!assetIds.has(item.asset_id))fail('Missing or invalid image asset.');}
      else if(item.kind==='image')fail('Image must contain an embedded asset.');
      return {...item,name:label,style:cleanStyle,runs};
    });
    const used=new Set(items.map(item=>item.asset_id).filter(Boolean));
    if(used.size!==assets.length)fail('Unreferenced image assets are not allowed.');
    hierarchy(items);
    const losses=value.losses.map(loss=>{object(loss,['code','item_id','message']);id(loss.code);if(loss.item_id!==null){id(loss.item_id);if(!ids.has(loss.item_id))fail('Loss refers to an unknown item.');}text(loss.message,500);return {...loss};});
    const result={format:FORMAT,version:VERSION,coordinateSpace:'absolute-center-rotation',textOffsets:'unicode-code-points',items,assets,losses};
    if(byteLength(JSON.stringify(result))>MAX_BYTES)fail('Interchange exceeds 8 MiB.');return result;
  }
  function envelope(items=[],assets=[],losses=[]){return {format:FORMAT,version:VERSION,coordinateSpace:'absolute-center-rotation',textOffsets:'unicode-code-points',items,assets,losses};}
  function importBudget(doc,{existingItemCount=0,pendingItemOperations=0}={}){
    number(existingItemCount,0,MAX_ITEMS);number(pendingItemOperations,0,MAX_OPERATIONS);
    if(!Number.isInteger(existingItemCount)||!Number.isInteger(pendingItemOperations))fail('Invalid command budget.');
    if(doc.items.length+pendingItemOperations>MAX_OPERATIONS||doc.assets.length>MAX_OPERATIONS)fail('Import exceeds the 1000-item transactional command budget; nothing was imported.');
    if(existingItemCount+doc.items.length>MAX_ITEMS)fail('Import exceeds the 5000-item scene limit.');
    // Leave room for fresh 128-char IDs, command fields and JSON transport overhead.
    if(byteLength(JSON.stringify(doc))+doc.items.length*400+doc.assets.length*128+65536>MAX_BYTES)fail('Import exceeds the safe 8 MiB command budget; nothing was imported.');
  }
  return {FORMAT,VERSION,MAX_BYTES,MAX_ITEMS,MAX_OPERATIONS,MAX_IMAGE_BYTES,fields,tiers,id,number,text,name,style,path,bitmap,encodeBase64,byteLength,hierarchy,document,envelope,importBudget};
}

export const interchangeCodec=createInterchangeCodec();
export const validateSceneInterchange=input=>interchangeCodec.document(input);
const loss=(code,message,item_id=null)=>({code,item_id,message});

// Caller must pass a canonical node Map and already-resolved immutable asset Map.
// Remote/local URLs are NOT followed. confirmSensitive must come from a deliberate
// export confirmation (including hidden layers), never from a saved preference.
export function exportSceneJSON(items,{nodes=new Map(),assets=new Map(),confirmSensitive=false,sensitivity='private'}={}){
  const c=interchangeCodec;
  if(!Array.isArray(items)||items.length>c.MAX_ITEMS||!c.tiers.includes(sensitivity))throw Error('Invalid scene export.');
  const live=items.filter(item=>!item.deleted),seen=new Set();
  for(const item of live){c.id(item.id);if(seen.has(item.id))throw Error('Duplicate scene ID.');seen.add(item.id);}
  const inherited=c.hierarchy(live).effective;
  const map=new Map(live.map((item,index)=>[item.id,`item_${index+1}`])),pixels=new Map(),outputAssets=[],losses=[];
  const output=live.map(item=>{
    const content=sceneContent(item,nodes,assets),wireId=map.get(item.id);
    if(content.missing)throw Error('Canonical content is missing; export refused.');
    const tier=c.tiers[Math.max(c.tiers.indexOf(sensitivity),... [item.sensitivity||'private',inherited.get(item.id).sensitivity||'private',content.node?.sensitivity||'public',assets.get(item.asset_id)?.sensitivity||'public'].map(value=>{if(!c.tiers.includes(value))throw Error('Unknown content sensitivity.');return c.tiers.indexOf(value);} ))];
    if(c.tiers.indexOf(tier)>=2&&confirmSensitive!==true)throw Error('Explicit confirmation is required to export sensitive or restricted content, including layer names and hidden layers.');
    let asset_id=null;
    if(item.kind==='image'){
      c.bitmap(content.image);
      if(!pixels.has(content.image)){const id=`asset_${pixels.size+1}`;pixels.set(content.image,id);outputAssets.push({id,data:content.image});}
      asset_id=pixels.get(content.image);
    }
    const runs=item.kind==='text'?sceneTextRuns(item,content.node):[];
    if(item.kind==='text'&&item.runs?.length&&!runs.length)losses.push(loss('stale-text-runs','Stale canonical text formatting was omitted; current canonical text was exported.',wireId));
    if(item.kind!=='text'&&item.text)losses.push(loss('non-text-content','Non-text text fields were omitted; explicit visual layer names are exported separately.',wireId));
    const result={};
    for(const field of c.fields)if(Object.hasOwn(item,field))result[field]=item[field];
    return {...result,id:wireId,parent_id:item.parent_id===null?null:map.get(item.parent_id),sensitivity:tier,text:item.kind==='text'?content.text:'',runs,asset_id,path:item.kind==='path'?item.path:''};
  });
  // Canonical hierarchy tie-breaks use IDs; preserve that order before scrubbing IDs.
  const originalOrder=new Map(live.map(item=>[map.get(item.id),item.id]));
  const siblings=new Map();for(const item of output){const list=siblings.get(item.parent_id)||[];list.push(item);siblings.set(item.parent_id,list);}
  for(const list of siblings.values())list.sort((a,b)=>a.order-b.order||originalOrder.get(a.id).localeCompare(originalOrder.get(b.id))).forEach((item,index)=>{item.order=index;});
  losses.push(loss('visual-only','Visual layer names, text and pixels only: canonical titles/links, source evidence, audit history, credentials and private opaque metadata are not exported. This is not a vault backup.'));
  const document=c.document(c.envelope(output,outputAssets,losses));
  return {document,json:JSON.stringify(document),losses:document.losses};
}

// No canonical nodes are created. Pass all occupied item/node/asset IDs in
// existingIds (and existingAssetIds if separate). The caller persists ONE command.
export function importSceneJSON(input,{existingIds=[],existingAssetIds=[],existingItemCount=0,pendingItemOperations=0,id=sceneId}={}){
  const c=interchangeCodec,document=c.document(input);c.importBudget(document,{existingItemCount,pendingItemOperations});
  const used=new Set([...existingIds,...existingAssetIds,...document.items.map(item=>item.id),...document.assets.map(asset=>asset.id)]);
  function fresh(){const key=c.id(id());if(used.has(key))throw Error('Fresh import identifier collided; nothing was imported.');used.add(key);return key;}
  const idMap=new Map(document.items.map(item=>[item.id,fresh()])),assetIdMap=new Map(document.assets.map(asset=>[asset.id,fresh()])),orderMap=new Map();
  // New random IDs must not reorder equal-order siblings in sceneHierarchy.
  for(const siblings of c.hierarchy(document.items).children.values())siblings.forEach((item,index)=>orderMap.set(item.id,index));
  const items=document.items.map(item=>makeSceneItem(item.kind,{...item,id:idMap.get(item.id),parent_id:item.parent_id===null?null:idMap.get(item.parent_id),asset_id:item.asset_id===null?null:assetIdMap.get(item.asset_id),order:orderMap.get(item.id),node_id:null,content_revision:null,revision:0,deleted:false},()=>idMap.get(item.id)));
  const assets=document.assets.map(asset=>({id:assetIdMap.get(asset.id),data:asset.data}));
  const losses=[...document.losses.map(entry=>({...entry,item_id:entry.item_id===null?null:idMap.get(entry.item_id)})),loss('visual-only-import','Imported as new visual objects only; no confirmed facts, canonical memories or existing records were created or overwritten.')];
  return {items,assets,nodes:[],losses,idMap,assetIdMap,operationCount:items.length};
}

const xml=value=>String(value).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]));
const textAttributes=style=>Object.entries({fill:style.fill,'font-family':style.fontFamily,'font-size':style.fontSize,'font-weight':style.fontWeight,'font-style':style.fontStyle,'text-decoration':style.textDecoration,'letter-spacing':style.letterSpacing}).filter(([,value])=>value!==undefined).map(([key,value])=>`${key}="${xml(value)}"`).join(' ');

export function exportSceneSVG(items,options={}){
  const {document}=exportSceneJSON(items,options),c=interchangeCodec,{children,effective}=c.hierarchy(document.items),assets=new Map(document.assets.map(asset=>[asset.id,asset.data]));
  const losses=[...document.losses,loss('svg-static','SVG is a static visual export; locks, editable grouping semantics and sensitivity controls are not enforced by an SVG viewer.')];
  const visible=document.items.filter(item=>item.kind!=='group'&&effective.get(item.id).visible),box=boundsOf(visible)||{x:0,y:0,width:1,height:1};
  const pad=Math.max(1,...visible.map(item=>(item.style.strokeWidth||0)/2));
  function shape(item){
    const s=item.style,w=item.width,h=item.height,transform=sceneTransform(item),radius=sceneCornerRadius(item);
    const paint=`fill="${xml(s.fill||'none')}" stroke="${xml(s.stroke||'none')}" stroke-width="${s.strokeWidth??0}"`;
    let markup='';
    if(item.kind==='rect'||item.kind==='frame')markup=`<rect width="${w}" height="${h}" rx="${radius}" ${paint}/>`;
    if(item.kind==='ellipse')markup=`<ellipse cx="${w/2}" cy="${h/2}" rx="${w/2}" ry="${h/2}" ${paint}/>`;
    if(item.kind==='path')markup=`<path d="${xml(item.path)}" ${paint}/>`;
    if(item.kind==='image'){
      const geometry=sceneImageGeometry(item),clip=`${item.id}_image_clip`;
      markup=`<defs><clipPath id="${clip}" clipPathUnits="userSpaceOnUse"><rect width="${w}" height="${h}" rx="${radius}"/></clipPath></defs><g clip-path="url(#${clip})"><svg width="${w}" height="${h}"${geometry.viewBox?` viewBox="${geometry.viewBox}"`:''} preserveAspectRatio="none" overflow="hidden"><image width="${geometry.width}" height="${geometry.height}" href="${xml(assets.get(item.asset_id))}" preserveAspectRatio="${geometry.preserveAspectRatio}"/></svg></g><rect width="${w}" height="${h}" rx="${radius}" fill="none" stroke="${xml(s.stroke||'none')}" stroke-width="${s.strokeWidth??0}"/>`;
    }
    if(item.kind==='text'){
      const base={...DEFAULT_TEXT_STYLE,...s},chars=Array.from(item.text),lines=item.text.split(/\r\n|\r|\n/),step=base.fontSize*base.lineHeight,total=step*lines.length;
      const y=(base.verticalAlign==='bottom'?h-total:base.verticalAlign==='center'?(h-total)/2:0)+base.fontSize;
      const x=base.textAlign==='center'?w/2:base.textAlign==='right'?w:0,anchor=base.textAlign==='center'?'middle':base.textAlign==='right'?'end':'start';
      let start=0;
      markup=`<text xml:space="preserve" text-anchor="${anchor}" stroke="${xml(s.stroke||'none')}" stroke-width="${s.strokeWidth??0}" ${textAttributes(base)}>`+lines.map((line,index)=>{
        const end=start+Array.from(line).length,cuts=[start,...item.runs.flatMap(run=>[run.start,run.end]).filter(n=>n>start&&n<end),end].sort((a,b)=>a-b);
        let spans='';for(let i=0;i<cuts.length-1;i++){if(cuts[i]===cuts[i+1])continue;const run=item.runs.find(run=>run.start<=cuts[i]&&run.end>=cuts[i+1]);spans+=`<tspan ${textAttributes(run?.style||{})}>${xml(chars.slice(cuts[i],cuts[i+1]).join(''))}</tspan>`;}
        start=end+(chars[end]==='\r'&&chars[end+1]==='\n'?2:1);return `<tspan x="${x}" y="${y+index*step}">${spans}</tspan>`;
      }).join('')+'</text>';
      losses.push(loss('svg-text-layout','Text remains editable Unicode with font runs; fonts are not embedded. Soft wrapping, justification, run-specific line height/alignment and exact font metrics may differ.',item.id));
    }
    return markup?`<g transform="${transform}">${markup}</g>`:'';
  }
  function render(parent){return (children.get(parent)||[]).map(item=>{
    let descendants=render(item.id);
    if(item.kind==='frame'&&item.style.clipContent){
      const clip=`${item.id}_frame_clip`;
      descendants=`<defs><clipPath id="${clip}" clipPathUnits="userSpaceOnUse"><rect width="${item.width}" height="${item.height}" rx="${sceneCornerRadius(item)}" transform="${sceneTransform(item)}"/></clipPath></defs><g clip-path="url(#${clip})">${descendants}</g>`;
    }
    return `<g opacity="${item.opacity}"${item.visible?'':' display="none"'}>${item.name?`<title>${xml(item.name)}</title>`:''}${shape(item)}${descendants}</g>`;
  }).join('');}
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box.x-pad} ${box.y-pad} ${Math.max(1,box.width+2*pad)} ${Math.max(1,box.height+2*pad)}">${render(null)}</svg>`;
  if(c.byteLength(svg)>c.MAX_BYTES)throw Error('SVG exceeds 8 MiB.');return {svg,losses};
}
