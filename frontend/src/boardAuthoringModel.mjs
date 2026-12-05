import {BOARD_FORMS} from './boardModel.mjs';
import {isFigmaSourceObject} from './figmaBoardLayout.mjs';

export const IMAGE_TYPES=['image/png','image/jpeg','image/webp'];
export const MAX_IMAGE_BYTES=2*1024*1024;
export const FORM_LABELS={annotation:'Text',paper:'Paper',image:'Image',landmark:'Logo',portrait:'Portrait',commitment:'Commitment',record:'Record'};

// Called only on Working; the backend snapshots source content on first edit.
export function canAuthorNode(node){
  return Boolean(node?.id&&node.type!=='source'&&node.status!=='archived');
}

export function canArchiveNode(node){
  // Archiving a source would also hide it from Original; copies can be archived.
  return canAuthorNode(node)&&!isFigmaSourceObject(node);
}

export function authoringDraft(node={}){
  return {title:node.title||'',body:node.body||'',color:node.color||'amber',
    form:node.presentation?.form||'',fit:node.presentation?.fit||'',
    width:node.presentation?.width??'',height:node.presentation?.height??'',
    image_url:node.image_url||'',image_data:node.image_data||''};
}

export function draftFields(draft){
  if(!draft.title.trim()||Array.from(draft.title).length>1000)throw Error('Enter a title of at most 1,000 characters.');
  if(Array.from(draft.body).length>200000)throw Error('Keep the body within 200,000 characters.');
  const presentation={};
  if(draft.form){if(!BOARD_FORMS.includes(draft.form))throw Error('Choose an existing board form.');presentation.form=draft.form;}
  if(draft.fit){if(!['contain','cover'].includes(draft.fit))throw Error('Choose a supported image fit.');presentation.fit=draft.fit;}
  for(const [field,min,max] of [['width',140,1000],['height',80,1600]]){
    if(draft[field]==='')continue;
    const value=Number(draft[field]);
    if(!Number.isFinite(value)||value<min||value>max)throw Error(`${field==='width'?'Width':'Height'} must be between ${min} and ${max}. Leave it blank for automatic size.`);
    presentation[field]=value;
  }
  return {title:draft.title,body:draft.body,color:draft.color,presentation,image_url:draft.image_url,image_data:draft.image_data};
}

export function editorPatch(node,draft){
  const fields=draftFields(draft),initial=draftFields(authoringDraft(node)),patch={};
  for(const key of Object.keys(fields))if(JSON.stringify(fields[key])!==JSON.stringify(initial[key]))patch[key]=fields[key];
  // A stale curated summary must not conceal an explicit body edit.
  if('body' in patch&&node.display_summary)patch.display_summary='';
  return patch;
}

export function duplicatePayload(node,position){
  const payload={};
  for(const field of ['type','title','body','color','image_url','image_data','sensitivity','space','tags','source_ids','citations']){
    if(node[field]!==undefined)payload[field]=structuredClone(node[field]);
  }
  payload.presentation=draftFields(authoringDraft(node)).presentation;
  payload.title=`${node.title.slice(0,990)} — copy`;
  payload.status='draft';
  // Copying is not endorsement; never inherit the caller's default actor.
  payload.asserted_by=node.asserted_by??'unknown';
  // Omit identity, editorship, confirmation, supersession, figma_original,
  // Figma provenance and import-managed metadata; source references stay linked.
  return {...payload,...position};
}

export function requireSavedNode(saved,previous=null){
  if(!saved?.id||!Number.isSafeInteger(saved.revision)||saved.revision<1||
    (previous&&(saved.id!==previous.id||saved.revision<=previous.revision))){
    throw Error('No valid saved revision was returned. Check the board before retrying; the write may have completed.');
  }
  return saved;
}

