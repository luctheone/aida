import * as THREE from 'three';
import {hologramLines} from './hologram.js';

const TAU=Math.PI*2;
const bronze=new THREE.Color('#a34c0b'),amber=new THREE.Color('#ed8a19');
const gold=new THREE.Color('#ffc04b'),white=new THREE.Color('#ffe9a5').multiplyScalar(1.55);
const p=(r,a,z=0)=>new THREE.Vector3(Math.cos(a)*r,Math.sin(a)*r,z);
const beatAt=phase=>Math.min(1,Math.exp(-(((phase-.10)/.042)**2))+.48*Math.exp(-(((phase-.27)/.058)**2)));
const finite=(value,fallback=0)=>Number.isFinite(Number(value))?Number(value):fallback;
const unit=value=>Math.max(0,Math.min(1,finite(value)));
function segment(points,colors,a,b,color){points.push(a,b);colors.push(color,color)}
function path(points,colors,vertices,color){for(let i=1;i<vertices.length;i++)segment(points,colors,vertices[i-1],vertices[i],color)}
function arc(points,colors,r,from,span,z,color){
  const count=Math.max(8,Math.ceil(Math.abs(span)*75));
  path(points,colors,Array.from({length:count+1},(_,i)=>p(r,from+span*i/count,z)),color);
}

