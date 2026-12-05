import * as THREE from 'three';
import {CATALOG,sanitizeAppearance} from './appearanceModel.mjs';

// Original, locally authored geometry. All pieces share an engineered material
// vocabulary, not a texture/image decal. Models face +Z, use Y-up, and are
// normalized to one unit wide for both the orb and the catalogue turntable.
const TAU=Math.PI*2;
const catalogue=new Map(CATALOG.map(item=>[item.id,item]));
const corners=box=>[0,1,2,3,4,5,6,7].map(i=>new THREE.Vector3(i&1?box.max.x:box.min.x,i&2?box.max.y:box.min.y,i&4?box.max.z:box.min.z));

function materials(){
  return {
    graphite:new THREE.MeshStandardMaterial({color:0x282a2a,metalness:.73,roughness:.34}),
    recess:new THREE.MeshStandardMaterial({color:0x101314,metalness:.48,roughness:.6}),
    brass:new THREE.MeshStandardMaterial({color:0xa78d61,metalness:.84,roughness:.29}),
    champagne:new THREE.MeshStandardMaterial({color:0xe0c99a,metalness:.76,roughness:.23}),
    amber:new THREE.MeshStandardMaterial({color:0x97682e,emissive:0xeaa541,emissiveIntensity:.55,metalness:.65,roughness:.35}),
    glass:new THREE.MeshPhysicalMaterial({color:0x809799,metalness:.13,roughness:.15,transparent:true,opacity:.1,depthWrite:false,side:THREE.DoubleSide}),
    edge:new THREE.LineBasicMaterial({color:0xc4a879,transparent:true,opacity:.54}),
  };
}
function mesh(parent,geometry,material,position=[0,0,0],rotation=[0,0,0]){
  const object=new THREE.Mesh(geometry,material);object.position.set(...position);object.rotation.set(...rotation);
  object.castShadow=false;object.receiveShadow=false;geometry.computeBoundingBox();parent.add(object);return object;
}
function outline(parent,geometry,material,position=[0,0,0],rotation=[0,0,0],angle=32){
  const edges=new THREE.EdgesGeometry(geometry,angle),line=new THREE.LineSegments(edges,material);
  line.position.set(...position);line.rotation.set(...rotation);parent.add(line);return line;
}
function pathTube(parent,points,radius,material,{closed=false,segments=40,radial=6}={}){
  const curve=points instanceof THREE.Curve?points:new THREE.CatmullRomCurve3(points.map(p=>new THREE.Vector3(...p)),closed,'catmullrom',.18);
  return mesh(parent,new THREE.TubeGeometry(curve,segments,radius,radial,closed),material);
}
function ellipse(parent,rx,rz,y,radius,material,{start=0,end=TAU,segments=64}={}){
  const points=Array.from({length:segments+1},(_,i)=>{const t=start+(end-start)*i/segments;return [Math.cos(t)*rx,y,Math.sin(t)*rz]});
  return pathTube(parent,points,radius,material,{closed:end-start>TAU-.001,segments,radial:6});
}
function arcXY(parent,rx,ry,z,radius,material,start=0,end=Math.PI,segments=48){
  return pathTube(parent,Array.from({length:segments+1},(_,i)=>{const a=start+(end-start)*i/segments;return [Math.cos(a)*rx,Math.sin(a)*ry,z]}),radius,material,{segments});
}
function lathe(parent,profile,material,{flatten=1,segments=56}={}){
  const geometry=new THREE.LatheGeometry(profile.map(([x,y])=>new THREE.Vector2(x,y)),segments);
  geometry.scale(1,1,flatten);return mesh(parent,geometry,material);
}
function badge(parent,m,x,y,z,size=.028){
  const stud=mesh(parent,new THREE.CylinderGeometry(size,size,size*.46,6),m.champagne,[x,y,z],[Math.PI/2,0,0]);
  mesh(parent,new THREE.BoxGeometry(size*.85,size*.14,size*.1),m.recess,[x,y,z+size*.27]);return stud;
}
function extruded(parent,points,depth,material,position=[0,0,0],bevel=.014){
  const shape=new THREE.Shape();points.forEach(([x,y],i)=>i?shape.lineTo(x,y):shape.moveTo(x,y));shape.closePath();
  const geometry=new THREE.ExtrudeGeometry(shape,{depth,bevelEnabled:bevel>0,bevelSegments:2,steps:1,bevelSize:bevel,bevelThickness:bevel,curveSegments:12});
  geometry.translate(0,0,-depth*.5);return mesh(parent,geometry,material,position);
}
function band(parent,m,r,y,height,flatten=.74){
  lathe(parent,[[r,y-height/2],[r+.004,y-height/2+.012],[r+.004,y+height/2-.012],[r,y+height/2]],m.brass,{flatten});
  ellipse(parent,r+.005,(r+.005)*flatten,y-height/2,.005,m.champagne);
  ellipse(parent,r+.005,(r+.005)*flatten,y+height/2,.005,m.champagne);
}
function hatBrim(parent,m,rx=.57,rz=.4,y=-.24){
  // Slightly rolled brim with a real underside, rather than an image silhouette.
  const brim=lathe(parent,[[0,y-.018],[rx*.65,y-.018],[rx*.97,y-.002],[rx,y+.012],[rx*.98,y+.027],[rx*.66,y+.009],[0,y+.009]],m.graphite,{flatten:rz/rx,segments:64});
  ellipse(parent,rx*.99,rz*.99,y+.012,.008,m.brass);return brim;
}
function fedora(parent,m){
  hatBrim(parent,m,.6,.405,-.2);
  // Crown rings narrow at the pinched front and crease into a depressed top.
  const rings=[{r:.37,y:-.18},{r:.365,y:-.1},{r:.345,y:.14},{r:.315,y:.28},{r:.24,y:.30},{r:0,y:.255}],segments=64;
  const vertices=[],indices=[];
  rings.forEach((ring,j)=>{for(let i=0;i<=segments;i++){const a=i/segments*TAU,front=Math.max(0,Math.sin(a));const pinch=j>=2?1-.085*front**6:1;
    const y=ring.y+(j===3?.025*Math.cos(a*2):0)+(j===4?-.035*Math.abs(Math.cos(a)):0);
    vertices.push(Math.cos(a)*ring.r*pinch,y,Math.sin(a)*ring.r*.75*pinch);
  }});
  for(let j=0;j<rings.length-1;j++)for(let i=0;i<segments;i++){const a=j*(segments+1)+i,b=a+segments+1;indices.push(a,b,a+1,a+1,b,b+1)}
  const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));geometry.setIndex(indices);geometry.computeVertexNormals();mesh(parent,geometry,m.graphite);
  band(parent,m,.37,-.105,.094);
  // A machined band clasp and two very restrained light insets.
  extruded(parent,[[-.045,-.027],[.045,-.027],[.045,.027],[-.045,.027]],.014,m.champagne,[.09,-.103,.276],.004);
  mesh(parent,new THREE.BoxGeometry(.052,.027,.008),m.recess,[.09,-.103,.289]);
  mesh(parent,new THREE.BoxGeometry(.022,.004,.009),m.amber,[.09,-.103,.295]);
  pathTube(parent,[[-.19,.275,.16],[0,.253,.203],[.19,.275,.16]],.004,m.brass,{segments:24});
  parent.rotation.set(.13,-.15,-.015);
}
function topHat(parent,m){
  hatBrim(parent,m,.51,.355,-.32);
  lathe(parent,[[.315,-.31],[.315,-.21],[.29,.24],[.323,.32],[.325,.345],[0,.345]],m.graphite,{flatten:.79});
  ellipse(parent,.325,.325*.79,.345,.009,m.champagne);
  ellipse(parent,.31,.31*.79,.323,.004,m.brass);
  band(parent,m,.313,-.216,.11,.79);
  for(let i=0;i<3;i++)badge(parent,m,.045+i*.026,-.217,.254,.009);
  parent.rotation.set(.1,.19,.025);
}
function crown(parent,m){
  const n=24,outer=.47,inner=.433,bottom=-.225,vertices=[],indices=[];
  const tip=i=>i%4===0?.32:i%2===0?.195:-.015;
  for(let i=0;i<=n;i++){const a=i/n*TAU;for(const [r,y] of [[outer,bottom],[outer,tip(i)],[inner,bottom],[inner,tip(i)]])vertices.push(Math.cos(a)*r,y,Math.sin(a)*r)}
  for(let i=0;i<n;i++){const a=i*4,b=a+4;
    indices.push(a,b,a+1,a+1,b,b+1,a+2,a+3,b+2,a+3,b+3,b+2,a+1,b+1,a+3,a+3,b+1,b+3,a,a+2,b,a+2,b+2,b);
  }
  for(let i=0;i<indices.length;i+=3)[indices[i+1],indices[i+2]]=[indices[i+2],indices[i+1]];
  const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));geometry.setIndex(indices);geometry.computeVertexNormals();mesh(parent,geometry,m.brass);
  ellipse(parent,outer+.004,outer+.004,bottom+.014,.014,m.champagne);
  ellipse(parent,outer+.004,outer+.004,bottom+.092,.006,m.champagne);
  for(let i=0;i<n;i++){
    const a=i/n*TAU,b=(i+1)/n*TAU;
    pathTube(parent,[[Math.cos(a)*outer,tip(i),Math.sin(a)*outer],[Math.cos(b)*outer,tip(i+1),Math.sin(b)*outer]],.006,m.champagne,{segments:1});
    if(i%4===0){mesh(parent,new THREE.IcosahedronGeometry(.019,0),m.champagne,[Math.cos(a)*outer,tip(i)+.008,Math.sin(a)*outer]);
      const mount=new THREE.Group();mount.position.set(Math.cos(a)*outer,-.11,Math.sin(a)*outer);mount.rotation.y=Math.PI/2-a;
      extruded(mount,[[-.025,0],[0,-.037],[.025,0],[0,.037]],.008,m.recess,[0,0,.005],.003);
      extruded(mount,[[-.008,0],[0,-.017],[.008,0],[0,.017]],.005,m.amber,[0,0,.014],.001);parent.add(mount);
    }
  }
  parent.rotation.set(.16,-.11,0);
}
function nightcap(parent,m){
  const curve=new THREE.CatmullRomCurve3([new THREE.Vector3(0,-.22,0),new THREE.Vector3(-.06,.1,0),new THREE.Vector3(.045,.30,-.02),new THREE.Vector3(.25,.26,.005),new THREE.Vector3(.31,.05,.06)]);
  const segments=40,radial=36,vertices=[],indices=[],radii=[];
  for(let j=0;j<=segments;j++){
    const t=j/segments,c=curve.getPoint(t),tangent=curve.getTangent(t).normalize();const q=new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0,1,0),tangent);
    const radius=.36*(1-t)**1.15+.009;radii.push(radius);
    for(let i=0;i<=radial;i++){const a=i/radial*TAU,v=new THREE.Vector3(Math.cos(a)*radius,0,Math.sin(a)*radius*.86).applyQuaternion(q).add(c);vertices.push(v.x,v.y,v.z)}
  }
  for(let j=0;j<segments;j++)for(let i=0;i<radial;i++){const a=j*(radial+1)+i,b=a+radial+1;indices.push(a,a+1,b,a+1,b+1,b)}
  for(let i=0;i<indices.length;i+=3)[indices[i+1],indices[i+2]]=[indices[i+2],indices[i+1]];
  const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));geometry.setIndex(indices);geometry.computeVertexNormals();mesh(parent,geometry,m.graphite);
  // Longitudinal seams follow the curved shell and terminate at the weight.
  for(let seam=0;seam<7;seam++){
    const a=seam/7*TAU,points=[];
    for(let j=0;j<=segments;j++){const t=j/segments,c=curve.getPoint(t),q=new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0,1,0),curve.getTangent(t).normalize());
      const v=new THREE.Vector3(Math.cos(a)*(radii[j]+.002),0,Math.sin(a)*(radii[j]+.002)*.86).applyQuaternion(q).add(c);points.push(v.toArray());}
    pathTube(parent,points,.0038,m.brass,{segments:36});
  }
  band(parent,m,.365,-.215,.078,.86);
  const end=curve.getPoint(1);mesh(parent,new THREE.IcosahedronGeometry(.068,1),m.brass,end.toArray());
  const ring=mesh(parent,new THREE.TorusGeometry(.056,.006,6,32),m.champagne,end.toArray());ring.rotation.x=.4;
  parent.rotation.set(.09,-.18,0);
}
function catEars(parent,m){
  arcXY(parent,.43,.32,0,.021,m.graphite,0,Math.PI);
  arcXY(parent,.43,.32,.018,.006,m.brass,0,Math.PI);
  for(const sign of [-1,1]){
    const ear=new THREE.Group();ear.position.set(sign*.32,.2,0);ear.rotation.z=-sign*.2;ear.rotation.y=sign*.16;
    const geometry=extruded(ear,[[-.13,-.12],[.12,-.11],[sign*.025,.23]],.12,m.graphite,[0,0,0],.022).geometry;
    outline(ear,geometry,m.edge,[0,0,0]);
    extruded(ear,[[-.078,-.073],[.071,-.065],[sign*.015,.145]],.012,m.brass,[0,0,.078],.009);
    extruded(ear,[[-.049,-.04],[.043,-.035],[sign*.009,.096]],.008,m.recess,[0,0,.093],.004);
    pathTube(ear,[[-.047,-.035,.105],[sign*.008,.089,.105],[.041,-.032,.105]],.0035,m.amber,{segments:2});
    badge(ear,m,0,-.087,.096,.013);parent.add(ear);
  }
  parent.rotation.x=.06;
}
function headphones(parent,m){
  arcXY(parent,.43,.48,-.025,.038,m.graphite,0,Math.PI,56);
  arcXY(parent,.43,.48,.013,.008,m.brass,0,Math.PI,56);
  arcXY(parent,.408,.454,.012,.0035,m.amber,.24,Math.PI-.24,44);
  for(const sign of [-1,1]){
    const cup=new THREE.Group();cup.position.set(sign*.43,-.08,0);cup.rotation.z=sign*.1;
    mesh(cup,new THREE.BoxGeometry(.047,.21,.05),m.brass,[sign*.005,.075,-.025]);
    mesh(cup,new THREE.CylinderGeometry(.135,.135,.118,36,1),m.graphite,[sign*.015,-.087,0],[0,0,Math.PI/2]);
    mesh(cup,new THREE.CylinderGeometry(.112,.112,.03,36),m.recess,[-sign*.058,-.087,0],[0,0,Math.PI/2]);
    mesh(cup,new THREE.TorusGeometry(.117,.008,6,40),m.champagne,[sign*.078,-.087,0],[0,Math.PI/2,0]);
    mesh(cup,new THREE.TorusGeometry(.075,.0035,5,36),m.amber,[sign*.08,-.087,0],[0,Math.PI/2,0]);
    mesh(cup,new THREE.CylinderGeometry(.095,.095,.008,32),m.brass,[sign*.077,-.087,0],[0,0,Math.PI/2]);
    // Visible front yoke and small articulation pin.
    pathTube(cup,[[0,.05,.12],[0,-.065,.16],[0,-.19,.12]],.012,m.brass,{segments:20});
    badge(cup,m,0,-.064,.165,.02);parent.add(cup);
  }
  parent.rotation.set(.09,-.08,0);
}
function halo(parent,m){
  const ring=new THREE.Group();ring.rotation.x=.24;parent.add(ring);
  ellipse(ring,.46,.34,0,.019,m.brass);
  ellipse(ring,.46,.34,.014,.006,m.champagne);
  for(let segment=0;segment<8;segment++){
    const a=segment/8*TAU;
    ellipse(ring,.439,.324,.002,.004,m.amber,{start:a+.025,end:a+.47,segments:12});
    const x=Math.cos(a)*.46,z=Math.sin(a)*.34;
    const bracket=mesh(ring,new THREE.BoxGeometry(.032,.032,.045),m.graphite,[x,0,z]);bracket.rotation.y=-a;
    mesh(ring,new THREE.IcosahedronGeometry(.012,0),m.champagne,[x,.022,z]);
  }
}
function bow(parent,m){
  for(const sign of [-1,1]){
    const countU=20,countV=8,vertices=[],indices=[];
    function point(u,v,side){
      const width=.055+u*.38,height=.045+.16*Math.sin(u*Math.PI*.72),y=v*height;
      return [sign*width,y,.055*Math.sin(u*Math.PI)+.042*v*v+(side?-.032:0)];
    }
    for(let side=0;side<2;side++)for(let j=0;j<=countU;j++)for(let k=0;k<=countV;k++)vertices.push(...point(j/countU,k/countV*2-1,side));
    const layer=(countU+1)*(countV+1);
    for(let side=0;side<2;side++)for(let j=0;j<countU;j++)for(let k=0;k<countV;k++){
      const a=side*layer+j*(countV+1)+k,b=a+countV+1;
      if(side===0)indices.push(a,a+1,b,a+1,b+1,b);else indices.push(a,b,a+1,a+1,b,b+1);
    }
    for(let j=0;j<countU;j++)for(const k of [0,countV]){const a=j*(countV+1)+k,b=a+countV+1;indices.push(a,b,a+layer,b,b+layer,a+layer)}
    for(let k=0;k<countV;k++){const a=countU*(countV+1)+k;indices.push(a,a+1,a+layer,a+1,a+1+layer,a+layer)}
    if(sign>0)for(let i=0;i<indices.length;i+=3)[indices[i+1],indices[i+2]]=[indices[i+2],indices[i+1]];
    const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));geometry.setIndex(indices);geometry.computeVertexNormals();mesh(parent,geometry,m.graphite);
    for(const v of [-1,1])pathTube(parent,Array.from({length:21},(_,i)=>point(i/20,v,0)),.005,m.brass,{segments:24});
    pathTube(parent,Array.from({length:21},(_,i)=>point(i/20,0,0)),.003,m.amber,{segments:24});
  }
  const knot=mesh(parent,new THREE.SphereGeometry(.095,18,12),m.brass,[0,0,.028]);knot.scale.set(.82,1,.66);
  mesh(parent,new THREE.BoxGeometry(.029,.103,.014),m.recess,[0,0,.09]);
  mesh(parent,new THREE.BoxGeometry(.004,.066,.008),m.amber,[0,0,.1]);
  parent.rotation.set(.12,.1,0);
}
function monocle(parent,m){
  const lens=new THREE.Group();parent.add(lens);
  mesh(lens,new THREE.TorusGeometry(.32,.024,10,64),m.brass);
  mesh(lens,new THREE.TorusGeometry(.293,.005,5,56),m.champagne,[0,0,.021]);
  mesh(lens,new THREE.TorusGeometry(.338,.004,5,56),m.champagne,[0,0,-.015]);
  mesh(lens,new THREE.CircleGeometry(.291,64),m.glass,[0,0,.015]);
  arcXY(lens,.272,.272,.023,.0025,m.champagne,.32,1.32,24);
  badge(lens,m,-.325,.065,.005,.012);
  const connector=new THREE.Group();connector.position.set(.245,-.212,0);connector.rotation.z=-.7;
  mesh(connector,new THREE.CylinderGeometry(.026,.026,.087,12),m.graphite,[0,-.04,0]);
  mesh(connector,new THREE.TorusGeometry(.027,.007,6,20),m.brass,[0,-.082,0]);lens.add(connector);
  for(let i=0;i<16;i++){
    const t=i/15,x=.273+Math.sin(t*Math.PI)*.07,y=-.3-t*.55,z=Math.sin(t*TAU)*.028;
    const link=mesh(parent,new THREE.TorusGeometry(.019,.0045,5,14),m.brass,[x,y,z]);link.scale.y=1.32;link.rotation.y=i%2?1.15:.15;
  }
  parent.rotation.set(.09,-.12,.025);
}
const builders={'fedora':fedora,'top-hat':topHat,crown,nightcap,'cat-ears':catEars,headphones,halo,bow,monocle};

