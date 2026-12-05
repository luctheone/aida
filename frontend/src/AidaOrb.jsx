import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { Activity, ArrowUpRight, CirclePause, CirclePlay, Database, Focus, List, Minus, Plus, RotateCcw, ShieldCheck, X } from 'lucide-react';
import './orb.css';
import { buildInstrument, memoryLayout, relationshipPath, ringArc, semanticProgress, aidaState, activityLabel } from './orb/instrument';
import {deriveOrbMeaning} from './orb/meaning.js';
import {buildSemanticLayers} from './orb/semanticLayers.js';
import {createOrbChoreography} from './orb/choreography.js';
import {createEyeGazeController} from './orb/gaze.js';
import {createOrbViewReporter,ORB_EDGE_MASK} from './orb/viewState.mjs';
import OrbAccessories from './OrbAccessories';
import {createAccessoryAssembly,createAccessoryLighting,solveAccessoryPlacement} from './orb/AccessoryAssembly.mjs';
import {sanitizeAppearance,updateAccessory} from './orb/appearanceModel.mjs';
import {preserveBloomCoverage,COMPANION_COVERAGE_FRAGMENT} from './orb/compositeCoverage.mjs';
import {documentIsVisible,observeDocumentVisibility,releaseOrbGraphics} from './orb/gpuLifecycle.mjs';

const TYPE_NAMES = { person: 'People', org: 'Organisations', initiative: 'Initiatives', project: 'Projects', goal: 'Goals', strategy: 'Strategy', task: 'Tasks', decision: 'Decisions', fact: 'Facts', hypothesis: 'Hypotheses', commitment: 'Commitments', question: 'Questions', note: 'Notes' };
const LABELS = { person: 'Person', org: 'Organisation', initiative: 'Initiative', project: 'Project', goal: 'Goal', strategy: 'Strategy', task: 'Task', decision: 'Decision', fact: 'Fact', hypothesis: 'Hypothesis', commitment: 'Commitment', question: 'Question', note: 'Note' };
const TINTS = { person: '#ffe1a2', org: '#c4c4c8', initiative: '#ffb33f', project: '#ffb33f', goal: '#efd3a0', strategy: '#e6b56a', task: '#d8c6a1', decision: '#c9c9cc', fact: '#d4d3cd', hypothesis: '#a6a6ad', commitment: '#e9af61', question: '#cec7b8', note: '#b6b3ae' };
const EMPTY=Object.freeze([]);
const LOCKED_INDEX=Object.freeze({state:'locked'});
const TAU = Math.PI * 2;
const clamp = (n,min,max) => Math.max(min,Math.min(max,n));
const matches = (node,filter) => !filter || filter === 'all' || node.type === filter || (node.tags || []).includes(filter);
function glowTexture() {
  const canvas=document.createElement('canvas');canvas.width=canvas.height=96;
  const context=canvas.getContext('2d'),gradient=context.createRadialGradient(48,48,0,48,48,48);
  gradient.addColorStop(0,'#fff6da');gradient.addColorStop(.1,'#ffe6a7');gradient.addColorStop(.27,'rgba(255,199,91,.48)');gradient.addColorStop(.6,'rgba(255,153,20,.12)');gradient.addColorStop(1,'rgba(255,134,0,0)');
  context.fillStyle=gradient;context.fillRect(0,0,96,96);return new THREE.CanvasTexture(canvas);
}
function lines(points,color,opacity=1) {
  return new THREE.Line(new THREE.BufferGeometry().setFromPoints(points),new THREE.LineBasicMaterial({color,transparent:true,opacity,depthWrite:false,blending:THREE.AdditiveBlending}));
}
const arc=ringArc;

