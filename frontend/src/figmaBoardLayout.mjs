// Read-only original-layout projection. Source records, working coordinates,
// source links and revisions remain untouched; Working restores those records.
import {FIGMA_REFERENCE_FILE,FIGMA_TEXT_GROUPS,FIGMA_NATIVE_LINES} from './figmaBoardReference.mjs';
import {sourceDiagramConnection} from './sourceDiagramEdges.mjs';

const nativeMethods=new Set(['native-text','native-figma-text']);
const textStyles=new Map(Object.entries(FIGMA_TEXT_GROUPS).flatMap(([group,ids])=>{
  const [size,align,vertical,style]=group.split('|');
  const value=Object.freeze({fontFamily:'Instrument Serif',fontSize:Number(size),letterSpacing:.09*Number(size),textAlign:align.toLowerCase(),vertical:vertical.toLowerCase(),fontStyle:style==='Italic'?'italic':'normal',color:'#ffffff'});
  return ids.map(id=>[id,value]);
}));
const nativeLines=new Map(FIGMA_NATIVE_LINES.map(line=>[line.id,line]));
const archivedWorkingObjectCount=299;
const imageOf=node=>node?.image_url||node?.image_data;
const bounded=value=>typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=10_000_000;

export function figmaSourceGeometry(node){
  const source=node?.figma_provenance,box=source?.raw_geometry;
  if(source?.file_key!==FIGMA_REFERENCE_FILE||!source.node_id||!box||!['x','y','w','h'].every(key=>bounded(box[key]))||box.w<=0||box.h<=0)return null;
  return {x:box.x,y:box.y,width:box.w,height:box.h};
}

// Replace both image slots so Working pixels never leak into Original.
export function figmaSourceRecord(node){
  const original=node?.figma_original;
  return original?{...node,title:original.title,body:original.body,image_url:original.image_url,image_data:original.image_data}:node;
}

export function figmaSourceText(node){
  const source=node?.figma_provenance,record=figmaSourceRecord(node);
  return String(source?.raw_type).toLowerCase()==='text'&&nativeMethods.has(source?.text_method)&&typeof record.body==='string'?record.body:null;
}

export function isFigmaSourceObject(node){
  return Boolean(figmaSourceGeometry(node)&&(imageOf(figmaSourceRecord(node))||figmaSourceText(node)!==null));
}

export function figmaSourceTextStyle(node){
  return textStyles.get(node?.figma_provenance?.node_id)||{fontFamily:'Instrument Serif',fontSize:15,letterSpacing:1.35,textAlign:'left',vertical:'center',fontStyle:'normal',color:'#ffffff'};
}

export function figmaSourceFlowGeometry(node){
  const box=figmaSourceGeometry(node);
  return box?{position:{x:box.x,y:box.y},style:{width:box.width,height:box.height}}:null;
}

// Only an archived, recovered source drawing is eligible. Ordinary semantic or
// proposed links stay in Working. No graph edge is deleted or reclassified.
export function figmaOriginalEdges(nodes=[],edges=[]){
  const ids=new Set(nodes.filter(isFigmaSourceObject).map(node=>node.id));
  return edges.filter(edge=>edge?.status!=='archived'&&ids.has(edge.from_id)&&ids.has(edge.to_id)&&sourceDiagramConnection(edge));
}

export function figmaOriginalLineSegments(nodes=[],edges=[]){
  const found=new Set(),segments=[];
  for(const edge of figmaOriginalEdges(nodes,edges)){
    const diagram=sourceDiagramConnection(edge);
    for(const id of diagram.rawIds){
      if(found.has(id))continue;
      const line=nativeLines.get(id);if(!line)continue;
      found.add(id);
      const radians=line.rotation*Math.PI/180;
      segments.push({id,edgeId:edge.id,source:edge.from_id,target:edge.to_id,
        sourceX:line.x,sourceY:line.y,targetX:line.x+Math.cos(radians)*line.length,targetY:line.y-Math.sin(radians)*line.length,
        strokeWidth:line.strokeWidth||1,markerStart:diagram.markerStart,markerEnd:diagram.markerEnd});
    }
  }
  return segments;
}

// Full original view may show all source strokes as drawings, including the
// four whose semantic attachment was deliberately unresolved. This is not an
// edge projection: it creates no relationship, hit target or editable record.
// A partial or privacy-filtered source set must never reveal omitted strokes.
export function figmaOriginalDrawingSegments(nodes=[],{filter='all',query=''}={}){
  if(filter!=='all'||String(query).trim()||nodes.length!==archivedWorkingObjectCount||!nodes.every(isFigmaSourceObject))return [];
  const rawIds=new Set(nodes.map(node=>node.figma_provenance.node_id));
  if(rawIds.size!==archivedWorkingObjectCount)return [];
  return FIGMA_NATIVE_LINES.map(line=>{
    const radians=line.rotation*Math.PI/180;
    return {id:line.id,sourceX:line.x,sourceY:line.y,
      targetX:line.x+Math.cos(radians)*line.length,targetY:line.y-Math.sin(radians)*line.length,strokeWidth:line.strokeWidth||1};
  });
}