export function getAccessoryId(object){
  for(let current=object;current;current=current.parent)if(catalogue.has(current.userData?.accessoryId))return current.userData.accessoryId;
  return null;
}

export function accessoryMountPosition(x,y,diameter=5.4,target=new THREE.Vector3()){
  const d=Number.isFinite(diameter)&&diameter>0?diameter:5.4,r=d*.5;
  const px=THREE.MathUtils.clamp(Number.isFinite(x)?x:0,-1.2,1.2)*d,py=-THREE.MathUtils.clamp(Number.isFinite(y)?y:0,-1.2,1.2)*d;
  return target.set(px,py,Math.sqrt(Math.max(0,r*r-px*px-py*py))+.12);
}

// Solve the camera projection of the curved mounting surface instead of treating
// a screen drag as a flat plane. This avoids a depth jump or cursor drift as a
// piece crosses the spherical front, including an already rotated orb.
export function solveAccessoryPlacement(initial,targetNdc,root,camera,diameter=5.4){
  let x=THREE.MathUtils.clamp(initial.x,-1.2,1.2),y=THREE.MathUtils.clamp(initial.y,-1.2,1.2);
  if(![x,y,targetNdc?.x,targetNdc?.y].every(Number.isFinite))return {x:Number.isFinite(x)?x:0,y:Number.isFinite(y)?y:0};
  root.updateWorldMatrix(true,false);camera.updateMatrixWorld();
  const position=new THREE.Vector3(),project=(a,b)=>accessoryMountPosition(a,b,diameter,position).applyMatrix4(root.matrixWorld).project(camera).clone();
  const h=.0001;
  for(let i=0;i<12;i++){
    const p=project(x,y),ex=targetNdc.x-p.x,ey=targetNdc.y-p.y;if(Math.hypot(ex,ey)<1e-6)break;
    const dx=project(x+h,y),dy=project(x,y+h),a=(dx.x-p.x)/h,b=(dy.x-p.x)/h,c=(dx.y-p.y)/h,d=(dy.y-p.y)/h,det=a*d-b*c;
    if(!Number.isFinite(det)||Math.abs(det)<1e-9)break;
    x=THREE.MathUtils.clamp(x+THREE.MathUtils.clamp((d*ex-b*ey)/det,-.12,.12),-1.2,1.2);
    y=THREE.MathUtils.clamp(y+THREE.MathUtils.clamp((a*ey-c*ex)/det,-.12,.12),-1.2,1.2);
  }
  return {x,y};
}

