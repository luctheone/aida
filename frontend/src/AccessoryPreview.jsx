import React,{useEffect,useRef,useState} from 'react';
import * as THREE from 'three';
import {Box,RotateCcw} from 'lucide-react';
import {CATALOG} from './orb/appearanceModel.mjs';
import {createAccessoryLighting,createAccessoryModel,disposeAccessoryModel} from './orb/AccessoryAssembly.mjs';

let thumbnailCache=null,thumbnailWork=null;
const POSE={yaw:-.18,pitch:.08};

export function usePreviewVisibility(ref){
  const [visible,setVisible]=useState(false);
  useEffect(()=>{
    const element=ref.current;if(!element)return;
    let intersecting=false;
    const update=()=>setVisible(intersecting&&!document.hidden);
    const observer=new IntersectionObserver(entries=>{intersecting=entries[0]?.isIntersecting===true;update();},{threshold:.02});
    observer.observe(element);document.addEventListener('visibilitychange',update);
    return()=>{observer.disconnect();document.removeEventListener('visibilitychange',update);};
  },[ref]);
  return visible;
}

function makeRenderer(width,height,{retina=false}={}){
  const renderer=new THREE.WebGLRenderer({alpha:true,antialias:true,preserveDrawingBuffer:!retina,powerPreference:'low-power'});
  renderer.setPixelRatio(retina?Math.min(window.devicePixelRatio||1,1.5):1);
  renderer.setSize(width,height,false);renderer.setClearColor(0x000000,0);
  renderer.outputColorSpace=THREE.SRGBColorSpace;
  renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=1.16;
  return renderer;
}

function fitCamera(camera,object,aspect,padding=1.12){
  object.updateMatrixWorld(true);
  const box=new THREE.Box3().setFromObject(object),center=box.getCenter(new THREE.Vector3());
  const vertical=THREE.MathUtils.degToRad(camera.fov)/2;
  const horizontal=Math.atan(Math.tan(vertical)*aspect);
  const direction=new THREE.Vector3(.10,.36,1).normalize();
  camera.position.copy(center).add(direction);camera.lookAt(center);camera.updateMatrixWorld(true);
  const right=new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld,0),up=new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld,1);
  let distance=.1;
  for(let index=0;index<8;index++){
    const point=new THREE.Vector3(index&1?box.max.x:box.min.x,index&2?box.max.y:box.min.y,index&4?box.max.z:box.min.z).sub(center);
    distance=Math.max(distance,point.dot(direction)+Math.abs(point.dot(right))/Math.tan(horizontal),point.dot(direction)+Math.abs(point.dot(up))/Math.tan(vertical));
  }
  camera.position.copy(center).addScaledVector(direction,distance*padding);
  camera.lookAt(center);camera.aspect=aspect;camera.updateProjectionMatrix();
}

function disposeRenderer(renderer){
  renderer.renderLists.dispose();renderer.dispose();renderer.forceContextLoss();
}

async function renderThumbnails(){
  const renderer=makeRenderer(192,144),scene=new THREE.Scene();
  const camera=new THREE.PerspectiveCamera(34,192/144,.01,100);
  scene.add(createAccessoryLighting());
  const images={};let model=null;
  try{
    for(let index=0;index<CATALOG.length;index++){
      const item=CATALOG[index];model=createAccessoryModel(item.id);
      model.rotation.set(POSE.pitch,POSE.yaw,0);scene.add(model);
      fitCamera(camera,model,192/144,1.04);renderer.render(scene,camera);
      images[item.id]=renderer.domElement.toDataURL('image/webp',.92);
      disposeAccessoryModel(model);model=null;
      if(index%3===2)await new Promise(resolve=>setTimeout(resolve,0));
    }
    return images;
  }finally{
    if(model)disposeAccessoryModel(model);
    scene.clear();disposeRenderer(renderer);
  }
}

export function useAccessoryThumbnails(active){
  const [images,setImages]=useState(()=>thumbnailCache||{});
  const [ready,setReady]=useState(()=>thumbnailCache!==null);
  useEffect(()=>{
    if(!active||ready)return;
    let alive=true;
    if(!thumbnailWork)thumbnailWork=renderThumbnails().catch(()=>({})).then(result=>{thumbnailCache=result;return result;});
    thumbnailWork.then(result=>{if(alive){setImages(result);setReady(true);}});
    return()=>{alive=false;};
  },[active,ready]);
  return {images,ready};
}

function pedestalFor(model){
  const box=new THREE.Box3().setFromObject(model),group=new THREE.Group();
  const y=box.min.y-.055;
  const body=new THREE.MeshStandardMaterial({color:0x252627,metalness:.6,roughness:.48});
  const inset=new THREE.MeshStandardMaterial({color:0x141617,metalness:.4,roughness:.65});
  const edge=new THREE.MeshStandardMaterial({color:0x6f634b,metalness:.8,roughness:.37});
  const base=new THREE.Mesh(new THREE.CylinderGeometry(.66,.67,.045,64),body);base.position.y=y;group.add(base);
  const well=new THREE.Mesh(new THREE.CylinderGeometry(.61,.61,.009,64),inset);well.position.y=y+.026;group.add(well);
  const ring=new THREE.Mesh(new THREE.TorusGeometry(.648,.0035,5,80),edge);ring.rotation.x=Math.PI/2;ring.position.y=y+.025;group.add(ring);
  return group;
}

function disposePedestal(group){
  const materials=new Set();group.traverse(object=>{object.geometry?.dispose();if(object.material)materials.add(object.material);});
  materials.forEach(material=>material.dispose());group.clear();
}

