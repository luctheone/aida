import {cardWidth,cardHeight,boardForm} from './boardModel.mjs';
import {scalePath} from './scenePath.mjs';
import {figmaSourceGeometry,figmaSourceTextStyle,isFigmaSourceObject,figmaOriginalDrawingSegments,figmaOriginalLineSegments} from './figmaBoardLayout.mjs';

export const SCENE_KINDS=['text','image','rect','ellipse','path','group','frame'];
export const TEXT_STYLE_KEYS=['fontFamily','fontSize','fontWeight','fontStyle','textDecoration','textAlign','verticalAlign','lineHeight','letterSpacing','fill'];
export const ITEM_FIELDS=['kind','name','node_id','parent_id','x','y','width','height','rotation','opacity','visible','locked','order','sensitivity','style','runs','content_revision','text','asset_id','path','deleted'];
export const DEFAULT_TEXT_STYLE={fontFamily:'Instrument Sans',fontSize:24,fontWeight:400,fontStyle:'normal',textDecoration:'none',textAlign:'left',verticalAlign:'top',lineHeight:1.35,letterSpacing:0,fill:'#efebe3'};
const rank={public:0,private:1,sensitive:2,restricted:3};
const radians=angle=>angle*Math.PI/180;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export const sceneId=()=>crypto.randomUUID();

export function makeSceneItem(kind,fields={},id=sceneId){
  if(!SCENE_KINDS.includes(kind))throw Error('Choose a supported canvas object.');
  return {id:id(),revision:0,kind,name:'',node_id:null,parent_id:null,x:0,y:0,width:320,height:200,rotation:0,opacity:1,visible:true,locked:false,order:0,sensitivity:'private',style:kind==='text'?{...DEFAULT_TEXT_STYLE}:{fill:kind==='path'?'none':'#35322d',stroke:'#d8c5a5',strokeWidth:kind==='path'?2:1},runs:[],content_revision:null,text:'',asset_id:null,path:'',deleted:false,...fields};
}

export function projectBoardScene(nodes=[],edges=[],{basis='source',id=sceneId}={}){
  const candidates=basis==='source'?nodes.filter(isFigmaSourceObject):nodes.filter(node=>node.status!=='archived');
  const items=candidates.map((node,index)=>{
    const image=node.image_url||node.image_data,kind=image?'image':'text';
    const geometry=basis==='source'?figmaSourceGeometry(node):{x:node.x||0,y:node.y||0,width:cardWidth(node),height:cardHeight(node)||220};
    const native=figmaSourceTextStyle(node);
    const style=kind==='image'?{fit:basis==='source'?'stretch':node.presentation?.fit||'contain'}:basis==='source'?{...DEFAULT_TEXT_STYLE,fontFamily:native.fontFamily,fontSize:native.fontSize,fontStyle:native.fontStyle,textAlign:native.textAlign,verticalAlign:native.vertical,letterSpacing:native.letterSpacing,fill:native.color,lineHeight:1.2}:{...DEFAULT_TEXT_STYLE,fontSize:boardForm(node)==='annotation'?24:18};
    return makeSceneItem(kind,{...geometry,node_id:node.id,content_revision:kind==='text'?node.revision||null:null,order:index,sensitivity:node.sensitivity||'private',style},id);
  });
  const full=basis==='source'?figmaOriginalDrawingSegments(candidates):[];
  const lines=basis==='source'?(full.length?full:figmaOriginalLineSegments(candidates,edges)):[];
  // Unknown source strokes stay drawings, not inferred graph relationships.
  const sensitivity=candidates.reduce((level,node)=>rank[node.sensitivity||'private']>rank[level]?node.sensitivity||'private':level,'private');
  for(const line of lines){
    const x=Math.min(line.sourceX,line.targetX),y=Math.min(line.sourceY,line.targetY);
    items.push(makeSceneItem('path',{x,y,width:Math.max(.01,Math.abs(line.targetX-line.sourceX)),height:Math.max(.01,Math.abs(line.targetY-line.sourceY)),order:-1,sensitivity,path:`M ${line.sourceX-x} ${line.sourceY-y} L ${line.targetX-x} ${line.targetY-y}`,style:{fill:'none',stroke:'#ededeb',strokeWidth:line.strokeWidth||1}},id));
  }
  return {items,basis,sourceObjects:candidates.length,sourceDrawings:lines.length,omitted:nodes.length-candidates.length};
}

