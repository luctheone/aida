import React,{memo,useEffect,useLayoutEffect,useRef} from 'react';
import {ViewportPortal,useReactFlow} from '@xyflow/react';
import {boardForm} from './boardModel.mjs';
import {color} from './panels';
import {overviewNodeBounds,overviewEdgeSegment,overviewPaintOrder,freshOverviewNodes} from './boardOverviewModel.mjs';
import {createBoardOverviewImageCache} from './boardOverviewImages.mjs';
import {figmaSourceText,figmaSourceTextStyle} from './figmaBoardLayout.mjs';

// This is a local, bounded raster of the actual scene at map scale. It lives in
// the camera's GPU-transformed viewport: panning/zooming never redraws the bitmap.
// Source content, coordinates and full-resolution attachments remain unchanged.
const MAX_PIXELS=8*1024*1024,MAX_SIDE=4096;
const imageOf=node=>node.image_url||node.image_data;

function textLines(context,text,x,y,width,height,{font='17px "Instrument Serif",serif',lineHeight=25,color='#d2d0c9',maximum=40}={}){
  context.font=font;context.fillStyle=color;context.textBaseline='top';
  const paragraphs=String(text||'').slice(0,12000).split('\n');
  let line=0;
  for(const paragraph of paragraphs){
    let current='';
    for(const word of paragraph.split(/\s+/)){
      const candidate=current?`${current} ${word}`:word;
      if(current&&context.measureText(candidate).width>width){
        context.fillText(current,x,y+line++*lineHeight,width);
        if(line>=maximum||line*lineHeight>=height)return;
        current=word;
      }else current=candidate;
    }
    if(current){context.fillText(current,x,y+line++*lineHeight,width);if(line>=maximum||line*lineHeight>=height)return;}
  }
}

function drawImage(context,image,box,fit='contain',matte=null,center=false,vertical=.35){
  const originalWidth=image.naturalWidth||image.width,originalHeight=image.naturalHeight||image.height;
  const ratio=fit==='cover'?Math.max(box.width/originalWidth,box.height/originalHeight):Math.min(box.width/originalWidth,box.height/originalHeight);
  const width=originalWidth*ratio,height=originalHeight*ratio;
  const x=box.x+(center?(box.width-width)/2:0),y=box.y+(center?(box.height-height)*vertical:0);
  context.save();context.beginPath();context.rect(box.x,box.y,box.width,box.height);context.clip();
  if(matte){context.fillStyle=matte==='light'?'#f0eee7':'#202123';context.fillRect(x,y,width,height);}
  context.drawImage(image,x,y,width,height);context.restore();
}

