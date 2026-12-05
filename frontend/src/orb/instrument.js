import * as THREE from 'three';
import {buildNucleus} from './nucleus.js';
import {buildFilamentEnvelope} from './filament.js';
import {dataPlatter,transferAssembly} from './hologram.js';

export const TAU = Math.PI * 2;
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const finite = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const metadataTags = new Set(['seed', 'curated', 'codex', 'imported', 'private', 'public', 'sensitive', 'restricted', 'demo', 'memory', 'source']);
const TYPES = { person: 'People', org: 'Organisations', initiative: 'Initiatives', project: 'Projects', goal: 'Goals', strategy: 'Strategy', task: 'Tasks', decision: 'Decisions', fact: 'Facts', hypothesis: 'Hypotheses', commitment: 'Commitments', question: 'Questions', note: 'Notes' };
const typeRadius = { initiative: 1.84, project: 1.84, org: 2.03, person: 2.12, goal: 1.97, strategy: 1.97, decision: 2.22, commitment: 2.22, task: 2.28, fact: 2.32, note: 2.3, hypothesis: 2.26, question: 2.26 };
const anchors = [[-.5,.28,.86],[.53,.39,.8],[-.72,-.51,.52],[.67,-.48,.58],[.06,.88,.48],[-.83,.18,-.58],[.74,.22,-.64],[.1,-.63,-.81]];
export const polar = (r, theta, phi) => new THREE.Vector3(r * Math.sin(theta) * Math.cos(phi), r * Math.cos(theta), r * Math.sin(theta) * Math.sin(phi));

export function instrumentLine(points, color = '#d3993c', opacity = .5, segments = false) {
  const geometry = new THREE.BufferGeometry().setFromPoints(points);
  const material = new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending });
  return segments ? new THREE.LineSegments(geometry, material) : new THREE.Line(geometry, material);
}
export function ringArc(radius, start, span, count = 96) {
  return Array.from({ length: count + 1 }, (_, i) => new THREE.Vector3(Math.cos(start + span * i / count) * radius, Math.sin(start + span * i / count) * radius, 0));
}