function mechanicalEye(){
  const group=new THREE.Group();group.name='nucleus-mechanical-eye';
  group.userData.visualOnly=true;group.userData.notACamera=true;
  group.userData.meaning='Ambient held glances and occasional sampled cursor acknowledgement; decorative presence, not sensing or model attention.';
  const gimbal=new THREE.Group();gimbal.name='eye-lens-gimbal';group.add(gimbal);
  const casing=new THREE.Mesh(new THREE.CircleGeometry(.229,64),new THREE.MeshBasicMaterial({color:'#111113',side:THREE.DoubleSide,depthWrite:true}));
  casing.name='eye-dark-aperture-housing';casing.position.z=-.012;gimbal.add(casing);
  const fixed=[],fixedColours=[];
  for(let support=0;support<6;support++){
    const angle=support*TAU/6+.19;
    path(fixed,fixedColours,[p(.233,angle,-.008),p(.276,angle,-.008),p(.286,angle+.06,-.008)],support%2?bronze:gold);
  }
  arc(fixed,fixedColours,.231,.12,TAU-.36,.004,amber);
  const housing=hologramLines(fixed,fixedColours,.50);housing.name='eye-gimbal-housing-reticle';group.add(housing);
  const shutter=new THREE.Shape();
  const outline=[p(.126,-.22),p(.225,-.28),p(.234,.19),p(.177,.30),p(.126,.16)];
  outline.forEach((point,index)=>index?shutter.lineTo(point.x,point.y):shutter.moveTo(point.x,point.y));shutter.closePath();
  const bladeGeometry=new THREE.ExtrudeGeometry(shutter,{depth:.007,steps:1,bevelEnabled:false});
  const bladeMaterial=new THREE.MeshBasicMaterial({color:'#45311d',side:THREE.DoubleSide});
  const blades=[];
  for(let blade=0;blade<12;blade++){
    const mounting=new THREE.Group();mounting.rotation.z=blade*TAU/12;gimbal.add(mounting);
    const carriage=new THREE.Group();carriage.position.z=.012;mounting.add(carriage);
    const surface=new THREE.Mesh(bladeGeometry,bladeMaterial);carriage.add(surface);
    const points=[],colours=[];
    path(points,colours,[...outline,outline[0]].map(point=>point.clone().setZ(.009)),blade%3?bronze:gold);
    const edges=hologramLines(points,colours,.58);carriage.add(edges);
    carriage.name=`eye-diaphragm-blade-${blade+1}`;blades.push(carriage);
  }
  const lens=new THREE.Mesh(new THREE.CircleGeometry(.137,64),new THREE.ShaderMaterial({
    side:THREE.DoubleSide,depthWrite:true,
    uniforms:{engagement:{value:0},blink:{value:0}},
    vertexShader:'varying vec2 lens;void main(){lens=uv*2.-1.;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
    fragmentShader:'varying vec2 lens;uniform float engagement;uniform float blink;void main(){float r=length(lens);float edge=smoothstep(.73,.97,r);float arc=pow(max(0.,dot(normalize(lens+vec2(.0001)),normalize(vec2(-.7,.8)))),12.);float reflection=exp(-pow((r-.77)/.085,2.))*arc;vec3 dark=vec3(.018,.021,.026);vec3 amber=vec3(.62,.29,.065);vec3 glass=dark+amber*edge*.15+vec3(.95,.72,.35)*reflection*(.21+engagement*.16);gl_FragColor=vec4(glass*(1.-blink*.18),1.);}',
  }));
  lens.name='eye-smoked-optical-aperture';lens.position.z=.030;gimbal.add(lens);
  const pupilRimPoints=[],pupilRimColours=[];
  arc(pupilRimPoints,pupilRimColours,.142,.10,TAU-.22,.034,gold);
  const pupilRim=hologramLines(pupilRimPoints,pupilRimColours,.58);pupilRim.name='eye-aperture-rim';gimbal.add(pupilRim);
  // An independent optic rides inside the smoked lens. Its full excursion plus
  // its physical radius fits inside that lens, even at a diagonal gaze limit.
  const optic=new THREE.Group();optic.name='eye-inner-optic-carriage';optic.position.z=.007;lens.add(optic);
  const pupil=new THREE.Mesh(new THREE.CircleGeometry(.064,48),new THREE.MeshBasicMaterial({color:'#050608',side:THREE.DoubleSide,depthWrite:true}));
  pupil.name='eye-recessed-pupil';optic.add(pupil);
  const opticPoints=[],opticColours=[];
  arc(opticPoints,opticColours,.071,.12,2.09,.003,gold);
  arc(opticPoints,opticColours,.071,2.48,2.57,.003,amber);
  for(const angle of [.18,2.28,4.39])path(opticPoints,opticColours,[p(.067,angle,.003),p(.074,angle,.003),p(.074,angle+.11,.003)],bronze);
  const opticReticle=hologramLines(opticPoints,opticColours,.62);opticReticle.name='eye-inner-optic-reticle';optic.add(opticReticle);
  optic.userData.travelRadius=.054;optic.userData.physicalRadius=.074;optic.userData.lensRadius=.137;
  const reticles=[];
  [[.256,[[.08,1.29],[1.79,1.98],[4.16,1.34]]],[.281,[[.39,1.05],[2.08,1.61],[4.24,1.56]]]].forEach(([radius,spans],index)=>{
    const rotor=new THREE.Group();rotor.name=`eye-counterrotating-reticle-${index+1}`;
    const points=[],colours=[];
    spans.forEach(([start,span])=>arc(points,colours,radius,start,span,-.022-index*.009,index?bronze:gold));
    for(let notch=0;notch<16;notch++){
      if((notch+index)%5===0)continue;
      const angle=notch*TAU/16+index*.12;
      segment(points,colours,p(radius-.005,angle,-.022-index*.009),p(radius+.012,angle,-.022-index*.009),notch%4?bronze:gold);
    }
    rotor.add(hologramLines(points,colours,index ? .34 : .46));group.add(rotor);reticles.push(rotor);
  });
  // An elastic suspension stretches along the chosen look, rather than always
  // stretching screen-horizontal. Counter-rotation preserves the mechanism's
  // own bearing; the complete lens/pupil assembly shares the same deformation.
  const reachMount=new THREE.Group(),bearingMount=new THREE.Group();
  reachMount.name='eye-elastic-reach';bearingMount.name='eye-elastic-bearing';
  [...group.children].forEach(child=>bearingMount.add(child));
  reachMount.add(bearingMount);group.add(reachMount);
  return {group,gimbal,lens,pupilRim,optic,pupil,blades,reticles,reachMount,bearingMount};
}

