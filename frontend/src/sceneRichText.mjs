import {DEFAULT_TEXT_STYLE,TEXT_STYLE_KEYS} from './boardSceneModel.mjs';

const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
// Stable key order also lets equivalent adjacent runs merge after toggling.
const cleanStyle=style=>Object.fromEntries(TEXT_STYLE_KEYS.filter(key=>style?.[key]!==undefined).map(key=>[key,style[key]]));

export function normalizeTextRuns(text,runs=[]){
  const length=Array.from(text).length,points=new Set([0,length]);
  for(const run of runs){
    if(!Number.isSafeInteger(run.start)||!Number.isSafeInteger(run.end)||run.start<0||run.end<=run.start||run.end>length)throw Error('Text formatting is outside the current text.');
    points.add(run.start);points.add(run.end);
  }
  const cuts=[...points].sort((a,b)=>a-b),result=[];
  for(let i=0;i<cuts.length-1;i++){
    const start=cuts[i],end=cuts[i+1],style=Object.assign({},...runs.filter(run=>run.start<=start&&run.end>=end).map(run=>cleanStyle(run.style)));
    if(!Object.keys(style).length)continue;
    const last=result.at(-1);
    if(last&&last.end===start&&equal(last.style,style))last.end=end;else result.push({start,end,style});
  }
  return result;
}

export function textSegments(text,runs=[]){
  const chars=Array.from(text),normalized=normalizeTextRuns(text,runs),result=[];
  let cursor=0;
  for(const run of normalized){
    if(cursor<run.start)result.push({start:cursor,end:run.start,text:chars.slice(cursor,run.start).join(''),style:{}});
    result.push({...run,text:chars.slice(run.start,run.end).join('')});cursor=run.end;
  }
  if(cursor<chars.length||!result.length)result.push({start:cursor,end:chars.length,text:chars.slice(cursor).join(''),style:{}});
  return result;
}

export function formatTextRange(text,runs,start,end,patch){
  const length=Array.from(text).length;
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end>length||start>=end)throw Error('Select some text to format.');
  return normalizeTextRuns(text,[...runs,{start,end,style:cleanStyle(patch)}]);
}

export function selectedTextStyle(text,runs,start,end,base={}){
  const segments=textSegments(text,runs).filter(segment=>segment.start<end&&segment.end>start);
  if(!segments.length)return {};
  const styles=segments.map(segment=>({...DEFAULT_TEXT_STYLE,...base,...segment.style}));
  return Object.fromEntries(TEXT_STYLE_KEYS.map(key=>[key,styles.every(style=>style[key]===styles[0][key])?styles[0][key]:null]));
}

export function toggleTextRange(text,runs,start,end,key,base={}){
  const values={fontWeight:[700,400],fontStyle:['italic','normal'],textDecoration:['underline','none']};
  if(!values[key])throw Error('Choose a supported text emphasis.');
  // A mixed selection becomes uniformly on; an entirely active selection turns off.
  const segments=textSegments(text,runs).filter(segment=>segment.start<end&&segment.end>start);
  const active=segments.length>0&&segments.every(segment=>{
    const value=segment.style[key]??base[key]??DEFAULT_TEXT_STYLE[key];
    return key==='fontWeight'?Number(value)>=600:value===values[key][0];
  });
  return formatTextRange(text,runs,start,end,{[key]:values[key][active?1:0]});
}

export function replaceTextRange(text,runs,start,end,insertion){
  const chars=Array.from(text),insert=Array.from(insertion);
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end>chars.length||start>end)throw Error('The text selection is invalid.');
  const next=[...chars.slice(0,start),...insert,...chars.slice(end)].join(''),delta=insert.length-(end-start),mapped=[];
  const normalized=normalizeTextRuns(text,runs);
  // Collapsed typing continues the preceding character, including at the end of
  // a styled run. Replacements inherit the first selected character instead.
  const at=start===end&&start>0?start-1:start;
  const inherited=normalized.find(run=>run.start<=at&&run.end>at)?.style||{};
  for(const run of normalizeTextRuns(text,runs)){
    if(run.start<start)mapped.push({start:run.start,end:Math.min(run.end,start),style:run.style});
    if(run.end>end)mapped.push({start:Math.max(run.start,end)+delta,end:run.end+delta,style:run.style});
  }
  if(insert.length&&Object.keys(inherited).length)mapped.push({start,end:start+insert.length,style:inherited});
  return {text:next,runs:normalizeTextRuns(next,mapped)};
}

