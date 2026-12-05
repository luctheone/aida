// Presentation derived from saved records. These functions never mutate a
// memory, infer contact history, or turn a working assessment into a fact.
export const ANCHOR_TYPES = new Set(['org','organization','initiative','project']);
export const ANNOTATION_TYPES = new Set(['strategy','question','hypothesis','goal','decision','note']);
export const CLOSED_STATUSES = new Set(['completed','superseded','archived']);
export const BOARD_FORMS = ['landmark','portrait','image','annotation','paper','commitment','record'];

export function cardKind(node={}) {
  if (ANCHOR_TYPES.has(node.type)) return 'anchor';
  if (node.type==='person') return 'person';
  if (['task','commitment'].includes(node.type)) return 'commitment';
  if (node.image_data || node.image_url) return 'evidence';
  return ANNOTATION_TYPES.has(node.type) ? 'annotation' : 'record';
}

export function cardWidth(node={}) {
  const width=node.presentation?.width;
  return typeof width==='number'&&Number.isFinite(width)&&width>=140&&width<=1000 ? width : {anchor:306,person:242,commitment:266,evidence:282,annotation:270,record:264}[cardKind(node)];
}

// Meaning and appearance are independent: a strategy can be a loose annotation
// or a full research sheet without changing what the memory actually records.
export function boardForm(node={}) {
  return BOARD_FORMS.includes(node.presentation?.form) ? node.presentation.form : {anchor:'landmark',person:'portrait',commitment:'commitment',evidence:'image',annotation:'annotation',record:'paper'}[cardKind(node)];
}

export function cardHeight(node={}) {
  const height=node.presentation?.height;
  return typeof height==='number'&&Number.isFinite(height)&&height>=80&&height<=1600 ? height : undefined;
}

export function presentationSize(node={},size={}) {
  const bounded=(value,min,max,fallback)=>typeof value==='number'&&Number.isFinite(value)?Math.min(max,Math.max(min,Math.round(value))):fallback;
  return {...node.presentation,width:bounded(size.width,140,1000,cardWidth(node)),height:bounded(size.height,80,1600,cardHeight(node)||200)};
}

// This is a navigation limit, not a requested camera position. Leave a little
// room below a whole-board fit (including the largest current fit padding), so
// explicit Fit/Read can contain large source islands without moving any record.
export function canvasMinimumZoom(boxes=[],viewport={}) {
  const ordinaryMinimum=.1;
  if(!Number.isFinite(viewport.width)||!Number.isFinite(viewport.height)||viewport.width<=0||viewport.height<=0)return ordinaryMinimum;
  const valid=boxes.filter(box=>box&&[box.x,box.y,box.width,box.height].every(Number.isFinite)&&box.width>0&&box.height>0);
  if(!valid.length)return ordinaryMinimum;
  const width=Math.max(...valid.map(box=>box.x+box.width))-Math.min(...valid.map(box=>box.x));
  const height=Math.max(...valid.map(box=>box.y+box.height))-Math.min(...valid.map(box=>box.y));
  if(!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0)return ordinaryMinimum;
  return Math.max(1e-7,Math.min(ordinaryMinimum,.95*Math.min(viewport.width/(width*1.2),viewport.height/(height*1.2))));
}

