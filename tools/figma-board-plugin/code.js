// BEGIN SHARED CODEC (verbatim portable factory; parity tested)
function createInterchangeCodec(){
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
// END SHARED CODEC

// Manual current-page/selection interchange, not .fig decoding or cloud sync.
// API references: https://developers.figma.com/docs/plugins/api/TextNode/
// https://developers.figma.com/docs/plugins/api/VectorNode/
// https://developers.figma.com/docs/plugins/api/Image/
// Only explicit layer names, never opaque source IDs, plugin data, links or metadata.
const codec=createInterchangeCodec();
const BASE_TEXT={fontFamily:'Instrument Sans',fontSize:24,fontWeight:400,fontStyle:'normal',textDecoration:'none',textAlign:'left',verticalAlign:'top',lineHeight:1.35,letterSpacing:0,fill:'#efebe3'};
const report=(losses,code,message,item_id=null)=>{
  if(!losses.some(entry=>entry.code===code&&entry.item_id===item_id&&entry.message===message))losses.push({code,item_id,message});
  if(losses.length>10000)throw Error('Too many unsupported properties; export refused.');
};
function multiply(a,b){return [[a[0][0]*b[0][0]+a[0][1]*b[1][0],a[0][0]*b[0][1]+a[0][1]*b[1][1],a[0][0]*b[0][2]+a[0][1]*b[1][2]+a[0][2]],[a[1][0]*b[0][0]+a[1][1]*b[1][0],a[1][0]*b[0][1]+a[1][1]*b[1][1],a[1][0]*b[0][2]+a[1][1]*b[1][2]+a[1][2]]];}
function inverse(m){const d=m[0][0]*m[1][1]-m[0][1]*m[1][0];if(Math.abs(d)<1e-9)throw Error('Noninvertible transform.');const a=m[1][1]/d,b=-m[0][1]/d,c=-m[1][0]/d,e=m[0][0]/d;return [[a,b,-a*m[0][2]-b*m[1][2]],[c,e,-c*m[0][2]-e*m[1][2]]];}
function itemTransform(item){const a=item.rotation*Math.PI/180,c=Math.cos(a),s=Math.sin(a),w=item.width/2,h=item.height/2;return [[c,-s,item.x+w-c*w+s*h],[s,c,item.y+h-s*w-c*h]];}
function sourceGeometry(node){
  const m=node.absoluteTransform;
  if(!Array.isArray(m)||m.length!==2||m.some(row=>!Array.isArray(row)||row.length!==3||row.some(n=>!Number.isFinite(n))))throw Error('Missing source transform.');
  const [a,c,tx]=m[0],[b,d,ty]=m[1];
  if(Math.abs(a*a+b*b-1)>1e-5||Math.abs(c*c+d*d-1)>1e-5||Math.abs(a*c+b*d)>1e-5||a*d-b*c<0)throw Error('Scaled, reflected or skewed source transform is outside the scene contract.');
  codec.number(node.width,0,1000000);codec.number(node.height,0,1000000);
  const width=Math.max(.01,node.width),height=Math.max(.01,node.height);
  // Use the true local origin even for a zero-height Figma line.
  return {x:tx+a*width/2+c*height/2-width/2,y:ty+b*width/2+d*height/2-height/2,width,height,rotation:Math.atan2(b,a)*180/Math.PI};
}
function utf16ToPoint(text,offset){
  if(!Number.isInteger(offset)||offset<0||offset>text.length||(offset>0&&offset<text.length&&/[\ud800-\udbff]/.test(text[offset-1])&&/[\udc00-\udfff]/.test(text[offset])))throw Error('A font range splits a Unicode character.');
  return Array.from(text.slice(0,offset)).length;
}
function pointToUtf16(text,offset){return Array.from(text).slice(0,offset).join('').length;}
function colour(paint){const byte=n=>Math.round(codec.number(n,0,1)*255).toString(16).padStart(2,'0');return '#'+byte(paint.color.r)+byte(paint.color.g)+byte(paint.color.b)+byte(paint.opacity===undefined?1:paint.opacity);}
function firstPaint(paints,losses,id,label,{image=false}={}){
  if(!Array.isArray(paints)){if(paints!==undefined)report(losses,'mixed-paints',`Mixed ${label} require per-range handling.`,id);return null;}
  const visible=paints.filter(p=>p.visible!==false);
  if(visible.length>1)report(losses,'multiple-paints',`Only the first supported ${label} is retained; layered paints are not represented.`,id);
  for(const p of visible)if(p.blendMode&&p.blendMode!=='NORMAL')report(losses,'paint-blend','Paint blend modes are omitted.',id);
  if(visible.some(p=>p.type!=='SOLID'&&!(image&&p.type==='IMAGE')))report(losses,'unsupported-paint','Gradient, pattern, video or unsupported paints are omitted, not rasterized.',id);
  return visible.find(p=>p.type==='SOLID'||(image&&p.type==='IMAGE'))||null;
}
function sourceWarnings(node,losses,id){
  if(node.isMask)report(losses,'mask','Mask geometry is exported as an ordinary shape; masking behavior is not retained.',id);
  if(node.effects?.length)report(losses,'effects','Effects are not represented or baked into pixels.',id);
  if(node.blendMode&&node.blendMode!=='NORMAL'&&node.blendMode!=='PASS_THROUGH')report(losses,'node-blend','Layer blend mode is not represented.',id);
  if(node.blendMode==='PASS_THROUGH')report(losses,'pass-through','Pass-through blending is approximated as ordinary group compositing.',id);
  if(node.constraints)report(losses,'constraints','Current geometry is retained; responsive constraints are not.',id);
  if(node.layoutMode&&node.layoutMode!=='NONE')report(losses,'auto-layout','Current layout positions are retained; auto-layout rules are not.',id);
  if(['COMPONENT','COMPONENT_SET','INSTANCE'].includes(node.type))report(losses,'component','Component/instance children are exported as a plain frame, without component identity, variants or overrides.',id);
  if(node.boundVariables&&Object.keys(node.boundVariables).length)report(losses,'variables','Only resolved appearance is exported; variable bindings are omitted.',id);
  if(node.reactions?.length)report(losses,'prototype-links','Prototype interactions are omitted.',id);
  if(node.exportSettings?.length)report(losses,'export-settings','Figma export settings are not included.',id);
  if(node.cornerSmoothing)report(losses,'corner-smoothing','Corner smoothing is omitted.',id);
  if(node.strokeAlign&&node.strokeAlign!=='CENTER'&&node.strokes?.length)report(losses,'stroke-alignment','Strokes use centered alignment in the interchange.',id);
  if(node.dashPattern?.length||node.strokeCap&&node.strokeCap!=='NONE'||node.strokeJoin&&node.strokeJoin!=='MITER')report(losses,'stroke-detail','Dash patterns, stroke caps and non-miter joins are outside the scene style schema.',id);
  if(node.strokeWeight!==undefined&&typeof node.strokeWeight!=='number')report(losses,'mixed-strokes','Mixed per-edge stroke widths are omitted.',id);
  if(node.arcData&&(node.arcData.innerRadius||Math.abs(node.arcData.endingAngle-node.arcData.startingAngle-2*Math.PI)>1e-5))report(losses,'ellipse-arc','Ellipse arc/pie geometry is exported as a full ellipse.',id);
  if(node.hyperlink)report(losses,'hyperlinks','Hyperlink targets are not exported.',id);
  if(node.paragraphIndent||node.paragraphSpacing||node.listSpacing||node.hangingList||node.hangingPunctuation)report(losses,'paragraph-layout','Paragraph/list spacing, indents and hanging typography are not represented.',id);
}
function sourceName(node,losses,id){
  const value=typeof node.name==='string'?node.name:'';
  try{return codec.name(value);}catch{
    report(losses,'layer-name','Layer name was restricted to 120 printable single-line code points.',id);
    return Array.from(value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu,' ')).slice(0,120).join('');
  }
}
function sourceImageStyle(paint,losses,id){
  const style={fit:{FIT:'contain',FILL:'cover',CROP:'stretch',TILE:'stretch'}[paint.scaleMode]||'stretch'};
  if(paint.scaleMode==='CROP'){
    const m=paint.imageTransform;
    try{
      if(!Array.isArray(m)||m.length!==2||m.some(row=>!Array.isArray(row)||row.length!==3||row.some(value=>!Number.isFinite(value)))||m[0][1]!==0||m[1][0]!==0)throw Error();
      const [width,,x]=m[0],[,height,y]=m[1];
      for(const value of [x,y,width,height])codec.number(value,0,1);
      if(width<=0||height<=0||x+width>1||y+height>1)throw Error();
      Object.assign(style,{cropX:x,cropY:y,cropWidth:width,cropHeight:height});
    }catch{report(losses,'image-crop-transform','Missing, rotated, skewed, reflected or out-of-source crop transform cannot be represented; full raw pixels are stretched to the object bounds instead.',id);}
  }else if(!['FIT','FILL'].includes(paint.scaleMode))report(losses,'image-scale-mode','Tiled or unsupported image scale mode becomes stretched full raw pixels.',id);
  if(paint.rotation)report(losses,'image-rotation','Image-paint rotation is omitted; object rotation is retained.',id);
  if(paint.filters&&Object.values(paint.filters).some(Boolean))report(losses,'image-filters','Image filters are omitted; embedded image bytes remain unchanged.',id);
  return style;
}
function sourceTextStyle(segment,node,losses,id){
  const font=segment.fontName||{family:'Inter',style:'Regular'},size=segment.fontSize;
  let weight=typeof node.getRangeFontWeight==='function'&&segment.end>segment.start?node.getRangeFontWeight(segment.start,segment.end):node.fontWeight;
  if(typeof weight!=='number'){weight=/bold/i.test(font.style)?700:400;report(losses,'font-weight','Font weight was approximated because a numeric source weight was unavailable.',id);}
  const style={...BASE_TEXT,fontFamily:font.family,fontSize:size,fontWeight:weight,fontStyle:/italic|oblique/i.test(font.style)?'italic':'normal'};
  try{codec.style({fontFamily:style.fontFamily});}catch{style.fontFamily='Inter';report(losses,'font-family','A source font family cannot be safely represented; Inter is substituted.',id);}
  if(font.variationSettings)report(losses,'font-variation','Variable font axes are not represented.',id);
  if(!/^(Regular|Normal|Roman|Book|Thin|Extra ?Light|Ultra ?Light|Light|Medium|Semi ?Bold|Demi ?Bold|Bold|Extra ?Bold|Ultra ?Bold|Black|Heavy|Italic|Oblique|.* (Italic|Oblique))$/i.test(font.style))report(losses,'font-face','Named font face is approximated by family, numeric weight and italic style.',id);
  style.textDecoration={NONE:'none',UNDERLINE:'underline',STRIKETHROUGH:'line-through'}[segment.textDecoration]||'none';
  style.textAlign={LEFT:'left',CENTER:'center',RIGHT:'right',JUSTIFIED:'justify'}[node.textAlignHorizontal]||'left';
  style.verticalAlign={TOP:'top',CENTER:'center',BOTTOM:'bottom'}[node.textAlignVertical]||'top';
  const line=segment.lineHeight;
  if(line?.unit==='PIXELS')style.lineHeight=line.value/size;
  else if(line?.unit==='PERCENT')style.lineHeight=line.value/100;
  else{style.lineHeight=1.2;report(losses,'auto-line-height','Automatic line height is approximated as 1.2 times the font size.',id);}
  const spacing=segment.letterSpacing;
  style.letterSpacing=spacing?.unit==='PERCENT'?spacing.value*size/100:spacing?.value||0;
  const fill=firstPaint(segment.fills,losses,id,'text fill');style.fill=fill?colour(fill):'none';
  if(segment.textCase&&segment.textCase!=='ORIGINAL')report(losses,'text-case','Raw source characters are retained; visual text-case transforms are omitted.',id);
  return style;
}
function sourceText(node,losses,id){
  codec.text(node.characters,200000);
  const segments=node.getStyledTextSegments(['fontName','fontSize','textDecoration','letterSpacing','lineHeight','fills','textCase']);
  const runs=segments.map(segment=>({start:utf16ToPoint(node.characters,segment.start),end:utf16ToPoint(node.characters,segment.end),style:sourceTextStyle(segment,node,losses,id)})).filter(run=>run.end>run.start);
  const base=runs[0]?.style||sourceTextStyle({fontName:node.fontName,fontSize:node.fontSize,lineHeight:node.lineHeight,letterSpacing:node.letterSpacing,textDecoration:node.textDecoration,fills:node.fills},node,losses,id);
  report(losses,'text-engine','Font metrics, shaping and soft line wrapping may differ between Figma and AIDA; text is not a renderer export.',id);
  return {text:node.characters,style:base,runs};
}
function sourceRoots(figma,scope){
  if(scope==='page')return [...figma.currentPage.children];
  if(scope!=='selection')throw Error('Choose current page or selection.');
  const selected=new Set(figma.currentPage.selection);
  if(!selected.size)throw Error('Select at least one object first.');
  const roots=[...selected].filter(node=>{for(let p=node.parent;p&&p.type!=='PAGE';p=p.parent)if(selected.has(p))return false;return true;});
  const order=node=>{const result=[];for(let n=node;n.parent&&n.type!=='PAGE';n=n.parent)result.unshift(n.parent.children.indexOf(n));return result;};
  return roots.sort((a,b)=>{const x=order(a),y=order(b);for(let i=0;i<Math.min(x.length,y.length);i++)if(x[i]!==y[i])return x[i]-y[i];return x.length-y.length;});
}
async function exportFigma(figma,scope){
  const items=[],assets=[],losses=[],imageCache=new Map();let visited=0,totalBytes=0;
  async function imageAsset(paint){
    if(!paint.imageHash)throw Error('Image paint has no embedded pixels.');
    if(imageCache.has(paint.imageHash))return imageCache.get(paint.imageHash);
    const image=figma.getImageByHash(paint.imageHash);if(!image)throw Error('Image bytes unavailable.');
    const bytes=await image.getBytesAsync();if(bytes.length>codec.MAX_IMAGE_BYTES)throw Error('Image exceeds 2 MiB.');
    const mime=bytes[0]===137?'png':bytes[0]===255?'jpeg':bytes[0]===82?'webp':null;
    if(!mime)throw Error('Image encoding unsupported.');
    const data=`data:image/${mime};base64,${codec.encodeBase64(bytes)}`;codec.bitmap(data);
    totalBytes+=data.length;if(totalBytes>codec.MAX_BYTES-65536)throw Error('Image collection exceeds 8 MiB.');
    const id=`asset_${assets.length+1}`;assets.push({id,data});imageCache.set(paint.imageHash,id);return id;
  }
  async function visit(node,parent_id,order,depth=0){
    if(depth>256)throw Error('Source hierarchy exceeds 256 levels.');
    if(++visited>codec.MAX_ITEMS)throw Error('Page/selection exceeds the 5000-object export limit.');
    const types={TEXT:'text',RECTANGLE:'rect',ELLIPSE:'ellipse',VECTOR:'path',LINE:'path',GROUP:'group',FRAME:'frame',COMPONENT:'frame',COMPONENT_SET:'frame',INSTANCE:'frame',BOOLEAN_OPERATION:'path',POLYGON:'path',STAR:'path'};
    let kind=types[node.type];
    if(!kind){report(losses,'unsupported-node',`Source traversal object ${visited} and its unsupported subtree were omitted (not rasterized).`);return;}
    let geometry;try{geometry=sourceGeometry(node);}catch{report(losses,'unsupported-transform',`Source traversal object ${visited} and its subtree had missing, skewed, reflected or scaled transforms and were omitted; no invented geometry was substituted.`);return;}
    const id=`item_${items.length+1}`,style={fill:'none',stroke:'none',strokeWidth:0};
    const item={id,kind,name:sourceName(node,losses,id),parent_id,...geometry,opacity:node.opacity===undefined?1:node.opacity,visible:node.visible!==false,locked:node.locked===true,order,sensitivity:'private',style,runs:[],text:'',asset_id:null,path:''};
    // A selection may start beneath an unexported ancestor. Preserve its effective
    // visible/lock/opacity flags; transforms already came from absoluteTransform.
    if(parent_id===null&&scope==='selection')for(let p=node.parent;p&&p.type!=='PAGE';p=p.parent){item.visible=item.visible&&p.visible!==false;item.locked=item.locked||p.locked===true;item.opacity*=p.opacity===undefined?1:p.opacity;report(losses,'selection-ancestor','Unselected ancestor transforms/flags are baked into selection roots; ancestor clipping, effects and compositing are not retained.',id);}
    sourceWarnings(node,losses,id);
    const stroke=firstPaint(node.strokes,losses,id,'stroke');if(stroke)style.stroke=colour(stroke);
    if(typeof node.strokeWeight==='number')style.strokeWidth=node.strokeWeight;
    if(kind==='frame')style.clipContent=node.clipsContent===true;
    if(typeof node.cornerRadius==='number')style.cornerRadius=node.cornerRadius;
    else if(node.cornerRadius!==undefined)report(losses,'mixed-corners','Per-corner radii are not represented.',id);
    if(kind==='text'){const content=sourceText(node,losses,id);Object.assign(item,content);item.style={...style,...content.style};}
    else if(kind!=='group'){
      const fill=firstPaint(node.fills,losses,id,'fill',{image:kind==='rect'||kind==='ellipse'});
      if(fill?.type==='IMAGE'){
        // Fail the whole export for missing/oversized image bytes instead of making
        // an apparently complete board with a silently dropped source image.
        item.asset_id=await imageAsset(fill);item.kind='image';item.opacity*=fill.opacity===undefined?1:fill.opacity;
        Object.assign(style,sourceImageStyle(fill,losses,id));
        if(kind==='ellipse')report(losses,'image-shape','Ellipse image clipping becomes a rectangular image object.',id);
      }else if(fill)style.fill=colour(fill);
    }
    if(kind==='path'){
      if(node.type==='LINE')item.path=`M 0 0 L ${node.width} 0`;
      else if(Array.isArray(node.vectorPaths)&&node.vectorPaths.length){
        item.path=node.vectorPaths.map(path=>path.data).join(' ');
        if(node.vectorPaths.some(path=>path.windingRule!=='NONZERO'))report(losses,'path-winding','Even-odd or unspecified winding rules become nonzero winding; holes may differ.',id);
        if(node.type==='BOOLEAN_OPERATION')report(losses,'boolean-operation','Current vector paths are retained, not editable boolean operands.',id);
      }else{
        // Polygon/star API versions without vectorPaths are not guessed.
        for(let i=losses.length-1;i>=0;i--)if(losses[i].item_id===id)losses.splice(i,1);
        report(losses,'unsupported-vector',`Source traversal shape ${visited} had no readable vectorPaths and was omitted, not reconstructed.`);return;
      }
    }
    if(node.width<.01||node.height<.01)report(losses,'degenerate-bounds','Zero-sized source bounds use the scene minimum 0.01; the original path origin is retained.',id);
    totalBytes+=codec.byteLength(JSON.stringify(item));if(totalBytes>codec.MAX_BYTES-65536)throw Error('Source content exceeds 8 MiB.');
    items.push(item);
    if(['group','frame'].includes(kind))for(let i=0;i<(node.children||[]).length;i++)await visit(node.children[i],id,i,depth+1);
  }
  const roots=sourceRoots(figma,scope);for(let i=0;i<roots.length;i++)await visit(roots[i],null,i);
  report(losses,'visual-only','Visual layer names, source geometry, raw text and embedded image bytes only. No opaque source IDs, plugin data, links, audit, credentials or memory assertions. No .fig parsing or live synchronization.');
  return codec.document(codec.envelope(items,assets,losses));
}
function solidPaint(value){
  if(!value||value==='none')return [];
  let hex=value.slice(1);if(hex.length===3||hex.length===4)hex=Array.from(hex).map(c=>c+c).join('');
  return [{type:'SOLID',color:{r:parseInt(hex.slice(0,2),16)/255,g:parseInt(hex.slice(2,4),16)/255,b:parseInt(hex.slice(4,6),16)/255},opacity:hex.length===8?parseInt(hex.slice(6,8),16)/255:1}];
}
function faceWeight(style){const name=style.toLowerCase().replace(/[ -]/g,'');if(/thin/.test(name))return 100;if(/extralight|ultralight/.test(name))return 200;if(/light/.test(name))return 300;if(/semibold|demibold/.test(name))return 600;if(/extrabold|ultrabold/.test(name))return 800;if(/black|heavy/.test(name))return 900;if(/bold/.test(name))return 700;if(/medium/.test(name))return 500;return 400;}
async function prepareFonts(figma,items,losses){
  const fonts=new Map(),textItems=items.filter(item=>item.kind==='text');if(!textItems.length)return fonts;
  const available=await figma.listAvailableFontsAsync(),loaded=new Set();
  async function load(font){const key=JSON.stringify(font);if(!loaded.has(key)){await figma.loadFontAsync(font);loaded.add(key);}}
  // Figma createText starts with Inter Regular. Load before ANY characters change.
  await load({family:'Inter',style:'Regular'});
  for(const item of textItems)for(const partial of [item.style,...item.runs.map(run=>({...item.style,...run.style}))]){
    const style={...BASE_TEXT,...partial},key=JSON.stringify([style.fontFamily,style.fontWeight,style.fontStyle]);
    let chosen=fonts.get(key);
    if(!chosen){
      const family=available.map(entry=>entry.fontName).filter(font=>font.family===style.fontFamily);
      family.sort((a,b)=>(Math.abs(faceWeight(a.style)-style.fontWeight)+(/italic|oblique/i.test(a.style)!==(style.fontStyle==='italic')?1000:0))-(Math.abs(faceWeight(b.style)-style.fontWeight)+(/italic|oblique/i.test(b.style)!==(style.fontStyle==='italic')?1000:0)));
      chosen=family[0]||{family:'Inter',style:'Regular'};await load(chosen);fonts.set(key,chosen);
    }
    if(chosen.family!==style.fontFamily||faceWeight(chosen.style)!==style.fontWeight||/italic|oblique/i.test(chosen.style)!==(style.fontStyle==='italic'))report(losses,'font-substitution','An unavailable font family/weight/style was replaced by an available face; text metrics may differ.',item.id);
  }
  return fonts;
}
function fontFor(style,fonts){return fonts.get(JSON.stringify([style.fontFamily,style.fontWeight,style.fontStyle]));}
function applyText(node,item,fonts,losses){
  const base={...BASE_TEXT,...item.style};node.fontName=fontFor(base,fonts);node.fontSize=base.fontSize;node.characters=item.text;
  node.textAutoResize='NONE';node.textAlignHorizontal={left:'LEFT',center:'CENTER',right:'RIGHT',justify:'JUSTIFIED'}[base.textAlign];node.textAlignVertical=base.verticalAlign.toUpperCase();
  node.lineHeight={unit:'PERCENT',value:base.lineHeight*100};node.letterSpacing={unit:'PIXELS',value:base.letterSpacing};node.textDecoration={none:'NONE',underline:'UNDERLINE','line-through':'STRIKETHROUGH'}[base.textDecoration];node.fills=solidPaint(base.fill);
  for(const run of item.runs){
    const style={...base,...run.style},start=pointToUtf16(item.text,run.start),end=pointToUtf16(item.text,run.end);
    node.setRangeFontName(start,end,fontFor(style,fonts));node.setRangeFontSize(start,end,style.fontSize);node.setRangeFills(start,end,solidPaint(style.fill));
    node.setRangeTextDecoration(start,end,{none:'NONE',underline:'UNDERLINE','line-through':'STRIKETHROUGH'}[style.textDecoration]);node.setRangeLetterSpacing(start,end,{unit:'PIXELS',value:style.letterSpacing});node.setRangeLineHeight(start,end,{unit:'PERCENT',value:style.lineHeight*100});
    if(style.textAlign!==base.textAlign||style.verticalAlign!==base.verticalAlign)report(losses,'range-alignment','Figma uses whole-text-box alignment; range-specific alignment is omitted.',item.id);
  }
  report(losses,'text-engine','Text is editable with loaded fonts and ranges; Figma shaping and wrapping may differ from AIDA.',item.id);
}
async function importFigma(figma,input,confirmed){
  if(confirmed!==true)throw Error('Confirm that importing into Figma leaves AIDA’s local privacy boundary.');
  const target=figma.currentPage,document=codec.document(input);codec.importBudget(document);
  const losses=document.losses.map(entry=>({...entry})),{ordered,children}=codec.hierarchy(document.items),fonts=await prepareFonts(figma,ordered,losses);
  if(figma.currentPage!==target)throw Error('The destination page changed during font preparation; import refused.');
  const created=[],byId=new Map(),images=new Map();let staging;
  try{
    // Import has no existing-ID lookup/update. A new hidden staging frame owns all
    // new nodes so failures can remove them without touching existing page content.
    staging=figma.createFrame();created.push(staging);staging.name='AIDA import staging';staging.visible=false;staging.fills=[];staging.clipsContent=false;staging.x=0;staging.y=0;
    for(const asset of document.assets)images.set(asset.id,figma.createImage(codec.bitmap(asset.data).bytes).hash);
    for(const item of ordered){
      let node;
      if(item.kind==='text')node=figma.createText();
      else if(item.kind==='ellipse')node=figma.createEllipse();
      else if(item.kind==='path')node=figma.createVector();
      else if(item.kind==='frame'||item.kind==='group')node=figma.createFrame();
      else node=figma.createRectangle();
      created.push(node);byId.set(item.id,node);(item.parent_id?byId.get(item.parent_id):staging).appendChild(node);
      node.name=item.name;node.locked=false;node.visible=true;node.opacity=item.opacity;
      if(item.kind==='text')applyText(node,item,fonts,losses);
      else{
        node.fills=item.kind==='group'?[]:solidPaint(item.style.fill);
        if(item.kind==='image'){
          const s=item.style,x=s.cropX??0,y=s.cropY??0,w=s.cropWidth??1,h=s.cropHeight??1,crop=x!==0||y!==0||w!==1||h!==1||s.fit==='stretch';
          node.fills=[{type:'IMAGE',imageHash:images.get(item.asset_id),scaleMode:crop?'CROP':s.fit==='cover'?'FILL':'FIT',...(crop?{imageTransform:[[w,0,x],[0,h,y]]}:{})}];
          if(crop&&s.fit!=='stretch')report(losses,'crop-reset-fit','The active crop is preserved. Figma CROP cannot retain the inactive contain/cover reset-fit setting; re-export uses stretch.',item.id);
        }
      }
      if('strokes' in node){node.strokes=solidPaint(item.style.stroke);node.strokeWeight=item.style.strokeWidth??0;node.strokeAlign='CENTER';}
      if('cornerRadius' in node)node.cornerRadius=Math.min(item.style.cornerRadius||0,item.width/2,item.height/2);
      if('clipsContent' in node)node.clipsContent=item.kind==='frame'&&item.style.clipContent===true;
      // Resize BEFORE assigning numeric paths: either resize API can scale an
      // existing vector network. Never scale the supplied source path a second time.
      node.resizeWithoutConstraints(item.width,item.height);
      if(item.kind==='path'){
        node.vectorPaths=item.path?[{windingRule:'NONZERO',data:item.path}]:[];
        if(Math.abs(node.width-item.width)>1e-5||Math.abs(node.height-item.height)>1e-5)report(losses,'vector-bounds','Figma derived different vector bounds from the supplied local path; source path coordinates were not rescaled.',item.id);
      }
      const world=itemTransform(item),parent=item.parent_id?itemTransform(document.items.find(entry=>entry.id===item.parent_id)):[[1,0,0],[0,1,0]];
      node.relativeTransform=multiply(inverse(parent),world);
    }
    // Real Figma groups derive their bounds from children. Convert bottom-up after
    // positions are fixed, retaining children in place. Empty groups remain frames.
    for(const item of [...ordered].reverse())if(item.kind==='group'){
      const old=byId.get(item.id),members=[...old.children];
      if(members.length){const parent=old.parent,index=parent.children.indexOf(old),group=figma.group(members,parent,index);created.push(group);group.name=item.name;group.opacity=item.opacity;byId.set(item.id,group);old.remove();report(losses,'group-bounds','Figma group bounds are derived from children, not the stored AIDA group rectangle.',item.id);}
      else report(losses,'empty-group','Figma cannot create an empty GroupNode; an unclipped empty frame was used.',item.id);
    }
    const roots=(children.get(null)||[]).map(item=>byId.get(item.id));
    for(const node of roots){const world=node.absoluteTransform;target.appendChild(node);node.relativeTransform=world;}
    for(const item of ordered){const node=byId.get(item.id);node.visible=item.visible;node.locked=item.locked;}
    staging.remove();staging=null;
    if(figma.currentPage===target){target.selection=roots;figma.viewport.scrollAndZoomIntoView(roots);}
    report(losses,'figma-boundary','Imported into the Figma document by explicit request. Figma may synchronize its document to the cloud; this is no longer AIDA-local data. No canonical memory or source audit was imported.');
    return {count:document.items.length,losses};
  }catch(error){
    // Figma is not a transactional database. Remove only nodes created by this
    // attempt. Created image resources may remain in Figma's host cache.
    let incomplete=false;for(const node of [...created].reverse())try{if(!node.removed)node.remove();}catch{incomplete=true;}
    throw Error(incomplete?'Import failed and cleanup was incomplete. Use Figma Undo and inspect the page.':'Import failed; newly created nodes were removed. Figma may retain image bytes in its host cache.');
  }
}

