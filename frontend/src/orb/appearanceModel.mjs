// Cosmetic preferences only: no identity, memory, prompt or arbitrary asset URL.
export const APPEARANCE_VERSION=1;
export const MAX_ACCESSORIES=6;
export const CATALOG=Object.freeze([
  {id:'fedora',name:'Private eye',category:'Headwear',note:'A little professional suspicion.',width:.48,x:-.22,y:-.43,rotation:-16},
  {id:'top-hat',name:'After hours',category:'Headwear',note:'For entirely unreasonable occasions.',width:.45,x:.24,y:-.45,rotation:17},
  {id:'crown',name:'Naturally',category:'Headwear',note:'The title was never in question.',width:.46,x:0,y:-.46,rotation:0},
  {id:'nightcap',name:'Off duty',category:'Headwear',note:'Still listening. Probably judging.',width:.43,x:.22,y:-.45,rotation:14},
  {id:'cat-ears',name:'Nine lives',category:'Headwear',note:'Curiosity, accessorised.',width:.78,x:0,y:-.36,rotation:0},
  {id:'headphones',name:'Do not disturb',category:'Details',note:'A moment of excellent taste.',width:.94,x:0,y:-.035,rotation:0},
  {id:'halo',name:'Allegedly',category:'Details',note:'No further questions.',width:.48,x:.12,y:-.56,rotation:-12},
  {id:'bow',name:'The finishing touch',category:'Details',note:'Subtle was one of the options.',width:.31,x:.34,y:-.28,rotation:27},
  {id:'monocle',name:'Upon inspection',category:'Details',note:'A closer look, with standards.',width:.31,x:.14,y:.06,rotation:0},
].map(item=>Object.freeze({...item,asset:`/orb-accessories/${item.id}.svg`})));
export const EMPTY_APPEARANCE=Object.freeze({version:1,items:Object.freeze([])});
const ids=new Set(CATALOG.map(item=>item.id));
const clamp=(value,min,max,fallback)=>typeof value==='number'&&Number.isFinite(value)?Math.min(max,Math.max(min,value)):fallback;
export function sanitizeAppearance(value){
  if(!value||typeof value!=='object'||!Array.isArray(value.items))return EMPTY_APPEARANCE;
  const seen=new Set(),items=[];
  for(const raw of value.items){
    if(!raw||typeof raw!=='object'||!ids.has(raw.id)||seen.has(raw.id))continue;
    const base=CATALOG.find(item=>item.id===raw.id);seen.add(raw.id);
    items.push({id:raw.id,x:clamp(raw.x,-1.2,1.2,base.x),y:clamp(raw.y,-1.2,1.2,base.y),scale:clamp(raw.scale,.55,1.7,1),rotation:clamp(raw.rotation,-180,180,base.rotation)});
    if(items.length===MAX_ACCESSORIES)break;
  }
  return {version:APPEARANCE_VERSION,items};
}
export function toggleAccessory(value,id){
  const current=sanitizeAppearance(value),item=CATALOG.find(entry=>entry.id===id);
  if(!item)return current;
  if(current.items.some(entry=>entry.id===id))return {...current,items:current.items.filter(entry=>entry.id!==id)};
  if(current.items.length>=MAX_ACCESSORIES)return current;
  return {...current,items:[...current.items,{id,x:item.x,y:item.y,rotation:item.rotation,scale:1}]};
}
export function updateAccessory(value,id,patch){
  return sanitizeAppearance({...value,items:sanitizeAppearance(value).items.map(item=>item.id===id?{...item,...patch,id}:item)});
}