function OrbCanvas({ nodes, edges, groups, filter, selected, onSelect, setFilter, paused, busy, contextLens, sourceRecords, sourceCount, eventCount, semantic, activity, layout, meaning, semanticSelected, openModule, onMeaning, onSources, onAudit, onInstrument, controlsRef, onHover, onProjection, onFailure, onFrameSample, onViewChange, onAssemblyFrame, appearance,onAppearanceChange,onAccessorySelect,selectedAccessory,compact=false, edgeFade=false, study='all' }) {
  const host = useRef(null);
  const previousView = useRef(null);
  const previousMotion=useRef(null);
  const [documentVisible,setDocumentVisible]=useState(()=>documentIsVisible(document));
  // Keep the component and its view/motion snapshots, but release the entire
  // renderer while hidden. Merely stopping RAF retains large text/FBO surfaces.
  useEffect(()=>observeDocumentVisibility(document,setDocumentVisible),[]);
  const [fontRevision,setFontRevision]=useState(0);
  useEffect(()=>{
    if(!document.fonts?.load)return undefined;
    let active=true;
    // Canvas text is rasterized once, so repaint the scene after the bundled
    // serif faces load rather than leaving an initial fallback in its atlases.
    Promise.allSettled([
      document.fonts.load('400 22px "Instrument Serif"'),
      document.fonts.load('italic 400 55px "Instrument Serif"'),
    ]).then(()=>{if(active)setFontRevision(1)});
    return()=>{active=false};
  },[]);
  const latest = useRef({ filter, selected, onSelect, setFilter, paused, busy, contextLens, sourceCount, eventCount, semantic, activity, meaning, semanticSelected, openModule, onMeaning, onSources, onAudit, onInstrument, onHover, onProjection, onFrameSample, onViewChange, onAssemblyFrame,appearance,onAppearanceChange,onAccessorySelect,selectedAccessory });
  useEffect(() => { latest.current = { filter, selected, onSelect, setFilter, paused, busy, contextLens, sourceCount, eventCount, semantic, activity, meaning, semanticSelected, openModule, onMeaning, onSources, onAudit, onInstrument, onHover, onProjection, onFrameSample, onViewChange, onAssemblyFrame,appearance,onAppearanceChange,onAccessorySelect,selectedAccessory }; }, [filter, selected, onSelect, setFilter, paused, busy, contextLens, sourceCount, eventCount, semantic, activity, meaning, semanticSelected, openModule, onMeaning, onSources, onAudit, onInstrument, onHover, onProjection, onFrameSample, onViewChange, onAssemblyFrame,appearance,onAppearanceChange,onAccessorySelect,selectedAccessory]);

  useEffect(() => {
    const element = host.current;
    if (!element || !documentVisible || !documentIsVisible(document)) return undefined;
    let renderer;
    try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: compact?'low-power':'high-performance', preserveDrawingBuffer: false }); }
    catch { onFailure(true); return undefined; }
    onFailure(false);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.domElement.dataset.pixelRatio=String(renderer.getPixelRatio());
    // The compact canvas is composited over the desktop. Its empty pixels must
    // have zero RGB as well as zero alpha before bloom/output processing.
    renderer.setClearColor(compact?0x000000:'#101011', 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.02;
    renderer.domElement.setAttribute('aria-label', 'AIDA state core and contextual layers. Drag to rotate, scroll to zoom, or select context.');
    renderer.domElement.setAttribute('role', 'img');
    element.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(39, 1, .1, 80);
    camera.position.set(.18, .5, 11.1);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enabled=!compact;
    controls.enableDamping = true; controls.dampingFactor = .07;
    controls.enablePan = true; controls.screenSpacePanning = true;
    controls.minDistance = 4.5; controls.maxDistance = 16;
    controls.rotateSpeed = .48; controls.zoomSpeed = .65; controls.panSpeed = .45;
    controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    if (previousView.current) { camera.position.copy(previousView.current.position); controls.target.copy(previousView.current.target); controls.update(); }
    const root = new THREE.Group(); root.rotation.set(-.12, -.22, -.1); scene.add(root);
    const accessories=createAccessoryAssembly();root.add(accessories.group);scene.add(createAccessoryLighting());
    let appliedAppearance=null,appliedAccessorySelection=null,accessoryDrag=null;
    function syncAccessories(){
      const current=latest.current;
      if(accessoryDrag)return;
      if(current.appearance!==appliedAppearance||current.selectedAccessory!==appliedAccessorySelection){
        accessories.syncAppearance(current.appearance,{diameter:5.4,selected:current.selectedAccessory});
        appliedAppearance=current.appearance;appliedAccessorySelection=current.selectedAccessory;
      }
    }
    syncAccessories();
    const ornament = buildInstrument(nodes,sourceRecords,previousMotion.current?.instrument); root.add(ornament.shell);ornament.shell.visible=study!=='words';
    const words=buildSemanticLayers({records:meaning.records,modules:meaning.modules,motion:previousMotion.current?.words});root.add(words.group);words.group.visible=study!=='structure';
    const conductor=createOrbChoreography(previousMotion.current?.conductor);
    const eyeGaze=createEyeGazeController(previousMotion.current?.eye);
    latest.current.onHover(null);
    const sourceCore = new THREE.Mesh(new THREE.SphereGeometry(.61, 24, 16), new THREE.MeshBasicMaterial({ visible: false }));
    sourceCore.userData.instrument = 'state'; root.add(sourceCore);
    const auditRim = new THREE.Mesh(new THREE.TorusGeometry(2.38, .09, 6, 180, 3.86), new THREE.MeshBasicMaterial({ visible: false }));
    auditRim.rotation.z = 1.04; auditRim.userData.instrument = 'audit'; ornament.auditLayer.add(auditRim);
    const revisionHit=new THREE.Mesh(new THREE.TorusGeometry(1.48,.055,6,160,ornament.revisionLayer.userData.span),new THREE.MeshBasicMaterial({visible:false}));revisionHit.rotation.z=ornament.revisionLayer.userData.start;revisionHit.userData.instrument='revisions';ornament.revisionLayer.add(revisionHit);
    const sourceHit=new THREE.Mesh(new THREE.TorusGeometry(1.075,.06,6,160,ornament.sourceLayer.userData.span),new THREE.MeshBasicMaterial({visible:false}));sourceHit.rotation.z=ornament.sourceLayer.userData.start;sourceHit.userData.instrument='sources';ornament.sourceLayer.add(sourceHit);
    const indexLayer=new THREE.Group();indexLayer.rotation.set(.14,.15,-.24);root.add(indexLayer);
    const indexSpan=3.92,indexStart=-.18,indexRadius=2.84;
    indexLayer.rotation.set(.82,.15,-.24);
    indexLayer.add(lines(arc(indexRadius,indexStart,indexSpan,240),'#777777',.10),lines(arc(indexRadius+.035,indexStart,indexSpan,240),'#777777',.055));
    const indexProgress=lines(arc(indexRadius,indexStart,indexSpan,240),'#dcb064',.34);indexLayer.add(indexProgress);
    const indexPointer=new THREE.Mesh(new THREE.IcosahedronGeometry(.025,1),new THREE.MeshBasicMaterial({color:'#ffe2a6',transparent:true,opacity:.9}));indexLayer.add(indexPointer);
    const indexHit=new THREE.Mesh(new THREE.TorusGeometry(indexRadius,.065,6,200,indexSpan),new THREE.MeshBasicMaterial({visible:false}));indexHit.rotation.z=indexStart;indexHit.userData.instrument='index';indexLayer.add(indexHit);
    const instruments = [sourceCore,sourceHit,revisionHit,auditRim,indexHit];
    const data = new THREE.Group(); root.add(data);data.visible=study==='all';
    const {positions}=layout;
    const nodeById = new Map(nodes.map(n => [n.id, n]));
    const graphEdges = edges.filter(e => positions.has(e.from_id) && positions.has(e.to_id));
    const connected = new Map(nodes.map(n => [n.id, new Set()]));
    graphEdges.forEach(e => { connected.get(e.from_id).add(e.to_id); connected.get(e.to_id).add(e.from_id); });
    const edgeObjects = graphEdges.map(edge => {
      const object = lines(relationshipPath(positions.get(edge.from_id),positions.get(edge.to_id),layout.clusterFor.get(edge.from_id),layout.clusterFor.get(edge.to_id)), '#bb9557', .07);
      object.userData.edge = edge; data.add(object); return object;
    });
    const texture = glowTexture();
    const coreLight=new THREE.Sprite(new THREE.SpriteMaterial({map:texture,color:'#eab15a',transparent:true,opacity:.13,depthWrite:false,blending:THREE.AdditiveBlending}));
    coreLight.scale.setScalar(1.9);root.add(coreLight);coreLight.visible=study!=='words';indexLayer.visible=study!=='words';
    const nodeGeometry = new THREE.IcosahedronGeometry(.041, 1);
    const hitGeometry = new THREE.SphereGeometry(.105, 8, 6);
    const nodeObjects = [], hits = [];
    nodes.forEach(node => {
      const group = new THREE.Group(); group.position.copy(positions.get(node.id)); group.userData.node = node;
      const dot = new THREE.Mesh(nodeGeometry, new THREE.MeshBasicMaterial({ color: TINTS[node.type] || '#ffd285',transparent:true,opacity:.2 }));
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, color: TINTS[node.type] || '#ffbe5c', transparent: true, opacity: .75, depthWrite: false, blending: THREE.AdditiveBlending }));
      sprite.scale.setScalar(.32);
      const hit = new THREE.Mesh(hitGeometry, new THREE.MeshBasicMaterial({ visible: false })); hit.userData.node = node;
      const ring = lines(arc(.09, 0, TAU, 40), '#fff3c4', .8); ring.visible = false;
      group.add(sprite, dot, hit, ring); data.add(group);
      nodeObjects.push({ group, dot, sprite, hit, ring, node, hoverMix:0 }); hits.push(hit);
    });

    const sectorGroup = new THREE.Group();
    sectorGroup.rotation.set(.23, -.08, -.19); root.add(sectorGroup);
    const sectors = [];
    const totalCount = Math.max(nodes.length, 1);
    const availableAngle = TAU - .6;
    
    let start = .48;
    groups.forEach(({ type, count }) => {
      const span = count / totalCount * availableAngle;
      const sectorGap=Math.min(.04,span*.15);
      const geometry = new THREE.TorusGeometry(2.77, .007, 4, Math.max(6, Math.ceil(span * 34)), Math.max(.005, span - sectorGap));
      const material = new THREE.MeshBasicMaterial({ color: TINTS[type] || '#dfb36d', transparent: true, opacity: .47, blending: THREE.AdditiveBlending, depthWrite: false });
      const mesh = new THREE.Mesh(geometry, material); mesh.rotation.z = start;
      mesh.userData.sector = type;
      const hit = new THREE.Mesh(new THREE.TorusGeometry(2.77, .065, 5, Math.max(6, Math.ceil(span * 24)), Math.max(.005, span - sectorGap)), new THREE.MeshBasicMaterial({ visible: false })); hit.rotation.z = start; hit.userData.sector = type;
      sectorGroup.add(mesh, hit); sectors.push({ mesh, hit, type });
      start += span;
    });

    const composer = new EffectComposer(renderer);
    if(compact){
      // The composer's half-float targets bypass the canvas antialias setting.
      // Use the sample count actually supported by this format on this GPU.
      let samples=0;
      try{
        const gl=renderer.getContext();
        const supported=gl.getInternalformatParameter(gl.RENDERBUFFER,gl.RGBA16F,gl.SAMPLES);
        samples=Array.from(supported||[]).filter(value=>value<=4&&value<=renderer.capabilities.maxSamples).reduce((best,value)=>Math.max(best,value),0);
      }catch{/* Retina resolution remains available on devices without MSAA. */}
      composer.renderTarget1.samples=composer.renderTarget2.samples=samples;
      renderer.domElement.dataset.renderSamples=String(samples);
    }
    composer.addPass(new RenderPass(scene, camera));
    const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), .86, compact?.34:.52, .70);
    if(compact)preserveBloomCoverage(bloom);
    const output = new OutputPass();
    composer.addPass(bloom); composer.addPass(output);
    // Bloom's additive composite writes opaque alpha. Restore coverage from
    // emitted light for the transparent desktop window, keeping RGB premultiplied.
    const transparentOutput=compact?new ShaderPass({
      uniforms:{tDiffuse:{value:null}},
      vertexShader:'varying vec2 vUv; void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
      fragmentShader:COMPANION_COVERAGE_FRAGMENT
    }):null;
    if(transparentOutput)composer.addPass(transparentOutput);
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2(previousMotion.current?.pointerX??5,previousMotion.current?.pointerY??5);
    let frame = 0, disposed = false, contextLost = false, down = null, drag = false;
    let interactionAt=performance.now();
    let activeHover = null, activeSector = null, activeInstrument = null, activeMeaning = null, last = performance.now(), projectedAt = 0;
    let pendingHover=null,hoverReadyAt=0,hoverPresented=false;
    let sampleStarted=last,sampleDuration=0,sampleFrames=0;
    let targetPosition = null, targetLook = null, viewReason='initial';
    const viewReporter=createOrbViewReporter({initialZoomed:previousView.current?.zoomed});
    const project = new THREE.Vector3();
    const assemblyCenter=new THREE.Vector3(),assemblyEdge=new THREE.Vector3();
    const hoverTarget = new THREE.Vector3();
    const eyeWorld=new THREE.Vector3(),eyeInRoot=new THREE.Vector3();
    const contactSphere=new THREE.Sphere(new THREE.Vector3(),2.62);
    const contactPoint=new THREE.Vector3(),contactLight=new THREE.Vector3(),heartPoint=new THREE.Vector3();
    const surfacePoint=new THREE.Vector3();let hasSurfaceContact=false;
    if(previousMotion.current?.contactLight)contactLight.copy(previousMotion.current.contactLight);
    const gaze=new THREE.Vector2(previousMotion.current?.gazeX||0,previousMotion.current?.gazeY||0),gazeTarget=new THREE.Vector2();
    let presenceTime=previousMotion.current?.presenceTime||0,contactStrength=previousMotion.current?.contactStrength||0;
    root.rotation.set(-.12+gaze.y,-.22+gaze.x,-.1);
    root.position.y=Math.sin(presenceTime*.45)*.017;
    const hoverTint=new THREE.Color('#ffe4aa');
    const facingQuaternion=new THREE.Quaternion();
    const eyeFacing=new THREE.Quaternion(),eyeFocusPoint=new THREE.Vector3();
    const edgeHot=new THREE.Color('#ffe4a3'),edgeRest=new THREE.Color('#d58d32');
    const changed = () => { if (down) drag = true; };
    const started=()=>{interactionAt=performance.now();targetPosition=null;targetLook=null;viewReason='gesture'};
    controls.addEventListener('change', changed);
    controls.addEventListener('start',started);
    function resize() {
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      camera.aspect = rect.width / rect.height;
      // Keep the assembly framed by the smaller dimension of a narrow pane.
      // Camera position/zoom remain the user's; resize changes only projection.
      camera.fov=THREE.MathUtils.radToDeg(2*Math.atan(Math.tan(39*Math.PI/360)/Math.min(1,camera.aspect)));
      camera.updateProjectionMatrix();
      renderer.setSize(rect.width, rect.height); composer.setSize(rect.width, rect.height);
    }
    const resizeObserver = new ResizeObserver(resize); resizeObserver.observe(element); resize();
    function locate(event) {
      const rect = element.getBoundingClientRect();
      pointer.set((event.clientX - rect.left) / rect.width * 2 - 1, -(event.clientY - rect.top) / rect.height * 2 + 1);
    }
    const stopAccessoryEvent=event=>{event.preventDefault();event.stopImmediatePropagation();};
    function finishAccessoryDrag(event,cancelled=false){
      const session=accessoryDrag;if(!session||event?.pointerId!==undefined&&event.pointerId!==session.pointerId)return false;
      accessoryDrag=null;down=null;drag=false;controls.enabled=session.controlsEnabled;
      const current=latest.current;
      const next=cancelled?current.appearance:session.preview;
      accessories.syncAppearance(next,{diameter:5.4,selected:current.selectedAccessory});
      appliedAppearance=current.appearance;appliedAccessorySelection=current.selectedAccessory;
      if(!cancelled&&session.changed)current.onAppearanceChange?.(next);
      if(renderer.domElement.hasPointerCapture(session.pointerId))renderer.domElement.releasePointerCapture(session.pointerId);
      if(event?.preventDefault)stopAccessoryEvent(event);
      interactionAt=performance.now();return true;
    }
    function accessoryPointerDown(event){
      if(compact||event.button!==0||!latest.current.onAppearanceChange)return;
      syncAccessories();locate(event);raycaster.setFromCamera(pointer,camera);
      const hit=accessories.pick(raycaster);if(!hit)return;
      const source=latest.current.appearance,appearance=sanitizeAppearance(source),item=appearance.items.find(piece=>piece.id===hit.id),model=accessories.models.get(hit.id);
      if(!item||!model)return;
      // The pointer's initial offset from the model origin is retained. A drag
      // through the brim never snaps the centre of the hat under the cursor.
      const origin=model.getWorldPosition(new THREE.Vector3()).project(camera);
      accessoryDrag={id:hit.id,pointerId:event.pointerId,source,appearance,preview:appearance,placement:item,offset:new THREE.Vector2(pointer.x-origin.x,pointer.y-origin.y),controlsEnabled:controls.enabled,changed:false};
      down={x:event.clientX,y:event.clientY};drag=false;controls.enabled=false;targetPosition=targetLook=null;
      interactionAt=performance.now();latest.current.onHover(null);latest.current.onAccessorySelect?.(hit.id);
      renderer.domElement.setPointerCapture(event.pointerId);stopAccessoryEvent(event);
    }
    function accessoryPointerMove(event){
      const session=accessoryDrag;if(!session||event.pointerId!==session.pointerId)return;
      locate(event);interactionAt=performance.now();
      const target=new THREE.Vector2(pointer.x-session.offset.x,pointer.y-session.offset.y);
      const placement=solveAccessoryPlacement(session.placement,target,root,camera,5.4);
      session.preview=updateAccessory(session.appearance,session.id,placement);session.placement={...session.placement,...placement};
      const original=session.appearance.items.find(item=>item.id===session.id);
      session.changed=Math.hypot(placement.x-original.x,placement.y-original.y)>1e-6;
      accessories.syncAppearance(session.preview,{diameter:5.4,selected:session.id});
      stopAccessoryEvent(event);
    }
    const accessoryPointerUp=event=>finishAccessoryDrag(event,false);
    const accessoryPointerCancel=event=>finishAccessoryDrag(event,true);
    const accessoryEscape=event=>{if(event.key==='Escape'&&accessoryDrag)finishAccessoryDrag(event,true)};
    const accessoryBlur=()=>finishAccessoryDrag(null,true);
    // Capture at the host before OrbitControls' canvas listener sees a genuine
    // accessory hit. Empty space and gaps continue through to the original orb.
    element.addEventListener('pointerdown',accessoryPointerDown,true);
    element.addEventListener('pointermove',accessoryPointerMove,true);
    element.addEventListener('pointerup',accessoryPointerUp,true);
    element.addEventListener('pointercancel',accessoryPointerCancel,true);
    element.addEventListener('lostpointercapture',accessoryPointerCancel,true);
    window.addEventListener('keydown',accessoryEscape,true);window.addEventListener('blur',accessoryBlur);
    const move = event => { interactionAt=performance.now();locate(event); if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4) drag = true; };
    const pointerDown = event => { interactionAt=performance.now();locate(event); down = { x: event.clientX, y: event.clientY }; drag = false; targetPosition = targetLook = null; };
    // Pick the nearest actual selectable surface across all layers. Dense word
    // rails must not claim a click through a nearer ring or cartridge.
    function pickSurface() {
      const candidates=study==='words'?[...words.hits]:study==='structure'?[...instruments]:[...words.hits,...hits.filter(hit=>hit.parent.visible),...instruments];
      if(study==='all'&&latest.current.contextLens)candidates.push(...sectors.map(sector=>sector.hit));
      return raycaster.intersectObjects(candidates,false)[0]||null;
    }
    const pointerUp = event => {
      locate(event); if (!down || drag) { down = null; return; }
      raycaster.setFromCamera(pointer, camera);
      const picked=pickSurface()?.object.userData;
      if(picked?.meaning)latest.current.onMeaning(picked.meaning);
      else if(picked?.node)latest.current.onSelect(picked.node.id);
      else if(picked?.sector)latest.current.setFilter(latest.current.filter===picked.sector?'all':picked.sector);
      else if(picked?.instrument==='sources')latest.current.onSources?.();
      else if(picked?.instrument==='audit')latest.current.onAudit?.();
      else if(picked?.instrument)latest.current.onInstrument?.(picked.instrument);
      down = null;
    };
    const leave = () => { if(accessoryDrag)return;pointer.set(5, 5); down = null; latest.current.onHover(null); activeHover = activeSector = activeInstrument = activeMeaning = null;pendingHover=null;hoverPresented=false; };
    const context = event => event.preventDefault();
    element.addEventListener('pointermove', move); element.addEventListener('pointerdown', pointerDown); element.addEventListener('pointerup', pointerUp); element.addEventListener('pointerleave', leave); element.addEventListener('contextmenu', context);
    const loseContext = event => { event.preventDefault(); contextLost = true; onFailure(true); };
    renderer.domElement.addEventListener('webglcontextlost', loseContext);

    controlsRef.current = {
      reset() { viewReason='reset';targetPosition = new THREE.Vector3(.18, .5, 11.1); targetLook = new THREE.Vector3(); },
      zoom(direction) {
        viewReason='zoom';
        const look=(targetLook||controls.target).clone();
        const offset=(targetPosition||camera.position).clone().sub(look);
        offset.setLength(clamp(offset.length()*(direction>0?.85:1.17),controls.minDistance,controls.maxDistance));
        targetPosition=look.clone().add(offset);targetLook=look;
      },
      focus(id) {
        viewReason='focus';
        const object = nodeObjects.find(o => o.node.id === id);
        if (!object) return;
        object.group.getWorldPosition(hoverTarget);
        targetLook = hoverTarget.clone().multiplyScalar(.48);
        const direction = hoverTarget.clone().normalize();
        if (!direction.length()) direction.set(0, 0, 1);
        targetPosition = targetLook.clone().add(direction.multiplyScalar(8.5));
      },
    };

    function render(now) {
      if (disposed || contextLost) return;
      if(document.hidden){frame=0;return;}
      frame = requestAnimationFrame(render);
      const interval=now-last;
      const current = latest.current;
      // Give local inference the GPU while it works. Idle choreography needs
      // fewer frames than direct manipulation; scene fidelity stays unchanged.
      const frameBudget=compact?(current.paused?2:30):current.busy?15:(down||targetPosition||now-interactionAt<650)?60:30;
      if(interval<1000/frameBudget)return;
      const delta = Math.min(Math.max(0,interval) / 1000, .05); last = now;
      if(accessoryDrag&&(current.appearance!==accessoryDrag.source||!current.onAppearanceChange))finishAccessoryDrag(null,true);
      syncAccessories();
      if(current.onFrameSample){
        sampleDuration+=Math.max(0,interval);sampleFrames++;
        if(now-sampleStarted>=2000&&sampleDuration>0){
          current.onFrameSample({fps:sampleFrames*1000/sampleDuration,meanFrameMs:sampleDuration/sampleFrames,frames:sampleFrames});
          sampleStarted=now;sampleDuration=0;sampleFrames=0;
        }
      }
      const operation=aidaState({busy:current.busy,semantic:current.semantic,activity:current.activity});
      sectorGroup.visible=current.contextLens&&study==='all';
      const agentFocus=new Set(operation.focusIds);
      if (targetPosition&&!accessoryDrag) {
        camera.position.lerp(targetPosition, .065); controls.target.lerp(targetLook, .065);
        if (camera.position.distanceTo(targetPosition) < .002) { targetPosition = targetLook = null; }
      }
      if(!accessoryDrag)controls.update();
      const view=viewReporter.update(camera.position.distanceTo(controls.target),now,viewReason);
      if(view)current.onViewChange?.(view);
      if(!current.paused&&!down)presenceTime+=delta;
      const hoveredModule=activeInstrument==='state'||activeInstrument==='audit'?'activity':activeInstrument;
      const choreography=conductor.update(delta,{elapsed:presenceTime,paused:current.paused||!!down,openModule:current.openModule,selectedRecord:current.semanticSelected,hoverKey:activeMeaning||(hoveredModule?`module:${hoveredModule}`:null)});
      raycaster.setFromCamera(pointer,camera);
      contactSphere.center.copy(root.position);
      const contact=!down&&Math.abs(pointer.x)<=1&&Math.abs(pointer.y)<=1
        ? raycaster.ray.intersectSphere(contactSphere,contactPoint):null;
      const targetStrength=contact?1:0;
      contactStrength=current.paused?targetStrength:THREE.MathUtils.damp(contactStrength,targetStrength,8,delta);
      if(contact)contactLight.lerp(hasSurfaceContact?surfacePoint:contactPoint,1-Math.exp(-delta*13));
      if(!current.paused&&!down){
        gazeTarget.set(contact ? pointer.x*.035 : 0,contact ? -pointer.y*.025 : 0);
        gaze.lerp(gazeTarget,1-Math.exp(-delta*4.5));
      }
      if(!accessoryDrag){
        root.rotation.set(-.12+gaze.y+Math.sin(choreography.phase*.17)*.024,-.22+gaze.x+Math.sin(choreography.phase*.13)*.038,-.1+choreography.twist*.28);
        root.position.set(-choreography.spread*.055,Math.sin(presenceTime*.45)*.017+choreography.breathing*.012,0);
        root.scale.setScalar(1+choreography.breathing*.009+choreography.spread*.018);
      }
      indexLayer.rotation.set(.82+Math.sin(choreography.focusAngle)*choreography.spread*.23,.15-Math.cos(choreography.focusAngle)*choreography.spread*.18,-.24-choreography.twist*.85+Math.sin(choreography.phase*.12)*.045);
      indexLayer.scale.setScalar(1+choreography.spread*.035+choreography.breathing*.008);
      root.updateWorldMatrix(true,true);
      root.getWorldQuaternion(facingQuaternion).invert().multiply(camera.quaternion);
      let eyeFocus=null;
      const focusedObject=current.openModule?words.group.getObjectByName(`state-cartridge-${current.openModule}`)
        :current.semanticSelected?words.hits.find(hit=>hit.userData.meaning?.kind==='record'&&hit.userData.meaning.id===current.semanticSelected)?.parent:null;
      if(focusedObject){
        focusedObject.getWorldPosition(eyeFocusPoint);eyeFocusPoint.project(camera);
        if(eyeFocusPoint.z<1)eyeFocus={x:clamp(eyeFocusPoint.x,-1,1),y:clamp(eyeFocusPoint.y,-1,1),kind:current.openModule?'module':'record'};
      }else{
        const focusId=operation.focusIds.find(id=>positions.has(id));
        if(focusId){root.localToWorld(eyeFocusPoint.copy(positions.get(focusId)));eyeFocusPoint.project(camera);if(eyeFocusPoint.z<1)eyeFocus={x:clamp(eyeFocusPoint.x,-1,1),y:clamp(eyeFocusPoint.y,-1,1),kind:'record'}}
      }
      const eyePose=eyeGaze.update(delta,{elapsed:presenceTime,paused:current.paused||!!down,cursor:{x:clamp(pointer.x,-1,1),y:clamp(pointer.y,-1,1),active:!down&&Math.abs(pointer.x)<=1&&Math.abs(pointer.y)<=1},focus:eyeFocus});
      ornament.evidenceCore.getWorldQuaternion(eyeFacing).invert().multiply(camera.quaternion);
      ornament.evidenceCore.userData.positionEye(eyePose,eyeFacing);
      ornament.evidenceCore.getWorldPosition(eyeWorld);
      eyeInRoot.copy(eyeWorld);root.worldToLocal(eyeInRoot);
      sourceCore.position.copy(eyeInRoot);sourceCore.updateWorldMatrix(true,false);
      coreLight.position.copy(eyeInRoot);
      raycaster.ray.closestPointToPoint(eyeWorld,heartPoint);
      const heartHover=contactStrength*Math.exp(-heartPoint.distanceToSquared(eyeWorld)*1.15);
      ornament.evidenceCore.worldToLocal(heartPoint);
      const pulse=ornament.update?.(delta,operation,current.paused||!!down,{
        strength:contactStrength,worldPoint:contactLight,heartHover,heartPoint,instrument:activeInstrument,choreography,gaze:eyePose,eyeFacing,
      })||0;
      words.update(delta,{elapsed:presenceTime,paused:current.paused||!!down,selectedRecord:current.semanticSelected,openModule:current.openModule,hoverKey:activeMeaning,cameraQuaternion:camera.quaternion,operation,choreography});
      coreLight.material.opacity=.13+pulse*.06+(operation.active ? .025 : 0)+heartHover*.035+choreography.amount*.025;
      coreLight.scale.setScalar(.94+pulse*.05);
      const selectedNeighbours = connected.get(current.selected) || new Set();
      nodeObjects.forEach(entry => {
        const {group,dot,sprite,ring,node}=entry;
        const visible = matches(node, current.filter);
        group.visible = visible;
        const isSelected = current.selected === node.id, isHover = activeHover === node.id, isAgentFocus=agentFocus.has(node.id);
        entry.hoverMix=current.paused ? Number(isHover) : THREE.MathUtils.damp(entry.hoverMix,Number(isHover),12,delta);
        const hoverMix=entry.hoverMix;
        const related = !current.selected || isSelected || selectedNeighbours.has(node.id);
        dot.material.color.set(isSelected ? '#ffe2a0' : isAgentFocus ? '#ffd78e' : TINTS[node.type] || '#ffd285').lerp(hoverTint,hoverMix);
        dot.scale.setScalar(isSelected ? 1.20 : isAgentFocus ? 1.05 : (current.contextLens ? .7 : .42)+hoverMix*.55);
        const baseOpacity=isAgentFocus ? .85 : current.contextLens ? .66 : .09;
        dot.material.opacity=isSelected ? 1 : baseOpacity+(1-baseOpacity)*hoverMix;
        sprite.visible=isSelected||hoverMix>.005||isAgentFocus||current.contextLens;
        const baseGlow=isAgentFocus ? .70 : related&&current.contextLens ? .46 : 0;
        sprite.material.opacity = isSelected ? .54 : baseGlow+(.62-baseGlow)*hoverMix;
        sprite.scale.setScalar(isSelected ? .34 : isAgentFocus ? .30 : .23+hoverMix*.13);
        ring.visible = isSelected || isAgentFocus;
        ring.material.opacity=isSelected ? .8 : .5;
        if (ring.visible) ring.quaternion.copy(facingQuaternion);
      });
      edgeObjects.forEach(object => {
        const edge = object.userData.edge;
        const a = nodeById.get(edge.from_id), b = nodeById.get(edge.to_id);
        object.visible = matches(a, current.filter) && matches(b, current.filter);
        const selectedEdge = current.selected === edge.from_id || current.selected === edge.to_id;
        const hoveredEdge = activeHover === edge.from_id || activeHover === edge.to_id;
        const agentEdge=agentFocus.has(edge.from_id)||agentFocus.has(edge.to_id);
        const targetOpacity=selectedEdge ? .62 : hoveredEdge ? .47 : agentEdge ? .39 : current.selected ? .025 : current.contextLens ? .07 : .035;
        object.material.opacity=current.paused ? targetOpacity : THREE.MathUtils.damp(object.material.opacity,targetOpacity,12,delta);
        object.material.color.lerp(selectedEdge||hoveredEdge ? edgeHot : edgeRest,current.paused ? 1 : 1-Math.exp(-delta*12));
      });
      sectors.forEach(({ mesh, type }) => { mesh.material.opacity = current.filter === type ? .85 : current.filter === 'all' || !current.filter ? current.contextLens ? .42 : .045 : .06; });
      const index=semanticProgress(current.semantic);
      indexProgress.geometry.setDrawRange(0,index.total>0?Math.floor(index.ratio*240)+1:0);
      indexProgress.material.color.set(index.state==='warming'?'#ffb84d':index.state==='ready'?'#e6be7a':'#929292');
      const indexAngle=indexStart+indexSpan*index.ratio;
      indexPointer.position.set(Math.cos(indexAngle)*indexRadius,Math.sin(indexAngle)*indexRadius,0);indexPointer.visible=index.total>0&&['ready','warming'].includes(index.state);
      indexPointer.material.opacity=index.state==='warming'&&!current.paused ? .7+Math.sin(now*.002)*.2 : .75;
      raycaster.setFromCamera(pointer, camera);
      const cosmeticHit=!down&&!compact&&current.onAppearanceChange?accessories.pick(raycaster):null;
      const surfaceHit=!down&&!cosmeticHit?pickSurface():null;
      const meaningHit=surfaceHit?.object.userData.meaning?surfaceHit:null;
      const hit=surfaceHit?.object.userData.node?surfaceHit:null;
      const sectorHit=surfaceHit?.object.userData.sector?surfaceHit:null;
      const instrumentHit=surfaceHit?.object.userData.instrument?surfaceHit:null;
      hasSurfaceContact=!!surfaceHit;
      if(surfaceHit)surfacePoint.copy(surfaceHit.point);
      const hoverId = hit?.object.userData.node.id || null;
      const sector = sectorHit?.object.userData.sector || null;
      const instrument = instrumentHit?.object.userData.instrument || null;
      const meaningKey=meaningHit?.object.userData.meaning.key||null;
      element.style.cursor = down ? 'grabbing' : cosmeticHit?'grab':meaningHit||hit || sectorHit || instrumentHit ? 'pointer' : 'grab';
      if (meaningKey!==activeMeaning||hoverId !== activeHover || sector !== activeSector || instrument !== activeInstrument) {
        activeMeaning=meaningKey;activeHover = hoverId; activeSector = sector; activeInstrument = instrument;
        pendingHover=meaningHit?{meaning:meaningHit.object.userData.meaning}
          :hoverId?{node:nodeById.get(hoverId)}
          :sector?{sector,count:groups.find(g=>g.type===sector)?.count||0}
          :instrument?{instrument,count:instrument==='sources'?current.sourceCount:instrument==='revisions'?ornament.revisionCount:instrument==='index'?index.total:current.eventCount,index}:null;
        hoverReadyAt=now+160;hoverPresented=false;
        current.onHover(null);
      }
      // Mechanical feedback is immediate; a reading annotation waits for a
      // stable target so sweeping across dense word paths cannot flash cards.
      if(pendingHover&&!hoverPresented&&now>=hoverReadyAt){hoverPresented=true;current.onHover(pendingHover);}
      bloom.strength = (operation.active ? (compact?.36:.54) : (compact?.30:.46))+pulse*.045+contactStrength*.012;
      composer.render();
      if(current.onAssemblyFrame){
        const width=element.clientWidth,height=element.clientHeight;
        root.getWorldPosition(assemblyCenter);
        assemblyEdge.set(2.7,0,0).applyQuaternion(camera.quaternion).add(assemblyCenter);
        assemblyCenter.project(camera);assemblyEdge.project(camera);
        current.onAssemblyFrame({x:(assemblyCenter.x*.5+.5)*width,y:(-.5*assemblyCenter.y+.5)*height,radius:Math.abs(assemblyEdge.x-assemblyCenter.x)*width*.5,accessories:compact?[]:accessories.project(camera,{width,height})});
      }
      if (!compact&&now - projectedAt > 65) {
        projectedAt = now;
        const rect = element.getBoundingClientRect(), candidates=[];
        const add=(position,value)=>{
          root.localToWorld(project.copy(position));project.project(camera);
          if(project.z>1||Math.abs(project.x)>1.2||Math.abs(project.y)>1.2)return;
          candidates.push({...value,x:(project.x*.5+.5)*rect.width,y:(-project.y*.5+.5)*rect.height,depth:project.z});
        };
        if(current.selected){
          const chosen=nodeById.get(current.selected);
          if(chosen&&matches(chosen,current.filter))add(positions.get(chosen.id),{kind:'node',id:chosen.id,title:chosen.title,type:chosen.type,selected:true});
          [...selectedNeighbours].map(id=>nodeById.get(id)).filter(n=>n&&matches(n,current.filter)).sort((a,b)=>connected.get(b.id).size-connected.get(a.id).size||a.title.localeCompare(b.title)).slice(0,current.contextLens?2:0).forEach(node=>add(positions.get(node.id),{kind:'node',id:node.id,title:node.title,type:node.type,selected:false}));
        }else if(operation.active&&agentFocus.size){
          [...agentFocus].map(id=>nodeById.get(id)).filter(Boolean).filter(n=>matches(n,current.filter)).slice(0,2).forEach(node=>add(positions.get(node.id),{kind:'node',id:node.id,title:node.title,type:node.type,agentFocus:true,selected:false}));
        }else if(current.contextLens){
          layout.clusters.map(cluster=>({...cluster,visible:cluster.ids.filter(id=>matches(nodeById.get(id),current.filter)).length})).filter(c=>c.visible).slice(0,rect.width<650?2:4).forEach(cluster=>add(cluster.center,{kind:'cluster',id:cluster.key,title:cluster.label,count:cluster.visible,selected:false}));
        }
        const output=[],minY=rect.width<650?190:180,maxY=Math.max(minY,rect.height-175),spacing=current.selected?80:62;
        const capacity=Math.max(1,Math.floor((maxY-minY)/spacing)+1);
        for(const side of ['left','right']){
          const entries=candidates.filter(p=>(p.x<rect.width*.5?'left':'right')===side).sort((a,b)=>Number(b.selected)-Number(a.selected)||a.y-b.y).slice(0,capacity).sort((a,b)=>a.y-b.y);
          entries.forEach((entry,i)=>{
            const labelX=side==='left'?27:Math.max(210,rect.width-198);
            const labelY=clamp(entry.y,minY+i*spacing,Math.max(minY+i*spacing,maxY-(entries.length-i-1)*spacing));
            output.push({...entry,side,labelX,labelY,endX:side==='left'?labelX+158:labelX,elbowX:side==='left'?labelX+180:labelX-20});
          });
        }
        current.onProjection(output);
      }
    }
    frame = requestAnimationFrame(render);
    return () => {
      finishAccessoryDrag(null,true);
      previousView.current = { position: camera.position.clone(), target: controls.target.clone(), zoomed:viewReporter.snapshot().zoomed };
      previousMotion.current={presenceTime,gazeX:gaze.x,gazeY:gaze.y,pointerX:pointer.x,pointerY:pointer.y,contactStrength,contactLight:contactLight.clone(),instrument:ornament.snapshotMotion(),words:words.snapshotMotion(),conductor:conductor.snapshotMotion(),eye:eyeGaze.snapshotMotion()};
      disposed = true; cancelAnimationFrame(frame); resizeObserver.disconnect(); controls.removeEventListener('change',changed);controls.removeEventListener('start',started);controls.dispose(); controlsRef.current = null;
      element.removeEventListener('pointermove', move); element.removeEventListener('pointerdown', pointerDown); element.removeEventListener('pointerup', pointerUp); element.removeEventListener('pointerleave', leave); element.removeEventListener('contextmenu', context);
      element.removeEventListener('pointerdown',accessoryPointerDown,true);element.removeEventListener('pointermove',accessoryPointerMove,true);element.removeEventListener('pointerup',accessoryPointerUp,true);element.removeEventListener('pointercancel',accessoryPointerCancel,true);element.removeEventListener('lostpointercapture',accessoryPointerCancel,true);
      window.removeEventListener('keydown',accessoryEscape,true);window.removeEventListener('blur',accessoryBlur);
      renderer.domElement.removeEventListener('webglcontextlost', loseContext);
      releaseOrbGraphics({renderer,composer,passes:[bloom,output,transparentOutput],scene,layers:[accessories,words]});
    };
  }, [nodes, edges, groups, sourceRecords, layout, meaning.records, meaning.modules, onFailure, controlsRef, study, fontRevision, compact, documentVisible]);
  return <div className="aida-orb-webgl" ref={host} style={edgeFade?{maskImage:ORB_EDGE_MASK,WebkitMaskImage:ORB_EDGE_MASK}:undefined}/>;
}