export function createAccessoryModel(id,{selected=false}={}){
  if(!builders[id])throw new RangeError(`Unknown accessory: ${String(id)}`);
  const group=new THREE.Group(),body=new THREE.Group(),palette=materials();group.name=`AIDA accessory · ${id}`;group.userData.accessoryId=id;
  builders[id](body,palette);group.add(body);group.updateMatrixWorld(true);
  const bounds=new THREE.Box3().setFromObject(body),size=bounds.getSize(new THREE.Vector3()),center=bounds.getCenter(new THREE.Vector3());
  const normalization=1/Math.max(.0001,size.x);body.position.sub(center);body.scale.multiplyScalar(normalization);body.position.multiplyScalar(normalization);
  group.updateMatrixWorld(true);
  const normalizedBounds=new THREE.Box3().setFromObject(group);group.userData.bounds=normalizedBounds.clone();group.userData.boundCorners=corners(normalizedBounds);
  group.userData.palette=palette;group.userData.selected=!!selected;
  group.userData.pickMeshes=[];group.traverse(object=>{if(object.isMesh)group.userData.pickMeshes.push(object)});
  if(selected)palette.amber.emissiveIntensity=.95;
  return group;
}

export function disposeAccessoryModel(group){
  const geometries=new Set(),ownedMaterials=new Set();group.traverse(object=>{
    if(object.geometry)geometries.add(object.geometry);
    const list=Array.isArray(object.material)?object.material:[object.material];for(const material of list)if(material)ownedMaterials.add(material);
  });
  for(const geometry of geometries)geometry.dispose();
  for(const material of ownedMaterials)material.dispose();
  // A palette can contain a currently unused finish, also owned by this model.
  for(const material of Object.values(group.userData.palette||{}))if(!ownedMaterials.has(material))material.dispose();
  group.removeFromParent();group.clear();
}