export function reconcileTextRuns(previous,next,runs,selection){
  const before=Array.from(previous),after=Array.from(next);
  // A known browser replacement range disambiguates repeated characters. A
  // longest-prefix diff alone can move formatting to the wrong identical word.
  if(selection){
    const {start,end}=selection,insertLength=after.length-before.length+end-start;
    if(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start>=0&&end>=start&&end<=before.length&&insertLength>=0&&
      before.slice(0,start).join('')===after.slice(0,start).join('')&&before.slice(end).join('')===after.slice(start+insertLength).join('')){
      return replaceTextRange(previous,runs,start,end,after.slice(start,start+insertLength).join('')).runs;
    }
  }
  let start=0,oldEnd=before.length,newEnd=after.length;
  while(start<oldEnd&&start<newEnd&&before[start]===after[start])start++;
  while(oldEnd>start&&newEnd>start&&before[oldEnd-1]===after[newEnd-1]){oldEnd--;newEnd--;}
  return replaceTextRange(previous,runs,start,oldEnd,after.slice(start,newEnd).join('')).runs;
}

export function textCss(style={}){
  const {fill,verticalAlign,...rest}=cleanStyle(style);
  return {...rest,...(fill?{color:fill==='none'?'transparent':fill}:{}),whiteSpace:'pre-wrap',overflowWrap:'anywhere'};
}

function textSelection(text,selection={start:0,end:0}){
  const length=Array.from(text).length;
  const bound=value=>Math.max(0,Math.min(length,Number.isSafeInteger(value)?value:0));
  const a=bound(selection.start),b=bound(selection.end);
  return {start:Math.min(a,b),end:Math.max(a,b),...(a!==b&&selection.backward?{backward:true}:{})};
}

const snapshot=draft=>({text:draft.text,runs:normalizeTextRuns(draft.text,draft.runs),selection:textSelection(draft.text,draft.selection)});
const snapshotUnits=draft=>draft.text.length+JSON.stringify(draft.runs).length;
// Draft history is RAM-only, bounded by both steps and approximate UTF-16 units.
// The current document is never discarded, even if it alone exceeds the budget.
export function createTextHistory(draft,{limit=100,maxUnits=2_000_000}={}){
  return {past:[],present:snapshot(draft),future:[],limit:Math.max(0,Math.floor(limit)),maxUnits:Math.max(0,maxUnits)};
}
function trimHistory(history){
  const past=[...history.past],future=[...history.future];
  let units=[...past,...future].reduce((sum,draft)=>sum+snapshotUnits(draft),0);
  while(past.length+future.length>history.limit||units>history.maxUnits){
    const removed=past.length?past.shift():future.pop();
    if(!removed)break;
    units-=snapshotUnits(removed);
  }
  return {...history,past,future};
}
export function recordTextEdit(history,draft,beforeSelection=history.present.selection){
  const present=snapshot(draft);
  if(present.text===history.present.text&&equal(present.runs,history.present.runs))return {...history,present};
  const previous={...history.present,selection:textSelection(history.present.text,beforeSelection)};
  return trimHistory({...history,past:[...history.past,previous],present,future:[]});
}
export function moveTextHistory(history,direction,selection=history.present.selection){
  const present={...history.present,selection:textSelection(history.present.text,selection)};
  if(direction==='undo'&&history.past.length)return trimHistory({...history,past:history.past.slice(0,-1),present:history.past.at(-1),future:[present,...history.future]});
  if(direction==='redo'&&history.future.length)return trimHistory({...history,past:[...history.past,present],present:history.future[0],future:history.future.slice(1)});
  return history;
}