function SheetHeader({label,closeLabel,onClose}) {
  return <header className="aida-orb-sheet-header"><span className="aida-orb-kicker">{label}</span><button type="button" className="aida-orb-sheet-close" aria-label={closeLabel} onClick={onClose}><X size={15}/></button></header>;
}

function IndexReadout({index}) {
  return <div className="aida-orb-index-readout">
    <div className="aida-orb-progress-track" role="progressbar" aria-label="Semantic indexing progress" aria-valuemin={0} aria-valuemax={index.total||1} aria-valuenow={index.indexed}><span style={{width:`${index.ratio*100}%`}}/></div>
    <div className="aida-orb-index-counts"><span><strong>{index.indexed.toLocaleString()}</strong>indexed</span><span><strong>{index.pending.toLocaleString()}</strong>pending</span><span><strong>{index.total.toLocaleString()}</strong>total</span></div>
    <span className="aida-orb-instrument-state">Reported state <strong>{index.state}</strong></span>
  </div>;
}

function StatePanel({instrument,operation,index,revisionCount,nodeCount,sourceCount,chosen,agentFocusNodes,recent,onAudit,onSources,onClose}) {
  const title=instrument==='index'?index.label:instrument==='revisions'?'Context history':instrument==='activity'?'Recent changes':operation.source==='paired-agent'?operation.modeLabel:operation.label;
  return <aside className="aida-orb-sheet aida-orb-instrument-panel" role="dialog" aria-label={instrument==='index'?'Search index state':instrument==='revisions'?'Revision track details':instrument==='activity'?'Recent recorded changes':'AIDA operational state'}>
    <SheetHeader label="AIDA / STATE" closeLabel="Close instrument details" onClose={onClose}/>
    <div className="aida-orb-sheet-body"><h3>{title}</h3>
      {instrument==='index'?<><p>The outer ring follows the local recall index.</p><IndexReadout index={index}/></>:instrument==='revisions'?<><div className="aida-orb-revision-count"><strong>{revisionCount}</strong><span>additional {revisionCount===1?'revision':'revisions'}<br/>across {nodeCount} current {nodeCount===1?'memory':'memories'}</span></div><p>Earlier interpretations remain inspectable in each memory’s history.</p></>:<>
        {instrument!=='activity'&&<><p>{operation.active||operation.key==='locked'?operation.detail:'No current agent activity is being reported. Your local context is available.'}</p>{operation.agentReported&&<span className="aida-orb-agent-report">Paired agent report <time>{new Date(operation.reportedAt).toLocaleTimeString('en-SG',{hour:'2-digit',minute:'2-digit',second:'2-digit'})}</time></span>}{agentFocusNodes?.length>0&&<div className="aida-orb-held-context"><span>AGENT CONTEXT</span>{agentFocusNodes.slice(0,3).map(node=><strong key={node.id}>{node.title}</strong>)}</div>}{chosen&&<div className="aida-orb-held-context"><span>YOUR SELECTED CONTEXT</span><strong>{chosen.title}</strong><small>{LABELS[chosen.type]||chosen.type}</small></div>}<dl className="aida-orb-state-facts"><div><dt>Available context</dt><dd>{nodeCount} {nodeCount===1?'memory':'memories'}</dd></div><div><dt>Original sources</dt><dd><button type="button" onClick={onSources}>{sourceCount} {sourceCount===1?'record':'records'} <ArrowUpRight size={11}/></button></dd></div><div><dt>Agent reporting</dt><dd>{operation.agentReported?'Live report':'No current report'}</dd></div></dl><span className="aida-orb-section-label">RECENTLY RECORDED</span></>}
        <div className="aida-orb-recent-events">{recent.length?recent.map(event=><div key={event.id||`${event.at}-${event.action}`}><Activity size={13}/><span>{activityLabel(event.action)}<time>{event.at?new Date(event.at).toLocaleString('en-SG',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}):'Time not recorded'}</time></span></div>):<p>No changes have been recorded.</p>}</div>
      </>}
    </div>
    {instrument!=='index'&&<footer className="aida-orb-sheet-footer"><button type="button" className="aida-orb-instrument-action" onClick={onAudit}>Open change history <ArrowUpRight size={14}/></button></footer>}
  </aside>;
}