const snapshot=(node,keys)=>Object.fromEntries(keys.map(key=>[key,node[key]??(key==='presentation'?{}:key==='status'?'active':'')]));
export function emptyAuthoringHistory(){return {undo:[],redo:[]};}
export function rememberAuthoring(history,kind,before,saved,keys=[]){
  requireSavedNode(saved,before);
  // A later explicit edit can follow an outside writer. Do not let older undo
  // entries cross that revision boundary and overwrite someone else's changes.
  const prior=history.undo.filter(entry=>entry.current.id!==saved.id||entry.current.revision===before?.revision)
    .map(entry=>entry.current.id===saved.id?{...entry,current:saved}:entry);
  const fields=kind==='edit'?keys:['status'];
  return {undo:[...prior,{kind,current:saved,before:before?snapshot(before,fields):null,after:snapshot(saved,fields)}].slice(-20),redo:[]};
}
export function planAuthoringHistory(history,direction,nodes){
  const entry=history[direction].at(-1);
  if(!entry)return null;
  const current=entry.current,live=nodes.find(node=>node.id===current.id);
  if(live&&live.revision>current.revision)throw Error('This record changed outside the board editor. Undo/redo stopped to protect that revision.');
  const archive=(entry.kind==='create'&&direction==='undo')||(entry.kind==='archive'&&direction==='redo');
  return {entry,action:archive?'archive':'update',payload:archive?current:{id:current.id,revision:current.revision,...(direction==='undo'?entry.before:entry.after)}};
}
export function completeAuthoringHistory(history,direction,plan,saved){
  requireSavedNode(saved,plan.entry.current);
  if(history[direction].at(-1)!==plan.entry)throw Error('The board edit history changed. No undo was recorded.');
  const other=direction==='undo'?'redo':'undo';
  const next={...history,[direction]:history[direction].slice(0,-1),[other]:[...history[other],plan.entry]};
  for(const stack of ['undo','redo'])next[stack]=next[stack].map(entry=>entry.current.id===saved.id?{...entry,current:saved}:entry);
  return next;
}

export function readBoardImage(file,{signal,Reader=globalThis.FileReader}={}){
  return new Promise((resolve,reject)=>{
    if(!file||!IMAGE_TYPES.includes(file.type)){reject(Error('Choose a PNG, JPEG or WebP image.'));return;}
    if(!file.size||file.size>MAX_IMAGE_BYTES){reject(Error('Choose a non-empty image no larger than 2 MB.'));return;}
    if(signal?.aborted){reject(Error('Image reading was cancelled.'));return;}
    let reader;
    const finish=(error,value)=>{
      signal?.removeEventListener('abort',abort);
      if(reader)reader.onload=reader.onerror=reader.onabort=null;
      error?reject(error):resolve(value);
    };
    const abort=()=>{if(reader?.readyState===1)reader.abort();finish(Error('Image reading was cancelled.'));};
    try{
      reader=new Reader();
      reader.onerror=()=>finish(Error('The image could not be read. Choose the file again.'));
      reader.onabort=()=>finish(Error('Image reading was cancelled.'));
      reader.onload=()=>{
        const value=reader.result;
        if(typeof value!=='string'||!value.startsWith(`data:${file.type};base64,`)||!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)){
          finish(Error('The file did not produce a supported image.'));return;
        }
        finish(null,value);
      };
      signal?.addEventListener('abort',abort,{once:true});
      reader.readAsDataURL(file);
    }catch{finish(Error('The image could not be read. Choose the file again.'));}
  });
}

export function boardShortcut(event,surface){
  const target=event.target;
  if(event.defaultPrevented||event.isComposing||event.repeat||!surface?.contains(target)||!surface.contains(surface.ownerDocument.activeElement)||
    target?.isContentEditable||target?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]'))return null;
  const key=event.key.toLowerCase(),command=event.metaKey||event.ctrlKey;
  if(event.altKey)return null;
  if(command){
    if(key==='z')return event.shiftKey?'redo':'undo';
    if(!event.shiftKey&&key==='y')return 'redo';
    if(!event.shiftKey&&key==='d')return 'duplicate';
    return null;
  }
  if(event.shiftKey)return null;
  return {t:'text',n:'note',i:'image',f2:'edit',delete:'archive',backspace:'archive'}[key]||null;
}