export function sceneContent(item,nodes,assets=new Map()){
  const node=item.node_id?nodes.get(item.node_id):null;
  return {text:node?node.body||'':item.text||'',title:item.name||node?.title||item.text?.split('\n')[0]?.slice(0,80)||({path:'Drawing',rect:'Rectangle',ellipse:'Ellipse',image:'Image',group:'Group',frame:'Frame'}[item.kind]||'Text'),image:node?node.image_url||node.image_data||'':assets.get(item.asset_id)?.data||'',node,missing:Boolean(item.node_id&&!node)};
}

export function sceneTransform(item){
  return `translate(${item.x+item.width/2} ${item.y+item.height/2}) rotate(${item.rotation}) translate(${-item.width/2} ${-item.height/2})`;
}

export function sceneCornerRadius(item){
  return Math.min(item.style?.cornerRadius||0,item.width/2,item.height/2);
}

export function sceneImageGeometry(item){
  const s=item.style||{},x=s.cropX??0,y=s.cropY??0,width=s.cropWidth??1,height=s.cropHeight??1;
  const cropped=x!==0||y!==0||width!==1||height!==1;
  // A non-default crop stretches its source window exactly to the object bounds, overriding fit.
  return {viewBox:cropped?`${x} ${y} ${width} ${height}`:undefined,width:cropped?1:item.width,height:cropped?1:item.height,preserveAspectRatio:cropped||s.fit==='stretch'?'none':s.fit==='cover'?'xMidYMid slice':'xMidYMid meet'};
}

export function sceneHierarchy(items){
  const byId=new Map(items.filter(item=>!item.deleted).map(item=>[item.id,item])),children=new Map();
  for(const item of byId.values()){
    if(item.parent_id&&!byId.has(item.parent_id))throw Error('A canvas parent is missing. Reload before editing.');
    const siblings=children.get(item.parent_id)||[];siblings.push(item);children.set(item.parent_id,siblings);
  }
  for(const siblings of children.values())siblings.sort((a,b)=>a.order-b.order||a.id.localeCompare(b.id));
  const visited=new Set(),active=new Set(),ordered=[],effective=new Map();
  function visit(item,parent={visible:true,locked:false,sensitivity:'public'}){
    if(active.has(item.id))throw Error('Canvas groups cannot contain cycles.');
    if(visited.has(item.id))return;
    active.add(item.id);
    const flags={visible:parent.visible&&item.visible,locked:parent.locked||item.locked,sensitivity:rank[parent.sensitivity]>rank[item.sensitivity]?parent.sensitivity:item.sensitivity};
    effective.set(item.id,flags);ordered.push(item);
    for(const child of children.get(item.id)||[])visit(child,flags);
    active.delete(item.id);visited.add(item.id);
  }
  for(const item of children.get(null)||[])visit(item);
  if(visited.size!==byId.size)throw Error('Canvas groups cannot contain cycles.');
  return {byId,children,ordered,effective};
}

export function descendants(items,ids){
  const hierarchy=sceneHierarchy(items),result=new Set();
  function add(id){if(result.has(id)||!hierarchy.byId.has(id))return;result.add(id);for(const child of hierarchy.children.get(id)||[])add(child.id);}
  for(const id of ids)add(id);
  return result;
}

export function selectionRoots(items,ids){
  const {byId}=sceneHierarchy(items),selected=new Set(ids);
  return [...selected].filter(id=>{let item=byId.get(id);if(!item)return false;while(item.parent_id){if(selected.has(item.parent_id))return false;item=byId.get(item.parent_id);}return true;});
}

export function rotatePoint(point,center,angle){
  const a=radians(angle),dx=point.x-center.x,dy=point.y-center.y;
  return {x:center.x+dx*Math.cos(a)-dy*Math.sin(a),y:center.y+dx*Math.sin(a)+dy*Math.cos(a)};
}

