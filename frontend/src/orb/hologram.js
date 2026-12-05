import * as THREE from 'three';
import {LineSegments2} from 'three/addons/lines/LineSegments2.js';
import {LineSegmentsGeometry} from 'three/addons/lines/LineSegmentsGeometry.js';
import {LineMaterial} from 'three/addons/lines/LineMaterial.js';

const TAU=Math.PI*2;
const polar=(r,a,z=0)=>new THREE.Vector3(Math.cos(a)*r,Math.sin(a)*r,z);
const copper=new THREE.Color('#b16b20'),gold=new THREE.Color('#edb448'),pale=new THREE.Color('#ffe0a0');

const interactionUniforms=()=>({
  presence:{value:0},presencePhase:{value:0},
  orbCenterWorld:{value:new THREE.Vector3()},
  cursorWorld:{value:new THREE.Vector3(0,0,1000)},cursorStrength:{value:0},
});
const responseDeclarations='varying vec3 worldPoint;uniform float presence;uniform float presencePhase;uniform vec3 cursorWorld;uniform float cursorStrength;';
const responseLighting=`
  vec3 contactDelta=worldPoint-cursorWorld;
  float contact=exp(-dot(contactDelta,contactDelta)*3.8)*cursorStrength;
  float echoPhase=fract(presencePhase-length(worldPoint)*.045+1.);
  float conduction=(exp(-pow((echoPhase-.10)/.04,2.))+.52*exp(-pow((echoPhase-.27)/.055,2.)))*.12;
  float response=1.+presence*.065+contact*.85+conduction;
`;

// View-relative attenuation is essential here: rear assemblies must remain
// inside the volume instead of adding up to a flat, equally bright wire cage.
export function hologramLines(points,tints,opacity=.6,width=0){
  const geometry=new THREE.BufferGeometry().setFromPoints(points);
  const colours=[];
  for(let i=0;i<points.length;i++){
    const c=tints?.[i]||gold;colours.push(c.r,c.g,c.b);
  }
  geometry.setAttribute('color',new THREE.Float32BufferAttribute(colours,3));
  if(width>0){
    const wideGeometry=new LineSegmentsGeometry();
    wideGeometry.setPositions(points.flatMap(p=>p.toArray()));wideGeometry.setColors(colours);
    geometry.dispose();
    const material=new LineMaterial({color:0xffffff,linewidth:width,vertexColors:true,transparent:true,opacity,depthWrite:false,blending:THREE.AdditiveBlending,alphaToCoverage:true});
    material.uniforms.energy={value:.74};
    Object.assign(material.uniforms,interactionUniforms());
    material.vertexShader='varying float hologramDepth;varying vec3 worldPoint;uniform vec3 orbCenterWorld;\n'+material.vertexShader;
    material.vertexShader=material.vertexShader.replace('vec4 end = modelViewMatrix * vec4( instanceEnd, 1.0 );',`vec4 end = modelViewMatrix * vec4( instanceEnd, 1.0 );
      vec4 center=viewMatrix*vec4(orbCenterWorld,1.);
      hologramDepth=(mix(start.z,end.z,step(.5,position.y))-center.z)/2.8;
      worldPoint=(modelMatrix*vec4(mix(instanceStart,instanceEnd,step(.5,position.y)),1.)).xyz;`);
    material.fragmentShader='varying float hologramDepth;uniform float energy;\n'+responseDeclarations+'\n'+material.fragmentShader;
    material.fragmentShader=material.fragmentShader.replace('gl_FragColor = vec4( diffuseColor.rgb, alpha );',`${responseLighting}
      float nearFace=smoothstep(-.62,.67,hologramDepth);
      vec3 tone=mix(diffuseColor.rgb,vec3(1.,.81,.46),contact*.16);
      gl_FragColor=vec4(tone*energy*mix(.37,1.16,nearFace)*response,alpha*mix(.13,1.,nearFace));`);
    material.userData.baseOpacity=opacity;
    return new LineSegments2(wideGeometry,material);
  }
  const material=new THREE.ShaderMaterial({
    transparent:true,depthWrite:false,blending:THREE.AdditiveBlending,vertexColors:true,
    uniforms:{alpha:{value:opacity},energy:{value:1.55},...interactionUniforms()},
    vertexShader:`varying vec3 tint;varying float depth;varying vec3 worldPoint;uniform vec3 orbCenterWorld;
      void main(){vec4 p=modelViewMatrix*vec4(position,1.0);vec4 c=viewMatrix*vec4(orbCenterWorld,1.);
      tint=color;depth=(p.z-c.z)/2.8;worldPoint=(modelMatrix*vec4(position,1.)).xyz;gl_Position=projectionMatrix*p;}`,
    fragmentShader:`uniform float alpha;uniform float energy;varying vec3 tint;varying float depth;
      ${responseDeclarations}
      void main(){float front=smoothstep(-.62,.67,depth);${responseLighting}
      vec3 tone=mix(tint,vec3(1.,.81,.46),contact*.19);
      gl_FragColor=vec4(tone*mix(.37,1.16,front)*energy*response,alpha*mix(.14,1.,front));}`,
  });
  material.userData.baseOpacity=opacity;
  return new THREE.LineSegments(geometry,material);
}