/** A maintained graph layout, not an embedding or an inferred truth score. */
export function memoryLayout(nodes, edges) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const adjacent = new Map(nodes.map(n => [n.id, new Set()]));
  edges.forEach(e => { if (byId.has(e.from_id) && byId.has(e.to_id)) { adjacent.get(e.from_id).add(e.to_id); adjacent.get(e.to_id).add(e.from_id); } });
  const tagCount = new Map(), tagLabels = new Map();
  nodes.forEach(n => (n.tags || []).forEach(value => { const tag = String(value).trim(), key = tag.toLowerCase(); if (tag && !metadataTags.has(key) && tag.length < 55) { tagCount.set(key, (tagCount.get(key) || 0) + 1); tagLabels.set(key, tag); } }));
  const chosenTags = [...tagCount].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(([t]) => t);
  const assigned = new Map();
  nodes.forEach(n => {
    const tags = (n.tags || []).map(t => String(t).trim().toLowerCase()).filter(t => chosenTags.includes(t));
    tags.sort((a,b) => Number(n.title.toLowerCase().includes(b))-Number(n.title.toLowerCase().includes(a)) || tagCount.get(b)-tagCount.get(a) || a.localeCompare(b));
    if (tags.length) assigned.set(n.id, `tag:${tags[0]}`);
  });
  // Untagged records can occupy their neighbours' working space. This affects
  // display only: it does not write a tag or manufacture a relationship.
  for (let pass = 0; pass < 3; pass++) {
    const next = new Map(assigned);
    nodes.forEach(n => {
      if (assigned.has(n.id)) return;
      const votes = new Map(); adjacent.get(n.id).forEach(id => { const key = assigned.get(id); if (key) votes.set(key, (votes.get(key) || 0) + 1); });
      const first = [...votes].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0]))[0];
      if (first) next.set(n.id, first[0]);
    });
    next.forEach((value,key) => assigned.set(key,value));
  }
  nodes.forEach(n => { if (!assigned.has(n.id)) assigned.set(n.id, `type:${n.type}`); });
  const raw = new Map();
  nodes.forEach(n => { const key = assigned.get(n.id); if (!raw.has(key)) raw.set(key, []); raw.get(key).push(n); });
  const ordered = [...raw].sort((a,b) => b[1].length-a[1].length || a[0].localeCompare(b[0]));
  const kept = ordered.slice(0, 7), remainder = ordered.slice(7).flatMap(([,items]) => items);
  if (remainder.length) kept.push(['other',remainder]);
  const positions = new Map(), clusterFor = new Map();
  const clusters = kept.map(([key,items], index) => {
    const normal = new THREE.Vector3(...anchors[index % anchors.length]).normalize();
    const center = normal.clone().multiplyScalar(2.05);
    const tangent = new THREE.Vector3().crossVectors(new THREE.Vector3(0,1,0), normal).normalize();
    const vertical = new THREE.Vector3().crossVectors(normal,tangent).normalize();
    const sorted = [...items].sort((a,b) => (adjacent.get(b.id).size + (['initiative','project'].includes(b.type) ? 4 : 0)) - (adjacent.get(a.id).size + (['initiative','project'].includes(a.type) ? 4 : 0)) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    const width = Math.max(1,Math.ceil(Math.sqrt(sorted.length)));
    const grid = [];
    for (let row = 0; row < width + 1; row++) for (let col = 0; col < width + 1; col++) {
      const x = col - width / 2 + (row % 2) * .5, y = (row - width / 2) * .866;
      grid.push({x,y,distance:x*x+y*y});
    }
    grid.sort((a,b) => a.distance-b.distance || a.y-b.y || a.x-b.x);
    const spacing = Math.min(.25,1.23 / Math.max(3,width));
    sorted.forEach((node,i) => {
      const cell = grid[i], radius = typeRadius[node.type] || 2.2;
      const point = center.clone().addScaledVector(tangent,cell.x * spacing).addScaledVector(vertical,cell.y * spacing).normalize().multiplyScalar(radius);
      positions.set(node.id,point); clusterFor.set(node.id,index);
    });
    const label = key.startsWith('tag:') ? tagLabels.get(key.slice(4)) : key.startsWith('type:') ? TYPES[key.slice(5)] || key.slice(5) : 'Other context';
    const filter = key.startsWith('tag:') ? tagLabels.get(key.slice(4)) : key.startsWith('type:') ? key.slice(5) : null;
    return { key, label, filter, center, count:items.length, ids:sorted.map(n => n.id), anchorId:sorted[0]?.id, basis:key.startsWith('tag:') ? 'shared tags and graph connections' : 'record type' };
  });
  return { positions, clusters, clusterFor, adjacent };
}

export function relationshipPath(a,b,firstCluster,secondCluster) {
  const same = firstCluster === secondCluster;
  const inner = same ? .65 : .53;
  const first = a.clone().multiplyScalar(inner), second = b.clone().multiplyScalar(inner);
  // Inner buses make long relationships readable without arbitrary wiggles.
  if (same) { const midpoint = a.clone().add(b).normalize().multiplyScalar(1.55); first.lerp(midpoint,.45); second.lerp(midpoint,.45); }
  return new THREE.CubicBezierCurve3(a,first,second,b).getPoints(40);
}