export function itemCorners(item){
  const center={x:item.x+item.width/2,y:item.y+item.height/2};
  return [{x:item.x,y:item.y},{x:item.x+item.width,y:item.y},{x:item.x+item.width,y:item.y+item.height},{x:item.x,y:item.y+item.height}].map(point=>rotatePoint(point,center,item.rotation));
}

export function boundsOf(items){
  if(!items.length)return null;
  const points=items.flatMap(itemCorners),x=Math.min(...points.map(point=>point.x)),y=Math.min(...points.map(point=>point.y));
  return {x,y,width:Math.max(...points.map(point=>point.x))-x,height:Math.max(...points.map(point=>point.y))-y};
}

export function selectionBounds(items,ids){
  const chosen=descendants(items,ids);
  return boundsOf(items.filter(item=>chosen.has(item.id)&&item.kind!=='group'&&!item.deleted));
}

function insideFrame(item,point){
  const local=rotatePoint(point,{x:item.x+item.width/2,y:item.y+item.height/2},-item.rotation),x=local.x-item.x,y=local.y-item.y,r=sceneCornerRadius(item);
  if(x<0||y<0||x>item.width||y>item.height)return false;
  return !r||Math.hypot(x-Math.max(r,Math.min(item.width-r,x)),y-Math.max(r,Math.min(item.height-r,y)))<=r;
}
function framePolygon(item){
  const radius=sceneCornerRadius(item);if(!radius)return itemCorners(item);
  const center={x:item.x+item.width/2,y:item.y+item.height/2},points=[];
  for(const [cx,cy,start] of [[item.width-radius,radius,-90],[item.width-radius,item.height-radius,0],[radius,item.height-radius,90],[radius,radius,180]]){
    for(let step=0;step<=12;step++){const angle=radians(start+step*7.5);points.push(rotatePoint({x:item.x+cx+radius*Math.cos(angle),y:item.y+cy+radius*Math.sin(angle)},center,item.rotation));}
  }
  return points;
}
function clipPolygon(points,boundary){
  const cross=(a,b,p)=>(b.x-a.x)*(p.y-a.y)-(b.y-a.y)*(p.x-a.x);
  for(let index=0;index<boundary.length&&points.length;index++){
    const a=boundary[index],b=boundary[(index+1)%boundary.length],input=points;points=[];
    let previous=input.at(-1),before=cross(a,b,previous);
    for(const point of input){
      const after=cross(a,b,point);
      if((before>=0)!==(after>=0)){const t=before/(before-after);points.push({x:previous.x+(point.x-previous.x)*t,y:previous.y+(point.y-previous.y)*t});}
      if(after>=0)points.push(point);previous=point;before=after;
    }
  }
  return points;
}
function frameAncestors(item,byId){
  const frames=[];let parent=byId.get(item.parent_id);
  while(parent){if(parent.kind==='frame'&&parent.style.clipContent)frames.push(parent);parent=byId.get(parent.parent_id);}
  return frames;
}
export function hitScene(items,point,{includeLocked=false,tolerance=0}={}){
  const {ordered,effective,byId}=sceneHierarchy(items);
  for(const item of [...ordered].reverse()){
    const flags=effective.get(item.id);
    if(!flags.visible||(!includeLocked&&flags.locked)||item.kind==='group'||frameAncestors(item,byId).some(frame=>!insideFrame(frame,point)))continue;
    const local=rotatePoint(point,{x:item.x+item.width/2,y:item.y+item.height/2},-item.rotation);
    if(local.x>=item.x-tolerance&&local.x<=item.x+item.width+tolerance&&local.y>=item.y-tolerance&&local.y<=item.y+item.height+tolerance)return item;
  }
  return null;
}

export function marqueeSelection(items,box,{contain=false}={}){
  const {ordered,effective,byId}=sceneHierarchy(items),boundary=itemCorners({...box,rotation:0});
  return ordered.filter(item=>{
    const flags=effective.get(item.id);if(!flags.visible||flags.locked||item.kind==='group')return false;
    let points=itemCorners(item);
    for(const frame of frameAncestors(item,byId))points=clipPolygon(points,framePolygon(frame));
    if(!points.length)return false;
    return contain?points.every(point=>point.x>=box.x&&point.y>=box.y&&point.x<=box.x+box.width&&point.y<=box.y+box.height):clipPolygon(points,boundary).length>0;
  }).map(item=>item.id);
}

