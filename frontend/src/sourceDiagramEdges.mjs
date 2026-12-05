// A source drawing records an observed line, not a verified social relationship.
const object=value=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const id=value=>typeof value==='string'&&value.trim()&&value.length<=300?value:null;
const ids=value=>Array.isArray(value)?value.map(id).filter(Boolean):[];

export function sourceDiagramAnnotation(edge,limit=64){
  const raw=edge?.source_diagram?.annotation_text;
  const parts=typeof raw==='string'?[raw]:Array.isArray(raw)?raw.filter(value=>typeof value==='string'):[];
  const value=parts.filter(part=>part.length).join(' · ');
  const maximum=Number.isInteger(limit)&&limit>0&&limit<=1000?limit:64;
  const chars=Array.from(value);
  return chars.length>maximum?`${chars.slice(0,maximum-1).join('')}…`:value;
}

function arrowMarker(value,fallback){
  if(value===undefined)return fallback;
  if(value===null||value===false)return null;
  const name=String(value).replace(/[\s_-]/g,'').toLowerCase();
  if(['none','false',''].includes(name))return null;
  if(['arrow','linearrow','openarrow','arrowlines'].includes(name))return 'arrow';
  if(['arrowclosed','trianglearrow','filledarrow','closedarrow','arrowequilateral','trianglefilled'].includes(name))return 'arrowclosed';
  return null;
}

function supplied(diagram,keys){
  const key=keys.find(key=>Object.hasOwn(diagram,key));
  return key===undefined?undefined:diagram[key];
}

export function sourceDiagramConnection(edge){
  const diagram=edge?.source_diagram;
  if(!object(diagram))return null;
  const rawId=id(diagram.native_node_id)||id(diagram.raw_id);
  if(!rawId)return null;
  return {rawId,rawIds:[...new Set([rawId,...ids(diagram.native_node_ids)])],annotationRawIds:[...new Set(ids(diagram.annotation_raw_ids))],
    annotationText:sourceDiagramAnnotation(edge,240),
    sourceId:id(diagram.archive_source_id)||id(diagram.source_archive_id)||id(diagram.source_id)
      ||(Array.isArray(edge.source_ids)?edge.source_ids.map(id).find(Boolean):null)||null,
    markerStart:arrowMarker(supplied(diagram,['marker_start','arrowhead_start','start_arrowhead']),null),
    markerEnd:arrowMarker(supplied(diagram,['marker_end','arrowhead_end','end_arrowhead']),'arrowclosed')};
}

export function sourceDiagramEdgePresentation(edge,{linked=false,selected=false}={}){
  const diagram=sourceDiagramConnection(edge);
  if(!diagram)return null;
  // Exact default only: a user's edited/capitalized label remains visible.
  const label=edge.label==='source diagram'?undefined:edge.label;
  const stroke=linked?'#a9abad':selected?'#606266':'#8a8d90';
  const marker=type=>type?{type,width:10,height:10,color:stroke}:undefined;
  const annotationText=sourceDiagramAnnotation(edge);
  return {label,className:'relationship-source-diagram',
    annotationText,
    ariaLabel:`Source diagram connection; meaning untyped; ${label?`label: ${label}; `:''}${annotationText?`Source annotation, uninterpreted: ${annotationText}; `:''}native Figma object ${diagram.rawId}`,
    style:{stroke,strokeWidth:linked?1.2:.85,strokeDasharray:'2 5',opacity:selected&&!linked?.38:.76},
    labelStyle:{fill:linked?'#b4b6b8':'#95989b',fontSize:11,fontFamily:'inherit'},
    markerStart:marker(diagram.markerStart),markerEnd:marker(diagram.markerEnd)};
}