/** Film-referenced layered construction; only the named data tracks imply counts. */
export function buildInstrument(nodes,sources,motion=null) {
  const shell=new THREE.Group();
  const bus=buildFilamentEnvelope();bus.rotation.set(.09,-.18,.12);shell.add(bus);
  const evidenceCore=buildNucleus();evidenceCore.scale.setScalar(.9);shell.add(evidenceCore);
  const sourceLayer=dataPlatter({radius:1.075,width:.065,start:.35,span:4.92,sections:32,active:Math.min(sources.length,96)/96,opacity:.46,tilt:[.61,.35,-.2],seed:3});
  shell.add(sourceLayer);
  const revisionCount=nodes.reduce((total,node)=>total+Math.max(0,(Number(node.revision)||1)-1),0);
  const revisionLayer=dataPlatter({radius:1.48,width:.055,start:.13,span:4.72,sections:24,active:Math.min(revisionCount,48)/48,opacity:.36,tilt:[-.52,.74,.39],seed:7});
  shell.add(revisionLayer);
  const gimbals=new THREE.Group();
  const carriers=[
    {radius:1.87,width:.065,start:.68,span:3.92,sections:11,opacity:.31,tilt:[1.12,.18,.35],seed:2},
    {radius:2.31,width:.09,start:.82,span:3.50,sections:15,opacity:.24,tilt:[-.65,.52,-.12],seed:4},
    {radius:2.50,width:.055,start:.76,span:3.72,sections:17,opacity:.26,tilt:[.22,-.76,.48],seed:8},
  ];
  // These are open mounting carriers, not missing fractions of a data meter.
  // Broad, unequal gaps leave the lower cross-section of the envelope exposed.
  carriers.forEach((config,index)=>{
    const carrier=dataPlatter(config);
    carrier.name=`open-instrument-carrier-${index+1}`;
    carrier.userData.visualOnly=true;
    carrier.userData.start=config.start;carrier.userData.span=config.span;
    carrier.userData.meaning='Incomplete structural mounting carrier; its section count and open gap do not encode data.';
    gimbals.add(carrier);
  });shell.add(gimbals);
  const auditLayer=dataPlatter({radius:2.38,width:.04,start:1.04,span:3.86,sections:19,opacity:.24,tilt:[.98,-.38,-.14],seed:5});
  shell.add(auditLayer);
  const transfers=transferAssembly();
  transfers.userData.meaning='An operational routing accent for a current reported operation; not file transfer, token throughput or hidden model reasoning.';
  shell.add(transfers);
  // The scattering veil is a cropped upper fragment, not a full spherical rim.
  // A matching oblique fade leaves the lower aperture and C-carrier exposed.
  const atmosphere=new THREE.Mesh(new THREE.SphereGeometry(2.4,48,24,0,TAU,.12,2.12),new THREE.ShaderMaterial({
    transparent:true,depthWrite:false,side:THREE.BackSide,blending:THREE.AdditiveBlending,
    uniforms:{inspection:{value:0}},
    vertexShader:'varying vec3 n;varying vec3 v;varying vec3 structure;void main(){vec4 p=modelViewMatrix*vec4(position,1.);n=normalize(normalMatrix*normal);v=normalize(-p.xyz);structure=position;gl_Position=projectionMatrix*p;}',
    fragmentShader:'varying vec3 n;varying vec3 v;varying vec3 structure;uniform float inspection;void main(){float cut=structure.y+1.42-.13*structure.x-.065*structure.z;if(cut<0.)discard;float opening=smoothstep(0.,.55,cut);float f=pow(1.-abs(dot(n,v)),5.);float side=.55+.45*smoothstep(-1.5,1.5,structure.x);gl_FragColor=vec4(.8,.32,.035,f*.008*opening*side*(1.-inspection*.75));}'
  }));
  atmosphere.name='cropped-upper-scattering-veil';
  atmosphere.userData.visualOnly=true;
  atmosphere.userData.meaning='Faint structural scattering above the open lower aperture; not a shell, progress ring or data surface.';
  shell.add(atmosphere);
  const tracks=[sourceLayer,revisionLayer,...gimbals.children,auditLayer];
  const hinges=tracks.map(track=>({track,x:track.rotation.x,y:track.rotation.y,z:track.rotation.z,point:new THREE.Vector3(),inverse:new THREE.Quaternion(),pose:new THREE.Euler()}));
  const shellContact=new THREE.Vector3(),orbCenterWorld=new THREE.Vector3();
  const hologramMaterials=new Set();
  shell.traverse(object=>{if(object.material?.uniforms?.cursorWorld)hologramMaterials.add(object.material)});
  let elapsed=Number.isFinite(motion?.elapsed)?motion.elapsed:0;
  // Rotation clocks are stored independently of the displayed inspection pose.
  // A rebuild therefore cannot add the same choreography offset a second time.
  let sourceZ=finite(motion?.sourceZ,sourceLayer.rotation.z),revisionZ=finite(motion?.revisionZ,revisionLayer.rotation.z);
  const carrierZ=gimbals.children.map((carrier,i)=>finite(motion?.carrierZ?.[i],carrier.rotation.z));
  sourceLayer.rotation.z=sourceZ;revisionLayer.rotation.z=revisionZ;
  gimbals.children.forEach((carrier,i)=>{carrier.rotation.z=carrierZ[i]});
  function update(delta,operation,paused,interaction={}){
    if(!paused)elapsed+=delta;
    const active=operation.active;
    const supplied=interaction.choreography||{},amount=clamp(finite(supplied.amount),0,1);
    const choreography={amount,spread:clamp(finite(supplied.spread,amount),0,1),focusAngle:finite(supplied.focusAngle),twist:clamp(finite(supplied.twist),-1.2,1.2),breathing:clamp(finite(supplied.breathing),-1,1),phase:finite(supplied.phase,elapsed),returnPulse:clamp(finite(supplied.returnPulse),0,1),selectedModule:typeof supplied.selectedModule==='string'?supplied.selectedModule:null,selectedRecord:typeof supplied.selectedRecord==='string'?supplied.selectedRecord:null};
    const opening=amount*(.45+choreography.spread*.55),focusX=Math.cos(choreography.focusAngle),focusY=Math.sin(choreography.focusAngle);
    bus.userData.update?.(elapsed,active,{...interaction,choreography});
    evidenceCore.userData.update?.(elapsed,active,active ? 1 : 0,{hover:interaction.heartHover||0,point:interaction.heartPoint,choreography,gaze:interaction.gaze,eyeFacing:interaction.eyeFacing});
    if(!paused){
      sourceZ+=delta*(['reading','researching'].includes(operation.agentMode) ? .08 : .012);
      revisionZ-=delta*(operation.agentMode==='writing' ? .07 : .009);
      carrierZ.forEach((angle,i)=>{carrierZ[i]=angle+delta*(i%2?-1:1)*(.01+i*.006+(active ? .038 : 0))});
    }
    // A cursor can load the nearby carrier slightly against its mounting axis.
    // The rest pose is used for projection, so repeated frozen updates cannot
    // recursively bend the assembly or creep while ambient motion is paused.
    const contactStrength=Math.max(0,Math.min(1,Number(interaction.strength)||0));
    if(interaction.worldPoint)shell.worldToLocal(shellContact.copy(interaction.worldPoint));
    hinges.forEach(({track,x,y,z,point,inverse,pose},i)=>{
      let pitch=0,yaw=0;
      const direction=i%2?-1:1,sector=i*.91+.35,alignment=.5+.5*Math.cos(sector-choreography.focusAngle);
      const baseZ=i===0?sourceZ:i===1?revisionZ:i<5?carrierZ[i-2]:z;
      const stagedX=x+opening*focusY*(.065+i*.013),stagedY=y-opening*focusX*(.075+i*.012);
      const stagedZ=baseZ+choreography.twist*direction*(.8+i*.16)+opening*direction*.035;
      const radial=opening*(.045+alignment*.07),scale=1+opening*(.025+i*.010)+choreography.returnPulse*.007;
      track.position.set(Math.cos(sector)*radial-focusX*opening*.035,Math.sin(sector)*radial-focusY*opening*.035,direction*opening*(.025+i*.018));
      track.scale.setScalar(scale);
      if(contactStrength&&interaction.worldPoint){
        inverse.setFromEuler(pose.set(stagedX,stagedY,stagedZ)).invert();
        point.copy(shellContact).sub(track.position).applyQuaternion(inverse).divideScalar(scale);
        const radius=track.userData.radius,radial=Math.hypot(point.x,point.y);
        const proximity=Math.exp(-((radial-radius)**2*5+point.z**2*3))*contactStrength;
        pitch=point.y/Math.max(radius,.1)*proximity*.018;
        yaw=-point.x/Math.max(radius,.1)*proximity*.018;
      }
      track.rotation.set(stagedX+pitch,stagedY+yaw,stagedZ);
    });
    // Pausing stops motion, not the receipt or expiry of real state reports.
    transfers.userData.update(elapsed,active);
    transfers.rotation.z=choreography.twist*.30;
    transfers.scale.setScalar(1+opening*.035);
    atmosphere.material.uniforms.inspection.value=opening;
    const pulse=evidenceCore.userData.pulse||0;
    shell.getWorldPosition(orbCenterWorld);
    hologramMaterials.forEach(material=>{
      const uniforms=material.uniforms;
      if(uniforms.orbCenterWorld)uniforms.orbCenterWorld.value.copy(orbCenterWorld);
      uniforms.presencePhase.value=evidenceCore.userData.phase||0;
      uniforms.presence.value=pulse;
      uniforms.cursorStrength.value=contactStrength;
      if(interaction.worldPoint)uniforms.cursorWorld.value.copy(interaction.worldPoint);
    });
    tracks.forEach((track,i)=>{
      const material=track.userData.traces?.material;if(!material)return;
      const selected=(i===0&&['reading','researching'].includes(operation.agentMode))||(i===1&&operation.agentMode==='writing')||(i===2&&operation.agentMode==='building');
      const hovered=(i===0&&interaction.instrument==='sources')||(i===1&&interaction.instrument==='revisions')||(i===5&&interaction.instrument==='audit');
      const inspected=(i===0&&choreography.selectedModule==='sources')||(i===1&&choreography.selectedModule==='revisions')||(i===5&&['activity','revisions'].includes(choreography.selectedModule));
      material.uniforms.energy.value=(selected?1.9:1.55)+(hovered ? .3 : 0)+opening*(inspected ? .24 : .045);
    });
    return pulse;
  }
  const snapshotMotion=()=>({elapsed,sourceZ,revisionZ,carrierZ:[...carrierZ]});
  return {shell,bus,evidenceCore,sourceLayer,revisionLayer,gimbals,auditLayer,transfers,revisionCount,update,snapshotMotion};
}