function segment(points,colours,a,b,colour=gold){points.push(a,b);colours.push(colour,colour);}
function path(points,colours,vertices,colour=gold){for(let i=1;i<vertices.length;i++)segment(points,colours,vertices[i-1],vertices[i],colour);}
function arc(points,colours,r,start,span,z,colour=gold){
  const steps=Math.max(2,Math.ceil(Math.abs(span)*r*62));
  for(let i=0;i<steps;i++)segment(points,colours,polar(r,start+span*i/steps,z),polar(r,start+span*(i+1)/steps,z),colour);
}

/** An interrupted data-bearing platter, rather than a torus/clock dial. */
export function dataPlatter({radius,width,start=0,span=TAU,sections=8,active=1,opacity=.6,tilt=[0,0,0],seed=0}){
  const group=new THREE.Group();group.rotation.set(...tilt);
  const points=[],colours=[],rails=[],railColours=[],plates=[],plateColours=[];
  const pitch=span/sections,gap=Math.min(.055,pitch*.12);
  for(let section=0;section<sections;section++){
    const from=start+section*pitch+gap,to=start+(section+1)*pitch-gap;
    const present=section/sections<active;
    const tint=present?gold:copper;
    const r0=radius-width*.5,r1=radius+width*.5;
    arc(rails,railColours,r0,from,to-from,.008,tint);
    arc(rails,railColours,r1,from+.012,to-from-.024,.008,tint);
    if(present&&section%5===0)arc(points,colours,r1+.006,from+(to-from)*.28,(to-from)*.065,.018,pale);
    // Unequal nested rails and inset return paths are the tape's architecture.
    for(let rail=0;rail<7;rail++){
      const r=r0+width*rail/6;
      arc(points,colours,r,from+(rail%3)*.006,to-from-(rail%3)*.012,(rail%2)*.018,rail===0||rail===6?tint:copper);
    }
    const cells=Math.max(4,Math.floor((to-from)*radius/.085));
    for(let cell=0;cell<cells;cell++){
      const a=from+(to-from)*(cell+.15)/cells,b=from+(to-from)*(cell+.8)/cells;
      const phase=(cell+section*3+seed)%11;
      const inner=r0+width*(.12+(phase%3)*.055),outer=r0+width*(.69+(phase%4)*.055);
      const corner=(b-a)*.22;
      path(points,colours,[polar(inner,a,.025),polar(outer-width*.12,a,.025),polar(outer,a+corner,.025),polar(outer,b-corner,.025),polar(outer-width*.12,b,.025),polar(inner+width*.06,b,.025)],present&&phase===0?pale:phase%3===0?gold:copper);
      // A few aligned data-contact combs, never free-floating marks or prose.
      if(phase%3===0)for(let contact=0;contact<3;contact++){
        const t=a+(b-a)*(contact+.5)/3;
        segment(points,colours,polar(radius-width*.05,t,.045),polar(radius+width*.12,t,.045),present?gold:copper);
      }
      if(phase===2||phase===7){
        const a0=a+(b-a)*.15,b0=a+(b-a)*.54,ra=radius-width*.07,rb=radius+width*.14;
        const quad=[polar(ra,a0,.028),polar(rb,a0,.028),polar(rb,b0,.028),polar(ra,b0,.028)];
        for(const index of [0,1,2,0,2,3]){plates.push(quad[index]);plateColours.push(present?gold:copper)}
      }
    }
    path(points,colours,[polar(r0,from),polar(r1-width*.06,from),polar(r1,from+.022),polar(r1,from+.06)],tint);
  }
  const traces=hologramLines(points,colours,opacity);group.add(traces);
  group.add(hologramLines(rails,railColours,opacity*.68,.9));
  if(plates.length){
    const packetFaces=hologramLines(plates,plateColours,.27);
    const cells=new THREE.Mesh(packetFaces.geometry,packetFaces.material);cells.material.side=THREE.DoubleSide;group.add(cells);
  }
  group.userData.traces=traces;group.userData.radius=radius;
  group.userData.start=start;group.userData.span=span;
  return group;
}