// Exported only for local VM tests; the Figma runtime has no CommonJS module.
if(typeof module!=='undefined')module.exports={codec,multiply,inverse,itemTransform,sourceGeometry,utf16ToPoint,pointToUtf16,exportFigma,importFigma};
if(typeof figma!=='undefined'){
  figma.showUI(__html__,{width:440,height:620,themeColors:true});let busy=false;
  figma.ui.onmessage=async message=>{
    if(busy||!message||typeof message!=='object')return;
    if(message.type!=='export'&&message.type!=='import')return;
    busy=true;
    try{
      if(message.type==='export'){
        if(message.confirmed!==true)throw Error('Confirm export of layer names, text and pixels, including hidden/private layers.');
        const document=await exportFigma(figma,message.scope);figma.ui.postMessage({type:'export-ready',json:JSON.stringify(document),count:document.items.length,losses:document.losses});
      }else{const result=await importFigma(figma,message.json,message.confirmed);figma.ui.postMessage({type:'import-complete',...result});}
    }catch(error){
      // Never echo arbitrary document fields, URLs, source node IDs or API errors.
      figma.ui.postMessage({type:'error',message:error.message.startsWith('Import failed')?error.message:'Operation refused. Check file validity, embedded images (2 MiB each), fonts, scene geometry and the 1000-item / 8 MiB import budgets. Nothing was posted by this plugin.'});
    }finally{busy=false;}
  };
}
