import React,{memo,useId,useMemo} from 'react';
import {sceneContent,sceneHierarchy,sceneTextRuns,sceneImageGeometry,sceneTransform,sceneCornerRadius} from './boardSceneModel.mjs';
import {textCss,textSegments} from './sceneRichText.mjs';

export function localSceneImage(source,origin=globalThis.location?.origin||'http://localhost'){
  if(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(source))return source;
  if(!source||/[\\\u0000-\u001f]/.test(source))return '';
  try{const url=new URL(source,origin);return url.origin===origin&&['http:','https:'].includes(url.protocol)?url.href:'';}catch{return '';}
}

const SceneObject=memo(function SceneObject({item,node,asset,flags,editing,far,reading}){
  const clipId=`scene-image-${useId().replace(/[^A-Za-z0-9_-]/g,'')}`;
  if(!flags.visible||item.kind==='group')return null;
  const content=sceneContent(item,new Map(node?[[node.id,node]]:[]),new Map(asset?[[asset.id,asset]]:[]));
  const style=item.style||{},stroke={fill:style.fill||'none',stroke:style.stroke||'none',strokeWidth:style.strokeWidth||0};
  const image=localSceneImage(content.image),text=content.missing?'Linked record unavailable':content.text;
  const {viewBox,...imageGeometry}=sceneImageGeometry(item),radius=sceneCornerRadius(item);
  return <g transform={sceneTransform(item)} data-scene-id={item.id} data-scene-kind={item.kind} className={flags.locked?'scene-object is-locked':'scene-object'}>
    {item.name?<title>{item.name}</title>:null}
    {item.kind==='text'?(far&&!reading?<rect width={item.width} height={item.height} rx={radius} className="scene-text-summary"/>:<foreignObject width={item.width} height={item.height} style={{overflow:'visible',visibility:editing?'hidden':undefined}}>
      <div xmlns="http://www.w3.org/1999/xhtml" className="scene-text-object" style={{...textCss({...style,textDecoration:'none'}),width:item.width,height:item.height,display:'flex',flexDirection:'column',justifyContent:{center:'center',bottom:'flex-end'}[style.verticalAlign]||'flex-start'}}>
        <div>{textSegments(text,sceneTextRuns(item,node)).map((segment,index)=><span key={index} style={textCss({...style,...segment.style})}>{segment.text}</span>)}</div>
      </div>
    </foreignObject>):item.kind==='image'?<>
      <defs><clipPath id={clipId} clipPathUnits="userSpaceOnUse"><rect width={item.width} height={item.height} rx={radius}/></clipPath></defs>
      <g clipPath={`url(#${clipId})`}>
        {image?<svg width={item.width} height={item.height} viewBox={viewBox} preserveAspectRatio="none" overflow="hidden"><image href={image} {...imageGeometry}/></svg>:<><rect width={item.width} height={item.height} fill="#242527" stroke="#817563"/><text x={10} y={24} fill="#c7bbaa" fontSize={12}>Local image unavailable</text></>}
      </g>
      <rect width={item.width} height={item.height} rx={radius} fill="none" stroke={stroke.stroke} strokeWidth={stroke.strokeWidth}/>
    </>:item.kind==='ellipse'?<ellipse cx={item.width/2} cy={item.height/2} rx={item.width/2} ry={item.height/2} {...stroke}/>:item.kind==='path'?<><path d={item.path} {...stroke} strokeLinecap="round" strokeLinejoin="round"/><path d={item.path} fill="none" stroke="transparent" strokeWidth={Math.max(style.strokeWidth||1,10)} className="scene-path-target"/></>:<rect width={item.width} height={item.height} rx={radius} {...stroke}/>}
  </g>;
},(before,after)=>before.item===after.item&&before.node===after.node&&before.asset===after.asset&&before.editing===after.editing&&before.flags.visible===after.flags.visible&&before.flags.locked===after.flags.locked&&before.far===after.far&&before.reading===after.reading);

export default memo(function SceneObjects({items,nodes,assets,editingId=null,far=false,reading=null}){
  const hierarchy=useMemo(()=>sceneHierarchy(items),[items]);
  const prefix=`scene-frame-${useId().replace(/[^A-Za-z0-9_-]/g,'')}`;
  const clips=useMemo(()=>new Map(hierarchy.ordered.filter(item=>item.kind==='frame'&&item.style?.clipContent).map((item,index)=>[item.id,`${prefix}-${index}`])),[hierarchy,prefix]);
  function render(parent){return (hierarchy.children.get(parent)||[]).map(item=>{
    const flags=hierarchy.effective.get(item.id);
    if(!flags.visible)return null;
    const children=render(item.id),clip=clips.get(item.id);
    return <g key={item.id} opacity={item.opacity}>
      <SceneObject item={item} node={nodes.get(item.node_id)} asset={assets.get(item.asset_id)} flags={flags} editing={editingId===item.id} far={far} reading={Boolean(reading?.has(item.id))}/>
      {clip?<g clipPath={`url(#${clip})`}>{children}</g>:children}
    </g>;
  });}
  return <><defs>{hierarchy.ordered.filter(item=>clips.has(item.id)).map(item=><clipPath key={item.id} id={clips.get(item.id)} clipPathUnits="userSpaceOnUse"><rect width={item.width} height={item.height} rx={sceneCornerRadius(item)} transform={sceneTransform(item)}/></clipPath>)}</defs>{render(null)}</>;
},(before,after)=>before.items===after.items&&before.nodes===after.nodes&&before.assets===after.assets&&before.editingId===after.editingId&&before.far===after.far&&before.reading===after.reading);