const blockTags=new Set(['DIV','P','LI','UL','OL','BLOCKQUOTE','PRE','H1','H2','H3','H4','H5','H6']);
// One shared projection for reading AND restoring: UTF-16 DOM offsets, implicit
// block separators and empty-line caret positions all map to code-point offsets.
function editableTextMap(root){
  const positions=new WeakMap(),carets=[],parts=[];let total=0;
  const isBlock=node=>node?.nodeType===1&&blockTags.has(node.tagName);
  const ignored=node=>node.nodeType===8||['SCRIPT','STYLE'].includes(node.tagName);
  const placeholders=new WeakSet();
  function markPlaceholders(container){
    const leaves=[];
    function collect(node){
      if(ignored(node))return;
      if(isBlock(node)){markPlaceholders(node);leaves.push(node);}
      else if(node.nodeType===3){if(node.nodeValue)leaves.push(node);}
      else if(node.tagName==='BR'){
        if(node.hasAttribute('data-scene-placeholder'))placeholders.add(node);else leaves.push(node);
      }else for(const child of node.childNodes)collect(child);
    }
    for(const child of container.childNodes)collect(child);
    const last=leaves.at(-1);
    // Chrome's sole BR on an empty line, or second trailing BR, is a caret
    // placeholder, not an additional newline. Literal newlines stay untouched.
    if(last?.tagName==='BR'&&(leaves.length===1||leaves.at(-2)?.tagName==='BR'))placeholders.add(last);
  }
  markPlaceholders(root);
  const point=(node,offset)=>({node,offset});
  function visit(node){
    if(node.nodeType===3){
      const start=total,boundaries=[0];let utf16=0;
      for(const char of node.nodeValue){
        carets[total]=point(node,utf16);parts.push(char);total++;utf16+=char.length;boundaries.push(utf16);
      }
      carets[total]=point(node,utf16);positions.set(node,{start,boundaries});return;
    }
    if(node.nodeType!==1||ignored(node))return;
    if(node.tagName==='BR'){
      const parent=node.parentNode,index=Array.prototype.indexOf.call(parent.childNodes,node);
      carets[total]=point(parent,index);positions.set(node,{boundaries:[total]});
      if(!placeholders.has(node)){parts.push('\n');total++;carets[total]=point(parent,index+1);}
      return;
    }
    const boundaries=[total];carets[total]??=point(node,0);
    let previous=null;
    for(const [index,child] of [...node.childNodes].entries()){
      boundaries[index]=total;
      const hasFlow=!ignored(child)&&(child.nodeType===1||child.nodeType===3&&child.nodeValue.length>0);
      if(hasFlow&&previous&&(isBlock(previous)||isBlock(child))){
        parts.push('\n');total++;carets[total]=point(child,0);
      }
      visit(child);boundaries[index+1]=total;
      if(hasFlow)previous=child;
    }
    positions.set(node,{boundaries});carets[total]??=point(node,node.childNodes.length);
  }
  visit(root);
  function offset(container,index){
    const entry=positions.get(container);if(!entry)return null;
    if(container.nodeType!==3)return entry.boundaries[index]??null;
    // A malformed mid-surrogate caret snaps down; never split a code point.
    let low=0,high=entry.boundaries.length-1;
    while(low<high){const mid=Math.ceil((low+high)/2);if(entry.boundaries[mid]<=index)low=mid;else high=mid-1;}
    return entry.start+low;
  }
  return {text:parts.join(''),offset,locate:value=>carets[Math.max(0,Math.min(total,Math.floor(value)||0))]||point(root,0)};
}

export function readEditableText(root){
  if(!root)return {text:'',range:null};
  const map=editableTextMap(root),selection=root.ownerDocument.getSelection();let range=null;
  if(selection?.rangeCount&&root.contains(selection.anchorNode)&&root.contains(selection.focusNode)){
    const anchor=map.offset(selection.anchorNode,selection.anchorOffset),focus=map.offset(selection.focusNode,selection.focusOffset);
    if(anchor!==null&&focus!==null)range={start:Math.min(anchor,focus),end:Math.max(anchor,focus),...(anchor>focus?{backward:true}:{})};
  }
  return {text:map.text,range};
}

export function restoreTextSelection(root,start,end=start,backward=false){
  if(!root)return;
  const map=editableTextMap(root),first=map.locate(Math.min(start,end)),last=map.locate(Math.max(start,end));
  const selection=root.ownerDocument.getSelection();if(!selection)return;
  if(selection.setBaseAndExtent){
    const [anchor,focus]=backward?[last,first]:[first,last];
    selection.setBaseAndExtent(anchor.node,anchor.offset,focus.node,focus.offset);
  }else{
    const range=root.ownerDocument.createRange();range.setStart(first.node,first.offset);range.setEnd(last.node,last.offset);
    selection.removeAllRanges();selection.addRange(range);
  }
}
