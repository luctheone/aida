import React,{useLayoutEffect,useRef,useState} from 'react';
import {exportSceneJSON,exportSceneSVG,validateSceneInterchange,interchangeCodec as codec} from './boardSceneInterchange.mjs';
import {descendants,sceneHierarchy,sceneContent} from './boardSceneModel.mjs';
import pluginManifest from '../../tools/figma-board-plugin/manifest.json?raw';
import pluginCode from '../../tools/figma-board-plugin/code.js?raw';
import pluginUI from '../../tools/figma-board-plugin/ui.html?raw';

const pluginFiles={'manifest.json':pluginManifest,'code.js':pluginCode,'ui.html':pluginUI};

// Resolve images only at the consented download boundary.
function exportImageURL(source){
  const invalid=()=>{throw Error('Export images must use literal same-origin URLs without credentials, controls or backslashes.');};
  if(typeof source!=='string'||!source||source!==source.trim()||/[\\\u0000-\u0020\u007f-\u009f]/.test(source))invalid();
  try{if(/[\\\u0000-\u001f\u007f-\u009f]/.test(decodeURIComponent(source)))invalid();}catch{invalid();}
  const origin=window.location.origin;
  // Do not let the URL parser repair an alternate authority (e.g. 127.1).
  const authority=source.match(/^(?:https?:)?\/\/[^/?#]+/)?.[0];
  if(source.startsWith('//')?authority!==`//${window.location.host}`:/^[A-Za-z][A-Za-z0-9+.-]*:/.test(source)&&authority!==origin)invalid();
  let url;try{url=new URL(source,`${origin}/`);}catch{invalid();}
  if(url.origin!==origin||!['http:','https:'].includes(url.protocol)||url.username||url.password)invalid();
  return url.href;
}

async function embedExportImages(items,nodes,assets,controller,guard){
  const pending=new Map(),resolved=new Map(),seen=new Set();let payloadBytes=0;
  function account(data){
    if(seen.has(data))return;
    codec.bitmap(data);seen.add(data);payloadBytes+=data.length;
    if(payloadBytes>codec.MAX_BYTES)throw Error('Interchange exceeds 8 MiB.');
  }
  for(const item of items){
    if(item.deleted||item.kind!=='image')continue;
    const content=sceneContent(item,nodes,assets);
    if(content.missing)throw Error('Canonical content is missing; export refused.');
    if(content.node?.image_url&&!content.image.startsWith('data:'))pending.set(item.node_id,exportImageURL(content.image));
    else account(content.image);
  }
  for(const [id,url] of pending){
    guard();
    let data=resolved.get(url);
    if(!data){
      const response=await fetch(url,{signal:controller.signal,mode:'same-origin',credentials:'same-origin',redirect:'error',cache:'no-store'});
      guard();
      const mime=(response.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
      if(!response.ok||response.redirected||response.type==='opaqueredirect'||new URL(response.url).origin!==window.location.origin)throw Error('Local image could not be exported without a redirect.');
      if(!['image/png','image/jpeg','image/webp'].includes(mime))throw Error('Local images must be PNG, JPEG or WebP with a matching MIME type.');
      const prefix=`data:${mime};base64,`,chunks=[];let length=0;
      function budget(size){
        if(size>codec.MAX_IMAGE_BYTES)throw Error('Image exceeds the 2 MiB limit.');
        if(payloadBytes+prefix.length+Math.ceil(size/3)*4>codec.MAX_BYTES)throw Error('Interchange exceeds 8 MiB.');
      }
      const declared=Number(response.headers.get('content-length'));if(Number.isFinite(declared)&&declared>0)budget(declared);
      const reader=response.body?.getReader();if(!reader)throw Error('Local image response has no readable body.');
      try{
        while(true){
          const chunk=await reader.read();guard();if(chunk.done)break;
          length+=chunk.value.byteLength;budget(length);chunks.push(chunk.value);
        }
      }catch(failure){controller.abort();throw failure;}
      finally{reader.releaseLock();}
      const bytes=new Uint8Array(length);let offset=0;
      for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
      data=prefix+codec.encodeBase64(bytes);account(data);resolved.set(url,data);
    }
    // URL pixels win over a possibly different embedded fallback, just as on canvas.
    nodes.set(id,{...nodes.get(id),image_url:null,image_data:data});
  }
  guard();
}

function downloadFile(content,name,type){
  const url=URL.createObjectURL(new Blob([content],{type})),link=document.createElement('a');
  link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export default function SceneInterchangePanel({items,nodes,assets,selected,sensitivity,busy,onImport,onClose,onSaveFile}){
  const [preview,setPreview]=useState(null),[error,setError]=useState(''),[losses,setLosses]=useState([]),[plain,setPlain]=useState(false),[protectedContent,setProtectedContent]=useState(false),[scope,setScope]=useState('board'),[reading,setReading]=useState(false),[resolving,setResolving]=useState(false),[saved,setSaved]=useState(null);
  const native=window.aidaDesktop?.isNative===true;
  const alive=useRef(false),ticket=useRef(0),exportJob=useRef(null);
  // Layout cleanup cancels downloads before a changed scope can paint.
  useLayoutEffect(()=>{
    alive.current=true;setResolving(false);setPlain(false);setProtectedContent(false);setReading(false);setSaved(null);
    return()=>{alive.current=false;ticket.current++;exportJob.current?.abort();exportJob.current=null;};
  },[items,nodes,assets,sensitivity,busy]);
  async function choose(event){
    const file=event.target.files?.[0];event.target.value='';if(!file||exportJob.current||busy||reading)return;
    const current=++ticket.current;setReading(true);setError('');setPreview(null);
    try{
      if(file.size>8*1024*1024)throw Error('Choose an AIDA scene JSON file no larger than 8 MB.');
      const data=validateSceneInterchange(await file.text());
      if(alive.current&&ticket.current===current)setPreview({data,name:file.name});
    }catch(failure){if(alive.current&&ticket.current===current)setError(failure.message);}
    finally{if(alive.current&&ticket.current===current)setReading(false);}
  }
  async function deliver(kind,send){
    if(!alive.current||!plain||busy||reading||exportJob.current)return;
    const current=++ticket.current,controller=new AbortController(),confirmSensitive=protectedContent,exportScope=scope;
    exportJob.current=controller;setResolving(true);setError('');setSaved(null);
    const isCurrent=()=>alive.current&&ticket.current===current&&exportJob.current===controller;
    const guard=()=>{if(!isCurrent()||controller.signal.aborted)throw new DOMException('Export cancelled.','AbortError');};
    try{
      const included=descendants(items,selected),hierarchy=sceneHierarchy(items);
      const chosen=exportScope==='selection'?items.filter(item=>included.has(item.id)).map(item=>{
        const flags=hierarchy.effective.get(item.id),parentIncluded=included.has(item.parent_id);let opacity=item.opacity;
        if(!parentIncluded){let parent=hierarchy.byId.get(item.parent_id);while(parent){opacity*=parent.opacity;parent=hierarchy.byId.get(parent.parent_id);}}
        return {...item,parent_id:parentIncluded?item.parent_id:null,sensitivity:flags.sensitivity,visible:flags.visible,locked:flags.locked,opacity};
      }):items;
      if(!chosen.length)throw Error('Select objects to export.');
      const snapshot=structuredClone({items:chosen,nodes:new Map(chosen.filter(item=>nodes.has(item.node_id)).map(item=>[item.node_id,nodes.get(item.node_id)])),assets:new Map(chosen.filter(item=>assets.has(item.asset_id)).map(item=>[item.asset_id,assets.get(item.asset_id)]))});
      await embedExportImages(snapshot.items,snapshot.nodes,snapshot.assets,controller,guard);
      guard();
      const options={nodes:snapshot.nodes,assets:snapshot.assets,sensitivity,confirmSensitive};
      // The unchanged codec still enforces sensitive consent and the wire budget.
      const result=kind==='svg'?exportSceneSVG(snapshot.items,options):exportSceneJSON(snapshot.items,options),content=result.svg||result.json;
      if(codec.byteLength(content)>codec.MAX_BYTES)throw Error('Export exceeds 8 MiB.');
      guard();
      await send(content);
      guard();
      setLosses(result.losses);setError('');setPlain(false);setProtectedContent(false);
    }catch(failure){if(isCurrent()&&failure.name!=='AbortError')setError(failure.message);}
    finally{controller.abort();if(isCurrent()){exportJob.current=null;setResolving(false);}}
  }
  const download=kind=>deliver(kind,content=>downloadFile(content,`aida-board.${kind==='svg'?'svg':'scene.json'}`,kind==='svg'?'image/svg+xml':'application/json'));
  const save=kind=>deliver(kind,async content=>{
    const value=await onSaveFile(kind,content);
    if(!alive.current)throw new DOMException('Export cancelled.','AbortError');
    setSaved(value);
  });
  async function importPreview(){
    if(!preview||busy||reading||exportJob.current)return;
    setError('');
    try{if(await onImport(preview.data)){setPreview(null);setLosses([]);}}
    catch(failure){if(alive.current)setError(failure.message);}
  }
  return <aside className="scene-interchange" aria-label="Import and export board">
    <header><strong>Local interchange</strong><button onClick={()=>{exportJob.current?.abort();onClose();}} disabled={busy} aria-label="Close interchange">Close</button></header>
    <div className="scene-interchange-scroll">
      <p>Editable scene JSON preserves text, drawings, images, groups and geometry. Original and existing memories are never replaced by an import.</p>
      <h4>Import</h4>
      <label className="scene-file-picker">Choose scene JSON<input type="file" accept=".json,application/json" onChange={choose} disabled={busy||reading||resolving}/></label>
      {reading&&<p role="status">Reading local file…</p>}
      {preview&&<div className="scene-import-preview"><strong>{preview.name}</strong><p>{preview.data.items.length} visual objects · {preview.data.assets.length} embedded images</p><p>Added as new visual objects, with new IDs. No facts are asserted and no existing records are overwritten. One undo removes the import.</p>{preview.data.losses.length>0&&<ul>{preview.data.losses.map((loss,index)=><li key={index}>{loss.message}</li>)}</ul>}<button className="scene-primary" onClick={importPreview} disabled={busy||resolving}>Import as new objects</button><button disabled={busy||resolving} onClick={()=>setPreview(null)}>Cancel import</button></div>}
      <h4>Export</h4>
      <label className="scene-field"><span>Scope</span><select aria-label="Export scope" value={scope} onChange={event=>setScope(event.target.value)} disabled={busy||resolving}><option value="board">Entire editor, including hidden layers</option><option value="selection" disabled={!selected.length}>Selected objects and descendants</option></select></label>
      {scope==='selection'&&<p>Select the enclosing frame to include its clipping. Exporting a child alone omits that frame’s clip.</p>}
      <label className="scene-consent"><input type="checkbox" checked={plain} onChange={event=>setPlain(event.target.checked)} disabled={busy||resolving}/>I understand this saves layer names, readable text and images outside the encrypted vault.</label>
      <label className="scene-consent"><input type="checkbox" checked={protectedContent} onChange={event=>setProtectedContent(event.target.checked)} disabled={busy||resolving}/>Include sensitive and restricted content in this export.</label>
      <div className="scene-export-actions"><button onClick={()=>download('json')} disabled={busy||reading||resolving||!plain||native} title={native?'The desktop app blocks browser downloads; save into the AIDA folder instead.':undefined}>Download scene JSON</button><button onClick={()=>download('svg')} disabled={busy||reading||resolving||!plain||native} title={native?'The desktop app blocks browser downloads; save into the AIDA folder instead.':undefined}>Download SVG</button></div>
      <div className="scene-export-actions"><button onClick={()=>save('json')} disabled={busy||reading||resolving||!plain}>Save JSON in AIDA folder</button><button onClick={()=>save('svg')} disabled={busy||reading||resolving||!plain}>Save SVG in AIDA folder</button></div>
      {saved&&<p role="status">Saved {saved.name} ({saved.bytes} bytes) in AIDA’s private exports folder. {native&&<button onClick={()=>window.aidaDesktop.revealDataFolder()}>Show folder</button>}</p>}
      {resolving&&<p role="status">Resolving local images for this export…</p>}
      <p>JSON is editable interchange, not a vault backup. SVG is a static drawing; font metrics and soft text wrapping may differ. Neither file includes source history or memory links.</p>
      <p>{native?'The desktop app blocks browser downloads, so use “Save in AIDA folder”: it writes the same consented file into AIDA’s own private exports folder.':'Downloads use your browser. “Save in AIDA folder” writes the same consented file into AIDA’s own private exports folder.'}</p>
      <h4>Figma</h4><p>Download all three plugin files into one folder. In Figma, choose Plugins → Development → Import plugin from manifest, then select that folder’s manifest.json.</p><div className="scene-export-actions">{Object.entries(pluginFiles).map(([name,content])=><button key={name} onClick={()=>downloadFile(content,name,'text/plain')} disabled={native} title={native?'Open AIDA in a browser tab to save the plugin files.':undefined}>Download {name}</button>)}</div><p>These three files need a browser tab, because the desktop app blocks downloads. The AIDA Board Interchange plugin exports a Figma selection or imports this JSON. Its controls require a separate confirmation before accessing the document. Figma may sync imported content to its cloud; AIDA does not connect to Figma.</p>
      <p>Native .fig files and live synchronization are not supported. Masks, effects, component behavior and automatic layout are not silently recreated; the plugin reports unsupported features.</p>
      {losses.length>0&&<div role="status"><strong>Export notes</strong><ul>{losses.map((loss,index)=><li key={index}>{loss.message}</li>)}</ul></div>}
      {error&&<p role="alert" className="scene-inline-error">{error}</p>}
    </div>
  </aside>;
}