function timestamp(value) {
  if (!value || typeof value!=='string') return null;
  const literal=value.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
  if(literal){
    const [,year,month,date]=literal.map(Number),check=new Date(Date.UTC(year,month-1,date));
    if(check.getUTCFullYear()!==year||check.getUTCMonth()!==month-1||check.getUTCDate()!==date)return null;
  }
  const date= new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00+08:00` : value);
  return Number.isFinite(+date) ? date : null;
}

export function shortDate(value) {
  const date=timestamp(value);
  return date ? date.toLocaleDateString('en-SG',{timeZone:'Asia/Singapore',day:'numeric',month:'short'}) : null;
}

export function dateInputValue(value) {
  const date=timestamp(value);
  if(!date)return '';
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Singapore',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date);
  const part=type=>parts.find(item=>item.type===type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function day(value) {
  const date=typeof value==='string' ? timestamp(value) : new Date(value);
  if (!date || !Number.isFinite(+date)) return null;
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Singapore',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date);
  const part=type=>parts.find(item=>item.type===type)?.value;
  return Date.UTC(Number(part('year')),Number(part('month'))-1,Number(part('day')))/86400000;
}

export function timingCue(node={}, now=Date.now()) {
  if (CLOSED_STATUSES.has(node.status)) return null;
  const field=timestamp(node.due_at) ? 'due_at' : timestamp(node.review_at) ? 'review_at' : null;
  if (!field) return null;
  const today=day(now),target=day(node[field]);
  if(today===null||target===null)return null;
  const delta=target-today, noun=field==='due_at' ? 'Due' : 'Review';
  const label=delta===0 ? `${noun} today` : delta===1 ? `${noun} tomorrow` : `${noun} ${shortDate(node[field])}`;
  return {field,value:node[field],label,overdue:delta<0,today:delta===0,days:delta};
}

export function cardSummary(node={},limit=225) {
  const value=String(node.display_summary||node.body||'').trim();
  const first=value.split(/\n\s*\n/)[0].replace(/\s+/g,' ');
  const chars=Array.from(first);
  return chars.length>limit ? `${chars.slice(0,limit-1).join('').trimEnd()}…` : first;
}

export function connectedIds(id,edges=[]) {
  const ids=new Set(id ? [id] : []);
  for (const edge of edges) {
    if(!id||!edge?.from_id||!edge?.to_id)continue;
    if(edge.from_id===id) ids.add(edge.to_id);
    if(edge.to_id===id) ids.add(edge.from_id);
  }
  return ids;
}

export function spaceThread(nodes=[],now=Date.now()) {
  const active=nodes.filter(node=>!CLOSED_STATUSES.has(node.status));
  const dated=active.filter(node=>timingCue(node,now)).sort((a,b)=>+timestamp(timingCue(a,now).value)-+timestamp(timingCue(b,now).value));
  // Dates and saved types are explicit; degree or a generated importance score
  // cannot silently decide which strategic question deserves attention.
  return dated[0] || active.find(node=>node.type==='strategy') || active.find(node=>node.type==='question') || active.find(node=>node.type==='goal') || null;
}

export function matchesLens(node={},lens='all',now=Date.now()) {
  if(lens==='strategy') return ['strategy','goal','hypothesis','decision','question'].includes(node.type);
  if(lens==='dated') return Boolean(timingCue(node,now));
  if(lens==='waiting') return node.status==='waiting';
  return true;
}

export function vacantPosition(origin,size,occupied=[],gap=32) {
  gap=Number.isFinite(gap)&&gap>=0?gap:32;
  const start={x:Number.isFinite(origin?.x)?origin.x:0,y:Number.isFinite(origin?.y)?origin.y:0};
  const width=Number.isFinite(size?.width)&&size.width>0?size.width:264,height=Number.isFinite(size?.height)&&size.height>0?size.height:208;
  const boxes=occupied.filter(box=>box&&[box.x,box.y,box.width,box.height].every(Number.isFinite)&&box.width>0&&box.height>0);
  const candidates=[start];
  for(const box of boxes){
    for(const x of [box.x-width-gap,box.x+box.width+gap]) for(const y of [start.y,box.y])candidates.push({x,y});
    for(const y of [box.y-height-gap,box.y+box.height+gap]) for(const x of [start.x,box.x])candidates.push({x,y});
  }
  // A clear position beyond the outermost record guarantees an option even in a
  // dense hand-arranged scene. Only the new card moves; existing boxes are read.
  candidates.push({x:Math.max(start.x,...boxes.map(box=>box.x+box.width))+gap,y:start.y});
  const clear=point=>boxes.every(box=>point.x+width+gap<=box.x||point.x>=box.x+box.width+gap||point.y+height+gap<=box.y||point.y>=box.y+box.height+gap);
  const point=candidates.filter(clear).sort((a,b)=>Math.hypot(a.x-start.x,a.y-start.y)-Math.hypot(b.x-start.x,b.y-start.y))[0]||start;
  return {x:Math.round(point.x),y:Math.round(point.y)};
}