export function transformSelection(items,ids,{dx=0,dy=0,rotation=0,scale=1,pivot}={}){
  if(![dx,dy,rotation,scale].every(Number.isFinite)||scale<=0)throw Error('Choose a finite canvas transform.');
  const hierarchy=sceneHierarchy(items),chosen=descendants(items,ids),bounds=selectionBounds(items,ids);
  if(!bounds)return items;
  const center=pivot||{x:bounds.x+bounds.width/2,y:bounds.y+bounds.height/2};
  if([...chosen].some(id=>hierarchy.effective.get(id).locked))throw Error('Unlock the selected objects before transforming them.');
  return items.map(item=>{
    if(!chosen.has(item.id))return item;
    const oldCenter={x:item.x+item.width/2,y:item.y+item.height/2};
    const scaled={x:center.x+(oldCenter.x-center.x)*scale,y:center.y+(oldCenter.y-center.y)*scale};
    const next=rotatePoint(scaled,center,rotation),width=item.width*scale,height=item.height*scale;
    const scaledStyle=style=>Object.fromEntries(Object.entries(style).map(([key,value])=>[key,['fontSize','letterSpacing','strokeWidth','cornerRadius'].includes(key)?value*scale:value]));
    return {...item,x:next.x-width/2+dx,y:next.y-height/2+dy,width,height,rotation:item.rotation+rotation,...(scale!==1?{style:scaledStyle(item.style),runs:item.runs.map(run=>({...run,style:scaledStyle(run.style)})),...(item.kind==='path'?{path:scalePath(item.path,scale)}:{})}:{})};
  });
}

export function resizeSelection(items,ids,{handle='se',dx=0,dy=0,uniform=false}={}){
  if(!/^(n|s|e|w|ne|nw|se|sw)$/.test(handle)||![dx,dy].every(Number.isFinite))throw Error('Choose a finite resize.');
  const roots=selectionRoots(items,ids),{byId,effective}=sceneHierarchy(items),chosen=descendants(items,roots);
  if([...chosen].some(id=>effective.get(id).locked))throw Error('Unlock the selected objects before resizing them.');
  const single=roots.length===1?byId.get(roots[0]):null;
  const individual=single&&single.kind!=='group'&&(chosen.size===1||single.kind==='frame'),box=individual?single:selectionBounds(items,roots);
  if(!box)return items;
  const delta=rotatePoint({x:dx,y:dy},{x:0,y:0},individual?-single.rotation:0);
  let width=Math.max(.01,box.width+(handle.includes('e')?delta.x:handle.includes('w')?-delta.x:0));
  let height=Math.max(.01,box.height+(handle.includes('s')?delta.y:handle.includes('n')?-delta.y:0));
  if(uniform||!individual){
    const sx=width/box.width,sy=height/box.height;
    const scale=handle.length===1?(/[ew]/.test(handle)?sx:sy):Math.abs(sx-1)>Math.abs(sy-1)?sx:sy;
    width=box.width*scale;height=box.height*scale;
    if(!individual)return transformSelection(items,roots,{scale,pivot:{x:box.x+(handle.includes('w')?box.width:handle.includes('e')?0:box.width/2),y:box.y+(handle.includes('n')?box.height:handle.includes('s')?0:box.height/2)}});
  }
  const left=handle.includes('w')?box.width-width:handle.includes('e')?0:(box.width-width)/2;
  const top=handle.includes('n')?box.height-height:handle.includes('s')?0:(box.height-height)/2;
  const center=rotatePoint({x:box.x+left+width/2,y:box.y+top+height/2},{x:box.x+box.width/2,y:box.y+box.height/2},single.rotation);
  return items.map(item=>item.id===single.id?{...item,x:center.x-width/2,y:center.y-height/2,width,height,...(item.kind==='path'?{path:scalePath(item.path,width/item.width,height/item.height)}:{})}:item);
}