const sphere=(r,t,p)=>new THREE.Vector3(r*Math.sin(t)*Math.cos(p),r*Math.cos(t),r*Math.sin(t)*Math.sin(p));
function sphereRoute(points,colours,r,coordinates,colour){
  for(let i=1;i<coordinates.length;i++){
    const a=coordinates[i-1],b=coordinates[i],steps=Math.max(1,Math.ceil(Math.max(Math.abs(b[0]-a[0]),Math.abs(b[1]-a[1]))/.025));
    for(let j=0;j<steps;j++)segment(points,colours,sphere(r,a[0]+(b[0]-a[0])*j/steps,a[1]+(b[1]-a[1])*j/steps),sphere(r,a[0]+(b[0]-a[0])*(j+1)/steps,a[1]+(b[1]-a[1])*(j+1)/steps),colour);
  }
}

/** Unequal circuit assemblies leave deliberate windows into the interior. */
export function circuitMantle(){
  const group=new THREE.Group(),points=[],colours=[],rails=[],railColours=[],micro=[],microColours=[],baffles=[];
  const assemblies=[
    [.27,.90,.03,.87,2.32,5,7], [.90,1.63,.08,.75,2.28,7,5],
    [1.83,2.65,-.09,.91,2.34,6,7], [.44,1.26,1.48,2.23,2.20,7,5],
    [1.56,2.30,1.39,2.13,2.23,6,5], [.24,1.10,2.77,3.67,2.26,5,8],
    [1.31,2.43,2.82,3.54,2.31,9,5], [.76,1.41,4.44,5.31,2.24,5,8],
    [1.88,2.72,4.47,5.44,2.29,6,8], [.28,.68,5.47,6.10,2.16,4,5],
  ];
  assemblies.forEach(([t0,t1,p0,p1,r,rows,cols],assembly)=>{
    const cellRows=Math.ceil(rows*1.2),cellCols=Math.ceil(cols*1.2);
    const dt=(t1-t0)/cellRows,dp=(p1-p0)/cellCols;
    for(let row=0;row<cellRows;row++)for(let col=0;col<cellCols;col++){
      const ta=t0+row*dt+.009,tb=t0+(row+1)*dt-.009;
      const pa=p0+col*dp+.012,pb=p0+(col+1)*dp-.012;
      const index=row*cellCols+col+assembly*7;
      // Components share rails but vary in height, return path and radial depth.
      if(index%9===0)continue;
      const inset=.009+(index%3)*.004,rad=r+(index%4)*.012;
      const families=[
        [[ta,pa],[ta,pb-inset],[ta+inset,pb],[tb-inset,pb],[tb,pb-inset],[tb,pa+dp*.26]],
        [[ta,pa+dp*.35],[ta,pa],[tb-dt*.16,pa],[tb,pa+dp*.16],[tb,pb],[ta+dt*.30,pb]],
        [[ta,pa],[ta,pb],[tb-dt*.2,pb],[tb,pb-dp*.18],[tb,pa+dp*.1]],
        [[ta+dt*.25,pa],[ta,pa],[ta,pb-dp*.15],[ta+dt*.16,pb],[tb-dt*.1,pb]],
      ];
      sphereRoute(points,colours,rad,families[index%4],index%13===0?pale:index%3===0?gold:copper);
      if(index%3!==1)sphereRoute(points,colours,rad-.035,[[ta+dt*.2,pa+dp*.15],[tb-dt*.23,pa+dp*.15],[tb-dt*.12,pa+dp*.24],[tb-dt*.12,pb-dp*.24]],copper);
      if(index%4===0)for(let contact=0;contact<3;contact++)sphereRoute(points,colours,rad+.018,[[ta+dt*(.3+contact*.13),pb-dp*.2],[ta+dt*(.3+contact*.13),pb]],gold);
      // Smaller attached returns give the circuitry a second detail scale.
      // Their routing follows the same cells and chassis instead of scattering.
      if(index%3!==0)for(let lane=0;lane<3;lane++){
        const offset=lane*.08;
        const routes=[
          [[.19+offset,.17],[.19+offset,.45],[.73,.45],[.8,.53],[.8,.82]],
          [[.18,.2+offset],[.54,.2+offset],[.68,.34+offset*.6],[.68,.78],[.82,.78]],
          [[.24+offset,.18],[.24+offset,.66],[.34+offset,.76],[.78,.76]],
          [[.18,.24+offset],[.68,.24+offset],[.79,.39+offset],[.79,.8-offset*.8],[.62,.8-offset*.8]],
        ];
        const route=routes[(index+assembly)%4].map(([u,v])=>[ta+dt*u,pa+dp*(index%2?v:1-v)]);
        sphereRoute(micro,microColours,rad-.012,route,lane===1?gold:copper);
      }
    }
    // A coarse chassis at a different radius makes each fine assembly legible.
    sphereRoute(rails,railColours,r+.035,[[t0,p0],[t0,p1-.035],[t0+.035,p1],[t1-.035,p1],[t1,p1-.035]],gold);
    sphereRoute(points,colours,r-.07,[[t0+.06,p0+.045],[t1-.05,p0+.045],[t1,p0+.1]],copper);
    // A few narrow graphite chassis lips interrupt the transparent rear layers.
    // They share the outer mounting edge, leaving every inspection window open.
    if(assembly%3===0){
      const from=p0+.04,to=p1-.06,steps=16,top=t0+.018,bottom=t0+.034;
      for(let i=0;i<steps;i++){
        const a=from+(to-from)*i/steps,b=from+(to-from)*(i+1)/steps;
        const quad=[sphere(r+.026,top,a),sphere(r+.026,bottom,a),sphere(r+.026,bottom,b),sphere(r+.026,top,b)];
        for(const vertex of [0,1,2,0,2,3])baffles.push(...quad[vertex].toArray());
      }
    }
  });
  const baffleGeometry=new THREE.BufferGeometry();
  baffleGeometry.setAttribute('position',new THREE.Float32BufferAttribute(baffles,3));
  const baffleMesh=new THREE.Mesh(baffleGeometry,new THREE.MeshBasicMaterial({color:'#1b1813',side:THREE.DoubleSide}));
  baffleMesh.name='mantle-chassis-lips';group.add(baffleMesh);
  const microLayer=hologramLines(micro,microColours,.26);
  microLayer.name='mantle-inset-micro-circuits';group.add(microLayer);
  group.add(hologramLines(points,colours,.68));
  group.add(hologramLines(rails,railColours,.43,.9));
  return group;
}