function drawCard(context,node,box,image,matte,landmarkFont,unified=false){
  const record=node.data.memory,form=boardForm(record),{x,y,width,height}=box;
  const accent=color(record.color);
  context.save();context.beginPath();context.rect(x,y,width,height);context.clip();
  if(node.data.muted)context.globalAlpha=.28;
  if(node.type==='figmaSource'){
    if(image){
      // Original slot geometry has no generated caption, matte, card padding or
      // identity substitute. Original stored pixels are never modified.
      context.drawImage(image,x,y,width,height);
    }else{
      const source=figmaSourceTextStyle(record),lineHeight=source.fontSize*1.2;
      context.font=`${source.fontStyle} ${source.fontSize}px "Instrument Serif",serif`;
      if('letterSpacing' in context)context.letterSpacing=`${source.letterSpacing}px`;
      const lines=[];
      for(const paragraph of String(figmaSourceText(record)||'').slice(0,200000).split('\n')){
        let current='';
        for(const word of paragraph.split(/\s+/)){
          const next=current?`${current} ${word}`:word;
          if(current&&context.measureText(next).width>width){lines.push(current);current=word;}else current=next;
        }
        lines.push(current);
      }
      context.fillStyle=source.color;context.textBaseline='top';context.textAlign=source.textAlign;
      const left=source.textAlign==='center'?x+width/2:source.textAlign==='right'?x+width:x;
      const top=source.vertical==='top'?y:source.vertical==='bottom'?y+height-lines.length*lineHeight:y+(height-lines.length*lineHeight)/2;
      lines.forEach((line,index)=>context.fillText(line,left,top+index*lineHeight));
    }
  }else if(form==='paper'||form==='record'){
    if(!unified){
      context.fillStyle='#f2efe8';context.fillRect(x,y,width,height);
      context.fillStyle=accent;context.fillRect(x,y,width,3);
    }
    textLines(context,record.title,x+28,y+27,width-56,80,{font:unified?'500 25px "Instrument Sans",sans-serif':'27px "Instrument Serif",serif',lineHeight:30,color:unified?'#e7e2d8':'#292a2b',maximum:2});
    textLines(context,record.body||record.display_summary,x+28,y+110,width-56,height-135,{font:'13px "Instrument Sans",sans-serif',lineHeight:22.75,color:unified?'#bbb6aa':'#505052'});
  }else if(form==='image'){
    if(image)drawImage(context,image,{x,y,width,height:Math.max(1,height-27)},record.presentation?.fit,matte);
    else if(unified){context.fillStyle='#242424';context.fillRect(x,y,width,Math.max(1,height-27));textLines(context,record.body||record.display_summary,x+22,y+22,width-44,height-71,{font:'13px "Instrument Sans",sans-serif',lineHeight:21.45,color:'#c8c2b6'});}
    textLines(context,record.title,x,y+height-18,width,18,{font:'11px "Instrument Sans",sans-serif',lineHeight:14,color:'#b9b8b3',maximum:1});
  }else if(form==='portrait'){
    const frame={x,y,width,height:Math.max(1,height-60)};
    if(image)drawImage(context,image,frame,record.presentation?.fit||'cover',matte,true);
    textLines(context,record.title,x,y+height-46,width,45,{font:'20px "Instrument Sans",sans-serif',lineHeight:23,color:'#f1efea',maximum:2});
  }else if(form==='landmark'){
    // Preserve the same large company marks and sans-serif hierarchy as the
    // live card, rather than shrinking landmarks into small map labels.
    const logoWidth=width*.27,logoHeight=Math.min(logoWidth,140),identityHeight=Math.max(100,height*.6);
    if(image)drawImage(context,image,{x,y:y+Math.max(0,(identityHeight-logoHeight)/2),width:logoWidth,height:logoHeight},'contain',matte,true,.5);
    textLines(context,record.title,x+(image?logoWidth+18:0),y+Math.max(0,(identityHeight-landmarkFont*1.5)/2),width-(image?logoWidth+18:0),identityHeight,{font:`550 ${landmarkFont}px "Instrument Sans",sans-serif`,lineHeight:landmarkFont*.97,color:'#efede7',maximum:3});
    textLines(context,record.display_summary||record.body,x,y+identityHeight+17,Math.min(width,430),height-identityHeight-17,{font:'12px "Instrument Sans",sans-serif',lineHeight:20.4,color:'#a2a2a7',maximum:5});
  }else if(form==='commitment'){
    if(unified){const material=context.createLinearGradient(x,y,x+width,y+height);material.addColorStop(0,'#2c2c2c');material.addColorStop(1,'#232323');context.save();context.beginPath();context.roundRect(x,y,width,height,Math.min(12,width/2,height/2));context.clip();context.fillStyle=material;context.fillRect(x,y,width,height);context.fillStyle=accent;context.fillRect(x,y,2,height);context.restore();}
    else{context.fillStyle='#303134';context.fillRect(x,y,width,height);context.fillStyle=accent;context.fillRect(x,y,2,height);}
    textLines(context,record.title,x+20,y+15,width-36,height-24,{font:'14px "Instrument Sans",sans-serif',lineHeight:21,color:'#e4e0d7',maximum:4});
  }else{
    const source=String(record.figma_provenance?.raw_type).toLowerCase()==='text';
    if(!source)textLines(context,record.title,x,y+3,width,70,{font:unified?'500 26px "Instrument Sans",sans-serif':'29px "Instrument Serif",serif',lineHeight:unified?30.68:32,color:unified?'#d6b782':'#e4c38a',maximum:2});
    textLines(context,record.display_summary||record.body,x,y+(source?3:80),width,height-(source?8:85),{font:unified?'17px "Instrument Sans",sans-serif':'17px "Instrument Serif",serif',lineHeight:25,color:unified?'#c4bfb3':'#d2d0c9'});
  }
  context.restore();
  if(node.selected){context.save();context.strokeStyle='#edc16e';context.lineWidth=3;context.strokeRect(x-7,y-7,width+14,height+14);context.restore();}
}

function drawArrow(context,point,other,marker){
  if(!marker)return;
  const size=marker.width||11,angle=Math.atan2(point.y-other.y,point.x-other.x);
  context.beginPath();context.moveTo(point.x-size*Math.cos(angle-.45),point.y-size*Math.sin(angle-.45));context.lineTo(point.x,point.y);context.lineTo(point.x-size*Math.cos(angle+.45),point.y-size*Math.sin(angle+.45));context.stroke();
}