export function reparentSelection(items,ids,parentId){
  const roots=selectionRoots(items,ids),{byId,effective}=sceneHierarchy(items),chosen=descendants(items,roots);
  if(parentId!==null&&(!['group','frame'].includes(byId.get(parentId)?.kind)||chosen.has(parentId)))throw Error('Choose a group or frame outside the selection.');
  if([...chosen].some(id=>effective.get(id).locked)||(parentId&&effective.get(parentId).locked))throw Error('Unlock the selected objects and destination first.');
  const start=Math.max(-1,...items.filter(item=>item.parent_id===parentId).map(item=>item.order))+1;
  return items.map(item=>roots.includes(item.id)?{...item,parent_id:parentId,order:start+roots.indexOf(item.id)}:item);
}

function orderingLocks(items){
  const {byId,effective}=sceneHierarchy(items),locked=new Set();
  for(const item of items)if(effective.get(item.id).locked){let cursor=item;while(cursor&&!locked.has(cursor.id)){locked.add(cursor.id);cursor=byId.get(cursor.parent_id);}}
  return locked;
}

function assignLayerOrders(siblings,locked,orders){
  let start=0,lower=null;
  for(let end=0;end<=siblings.length;end++){
    if(end<siblings.length&&!locked.has(siblings[end].id))continue;
    const count=end-start,upper=end<siblings.length?siblings[end].order:null;
    if(count){
      const left=lower??(upper===null?-1:upper-count-1),right=upper??left+count+1;
      if(!(right>left))throw Error('Unlock tied surrounding layers before changing their order.');
      for(let index=0;index<count;index++){
        const order=left+(right-left)*(index+1)/(count+1);
        if(!(order>left&&order<right))throw Error('Unlock surrounding layers to make room in their order.');
        orders.set(siblings[start+index].id,order);
      }
    }
    if(end<siblings.length){lower=upper;start=end+1;}
  }
}

export function reorderSelection(items,ids,direction){
  if(!['front','back','forward','backward'].includes(direction))throw Error('Choose a layer ordering.');
  const roots=new Set(selectionRoots(items,ids)),{children}=sceneHierarchy(items),orders=new Map(),locked=orderingLocks(items);
  if([...roots].some(id=>locked.has(id)))throw Error('Unlock the selected objects before ordering them.');
  for(const siblings of children.values()){
    if(!siblings.some(item=>roots.has(item.id)))continue;
    let next=[...siblings];
    if(direction==='front'||direction==='back')next=direction==='front'?[...next.filter(item=>!roots.has(item.id)),...next.filter(item=>roots.has(item.id))]:[...next.filter(item=>roots.has(item.id)),...next.filter(item=>!roots.has(item.id))];
    else if(direction==='forward'){for(let i=next.length-2;i>=0;i--)if(roots.has(next[i].id)&&!roots.has(next[i+1].id))[next[i],next[i+1]]=[next[i+1],next[i]];}
    else for(let i=1;i<next.length;i++)if(roots.has(next[i].id)&&!roots.has(next[i-1].id))[next[i],next[i-1]]=[next[i-1],next[i]];
    assignLayerOrders(next,locked,orders);
  }
  return items.map(item=>orders.has(item.id)?{...item,order:orders.get(item.id)}:item);
}

export function alignSelection(items,ids,alignment){
  const roots=selectionRoots(items,ids),bounds=selectionBounds(items,roots);
  if(!bounds||roots.length<2)return items;
  if(!['left','center','right','top','middle','bottom'].includes(alignment))throw Error('Choose an alignment.');
  let next=items;
  for(const id of roots){
    const box=selectionBounds(items,[id]);if(!box)continue;
    const dx={left:bounds.x-box.x,center:bounds.x+bounds.width/2-box.x-box.width/2,right:bounds.x+bounds.width-box.x-box.width}[alignment]||0;
    const dy={top:bounds.y-box.y,middle:bounds.y+bounds.height/2-box.y-box.height/2,bottom:bounds.y+bounds.height-box.y-box.height}[alignment]||0;
    next=transformSelection(next,[id],{dx,dy});
  }
  return next;
}