export function createAccessoryAssembly(){
  const group=new THREE.Group(),models=new Map();group.name='AIDA accessory assembly';
  let disposed=false;
  return {
    group,models,
    syncAppearance(appearance,{diameter=5.8,selected=null}={}){
      if(disposed)return;
      const clean=sanitizeAppearance(appearance),wanted=new Set(clean.items.map(item=>item.id));
      for(const [id,model] of models)if(!wanted.has(id)){disposeAccessoryModel(model);models.delete(id)}
      const d=Number.isFinite(diameter)&&diameter>0?diameter:5.8;
      for(const item of clean.items){
        let model=models.get(item.id);if(!model){model=createAccessoryModel(item.id);models.set(item.id,model);group.add(model)}
        const definition=catalogue.get(item.id);
        // Mount on the curved front shell. The whole assembly remains in orb
        // coordinates, so orbiting reveals genuine depth and a real backside.
        accessoryMountPosition(item.x,item.y,d,model.position);
        model.scale.setScalar(definition.width*item.scale*d);model.rotation.z=-THREE.MathUtils.degToRad(item.rotation);
        model.userData.selected=item.id===selected;model.userData.palette.amber.emissiveIntensity=item.id===selected?.95:.55;
      }
      group.updateWorldMatrix(true,true);
    },
    pick(raycaster){
      if(disposed)return null;
      // Decorative edge lines are not interaction surfaces. Raycaster's broad
      // line threshold would otherwise claim empty gaps beside a piece.
      const intersections=raycaster.intersectObjects([...models.values()].flatMap(model=>model.userData.pickMeshes),false);
      for(const hit of intersections){const id=getAccessoryId(hit.object);if(id)return {id,point:hit.point,distance:hit.distance,object:hit.object}}
      return null;
    },
    project(camera,{width,height}){
      if(disposed||!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0)return [];
      group.updateWorldMatrix(true,true);const projections=[];
      for(const [id,model] of models){
        let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity,near=false;
        for(const corner of model.userData.boundCorners){const p=corner.clone().applyMatrix4(model.matrixWorld).project(camera);if(p.z>=-1&&p.z<=1)near=true;
          const x=(p.x*.5+.5)*width,y=(-p.y*.5+.5)*height;minX=Math.min(minX,x);maxX=Math.max(maxX,x);minY=Math.min(minY,y);maxY=Math.max(maxY,y);}
        if(!near||![minX,minY,maxX,maxY].every(Number.isFinite))continue;
        projections.push({id,x:(minX+maxX)/2,y:(minY+maxY)/2,width:maxX-minX,height:maxY-minY});
      }
      return projections;
    },
    dispose(){if(disposed)return;disposed=true;for(const model of models.values())disposeAccessoryModel(model);models.clear();group.removeFromParent();group.clear()},
  };
}

// Catalogue previews can use exactly the same geometry and finishes. These
// modest real lights are exported as a convenience; no environment/texture or
// renderer is created implicitly by a model.
export function createAccessoryLighting(){
  const group=new THREE.Group();group.name='AIDA accessory lighting';
  group.add(new THREE.HemisphereLight(0xd9d4c8,0x24272c,2));
  const key=new THREE.DirectionalLight(0xffe4b5,3.1);key.position.set(-3,5,6);group.add(key);
  const fill=new THREE.DirectionalLight(0x9eafc4,.75);fill.position.set(4,1,3);group.add(fill);
  const rim=new THREE.DirectionalLight(0xffb34c,2.3);rim.position.set(1,3,-5);group.add(rim);
  return group;
}