function MeaningDock({record,module,meaning,onChoose,onSelect,onSources,onAudit,onDirectory,onClose}) {
  const title=record?.title||({context:'Context',sources:'Evidence',revisions:'Revisions',index:'Recall',activity:'Process',open_loops:'Open loops'}[module?.id]||module?.label);
  const itemLabel=module?.id==='context'?'MEMORIES':module?.id==='sources'?'ORIGINAL RECORDS':module?.id==='revisions'?'REVISED MEMORIES':module?.id==='activity'?'RECENTLY RECORDED':'OPEN RECORDS';
  const formatDetail=item=>item.kind==='event'&&Number.isFinite(Date.parse(item.detail))?new Date(item.detail).toLocaleString('en-SG',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}):LABELS[item.detail]||item.detail;
  return <aside className="aida-orb-sheet aida-orb-meaning-dock" aria-label={record?'Memory inspection':`${module.label.toLowerCase()} mechanism`}>
    <SheetHeader label={record?'CONTEXT / EXTRACTED':`MECHANISM / ${module.label}`} closeLabel="Return mechanism to assembly" onClose={onClose}/>
    <div className="aida-orb-sheet-body">
      <h3>{title}</h3>
      {record?<>
        <span className="aida-orb-meaning-provenance">{record.provenance}<i/>{LABELS[record.type]||record.type}</span>
        <p className="aida-orb-memory-excerpt">{record.text||'This memory has no saved excerpt.'}</p>
        <dl className="aida-orb-meaning-facts"><div><dt>Cited sources</dt><dd>{record.sourceCount}</dd></div><div><dt>Revision</dt><dd>{record.revision}</dd></div><div><dt>Status</dt><dd>{record.status}</dd></div></dl>
      </>:<>
        {module.id!=='activity'&&<p className="aida-orb-module-summary">{module.summary}</p>}
        {module.id==='context'&&meaning.renderedCount<meaning.viewCount&&<p className="aida-orb-caption">{meaning.renderedCount} memories represented in the orb. All {meaning.viewCount} are available in the directory.</p>}
        {module.id==='activity'&&<div className="aida-orb-process-report"><span className="aida-orb-section-label">{meaning.operation.agentReported?'CALLER-REPORTED ACTIVITY':'RECORDED STATE'}</span>{module.lines.slice(0,meaning.operation.agentReported?3:2).map((line,i)=><p key={i}>{line}</p>)}</div>}
        {module.id==='index'&&<IndexReadout index={meaning.index}/>}
        {module.items.length>0&&<section className="aida-orb-items-section"><span className="aida-orb-section-label">{itemLabel}</span><div className="aida-orb-meaning-items">{module.items.slice(0,5).map(item=>item.kind==='record'?<button type="button" key={item.id} onClick={()=>onChoose({kind:'record',id:item.id})}><span><strong>{item.title}</strong><small>{formatDetail(item)}</small></span><ArrowUpRight size={13}/></button>:<div key={item.id}><span><strong>{item.title}</strong><small>{formatDetail(item)}</small></span></div>)}</div></section>}
        {!module.items.length&&!['index','activity'].includes(module.id)&&<p className="aida-orb-caption">No records in this mechanism yet.</p>}
      </>}
    </div>
    <footer className="aida-orb-sheet-footer">
      {record&&<button type="button" className="aida-orb-instrument-action" onClick={()=>onSelect(record.id)}>Open memory <ArrowUpRight size={14}/></button>}
      {module?.id==='context'&&<button type="button" className="aida-orb-instrument-action" onClick={onDirectory}>Browse all memories <ArrowUpRight size={14}/></button>}
      {module?.id==='sources'&&<button type="button" className="aida-orb-instrument-action" onClick={onSources}>Open source library <ArrowUpRight size={14}/></button>}
      {['revisions','activity'].includes(module?.id)&&<button type="button" className="aida-orb-instrument-action" onClick={onAudit}>Open change history <ArrowUpRight size={14}/></button>}
      <button type="button" className="aida-orb-meaning-return" onClick={onClose}><RotateCcw size={12}/>Return to assembly</button>
    </footer>
  </aside>;
}