export function distributeSelection(items,ids,axis='x'){
  if(!['x','y'].includes(axis))throw Error('Choose a distribution axis.');
  const size=axis==='x'?'width':'height',roots=selectionRoots(items,ids).map(id=>({id,box:selectionBounds(items,[id])})).filter(entry=>entry.box).sort((a,b)=>a.box[axis]-b.box[axis]);
  if(roots.length<3)return items;
  const start=roots[0].box[axis],last=roots.at(-1).box,total=roots.reduce((sum,entry)=>sum+entry.box[size],0),gap=(last[axis]+last[size]-start-total)/(roots.length-1);
  let cursor=start,next=items;
  for(const {id,box} of roots){next=transformSelection(next,[id],{[axis==='x'?'dx':'dy']:cursor-box[axis]});cursor+=box[size]+gap;}
  return next;
}

export function groupSelection(items,ids,id=sceneId){
  const roots=selectionRoots(items,ids),{byId,effective}=sceneHierarchy(items);
  if(roots.length<2)throw Error('Select at least two objects to group.');
  const parents=new Set(roots.map(key=>byId.get(key).parent_id));
  if(parents.size!==1)throw Error('Group objects from the same parent layer.');
  if(roots.some(key=>effective.get(key).locked))throw Error('Unlock the selected objects before grouping them.');
  const box=selectionBounds(items,roots),sensitivity=roots.reduce((level,key)=>rank[byId.get(key).sensitivity]>rank[level]?byId.get(key).sensitivity:level,'private');
  const group=makeSceneItem('group',{...box,parent_id:byId.get(roots[0]).parent_id,order:Math.min(...roots.map(key=>byId.get(key).order)),sensitivity},id);
  return {items:[...items.map(item=>roots.includes(item.id)?{...item,parent_id:group.id}:item),group],group};
}

export function ungroupSelection(items,ids){
  const {byId,effective,children}=sceneHierarchy(items),groups=new Set(ids.filter(id=>byId.get(id)?.kind==='group'));
  if([...descendants(items,[...groups])].some(id=>effective.get(id).locked))throw Error('Unlock the group and its contents before ungrouping it.');
  const orders=new Map(),locked=orderingLocks(items),expand=item=>groups.has(item.id)?(children.get(item.id)||[]).flatMap(expand):[item];
  for(const [parent,siblings] of children){
    if(groups.has(parent)||!siblings.some(item=>groups.has(item.id)))continue;
    assignLayerOrders(siblings.flatMap(expand),locked,orders);
  }
  return items.filter(item=>!groups.has(item.id)).map(item=>{
    let parent=item.parent_id,opacity=item.opacity,visible=item.visible,sensitivity=item.sensitivity;
    while(groups.has(parent)){const group=byId.get(parent);opacity*=group.opacity;visible=visible&&group.visible;if(rank[group.sensitivity]>rank[sensitivity])sensitivity=group.sensitivity;parent=group.parent_id;}
    const order=orders.get(item.id)??item.order;
    return parent===item.parent_id&&order===item.order?item:{...item,parent_id:parent,order,opacity,visible,sensitivity};
  });
}

export function deleteSelection(items,ids){
  const chosen=descendants(items,ids),{effective}=sceneHierarchy(items);
  if([...chosen].some(id=>effective.get(id).locked))throw Error('Unlock the selected objects before removing them.');
  return items.filter(item=>!chosen.has(item.id));
}

export function duplicateSelection(items,ids,{id=sceneId,offset=24}={}){
  const selected=descendants(items,ids),mapping=new Map([...selected].map(key=>[key,id()]));
  const copies=items.filter(item=>selected.has(item.id)).map(item=>({...structuredClone(item),id:mapping.get(item.id),revision:0,parent_id:mapping.get(item.parent_id)||item.parent_id,x:item.x+offset,y:item.y+offset,order:item.order+1}));
  return {items:[...items,...copies],ids:selectionRoots(items,ids).map(key=>mapping.get(key))};
}