/** Structural cross-layer leads; moving accents are enabled only by real work. */
export function transferAssembly(){
  const group=new THREE.Group(),points=[],colours=[],routes=[];
  const anchors=[[.48,.32],[1.14,1.8],[1.9,2.86],[2.31,4.9],[.82,5.5],[1.5,.7]];
  anchors.forEach(([theta,phi],index)=>{
    const destination=sphere(2.26,theta,phi),a=destination.clone().normalize().multiplyScalar(.71);
    const b=a.clone().multiplyScalar(1.62),c=destination.clone().multiplyScalar(.72);
    // Deliberately stepped Cartesian conductors, attached at both radial ends.
    const elbow=new THREE.Vector3(c.x,b.y,c.z),vertices=[a,b,elbow,c,destination];
    routes.push(vertices);
    path(points,colours,vertices,index%2===0?gold:copper);
    path(points,colours,vertices.map(v=>v.clone().add(new THREE.Vector3(.019,0,.012))),copper);
  });
  group.add(hologramLines(points,colours,.31));
  const packetPositions=new Float32Array(routes.length*6),packetColours=[];
  for(let i=0;i<routes.length*2;i++)packetColours.push(pale);
  const packets=hologramLines(Array.from({length:routes.length*2},()=>new THREE.Vector3()),packetColours,.92);
  packets.visible=false;group.add(packets);
  function sample(route,t){
    const distances=route.slice(1).map((v,i)=>v.distanceTo(route[i])),total=distances.reduce((a,b)=>a+b,0);let remain=t*total;
    for(let i=0;i<distances.length;i++){if(remain<=distances[i])return route[i].clone().lerp(route[i+1],remain/Math.max(distances[i],1e-6));remain-=distances[i]}
    return route.at(-1).clone();
  }
  group.userData.update=(elapsed,active)=>{
    packets.visible=active;if(!active)return;
    routes.forEach((route,index)=>{const t=(elapsed*.17+index*.159)%1,a=sample(route,t),b=sample(route,Math.min(1,t+.055));a.toArray(packetPositions,index*6);b.toArray(packetPositions,index*6+3)});
    packets.geometry.attributes.position.array.set(packetPositions);packets.geometry.attributes.position.needsUpdate=true;
    packets.geometry.computeBoundingSphere();
  };
  return group;
}