export function semanticProgress(value) {
  if (!value || typeof value !== 'object') return { state:'unknown',indexed:0,total:0,pending:0,ratio:0,label:'Search index',detail:'Index state has not been reported.' };
  const total=Math.max(0,Number(value.total)||0),indexed=clamp(Number(value.indexed)||0,0,total),pending=Math.max(0,Number(value.pending)||0),state=String(value.state||'unknown');
  const labels={ready:'Search ready',warming:'Indexing memory',disabled:'Semantic index off',error:'Index unavailable',unavailable:'Index unavailable',empty:'No indexed context',locked:'Vault locked'};
  return {state,indexed,total,pending,ratio:total?indexed/total:0,label:labels[state]||'Search index',detail:total?`${indexed.toLocaleString()} / ${total.toLocaleString()} records indexed`:'No searchable records reported'};
}

const activityModes=new Set(['idle','researching','reading','writing','building']);
const modeNames={idle:'Ready for your next conversation',researching:'Researching',reading:'Reading context',writing:'Updating context',building:'Building'};

/** A short-lived explicit agent report. It is never a stream of hidden thought. */
export function pairedActivity(value,now=Date.now()) {
  if(!value||typeof value!=='object'||!activityModes.has(value.mode))return null;
  const updated=Date.parse(value.updated_at),expires=Date.parse(value.expires_at);
  if(!Number.isFinite(updated)||!Number.isFinite(expires)||updated>now+5000||expires<=now||expires<=updated||expires-updated>305000)return null;
  const message=typeof value.message==='string'?value.message.trim().slice(0,200):'';
  const focusIds=Array.isArray(value.focus_ids)?[...new Set(value.focus_ids.filter(id=>typeof id==='string'&&id.length>0&&id.length<200))].slice(0,12):[];
  return {mode:value.mode,active:value.mode!=='idle',message,focusIds,updatedAt:value.updated_at,expiresAt:value.expires_at,modeLabel:modeNames[value.mode]};
}