export function snapTranslation(items,ids,{dx,dy},{zoom=1,grid=0,tolerance=6}={}){
  const chosen=descendants(items,ids),box=selectionBounds(items,ids);if(!box)return {dx,dy,guides:[]};
  const {effective}=sceneHierarchy(items),others=items.filter(item=>!chosen.has(item.id)&&item.kind!=='group'&&effective.get(item.id)?.visible).map(item=>boundsOf([item]));
  const guides=[];
  for(const axis of ['x','y']){
    const size=axis==='x'?'width':'height',delta=axis==='x'?'dx':'dy',anchors=[box[axis],box[axis]+box[size]/2,box[axis]+box[size]],value=delta==='dx'?dx:dy;
    let best={distance:tolerance/Math.max(.000001,zoom),adjust:0,target:null};
    const targets=others.flatMap(other=>[other[axis],other[axis]+other[size]/2,other[axis]+other[size]]);
    if(grid>0)targets.push(Math.round((anchors[0]+value)/grid)*grid);
    for(const anchor of anchors)for(const target of targets){const adjust=target-anchor-value;if(Math.abs(adjust)<best.distance)best={distance:Math.abs(adjust),adjust,target};}
    if(delta==='dx')dx+=best.adjust;else dy+=best.adjust;
    if(best.target!==null)guides.push({axis,value:best.target});
  }
  return {dx,dy,guides};
}

export function sceneItemChanges(before,after){
  const previous=new Map(before.map(item=>[item.id,item])),next=new Map(after.map(item=>[item.id,item])),changes=[];
  for(const item of after){
    const old=previous.get(item.id),create=!old||!old.revision,patch={id:item.id,expected_revision:old?.revision||0};
    for(const field of ITEM_FIELDS)if(item[field]!==undefined&&(create||!same(item[field],old[field])))patch[field]=structuredClone(item[field]);
    if(Object.keys(patch).length>2)changes.push(patch);
  }
  for(const item of before)if(!next.has(item.id)&&item.revision)changes.push({id:item.id,expected_revision:item.revision,deleted:true});
  return changes;
}

export function applyCommand(scene,before,after,label,{nodes=[],assets=[],id=sceneId}={}){
  const initial=scene.revision===0&&before.length?sceneItemChanges([],before):[];
  const baseline=initial.length?before.map(item=>({...item,revision:1})):before;
  return {action:'apply',expected_revision:scene.revision,command_id:id(),label,items:sceneItemChanges(baseline,after),nodes,assets,...(initial.length?{initial_items:initial}:{})};
}

// Below this zoom the canvas is a spatial overview rather than a reading surface, so words stop
// being laid out. Object geometry stays in the document, so measuring and picking are unchanged.
export const FAR_PAINT_ZOOM=.14;
export const isFarPaint=zoom=>Number(zoom)<FAR_PAINT_ZOOM;

export function fitScene(items,viewport,{padding=64,maxZoom=1}={}){
  const {effective}=sceneHierarchy(items),box=boundsOf(items.filter(item=>item.kind!=='group'&&effective.get(item.id)?.visible));
  if(!box)return {x:viewport.width/2,y:viewport.height/2,zoom:1};
  const zoom=Math.max(.000001,Math.min(maxZoom,Math.max(1,viewport.width-padding*2)/Math.max(1,box.width),Math.max(1,viewport.height-padding*2)/Math.max(1,box.height)));
  return {x:viewport.width/2-(box.x+box.width/2)*zoom,y:viewport.height/2-(box.y+box.height/2)*zoom,zoom};
}

export function zoomSceneAt(camera,point,zoom){
  const bounded=Math.min(16,Math.max(.000001,zoom));
  return {x:point.x-(point.x-camera.x)*bounded/camera.zoom,y:point.y-(point.y-camera.y)*bounded/camera.zoom,zoom:bounded};
}

export function sceneTextRuns(item,node){
  if(item.node_id&&item.content_revision!==node?.revision)return [];
  return item.runs||[];
}

// The editable canvas is the board surface whenever a scene store is available; the card views
// stay reachable as explicit choices and the read-only original only opens on request.
export function initialBoardView({editable=false,hasOriginal=false}={}){
  return editable?'canvas':hasOriginal?'source':'full';
}