export default memo(function BoardOverview({active,nodes,edges,onClick}){
  const flow=useReactFlow(),canvas=useRef(null),cache=useRef(null),scheduled=useRef(null),drawing=useRef(null);
  if(!cache.current)cache.current=createBoardOverviewImageCache({maxEdge:224,maxSourceCharacters:128*1024*1024,maxSourceLength:16*1024*1024});
  useEffect(()=>{
    // Prepare bounded, actual-pixel thumbnails while reading, before the first
    // transition to map scale. No provider, persistent cache or remote request.
    for(const node of nodes){const source=imageOf(node.data?.memory||{});if(source)cache.current.ensure(source);}
  },[nodes]);
  useLayoutEffect(()=>()=>{
    if(scheduled.current!==null)cancelAnimationFrame(scheduled.current);
    cache.current.clear();drawing.current=null;
  },[]);
  useLayoutEffect(()=>{
    if(!active||!canvas.current)return;
    let cancelled=false;
    const element=canvas.current;
    const samples=freshOverviewNodes(nodes,id=>flow.getInternalNode(id)).filter(node=>!node.hidden&&['evidence','figmaSource'].includes(node.type));
    const measured=samples.map(node=>({node,box:overviewNodeBounds(node)})).filter(item=>item.box);
    if(!measured.length)return;
    const left=Math.min(...measured.map(({box})=>box.x))-96,top=Math.min(...measured.map(({box})=>box.y))-96;
    const width=Math.max(...measured.map(({box})=>box.x+box.width))-left+96,height=Math.max(...measured.map(({box})=>box.y+box.height))-top+96;
    const scale=Math.min(MAX_SIDE/Math.max(width,height),Math.sqrt(MAX_PIXELS/(width*height)),1);
    element.width=Math.max(1,Math.floor(width*scale));element.height=Math.max(1,Math.floor(height*scale));
    Object.assign(element.style,{left:`${left}px`,top:`${top}px`,width:`${width}px`,height:`${height}px`});
    const lookup=new Map(samples.map(node=>[node.id,node]));
    const sorted=overviewPaintOrder(samples).map(node=>({node,box:overviewNodeBounds(node)})).filter(item=>item.box);
    function schedule(){
      if(cancelled||scheduled.current!==null)return;
      scheduled.current=requestAnimationFrame(()=>{scheduled.current=null;drawing.current?.();});
    }
    const draw=()=>{
      if(cancelled)return;
      const context=element.getContext('2d');if(!context)return;
      context.setTransform(1,0,0,1,0,0);context.clearRect(0,0,element.width,element.height);
      context.setTransform(scale,0,0,scale,-left*scale,-top*scale);
      let drawnEdges=0,drawnImages=0,requestedImages=0;
      for(const edge of edges){
        const segment=overviewEdgeSegment(edge,lookup);if(!segment)continue;
        drawnEdges++;
        context.save();context.globalAlpha=edge.style?.opacity??.86;context.strokeStyle=edge.style?.stroke||'#99938a';context.lineWidth=edge.style?.strokeWidth||1;
        context.setLineDash(String(edge.style?.strokeDasharray||'').split(/\s+/).map(Number).filter(value=>value>0));
        const source={x:segment.sourceX,y:segment.sourceY},target={x:segment.targetX,y:segment.targetY};
        context.beginPath();context.moveTo(source.x,source.y);context.lineTo(target.x,target.y);context.stroke();context.setLineDash([]);
        drawArrow(context,source,target,edge.markerStart);drawArrow(context,target,source,edge.markerEnd);context.restore();
      }
      const originals=new Map(Array.from(element.closest('.evidence-board')?.querySelectorAll('.react-flow__node img.aida-source-bitmap')||[]).filter(image=>image.complete&&image.naturalWidth>0).map(image=>[image.getAttribute('src'),image]));
      const landmarkFont=Math.min(78,Math.max(40,(element.closest('.evidence-board')?.clientWidth||1280)*.05));
      const unified=Boolean(element.closest('.unified-desk'));
      for(const {node,box} of sorted){
        const source=imageOf(node.data.memory),thumbnail=cache.current.get(source),image=thumbnail||originals.get(source);
        if(source){requestedImages++;if(image)drawnImages++;}
        const paper=thumbnail?cache.current.matte(source):image?.classList.contains('matte-light')?'light':image?.classList.contains('matte-dark')?'dark':null;
        drawCard(context,node,box,image,paper,landmarkFont,unified);
      }
      element.dataset.ready='true';element.dataset.draws=String(Number(element.dataset.draws||0)+1);element.dataset.records=String(measured.length);
      element.dataset.edges=String(drawnEdges);element.dataset.images=String(drawnImages);element.dataset.missingImages=String(requestedImages-drawnImages);
    };
    drawing.current=draw;
    for(const {node} of measured){const source=imageOf(node.data.memory);if(source)cache.current.ensure(source,schedule);}
    draw();
    const board=element.closest('.evidence-board');
    const loaded=event=>{if(event.target instanceof HTMLImageElement)schedule();};
    board?.addEventListener('load',loaded,true);
    document.fonts?.ready.then(()=>{if(!cancelled)schedule();});
    return()=>{cancelled=true;drawing.current=null;board?.removeEventListener('load',loaded,true);if(scheduled.current!==null){cancelAnimationFrame(scheduled.current);scheduled.current=null;}element.width=1;element.height=1;};
  },[active,nodes,edges,flow]);
  // Keep the cache board-scoped, while releasing the large overview backing
  // store when reading detail. A subsequent far view uses the same real pixels.
  useLayoutEffect(()=>{if(!active&&canvas.current){canvas.current.width=1;canvas.current.height=1;}},[active]);
  return active?<ViewportPortal><canvas ref={canvas} data-board-overview="true" className="board-batched-overview" onClick={event=>{event.stopPropagation();onClick(event);}} role="img" aria-label="Overview of saved board images, records and connections. Click a record to inspect it; zoom in for editing."/></ViewportPortal>:null;
});