export default function AidaOrb({ state, onSelect, selected, filter='all', setFilter, busy, onSources, onAudit, onFrameSample, study='all', presentation='full', controlSlot, onViewChange, appearance, onAppearanceChange, onAccessorySelect, selectedAccessory, motionPaused=false, active=true }) {
  const rawNodes=state?.nodes||EMPTY,locked=state?.locked===true||state?.stats?.semantic_index?.state==='locked';
  const edges=locked?EMPTY:state?.edges||EMPTY,sources=locked?EMPTY:state?.sources||EMPTY;
  const [view,setView]=useState(()=>({distance:11.113,zoomRatio:1,zoomed:false,reason:'initial'}));
  const companion=presentation==='companion';
  const embedded=presentation==='embedded'||presentation==='workspace'||companion;
  const accessoriesRef=useRef(null);
  const assemblyFrame=useCallback(frame=>accessoriesRef.current?.setFrame(frame),[]);
  const reportView=useCallback(value=>{setView(value);onViewChange?.(value)},[onViewChange]);
  const [paused,setPaused]=useState(()=>window.matchMedia?.('(prefers-reduced-motion: reduce)').matches||false);
  const [hover,setHover]=useState(null),[labels,setLabels]=useState([]),[failure,setFailure]=useState(false);
  const [directory,setDirectory]=useState(false),[directoryQuery,setDirectoryQuery]=useState(''),[directoryCluster,setDirectoryCluster]=useState(null);
  const [instrument,setInstrument]=useState(null),[contextLens,setContextLens]=useState(false);
  const [semanticSelected,setSemanticSelected]=useState(selected||null),[openModule,setOpenModule]=useState(null);
  const [localInspection,setLocalInspection]=useState(false);
  const nodes=useMemo(()=>locked?EMPTY:rawNodes.map(node=>['sensitive','restricted'].includes(node.sensitivity)&&node.id!==semanticSelected?{...node,title:'Protected memory',body:'Select this memory to reveal its context.',display_summary:null,space:'Protected context',tags:['Protected context']}:node),[rawNodes,locked,semanticSelected]);
  const controls=useRef(null);
  const [expiryTick,refreshClock]=useState(0);
  const activity=locked?null:state?.stats?.agent_activity;
  const groups=useMemo(()=>Object.entries(nodes.reduce((out,node)=>{out[node.type]=(out[node.type]||0)+1;return out;},{})).map(([type,count])=>({type,count})).sort((a,b)=>b.count-a.count||a.type.localeCompare(b.type)),[nodes]);
  const layout=useMemo(()=>memoryLayout(nodes,edges),[nodes,edges]);
  const activeNodes=useMemo(()=>nodes.filter(n=>matches(n,filter)),[nodes,filter]);
  const meaning=useMemo(()=>deriveOrbMeaning({...state,nodes:activeNodes},Date.now(),{busy,selectedId:semanticSelected}),[state,activeNodes,busy,semanticSelected,expiryTick]);
  const inspectedRecord=localInspection?meaning.records.find(record=>record.id===semanticSelected):null;
  const inspectedModule=meaning.modules.find(module=>module.id===openModule);
  const chosen=nodes.find(n=>n.id===selected),cluster=layout.clusters.find(c=>c.key===directoryCluster);
  const visibleDirectory=activeNodes.filter(n=>(!cluster||cluster.ids.includes(n.id))&&`${n.title} ${n.body||''}`.toLowerCase().includes(directoryQuery.toLowerCase()));
  const related=chosen?edges.filter(e=>e.from_id===selected||e.to_id===selected):[];
  const index=meaning.index,revisionCount=nodes.reduce((sum,node)=>sum+Math.max(0,(Number(node.revision)||1)-1),0);
  const eventCount=meaning.eventCount;
  const recent=meaning.recent.filter((event,i,all)=>all.findIndex(other=>other.action===event.action)===i).slice(0,3);
  const latestEvent=recent[0],operation=meaning.operation;
  const agentFocusNodes=operation.focusIds.map(id=>nodes.find(node=>node.id===id)).filter(Boolean);
  const primaryFocus=operation.focusIds.length ? agentFocusNodes[0] : chosen;
  useEffect(()=>{const media=window.matchMedia?.('(prefers-reduced-motion: reduce)');if(!media)return undefined;const change=()=>{if(media.matches)setPaused(true)};media.addEventListener('change',change);return()=>media.removeEventListener('change',change)},[]);
  useEffect(()=>{setHover(null);setDirectoryCluster(null)},[filter]);
  useEffect(()=>{setSemanticSelected(selected||null);setLocalInspection(false)},[selected]);
  useEffect(()=>{if(semanticSelected&&!activeNodes.some(node=>node.id===semanticSelected))setSemanticSelected(null)},[activeNodes,semanticSelected]);
  useEffect(()=>{const expires=Date.parse(activity?.expires_at);if(!Number.isFinite(expires))return undefined;const timer=setTimeout(()=>refreshClock(t=>t+1),Math.max(0,Math.min(expires-Date.now()+5,305000)));return()=>clearTimeout(timer)},[activity?.expires_at]);
  useEffect(()=>{const close=event=>{if(event.key==='Escape'){setDirectory(false);setInstrument(null);setHover(null);setOpenModule(null);setSemanticSelected(null)}};window.addEventListener('keydown',close);return()=>window.removeEventListener('keydown',close)},[]);
  function chooseMeaning({kind,id}){setDirectory(false);setInstrument(null);setHover(null);setLocalInspection(kind==='record'&&!embedded);if(kind==='record'){if(embedded){setSemanticSelected(id);onSelect(id)}else setSemanticSelected(current=>current===id?null:id);setOpenModule(null)}else{setOpenModule(current=>current===id?null:id);setSemanticSelected(null)}}
  function returnMechanism(){setOpenModule(null);setSemanticSelected(null);setLocalInspection(false);setHover(null)}
  function showStateInstrument(){returnMechanism();setDirectory(false);setInstrument('state')}
  function openMemory(id){setLocalInspection(false);onSelect(id)}
  function inspectInstrument(id){chooseMeaning({kind:'module',id:id==='state'||id==='activity'?'activity':id})}
  function openCallout(label){if(label.kind==='node')onSelect(label.id);else{setDirectoryCluster(label.id);setDirectoryQuery('');setDirectory(true);setInstrument(null)}}
  function showDirectory(){setDirectoryCluster(null);setDirectoryQuery('');setDirectory(!directory);setInstrument(null);returnMechanism()}
  function contextFilter(value){setContextLens(true);setFilter(value)}
  const hoverRecord=meaning.records.find(record=>record.id===(hover?.meaning?.kind==='record'?hover.meaning.id:hover?.node?.id));
  const hoverModule=meaning.modules.find(module=>module.id===hover?.meaning?.id);
  const hoverTitle=hoverRecord?.title||hoverModule?.label||(hover?.sector?TYPE_NAMES[hover.sector]||hover.sector:hover?.instrument==='state'?'AIDA state':hover?.instrument==='sources'?'Available context':hover?.instrument==='revisions'?'Revision track':hover?.instrument==='index'?'Search index':'Operational record');
  const hoverBody=hoverRecord?hoverRecord.text:hoverModule?hoverModule.summary:hover?.sector?`${hover.count} ${hover.count===1?"memory":"memories"} in this section.`:hover?.instrument==='state'?`${operation.label}.`:hover?.instrument==='sources'?`${sources.length} original records available in the vault.`:hover?.instrument==='revisions'?`${revisionCount} additional revisions across ${nodes.length} memories.`:hover?.instrument==='index'?`${index.detail}. ${index.pending.toLocaleString()} pending.`:`${eventCount.toLocaleString()} recorded vault operations.`;
  return <section className={`aida-orb ${embedded?'aida-orb-embedded':''} ${companion?'aida-orb-companion':''} ${failure?'aida-orb-fallback':''} ${hover?'has-hover':''} ${inspectedRecord||inspectedModule||instrument?'has-inspection':''} ${directory?'has-directory':''}`} aria-label="AIDA state interface">
    <div className="aida-orb-atmosphere" aria-hidden="true"/>
    <div className="aida-orb-view-title"><span className="aida-orb-kicker"><i/> AIDA / STATE</span><h2>AIDA,<em> present.</em></h2><p className={`aida-orb-presence ${operation.active?'active':''}`} title={operation.label}><i/><span className="aida-orb-presence-copy">{operation.label}</span></p></div>
    {active&&<OrbCanvas compact={companion} appearance={appearance} onAppearanceChange={companion?undefined:onAppearanceChange} onAccessorySelect={onAccessorySelect} selectedAccessory={selectedAccessory} onAssemblyFrame={assemblyFrame} nodes={nodes} edges={edges} groups={groups} selected={semanticSelected||selected} filter={filter} setFilter={contextFilter} onSelect={id=>chooseMeaning({kind:'record',id})} busy={busy&&!locked} paused={paused||motionPaused} contextLens={contextLens} sourceRecords={sources} sourceCount={sources.length} eventCount={eventCount} semantic={locked?LOCKED_INDEX:state?.stats?.semantic_index} activity={activity} layout={layout} study={study} meaning={meaning} semanticSelected={semanticSelected} openModule={openModule} onMeaning={chooseMeaning} onSources={()=>chooseMeaning({kind:'module',id:'sources'})} onAudit={()=>chooseMeaning({kind:'module',id:'activity'})} onInstrument={inspectInstrument} controlsRef={controls} onHover={setHover} onProjection={setLabels} onFailure={setFailure} onFrameSample={onFrameSample} onViewChange={reportView} edgeFade={embedded&&!companion}/>}
    {active&&<OrbAccessories ref={accessoriesRef} appearance={appearance} onChange={onAppearanceChange} onSelect={onAccessorySelect} selected={selectedAccessory} interactive={!companion&&!!onAppearanceChange}/>}
    {!failure&&<div className="aida-orb-callouts"><svg className="aida-orb-leaders" aria-hidden="true">{labels.map(label=><g key={label.id} className={label.selected?'selected':''}><polyline points={`${label.x},${label.y} ${label.elbowX},${label.labelY+15} ${label.endX},${label.labelY+15}`}/><circle cx={label.x} cy={label.y} r={label.selected?3:2}/></g>)}</svg>{labels.map(label=><button key={label.id} className={`aida-orb-callout ${label.selected?'selected':''} ${label.kind==='cluster'?'cluster':''}`} style={{left:label.labelX,top:label.labelY}} onClick={()=>openCallout(label)}><span>{label.kind==='cluster'?`${label.count} ${label.count===1?'MEMORY':'MEMORIES'}`:label.agentFocus?'AGENT CONTEXT':LABELS[label.type]||label.type}</span><strong>{label.title}</strong><ArrowUpRight size={12}/></button>)}</div>}
    <div className="aida-orb-right-meta">
      {(primaryFocus||operation.focusIds.length>0)&&<button className="aida-orb-state-focus" onClick={()=>primaryFocus?controls.current?.focus(primaryFocus.id):showStateInstrument()}>
        <span>{operation.focusIds.length?'AGENT CONTEXT':'YOUR SELECTED CONTEXT'}</span>
        <strong>{primaryFocus?.title||`${operation.focusIds.length} context ${operation.focusIds.length===1?"record":"records"} outside this view`}</strong>
        {primaryFocus&&<small>{operation.focusIds.length>1?`+${operation.focusIds.length-1} other context ${operation.focusIds.length===2?"record":"records"}`:LABELS[primaryFocus.type]||primaryFocus.type}</small>}
      </button>}
      <button className="aida-orb-index-button" aria-expanded={openModule==='index'} onClick={()=>chooseMeaning({kind:'module',id:'index'})}>
        <span className={`aida-orb-index-mini ${index.state==='warming'?'warming':''}`} style={{'--progress':`${index.ratio*360}deg`}}/>
        <span>{index.label}<small>{index.total?`${index.indexed.toLocaleString()} / ${index.total.toLocaleString()}`:index.state==='unknown'?'Not reported':'0 records'}</small></span><ArrowUpRight size={12}/>
      </button>
    </div>
    {failure&&<div className="aida-orb-webgl-notice"><span>3D rendering is unavailable on this device.</span><p>Your memory is intact. Use the record directory.</p><button onClick={()=>{setDirectoryCluster(null);setDirectory(true)}}>Open memories <ArrowUpRight size={14}/></button></div>}
    {hover&&!directory&&!instrument&&!inspectedRecord&&!inspectedModule&&<div className="aida-orb-hover" role="status"><span className="aida-orb-kicker">{hoverRecord?hoverRecord.provenance:hover.sector?'MEMORY SECTION':'MECHANISM'}</span><strong>{hoverTitle}</strong><p>{hoverBody}</p>{hoverRecord&&<span className="aida-orb-hover-evidence">{hoverRecord.sourceCount} cited {hoverRecord.sourceCount===1?'source':'sources'}<i/>Revision {hoverRecord.revision}</span>}<span className="aida-orb-hover-hint">Select to {hover.sector?'filter':'unfold'} <ArrowUpRight size={12}/></span></div>}
    <div className="aida-orb-bottom">{contextLens&&<div className="aida-orb-sectors" aria-label="Filter context lens"><button className={filter==='all'?'active':''} onClick={()=>setFilter('all')}>All <span>{nodes.length}</span></button>{groups.map(({type,count})=><button key={type} className={filter===type?'active':''} style={{'--sector-tint':TINTS[type]||'#dfb36d'}} onClick={()=>setFilter(filter===type?'all':type)}><i/>{TYPE_NAMES[type]||type}<span>{count}</span></button>)}</div>}
      <div className="aida-orb-mechanism-rail" aria-label="Inspect orb mechanisms">{meaning.modules.map(module=><button key={module.id} aria-pressed={openModule===module.id} className={module.active?'report-active':''} onClick={()=>chooseMeaning({kind:'module',id:module.id})}><i/><span>{module.label}</span><strong>{module.value}</strong></button>)}</div>
      {!contextLens&&latestEvent&&<button className="aida-orb-last-event" onClick={()=>chooseMeaning({kind:'module',id:'activity'})}><Activity size={12}/><span>{activityLabel(latestEvent.action)}</span><time>{new Date(latestEvent.at).toLocaleString('en-SG',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})}</time><ArrowUpRight size={11}/></button>}
      <div className="aida-orb-bottom-line"><span className="aida-orb-interaction-hint"><button aria-pressed={contextLens} className={contextLens?'active':''} onClick={()=>{setContextLens(!contextLens);setDirectory(false)}}><Focus size={12}/>Context lens{filter!=='all'&&<small>{TYPE_NAMES[filter]||filter}</small>}</button><b>·</b>{chosen?<button onClick={()=>controls.current?.focus(chosen.id)}>Focus selection</button>:<span>Drag to rotate</span>}</span><div className="aida-orb-controls"><button title="Zoom out" aria-label="Zoom out" onClick={()=>controls.current?.zoom(-1)}><Minus size={15}/></button><button title="Zoom in" aria-label="Zoom in" onClick={()=>controls.current?.zoom(1)}><Plus size={15}/></button><span/><button title={paused?'Resume ambient motion':'Pause ambient motion'} aria-label={paused?'Resume ambient motion':'Pause ambient motion'} aria-pressed={paused} onClick={()=>setPaused(!paused)}>{paused?<CirclePlay size={15}/>:<CirclePause size={15}/>}</button><button title="Reset perspective" aria-label="Reset perspective" onClick={()=>controls.current?.reset()}><RotateCcw size={14}/></button>{contextLens?<button className={directory?'active':''} title="Context records" aria-label="Open context records" onClick={showDirectory}><List size={16}/></button>:<button className={openModule==='activity'?'active':''} title="AIDA state" aria-label="Inspect AIDA state" onClick={()=>chooseMeaning({kind:'module',id:'activity'})}><Activity size={15}/></button>}</div></div>
    </div>
    {controlSlot?.({paused,view,onZoomIn:()=>controls.current?.zoom(1),onZoomOut:()=>controls.current?.zoom(-1),onPause:()=>setPaused(value=>!value),onReset:()=>{controls.current?.reset();setContextLens(false);setFilter?.('all');returnMechanism()}})}
    {directory&&<aside className="aida-orb-sheet aida-orb-directory" aria-label="Memory directory">
      <SheetHeader label={cluster?'CONTEXT CLUSTER':'MEMORY DIRECTORY'} closeLabel="Close memory directory" onClose={()=>setDirectory(false)}/>
      <div className="aida-orb-directory-title"><h3>{cluster?.label||TYPE_NAMES[filter]||(filter==='all'?'All context':filter)}</h3><span>{visibleDirectory.length} {visibleDirectory.length===1?'memory':'memories'}</span></div>
      {cluster&&<p className="aida-orb-cluster-note">Grouped by {cluster.basis}. Connections remain individually inspectable.</p>}
      <label className="aida-orb-directory-search"><svg viewBox="0 0 20 20" width="15" height="15" fill="none" aria-hidden="true"><circle cx="8.6" cy="8.6" r="5.4"/><path d="m12.6 12.6 4.1 4.1"/></svg><input autoFocus aria-label="Find a memory in the directory" value={directoryQuery} onChange={e=>setDirectoryQuery(e.target.value)} placeholder="Find a memory…"/></label>
      <div className="aida-orb-directory-rows">{visibleDirectory.map(node=><button type="button" className={selected===node.id?'selected':''} key={node.id} onClick={()=>{onSelect(node.id);setDirectory(false)}}><i style={{background:TINTS[node.type]||'#dfb36d'}}/><span><strong>{node.title}</strong><small>{LABELS[node.type]||node.type}</small></span><ArrowUpRight size={13}/></button>)}{!visibleDirectory.length&&<p>No memories in this view.</p>}</div>
    </aside>}
    {(inspectedRecord||inspectedModule)&&<MeaningDock record={inspectedRecord} module={inspectedModule} meaning={meaning} onChoose={chooseMeaning} onSelect={openMemory} onSources={onSources} onAudit={onAudit} onDirectory={showDirectory} onClose={returnMechanism}/> }
    {instrument&&<StatePanel instrument={instrument} operation={operation} index={index} revisionCount={revisionCount} nodeCount={nodes.length} sourceCount={sources.length} chosen={chosen} agentFocusNodes={agentFocusNodes} recent={recent} onAudit={onAudit} onSources={onSources} onClose={()=>setInstrument(null)}/>}
    <div className="aida-orb-sr-only" aria-live="polite">{operation.active?operation.label:latestEvent?`Latest recorded operation: ${String(latestEvent.action).replaceAll('_',' ')}.`:'No recorded operations.'}</div>
  </section>;
}