// A saved relationship is drawn between the objects that place its records, so the line follows
// the canvas without becoming a second copy of the connection.
export function sceneEdgeGeometry(from,to,{gap=8,reach=.35,minReach=40}={}){
  const box=item=>item.rotation?boundsOf([item]):{x:item.x,y:item.y,width:item.width,height:item.height};
  const a=box(from),b=box(to);
  if(!a||!b)return null;
  const start={x:a.x+a.width/2,y:a.y+a.height/2},end={x:b.x+b.width/2,y:b.y+b.height/2};
  const dx=end.x-start.x,dy=end.y-start.y,horizontal=Math.abs(dx)>=Math.abs(dy);
  const fromPoint=horizontal?{x:dx>=0?a.x+a.width+gap:a.x-gap,y:start.y}:{x:start.x,y:dy>=0?a.y+a.height+gap:a.y-gap};
  const toPoint=horizontal?{x:dx>=0?b.x-gap:b.x+b.width+gap,y:end.y}:{x:end.x,y:dy>=0?b.y-gap:b.y+b.height+gap};
  const distance=Math.max(minReach,Math.hypot(toPoint.x-fromPoint.x,toPoint.y-fromPoint.y)*reach);
  const c1=horizontal?{x:fromPoint.x+(dx>=0?distance:-distance),y:fromPoint.y}:{x:fromPoint.x,y:fromPoint.y+(dy>=0?distance:-distance)};
  const c2=horizontal?{x:toPoint.x-(dx>=0?distance:-distance),y:toPoint.y}:{x:toPoint.x,y:toPoint.y-(dy>=0?distance:-distance)};
  const round=value=>Math.round(value*1e3)/1e3;
  return {
    d:`M ${round(fromPoint.x)} ${round(fromPoint.y)} C ${round(c1.x)} ${round(c1.y)}, ${round(c2.x)} ${round(c2.y)}, ${round(toPoint.x)} ${round(toPoint.y)}`,
    mid:{x:round((fromPoint.x+3*c1.x+3*c2.x+toPoint.x)/8),y:round((fromPoint.y+3*c1.y+3*c2.y+toPoint.y)/8)},
  };
}

export function sceneEdgeConnections(edges=[],items=[],{connectors=new Map()}={}){
  const placed=new Map();
  for(const item of items)if(item.node_id&&!item.deleted&&item.visible!==false&&!placed.has(item.node_id))placed.set(item.node_id,item);
  // Straight two-point paths are how the board artwork itself draws a connector, so a
  // relationship already carried by its original stroke must not become a second line.
  const strokes=new Set();
  for(const item of items){
    if(item.kind!=='path'||item.deleted||item.visible===false)continue;
    const match=/^M (-?[\d.]+) (-?[\d.]+) L (-?[\d.]+) (-?[\d.]+)$/.exec(item.path||'');
    if(!match)continue;
    const points=[item.x+Number(match[1]),item.y+Number(match[2]),item.x+Number(match[3]),item.y+Number(match[4])].map(value=>Math.round(value));
    strokes.add(points.join('|'));
    strokes.add(points.slice(2).concat(points.slice(0,2)).join('|'));
  }
  const segment=({sourceX,sourceY,targetX,targetY})=>[sourceX,sourceY,targetX,targetY].map(value=>Math.round(value)).join('|');
  const latest=new Map();
  for(const edge of edges||[]){
    const known=latest.get(edge?.id);
    if(!known||(Number(edge.revision)||0)>=(Number(known.revision)||0))latest.set(edge.id,edge);
  }
  const rows=[];
  for(const edge of latest.values()){
    if(edge.status==='archived')continue;
    const from=placed.get(edge.from_id),to=placed.get(edge.to_id);
    if(!from||!to||from.id===to.id)continue;
    const drawn=connectors.get(edge.id);
    if(drawn&&strokes.has(segment(drawn)))continue;
    const geometry=sceneEdgeGeometry(from,to);
    if(geometry)rows.push({edge,from,to,geometry});
  }
  return rows;
}