export default function AccessoryPreview({id,label,enabled=true,thumbnail}){
  const host=useRef(null),canvasHost=useRef(null),controls=useRef(null),gesture=useRef(null);
  const visible=usePreviewVisibility(host);
  const [failure,setFailure]=useState(false),[ready,setReady]=useState(false);
  useEffect(()=>{
    if(!enabled||!visible||!canvasHost.current)return;
    const element=canvasHost.current;
    let renderer,model,pedestal,frame=0,disposed=false,last=0;
    let yaw=-.52,pitch=POSE.pitch,targetYaw=POSE.yaw,targetPitch=POSE.pitch,baseYaw=POSE.yaw,basePitch=POSE.pitch;
    let dragging=false;
    const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(34,1,.01,100);
    setFailure(false);setReady(false);
    try{
      const bounds=element.getBoundingClientRect();renderer=makeRenderer(Math.max(1,bounds.width),Math.max(1,bounds.height),{retina:true});
      model=createAccessoryModel(id);pedestal=pedestalFor(model);
      scene.add(createAccessoryLighting(),pedestal,model);
      renderer.domElement.setAttribute('aria-hidden','true');element.appendChild(renderer.domElement);
    }catch{
      if(model)disposeAccessoryModel(model);if(pedestal)disposePedestal(pedestal);if(renderer)disposeRenderer(renderer);
      setFailure(true);return;
    }
    const reduced=window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if(reduced)yaw=targetYaw;
    function draw(now){
      frame=0;if(disposed||document.hidden)return;
      if(last&&now-last<1000/30){frame=requestAnimationFrame(draw);return;}
      const elapsed=last?Math.min((now-last)/1000,.08):.033;last=now;
      const blend=reduced||dragging?1:1-Math.exp(-elapsed*11);
      yaw+=(targetYaw-yaw)*blend;pitch+=(targetPitch-pitch)*blend;
      model.rotation.set(pitch,yaw,0);renderer.render(scene,camera);
      if(Math.abs(yaw-targetYaw)+Math.abs(pitch-targetPitch)>.0005)frame=requestAnimationFrame(draw);
    }
    const request=()=>{if(!frame&&!disposed)frame=requestAnimationFrame(draw);};
    function resize(){
      if(disposed)return;const bounds=element.getBoundingClientRect();
      renderer.setSize(Math.max(1,bounds.width),Math.max(1,bounds.height),false);
      fitCamera(camera,scene,Math.max(1,bounds.width)/Math.max(1,bounds.height),1.1);request();
    }
    const observer=new ResizeObserver(resize);observer.observe(element);
    controls.current={
      hover(value){if(dragging)return;targetYaw=baseYaw+(value ? .12 : 0);targetPitch=basePitch;request();},
      start(){dragging=true;return {yaw,pitch};},
      move(nextYaw,nextPitch){baseYaw=targetYaw=nextYaw;basePitch=targetPitch=Math.max(-.48,Math.min(.48,nextPitch));request();},
      end(){dragging=false;request();},
      turn(dx,dy=0){baseYaw=targetYaw+=dx;basePitch=targetPitch=Math.max(-.48,Math.min(.48,targetPitch+dy));request();},
      reset(){baseYaw=targetYaw=POSE.yaw;basePitch=targetPitch=POSE.pitch;request();},
    };
    const lost=event=>{event.preventDefault();disposed=true;if(frame)cancelAnimationFrame(frame);frame=0;controls.current=null;setFailure(true);setReady(false);};
    renderer.domElement.addEventListener('webglcontextlost',lost);
    resize();setReady(true);
    return()=>{
      disposed=true;if(frame)cancelAnimationFrame(frame);observer.disconnect();controls.current=null;gesture.current=null;
      renderer.domElement.removeEventListener('webglcontextlost',lost);renderer.domElement.remove();
      disposeAccessoryModel(model);disposePedestal(pedestal);scene.clear();disposeRenderer(renderer);
    };
  },[id,enabled,visible]);
  function down(event){
    if(event.button!==0||!controls.current)return;
    event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current={pointer:event.pointerId,x:event.clientX,y:event.clientY,...controls.current.start()};
  }
  function move(event){
    const start=gesture.current;if(!start||start.pointer!==event.pointerId)return;
    controls.current?.move(start.yaw+(event.clientX-start.x)*.012,start.pitch+(event.clientY-start.y)*.008);
  }
  function end(event){
    if(!gesture.current||gesture.current.pointer!==event.pointerId)return;
    gesture.current=null;controls.current?.end();
    if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);
  }
  function key(event){
    const turn={ArrowLeft:[-.18,0],ArrowRight:[.18,0],ArrowUp:[0,-.1],ArrowDown:[0,.1]};
    if(!turn[event.key])return;event.preventDefault();controls.current?.turn(...turn[event.key]);
  }
  return <div ref={host} className={`accessory-preview ${ready&&!failure?'is-ready':''} ${failure?'is-unavailable':''}`}>
    {thumbnail&&<img className="accessory-preview-still" src={thumbnail} alt="" draggable="false"/>}
    <div ref={canvasHost} className="accessory-preview-canvas"/>
    <div className="accessory-preview-interaction" role="img" aria-label={`3D ${label}. Drag or use the arrow keys to rotate.`} tabIndex={0}
      onPointerEnter={()=>controls.current?.hover(true)} onPointerLeave={()=>controls.current?.hover(false)}
      onPointerDown={down} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} onKeyDown={key}/>
    <div className="accessory-preview-footer"><span>{failure?<><Box size={11}/>3D preview unavailable</>:<>Drag to inspect</>}</span><button type="button" className="instrument-button" aria-label="Reset accessory preview" onClick={()=>controls.current?.reset()} disabled={!ready||failure}><RotateCcw size={11}/></button></div>
  </div>;
}