/** Only software-reported operations may become an active AIDA state. */
export function aidaState({busy=false,semantic,activity,now=Date.now()}={}) {
  const index=semanticProgress(semantic);
  const live=pairedActivity(activity,now),agent={agentReported:!!live,agentMode:live?.mode||null,agentMessage:live?.message||'',focusIds:live?.focusIds||[],reportedAt:live?.updatedAt||null,expiresAt:live?.expiresAt||null,modeLabel:live?.modeLabel||null};
  if(index.state==='locked')return {agentReported:false,agentMode:null,agentMessage:'',focusIds:[],reportedAt:null,expiresAt:null,modeLabel:null,key:'locked',active:false,label:'Private context is locked',detail:'Unlock the local vault to make its context available.'};
  if(live?.active)return {...agent,key:live.mode,active:true,label:live.message||live.modeLabel,detail:live.message||`${live.modeLabel} through the paired agent.`,source:'paired-agent'};
  if(busy)return {...agent,key:'updating',active:true,label:'Updating context',detail:'A local vault operation is in progress.',source:'vault'};
  if(index.state==='warming'&&index.pending>0)return {...agent,key:'organising',active:true,label:'Organising memory',detail:`${index.pending.toLocaleString()} records remain in the local semantic index.`,source:'index'};
  return {...agent,key:'ready',active:false,label:'Ready for your next conversation',detail:'No active agent operation is being reported.'};
}

export function activityLabel(action='') {
  const exact={'vault.created':'Private workspace created','vault.backup':'Encrypted backup saved','record.forgotten':'A record was removed','node.created':'Context added','node.revised':'Context updated','edge.created':'Connection added','edge.revised':'Connection updated','source.created':'Source recorded'};
  return exact[action]||String(action).replaceAll('.',' ').replaceAll('_',' ');
}