/** Compact luminous mechanism. Its idle rhythm is decorative, never telemetry. */
export function buildNucleus(){
  const heart=new THREE.Group();heart.name='luminous-nucleus';
  const chamber=new THREE.Group();chamber.name='heart-inner-chamber';heart.add(chamber);
  const layers=[];
  for(let rotor=0;rotor<5;rotor++){
    const assembly=new THREE.Group(),points=[],colors=[];
    assembly.name=`nucleus-counterrotor-${rotor+1}`;
    const radius=.17+rotor*.055;
    for(let lane=0;lane<6;lane++){
      const r=radius+lane*.006;
      const start=.18+rotor*.67+lane*.008;
      arc(points,colors,r,start,TAU-(.45+rotor*.13),(lane-4)*.004,lane===2&&rotor===1?white:lane%3?amber:gold);
      for(let detent=0;detent<7;detent++){
        const a=start+(TAU-.8)*detent/7;
        if((detent+rotor)%4===0)continue;
        path(points,colors,[p(r,a),p(r+.014,a),p(r+.014,a+.09),p(r+.005,a+.09)],detent%5?gold:white);
      }
    }
    // Bent cross-braces tie the concentric coils to a small central aperture.
    for(let strut=0;strut<7;strut++){
      const a=strut*TAU/7+rotor*.33;
      path(points,colors,[p(.09,a,-.02),p(radius*.69,a-.15,-.01),p(radius*.83,a+.06,.018),p(radius+.025,a+.06,.018)],strut%3?amber:white);
    }
    const lines=hologramLines(points,colors,.72);lines.material.uniforms.energy.value=1.4;
    assembly.add(lines);assembly.rotation.set(.35+rotor*.47,-.42+rotor*.28,rotor*.36);
    chamber.add(assembly);layers.push(assembly);
  }

  // A pair of unequal folded rails reaches sideways from the luminous knot.
  // Several fine parallel traces convey depth without a broad opaque face.
  const braces=new THREE.Group(),points=[],colors=[];
  braces.name='nucleus-folded-rail-iris';
  for(let side=0;side<2;side++)for(let lane=0;lane<9;lane++){
    const sign=side?-1:1,z=(lane-4)*.016;
    const y=(lane-4)*.018;
    path(points,colors,[new THREE.Vector3(sign*.1,y,z),new THREE.Vector3(sign*.31,y+.035,z),new THREE.Vector3(sign*.41,y+.16,z-.025),new THREE.Vector3(sign*.70,y+.19,z-.025),new THREE.Vector3(sign*.83,y+.10,z-.04)],lane===4||lane===11?white:lane%3?amber:gold);
  }
  for(let lane=0;lane<11;lane++){
    const z=(lane-5)*.02;
    path(points,colors,[new THREE.Vector3(-.36,-.15,z),new THREE.Vector3(-.27,-.32,z),new THREE.Vector3(.1,-.32,z),new THREE.Vector3(.3,-.16,z),new THREE.Vector3(.3,.13,z),new THREE.Vector3(.12,.32,z)],lane%7===0?white:bronze);
  }
  const beams=hologramLines(points,colors,.64);beams.material.uniforms.energy.value=1.7;braces.add(beams);
  braces.rotation.set(-.22,.20,-.28);heart.add(braces);

  // Attached, deterministic emitter contacts, rather than a random particle fog.
  const contacts=[],shades=[];
  for(let i=0;i<90;i++){
    const a=i*2.399963,r=.065+(.19*((i*17)%43)/43),z=Math.sin(i*.87)*.13;
    contacts.push(...p(r,a,z).toArray());shades.push(...(i%13===0?white:gold).toArray());
  }
  const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(contacts,3));geometry.setAttribute('color',new THREE.Float32BufferAttribute(shades,3));
  const emitters=new THREE.Points(geometry,new THREE.ShaderMaterial({
    transparent:true,depthWrite:false,vertexColors:true,blending:THREE.AdditiveBlending,
    uniforms:{gain:{value:1}},
    vertexShader:'varying vec3 tint;void main(){tint=color;vec4 v=modelViewMatrix*vec4(position,1.);gl_PointSize=clamp(22./-v.z,1.,5.);gl_Position=projectionMatrix*v;}',
    fragmentShader:'varying vec3 tint;uniform float gain;void main(){float d=length(gl_PointCoord-.5)*2.;float a=exp(-d*d*4.)*(1.-smoothstep(.65,1.,d));gl_FragColor=vec4(tint*gain,a*.9);}',
  }));emitters.name='nucleus-attached-emitters';heart.add(emitters);
  const eye=mechanicalEye();heart.add(eye.group);

  const carriageFacing=new THREE.Quaternion();
  heart.userData.positionEye=(gaze={},facing=null)=>{
    carriageFacing.identity();
    if(facing?.isQuaternion&&[facing.x,facing.y,facing.z,facing.w].every(Number.isFinite))carriageFacing.copy(heart.quaternion).multiply(facing).normalize();
    const x=Math.max(-1,Math.min(1,finite(gaze?.bodyX))),y=Math.max(-1,Math.min(1,finite(gaze?.bodyY)));
    const radius=Math.max(1,Math.hypot(x,y));
    // Move the complete luminous assembly in the camera plane. The surrounding
    // memory shells and data tracks remain attached to their own fixed mounts.
    heart.position.set(x/radius*.42,y/radius*.34,0).applyQuaternion(carriageFacing);
  };

  const materials=[];heart.traverse(object=>{if(object.material?.uniforms?.cursorWorld)materials.push(object.material)});
  heart.userData.update=(elapsed=0,active=false,strength=1,interaction={})=>{
    heart.userData.positionEye(interaction.gaze,interaction.eyeFacing);
    const t=Number.isFinite(elapsed)?elapsed:0,phase=((t/3.2)%1+1)%1,pulse=beatAt(phase);
    const hover=Math.max(0,Math.min(1,Number(interaction.hover)||0));
    const choreography=interaction.choreography||{},amount=unit(choreography.amount),spread=unit(choreography.spread??amount);
    const opening=amount*(.45+spread*.55),twist=Math.max(-1.2,Math.min(1.2,finite(choreography.twist)));
    const focus=finite(choreography.focusAngle),fx=Math.cos(focus),fy=Math.sin(focus),returnPulse=unit(choreography.returnPulse);
    const breathing=Math.max(-1,Math.min(1,finite(choreography.breathing)));
    const point=interaction.point;
    const px=Math.max(-1,Math.min(1,Number(point?.x)||0)),py=Math.max(-1,Math.min(1,Number(point?.y)||0));
    chamber.rotation.set(.1+Math.sin(t*.17)*.055+hover*py*.035+opening*fy*.10,-.25+Math.sin(t*.13)*.08+hover*px*.045-opening*fx*.12,t*.035-twist*.52);
    chamber.position.set(-fx*opening*.045,-fy*opening*.045,-opening*.08);
    chamber.scale.setScalar(1+opening*.10+returnPulse*.025);
    layers.forEach((layer,i)=>{
      const direction=i%2?-1:1,fan=(i-2)/2;
      layer.rotation.set(.35+i*.47+opening*fy*fan*.22,-.42+i*.28-opening*fx*fan*.24,i*.36+t*(i%2?-.052:.067)+pulse*.018+twist*direction*(.8+i*.12));
      layer.position.set(fx*fan*opening*.032,fy*fan*opening*.032,pulse*.003*(i-2)+fan*opening*.095);
      layer.scale.setScalar(1+opening*(.04+i*.017)+breathing*opening*.005);
    });
    braces.rotation.set(-.22-opening*fy*.13,.20+opening*fx*.13,-.28+Math.sin(t*.12)*.018+twist*.55);
    braces.position.set(fx*opening*.035,fy*opening*.035,opening*.06);
    braces.scale.set(1+opening*.12,1+opening*.06,1+opening*.05);
    emitters.scale.setScalar(1+opening*.16+returnPulse*.035);
    emitters.material.uniforms.gain.value=1+pulse*.35+hover*.25+opening*.12+(active?Math.min(1,strength)*.14:0);
    materials.forEach(material=>{material.uniforms.presencePhase.value=phase;material.uniforms.presence.value=pulse;material.uniforms.energy.value=1.38+pulse*.16+hover*.25+opening*.10+(active ? .12 : 0)});
    const gaze=interaction.gaze||{},gx=Math.max(-1,Math.min(1,finite(gaze.x))),gy=Math.max(-1,Math.min(1,finite(gaze.y)));
    const pupilX=Math.max(-1,Math.min(1,finite(gaze.pupilX,gx))),pupilY=Math.max(-1,Math.min(1,finite(gaze.pupilY,gy)));
    const pupilLimit=Math.max(1,Math.hypot(pupilX,pupilY));
    const engagement=unit(gaze.engagement),blink=unit(gaze.blink),eyeTime=finite(gaze.ambientPhase,t);
    const reach=unit(gaze.reach),stretchX=finite(gaze.stretchX,gx),stretchY=finite(gaze.stretchY,gy);
    const reachAngle=Math.atan2(stretchY,stretchX);
    const facing=interaction.eyeFacing;
    if(facing?.isQuaternion&&[facing.x,facing.y,facing.z,facing.w].every(Number.isFinite))eye.group.quaternion.copy(facing).normalize();
    else eye.group.quaternion.identity();
    eye.group.position.set(0,0,.405+reach*.045).applyQuaternion(eye.group.quaternion);
    eye.group.scale.setScalar(1+opening*.075+returnPulse*.018);
    eye.reachMount.rotation.z=reachAngle;
    eye.bearingMount.rotation.z=-reachAngle;
    eye.reachMount.scale.set(1+reach*.24,1-reach*.065,1+reach*.08);
    eye.gimbal.rotation.set(-gy*.39,gx*.46,twist*.065+(pupilX-gx)*.055);
    eye.gimbal.position.set(gx*.022,gy*.021,engagement*.012);
    eye.lens.position.set(gx*.026,gy*.024,.030);
    eye.lens.scale.setScalar(1-blink*.94);
    eye.lens.material.uniforms.engagement.value=engagement;
    eye.lens.material.uniforms.blink.value=blink;
    eye.pupilRim.position.set(gx*.026,gy*.024,0);
    eye.pupilRim.scale.setScalar(1-blink*.91);
    eye.optic.position.set(pupilX/pupilLimit*.054,pupilY/pupilLimit*.054,.007);
    eye.optic.rotation.set(-pupilY*.07,pupilX*.08,(pupilX-gx)*.10);
    eye.blades.forEach((blade,index)=>{
      blade.position.set(-blink*.105,0,.012+Math.sin(index*TAU/12)*blink*.002);
      blade.rotation.z=blink*.29;
    });
    eye.reticles.forEach((reticle,index)=>{
      reticle.rotation.z=eyeTime*(index?-.083:.115)+twist*(index?-.32:.28);
      reticle.rotation.x=(index ? -.25 : .17)+gy*(index ? .085 : -.065);
      reticle.rotation.y=(index ? .16 : -.12)+gx*(index ? -.09 : .075);
      reticle.position.set(index ? -.018 : .008,index ? .011 : -.003,index ? -.012 : 0);
    });
    heart.userData.eyeState={x:gx,y:gy,pupilX,pupilY,bodyX:finite(gaze.bodyX),bodyY:finite(gaze.bodyY),engagement,blink,reach,focusKind:typeof gaze.focusKind==='string'?gaze.focusKind:'ambient'};
    heart.userData.pulse=pulse;heart.userData.phase=phase;
    return pulse;
  };
  heart.userData.visualOnly=true;heart.userData.ambientHeartbeat=true;heart.userData.heartbeatPeriod=3.2;heart.userData.designRadius=.87;
  heart.userData.update(0,false,0);return heart;
}
