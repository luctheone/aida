// A read-only view of an archived source, not a new semantic interpretation.
const REFERENCE_TYPES=new Set(['vector','line','star','frame','connector','ellipse','polygon']);
const NATIVE_METHODS=new Set(['native-text','native-figma-text']);
const METHOD_LABELS={
  'native-text':'Native Figma text',
  'native-figma-text':'Native Figma text',
  'manual-transcription':'Manual transcription',
  manual:'Manual transcription',
  'ocr-unverified':'OCR · unverified',
  ocr:'OCR · unverified',
  'assistant-curation':'Assistant curation',
  'figma-name-prefix-unverified':'Node label · possibly truncated',
  none:'No text extraction',
};
const IMAGE_LABELS={embedded:'Image preserved on the board','not-required-native-text':'Native text · no image needed',
  'missing-path':'Image not captured','missing-file':'Image file unavailable','explicitly-omitted':'Archive only'};
const object=value=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const text=value=>typeof value==='string'?value:'';

export function safeFigmaObjectUrl(value,fileKey,nodeId){
  if(typeof value==='string'){
    try{
      const url=new URL(value);
      if(url.protocol==='https:'&&!url.username&&!url.password&&(url.hostname==='figma.com'||url.hostname.endsWith('.figma.com')))return url.href;
    }catch{}
  }
  return /^[\w-]{1,200}$/.test(fileKey||'')&&/^[\w:;-]{1,200}$/.test(nodeId||'')
    ?`https://www.figma.com/design/${fileKey}?node-id=${encodeURIComponent(nodeId.replaceAll(':','-'))}`:null;
}

function isoDate(value){
  return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value)&&Number.isFinite(Date.parse(value))?value:null;
}

// DOM rectangles share one viewport origin; offsetTop may use a different parent.
export function archiveIndexScrollTop({scrollTop,clientHeight,parentTop,itemTop,itemBottom}){
  if(![scrollTop,clientHeight,parentTop,itemTop,itemBottom].every(Number.isFinite)||clientHeight<=0)return scrollTop;
  const top=itemTop-parentTop,bottom=itemBottom-parentTop;
  if(top<0)return Math.max(0,scrollTop+top);
  if(bottom>clientHeight)return Math.max(0,scrollTop+bottom-clientHeight);
  return scrollTop;
}

function acceptedSourceDiagrams(archive){
  const arrows=archive.source_diagram_recovery?.arrows;
  return new Set((Array.isArray(arrows)?arrows:[]).filter(arrow=>{
    const proposal=arrow?.working_edge_proposal;
    return typeof arrow?.raw_id==='string'&&arrow.review?.accepted_for_source_diagram===true
      &&object(proposal)&&typeof proposal.id==='string'&&proposal.id.length>0
      &&typeof proposal.from_id==='string'&&typeof proposal.to_id==='string'
      &&proposal.from_id!==proposal.to_id
      &&proposal.source_diagram?.native_node_id===arrow.raw_id;
  }).map(arrow=>arrow.raw_id));
}

export function parseFigmaArchive(content){
  try{
    if(typeof content!=='string'||content.length>6_000_000)throw Error('invalid');
    const archive=JSON.parse(content),manifest=archive?.manifest;
    if(!object(archive)||!object(manifest)||!Array.isArray(manifest.nodes)||manifest.nodes.length>10000)throw Error('invalid');
    const supplied=object(archive.curation)?archive.curation:{};
    const curation=object(supplied.overrides)?supplied.overrides:supplied;
    const coverage=new Map((Array.isArray(archive.coverage)?archive.coverage:[]).filter(object).map(row=>[row.id,row]));
    const assets=new Map((Array.isArray(archive.asset_assessments)?archive.asset_assessments:[]).filter(object).map(row=>[row.raw_id,row]));
    const sourceDiagrams=acceptedSourceDiagrams(archive);
    const seen=new Set();
    const objects=manifest.nodes.map(raw=>{
      if(!object(raw)||typeof raw.id!=='string'||!raw.id||seen.has(raw.id))throw Error('invalid');
      seen.add(raw.id);
      const override=object(curation[raw.id])?curation[raw.id]:{};
      const row=coverage.get(raw.id)||{},asset=assets.get(raw.id)||{};
      const kind=text(raw.type).toLowerCase()||'object';
      const method=text(override.text_method)||text(row.text_method)||(kind==='text'?'figma-name-prefix-unverified':'none');
      const body=typeof override.body==='string'?override.body:'';
      const title=text(override.title)||text(raw.name)||`Figma object ${raw.id}`;
      const role=['content','reference','omit'].includes(row.role)?row.role
        :['content','reference','omit'].includes(override.board_role)?override.board_role
        :REFERENCE_TYPES.has(kind)?'reference':'content';
      const sourceDiagram=sourceDiagrams.has(raw.id);
      const archiveOnly=!sourceDiagram&&(role==='omit'||row.visual===false);
      const status=text(row.image_status)||text(asset.status);
      const name=text(raw.name);
      const roleLabel=sourceDiagram?'Working source diagram':archiveOnly?'Archive only':role==='reference'?'Reference layer':'Working canvas';
      return {id:raw.id,title,body,name,kind,role,archiveOnly,sourceDiagram,
        roleLabel,
        method,methodLabel:METHOD_LABELS[method]||'Extraction method not recorded',nativeText:NATIVE_METHODS.has(method),
        hasBody:Boolean(body.trim()),space:text(override.space),
        imageLabel:IMAGE_LABELS[status]||'Image capture not recorded',
        sourceUrl:safeFigmaObjectUrl(raw.source_node_url,manifest.file_key,raw.id),
        searchText:[raw.id,title,body,name,kind,role,roleLabel,text(override.space),METHOD_LABELS[method]||''].join('\n').toLocaleLowerCase('en')};
    });
    return {objects,capturedAt:isoDate(archive.captured_at)||isoDate(manifest.captured_at)||isoDate(manifest.source_capture?.captured_at),
      statementAt:isoDate(archive.statement_time),error:null};
  }catch{
    // Do not fall back to displaying raw JSON: it contains private asset paths.
    return {objects:[],capturedAt:null,statementAt:null,error:'This archive cannot be read in the object viewer.'};
  }
}

export function filterFigmaArchive(objects,query=''){
  const terms=String(query).trim().toLocaleLowerCase('en').split(/\s+/).filter(Boolean);
  return terms.length?objects.filter(item=>terms.every(term=>item.searchText.includes(term))):objects;
}
