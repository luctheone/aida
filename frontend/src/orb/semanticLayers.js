import * as THREE from 'three';
import {hologramLines} from './hologram.js';

const TAU = Math.PI * 2;
const GOLD = new THREE.Color('#e5a340');
const COPPER = new THREE.Color('#8e4918');
const PALE = new THREE.Color('#ffe1a4');
const Z_AXIS = new THREE.Vector3(0, 0, 1);
const clamp = (value, low = 0, high = 1) => Math.max(low, Math.min(high, value));
const text = (value, limit = 220) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
const identity = value => typeof value === 'object' ? value?.id : value;
const smooth = value => { const t = clamp(value); return t * t * (3 - 2 * t); };
const phase = (value, start, span) => smooth((value - start) / span);
const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const polar = (radius, angle, z = 0) => new THREE.Vector3(Math.cos(angle) * radius, Math.sin(angle) * radius, z);

function route(points, colours, path, tint = GOLD) {
  for (let i = 1; i < path.length; i++) {
    points.push(path[i - 1], path[i]); colours.push(tint, tint);
  }
}

function frame(width, height, depth = .035, tint = GOLD, opacity = .4) {
  const points = [], colours = [];
  for (const z of [0, -depth]) route(points, colours, [
    new THREE.Vector3(-width / 2, -height / 2, z), new THREE.Vector3(width / 2, -height / 2, z),
    new THREE.Vector3(width / 2, height / 2, z), new THREE.Vector3(-width / 2, height / 2, z),
    new THREE.Vector3(-width / 2, -height / 2, z),
  ], tint);
  for (const x of [-width / 2, width / 2]) for (const y of [-height / 2, height / 2]) {
    route(points, colours, [new THREE.Vector3(x, y, 0), new THREE.Vector3(x, y, -depth)], COPPER);
  }
  return hologramLines(points, colours, opacity);
}

function panel(width, height, opacity = .7) {
  return new THREE.Mesh(new THREE.PlaneGeometry(width, height), new THREE.MeshBasicMaterial({
    color: '#111112', transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false,
  }));
}

function hitBox(width, height, depth, meaning) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), new THREE.MeshBasicMaterial({
    transparent: true, opacity: 0, colorWrite: false, depthWrite: false,
  }));
  mesh.userData.meaning = meaning;
  return mesh;
}

// Text comes only from the supplied, currently visible records. No text is
// persisted, fetched, sent to a service, or generated to make the mechanism busy.
function makeAtlas(width, height, paint) {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, width, height);
  paint(ctx);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = 4;
  texture.userData.privateInMemory = true;
  return texture;
}

function drawFitted(ctx, value, x, y, width, font, colour) {
  ctx.font = font; ctx.fillStyle = colour;
  let label = text(value, 240);
  if (!label) return;
  if (ctx.measureText(label).width > width) {
    while (label.length > 1 && ctx.measureText(`${label}…`).width > width) label = label.slice(0, -1);
    label += '…';
  }
  ctx.fillText(label, x, y);
}

function wrap(ctx, value, x, y, width, lineHeight, maximum = 5) {
  const words = text(value, 700).split(' '), lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > width) {
      lines.push(line); line = word;
      if (lines.length >= maximum) break;
    } else line = next;
  }
  if (lines.length < maximum && line) lines.push(line);
  lines.forEach((entry, i) => drawFitted(ctx, entry, x, y + i * lineHeight, width, ctx.font, ctx.fillStyle));
}

function atlasPlane(texture, rectangle, atlasSize, width, height, opacity = .75, curved = false) {
  const geometry = new THREE.PlaneGeometry(width, height, curved ? 32 : 1, 1);
  const [x, y, w, h] = rectangle, [aw, ah] = atlasSize;
  const uv = geometry.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) {
    uv.setXY(i, (x + uv.getX(i) * w) / aw, 1 - (y + (1 - uv.getY(i)) * h) / ah);
  }
  const material = new THREE.MeshBasicMaterial({
    map: texture, color: '#ffffff', transparent: true, opacity,
    side: THREE.DoubleSide, depthWrite: false, alphaTest: .025,
    blending: THREE.AdditiveBlending,
  });
  // With no browser canvas (e.g. geometry audit), retain the mechanical rails but
  // do not substitute fabricated letters or opaque blank plates.
  const mesh = new THREE.Mesh(geometry, material);
  mesh.visible = Boolean(texture);
  if (curved) mesh.userData.flatPositions = Float32Array.from(geometry.getAttribute('position').array);
  return mesh;
}

function bendWords(mesh, radius, bend) {
  const flat = mesh.userData.flatPositions;
  if (!flat) return;
  const positions = mesh.geometry.getAttribute('position');
  for (let i = 0; i < positions.count; i++) {
    const x = flat[i * 3], y = flat[i * 3 + 1], angle = x / radius;
    positions.setXYZ(i, THREE.MathUtils.lerp(x, Math.sin(angle) * radius, bend), y + (1 - Math.cos(angle)) * radius * bend, flat[i * 3 + 2]);
  }
  positions.needsUpdate = true;
  mesh.geometry.computeBoundingSphere();
}

function makeRecordAtlas(records) {
  const dimensions = [4096, THREE.MathUtils.ceilPowerOfTwo(Math.max(192, Math.ceil(records.length / 4) * 192))], cells = [];
  const texture = makeAtlas(...dimensions, ctx => {
    records.forEach((record, index) => {
      const x = (index % 4) * 1024, y = Math.floor(index / 4) * 192;
      cells.push([x, y, 1024, 192]);
      drawFitted(ctx, record.title, x + 18, y + 66, 982, '400 60px "Instrument Serif", Georgia, serif', '#ffe8b8');
      // The physical strip identifies the selected object; the HTML dossier is
      // its single reading surface. Dense word paths still carry actual context.
      drawFitted(ctx, [record.section, record.type, record.status].filter(Boolean).join(' · '), x + 18, y + 118, 982, '400 30px "Instrument Serif", Georgia, serif', '#cda264');
      drawFitted(ctx, `${record.sourceCount} cited sources · revision ${record.revision}`, x + 18, y + 171, 982, '400 23px "Instrument Serif", Georgia, serif', '#a8783a');
    });
  });
  if (!texture) records.forEach((_, i) => cells.push([(i % 4) * 1024, Math.floor(i / 4) * 192, 1024, 192]));
  return {texture, dimensions, cells};
}

function makeModuleAtlas(modules) {
  const dimensions = [2048, 2048], cells = [];
  const texture = makeAtlas(...dimensions, ctx => {
    modules.forEach((module, index) => {
      const x = (index % 2) * 1024, y = Math.floor(index / 2) * 640;
      cells.push({header: [x, y, 1024, 150], content: [x, y + 150, 1024, 210]});
      drawFitted(ctx, module.label, x + 32, y + 65, 960, '400 64px "Instrument Serif", Georgia, serif', '#ffe9be');
      drawFitted(ctx, module.value, x + 32, y + 130, 960, '400 58px "Instrument Serif", Georgia, serif', '#e3b66c');
      // Short engraved state lines belong to the physical mounting. Longer
      // explanations live in the reading sheet rather than a second document.
      (module.lines.length?module.lines:[module.summary]).slice(0,3).forEach((line,row)=>{
        drawFitted(ctx,line,x+32,y+201+row*58,960,'400 33px "Instrument Serif", Georgia, serif',row?'#bb823d':'#e7bd79');
      });
    });
  });
  if (!texture) modules.forEach((_, i) => {
    const x = (i % 2) * 1024, y = Math.floor(i / 2) * 640;
    cells.push({header: [x, y, 1024, 150], content: [x, y + 150, 1024, 210]});
  });
  return {texture, dimensions, cells};
}

function actualTextChunks(record) {
  const chunks = [];
  // The title, excerpt and stored labels remain distinguishable in metadata.
  // Reusing a chunk on several physical paths never implies another memory.
  for (const [field, value] of [['title', record.title], ['wordText', record.wordText || record.text], ['section', record.section], ['status', record.status]]) {
    const input = text(value, 1000);
    let start = 0;
    while (start < input.length) {
      let end = Math.min(input.length, start + 45);
      if (end < input.length) {
        const boundary = input.lastIndexOf(' ', end);
        if (boundary > start + 18) end = boundary;
      }
      const excerpt = input.slice(start, end).trim();
      if (excerpt) chunks.push({text: excerpt, field, start, end});
      start = end;
      while (input[start] === ' ') start++;
    }
  }
  return chunks.slice(0, 28);
}

function makeMicroAtlas(records) {
  const rows = records.flatMap((record, recordIndex) => actualTextChunks(record).map(chunk => ({...chunk, recordIndex, id: record.id})));
  const dimensions = [4096, THREE.MathUtils.ceilPowerOfTwo(Math.max(32, Math.ceil(rows.length / 8) * 32))];
  const texture = makeAtlas(...dimensions, ctx => {
    ctx.font = '400 22px "Instrument Serif", Georgia, serif';
    rows.forEach((row, index) => {
      const x = index % 8 * 512, y = Math.floor(index / 8) * 32;
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, 512, 32); ctx.clip();
      ctx.fillStyle = row.field === 'title' ? '#f4cf89' : row.field === 'wordText' ? '#c4934b' : '#98642b';
      ctx.fillText(row.text, x + 8, y + 23);
      ctx.restore();
    });
  });
  return {rows, dimensions, texture};
}

const spherePoint = (radius, azimuth, latitude) => new THREE.Vector3(
  Math.cos(azimuth) * Math.cos(latitude) * radius,
  Math.sin(azimuth) * Math.cos(latitude) * radius,
  Math.sin(latitude) * radius,
);

function makeMicroShell(records, atlas, hits) {
  const group = new THREE.Group(); group.name = 'memory-microtype-split-shell';
  // The aperture belongs to the assembled orb, not any rotating word layer.
  // Rendering and picking share this plane in the microgroup's local space.
  const lowerCutPlane = new THREE.Vector4(-.13, 1, -.065, 1.42);
  const shellWorldInverse = new THREE.Matrix4(), rayShellInverse = new THREE.Matrix4(), cutPoint = new THREE.Vector3();
  const panels = [], rotors = [], proxies = records.map(record => {
    const proxy = new THREE.Object3D();
    proxy.userData.meaning = {kind: 'record', id: record.id, key: `record:${record.id}`};
    return proxy;
  });
  const layers = [.88, 1.43, 1.99, 2.47], sectorCount = 12;
  // Unequal physical stacks, rather than an evenly inked spherical grid. These
  // exposure choices are decorative; they never rank the records they carry.
  const stackAngles = [.02,.31,.62,1.04,1.49,1.93,2.24,2.54,2.88,3.35,4.48,5.54];
  const stackExposure = [1,.98,.83,.53,.44,.68,1,.98,.84,.60,.42,.69];
  const layerExposure = [.45,.66,.90,1];
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
    uniforms: {atlas: {value: atlas.texture}, selected: {value: -1}, hover: {value: -1}, energy: {value: .72},orbCenterWorld:{value:new THREE.Vector3()}, shellWorldInverse: {value: shellWorldInverse}, lowerCutPlane: {value: lowerCutPlane}},
    vertexShader: `attribute float memoryIndex;attribute float ink;
      uniform vec3 orbCenterWorld;uniform mat4 shellWorldInverse;
      varying vec2 vUv;varying float memory;varying float tone;varying float viewDepth;varying vec3 shellPoint;
      void main(){vUv=uv;memory=memoryIndex;tone=ink;vec4 world=modelMatrix*vec4(position,1.);shellPoint=(shellWorldInverse*world).xyz;vec4 p=viewMatrix*world;viewDepth=p.z-(viewMatrix*vec4(orbCenterWorld,1.)).z;gl_Position=projectionMatrix*p;}`,
    fragmentShader: `uniform sampler2D atlas;uniform float selected;uniform float hover;uniform float energy;
      uniform vec4 lowerCutPlane;
      varying vec2 vUv;varying float memory;varying float tone;varying float viewDepth;varying vec3 shellPoint;
      void main(){if(dot(lowerCutPlane,vec4(shellPoint,1.))<0.)discard;vec4 glyph=texture2D(atlas,vUv);if(glyph.a<.025)discard;
      float chosen=1.-step(.25,abs(memory-selected));float pointed=1.-step(.25,abs(memory-hover));
      float front=smoothstep(-1.25,1.95,viewDepth);float gain=energy*tone*mix(.17,1.,front)+chosen*.36+pointed*.34;
      // Mipmapped transparent glyph RGB is already averaged with empty pixels.
      // Use alpha as coverage once; multiplying averaged RGB by alpha again
      // would make the intended hairline text almost disappear at rest.
      vec3 pigment=mix(vec3(.62,.195,.019),vec3(1.20,.58,.095),clamp(tone,0.,1.));
      gl_FragColor=vec4(pigment*(1.+chosen*.25+pointed*.15),min(.88,glyph.a*gain));}`,
  });
  let stripCount = 0;
  layers.forEach((radius, layer) => {
    const rotor = new THREE.Group();
    rotor.name = `memory-word-rotor-${layer}`;
    rotor.userData.radius = radius; rotor.userData.layer = layer;
    for (let sector = 0; sector < sectorCount; sector++) {
      const angle = stackAngles[sector] + layer * .045;
      const axis = polar(1, angle), rest = axis.clone().multiplyScalar(radius * .54);
      const positions = [], uvs = [], indices = [], memories = [], ink = [], triangles = [];
      const lineage = [];
      atlas.rows.forEach((row, rowIndex) => {
        if ((row.recordIndex * 7 + rowIndex + layer * 3) % sectorCount !== sector) return;
        const rowNumber = (row.recordIndex * 5 + rowIndex * 3 + layer * 7) % 17;
        const latitude = -.96 + rowNumber * .117;
        const azimuth = angle + (((rowIndex + layer * 2) % 5) - 2) * .041;
        const width = .40 + (rowIndex % 5) * .075 + layer * .035;
        const height = width * 32 / 512;
        const meridian = (rowIndex + layer) % 4 === 0;
        const divisions = 12, firstVertex = positions.length / 3;
        const x = rowIndex % 8 * 512, y = Math.floor(rowIndex / 8) * 32;
        let madeTriangles = 0;
        for (let step = 0; step <= divisions; step++) {
          const unit = step / divisions, travel = (unit - .5) * width;
          const a = azimuth + (meridian ? 0 : travel / (radius * Math.max(.6, Math.cos(latitude))));
          const b = latitude + (meridian ? travel / radius : 0);
          const point = spherePoint(radius, a, b);
          const next = spherePoint(radius, a + (meridian ? 0 : .001), b + (meridian ? .001 : 0));
          const tangent = next.sub(point).normalize();
          const across = new THREE.Vector3().crossVectors(point.clone().normalize(), tangent).normalize();
          for (const side of [-1, 1]) {
            const vertex = point.clone().addScaledVector(across, side * height / 2).sub(rest);
            positions.push(...vertex.toArray()); memories.push(row.recordIndex);
            ink.push((row.field === 'title' ? 1.0 : .88) * layerExposure[layer] * stackExposure[sector]);
            uvs.push((x + unit * 512) / atlas.dimensions[0], 1 - (y + (side === 1 ? 0 : 32)) / atlas.dimensions[1]);
          }
          if (!step) continue;
          // Keep the complete track here: clipping before rotor transforms
          // would make the aperture orbit with the words. The shader and
          // raycast both cut the final assembled 3D position instead.
          const first = firstVertex + (step - 1) * 2;
          indices.push(first, first + 2, first + 1, first + 2, first + 3, first + 1);
          triangles.push(row.recordIndex, row.recordIndex); madeTriangles += 2;
        }
        if (madeTriangles) {
          stripCount++;
          lineage.push({id: row.id, field: row.field, start: row.start, end: row.end, physicalCopy: layer});
        }
      });
      if (!indices.length) continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geometry.setAttribute('memoryIndex', new THREE.Float32BufferAttribute(memories, 1));
      geometry.setAttribute('ink', new THREE.Float32BufferAttribute(ink, 1));
      geometry.setIndex(indices); geometry.computeBoundingSphere();
      const mesh = new THREE.Mesh(geometry, material); mesh.position.copy(rest); mesh.visible = Boolean(atlas.texture);
      mesh.name = `memory-word-shell-${layer}-${sector}`;
      mesh.userData.meaning = {kind: 'record-batch', id: `${layer}:${sector}`, key: `record-batch:${layer}:${sector}`};
      mesh.userData.excerptPaths = lineage;
      mesh.userData.physicalCopiesAreNotAdditionalRecords = true;
      // One batched draw call per articulated panel, while each actual word
      // stream still raycasts to its own underlying record identity.
      mesh.raycast = function (raycaster, intersections) {
        this.updateWorldMatrix(true, false);
        rayShellInverse.copy(group.matrixWorld).invert();
        const found = []; THREE.Mesh.prototype.raycast.call(this, raycaster, found);
        found.forEach(intersection => {
          cutPoint.copy(intersection.point).applyMatrix4(rayShellInverse);
          if (lowerCutPlane.x * cutPoint.x + lowerCutPlane.y * cutPoint.y + lowerCutPlane.z * cutPoint.z + lowerCutPlane.w < 0) return;
          const recordIndex = triangles[intersection.faceIndex];
          if (proxies[recordIndex]) { intersection.object = proxies[recordIndex]; intersections.push(intersection); }
        });
      };
      if (!rotor.parent) { group.add(rotor); rotors.push(rotor); }
      rotor.add(mesh); hits.push(mesh); panels.push({mesh, rest, axis, angle, layer, radius, rotor});
    }
  });
  group.userData.actualRecords = records.length;
  group.userData.stackExposureIsNotRecordImportance = true;
  group.userData.textStrips = stripCount;
  group.userData.repeatedPathsAreNotRecordCounts = true;
  group.userData.textPathsIncludeCurrentlyClippedSurfaces = true;
  return {group, panels, rotors, material, stripCount, updateCutPlane() {
    group.updateWorldMatrix(true, false);
    shellWorldInverse.copy(group.matrixWorld).invert();
  }};
}

function makeWordRails(records, atlas, hits) {
  const group = new THREE.Group(), entries = [], rails = [], colours = [];
  group.name = 'actual-memory-word-rails';
  const sections = [...new Set(records.map(record => record.section || record.type || ''))];
  const lanes = new Map(sections.map((section, index) => [section, index]));
  const assigned = new Map();
  records.forEach(record => {
    const lane = lanes.get(record.section || record.type || '') % 8;
    if (!assigned.has(lane)) assigned.set(lane, []);
    assigned.get(lane).push(record);
  });
  assigned.forEach((items, lane) => {
    const radius = 1.04 + (lane % 4) * .235;
    const rail = new THREE.Group();
    rail.rotation.set((lane % 3 - 1) * .52, (lane % 2 ? -.40 : .43), lane * .19);
    rail.position.z = .28 + (lane % 3) * .15;
    group.add(rail);
    const start = -.1 + (lane % 2) * .22, span = TAU - .91;
    // Every ribbon is one supplied working record, not a sentence sampled from
    // a source or an inferred thought. Its original record remains inspectable.
    items.forEach((record, slot) => {
      const index = records.indexOf(record);
      const angle = start + span * (slot + .35) / Math.max(1, items.length);
      const anchor = polar(radius, angle, .025), restQuaternion = new THREE.Quaternion().setFromAxisAngle(Z_AXIS, angle + Math.PI / 2);
      const carrier = new THREE.Group(); carrier.position.copy(anchor); carrier.quaternion.copy(restQuaternion);
      const width = Math.min(.76, Math.max(.42, radius * span / Math.max(3, items.length) * .42));
      const [x, y] = atlas.cells[index];
      const words = atlasPlane(atlas.texture, [x, y, 1024, 82], atlas.dimensions, width, width * 82 / 1024, .9, true);
      bendWords(words, radius, 1);
      const detail = atlasPlane(atlas.texture, atlas.cells[index], atlas.dimensions, width, width * 192 / 1024, 0);
      detail.position.z = .009;
      // Closed text is the structural ribbon itself. A quiet backing appears
      // only after a user opens the full title/excerpt for inspection.
      const backing = panel(width + .05, width * 192 / 1024 + .04, 0); backing.position.z = -.006;
      const hit = hitBox(width + .06, Math.max(.11, width * 82 / 1024 + .035), .045,
        {kind: 'record', id: record.id, key: `record:${record.id}`});
      carrier.add(backing, detail, words, hit); rail.add(carrier); hits.push(hit);
      entries.push({record, rail, carrier, words, detail, backing, hit, anchor, restQuaternion, width, radius, amount: 0, hover: 0,
        world: new THREE.Vector3(), parentInverse: new THREE.Quaternion(), targetQuaternion: new THREE.Quaternion()});
      // Attached contacts encode this record's actual cited-source total. Above
      // six sources a contact is a labelled aggregate, not a fictitious source.
      const sourceCount = Math.max(0, Math.floor(number(record.sourceCount)));
      const contactCount = Math.min(6, sourceCount);
      const contacts = Array.from({length: contactCount}, (_, i) => new THREE.Vector3(-width * .42 + width * .84 * (i + .5) / Math.max(1, contactCount), -.035, .008));
      const contactGeometry = new THREE.BufferGeometry().setFromPoints(contacts);
      const contactMaterial = new THREE.PointsMaterial({size: .012, color: GOLD, transparent: true, opacity: .48, sizeAttenuation: true, depthWrite: false});
      const contactPoints = new THREE.Points(contactGeometry, contactMaterial);
      contactPoints.userData.sourceGroups = Array.from({length: contactCount}, (_, i) => ({
        first: Math.floor(i * sourceCount / contactCount), count: Math.floor((i + 1) * sourceCount / contactCount) - Math.floor(i * sourceCount / contactCount),
      }));
      contactPoints.userData.sourceCount = sourceCount; carrier.add(contactPoints);
      const revisions = Math.max(0, Math.floor(number(record.revision)) - 1), revisionTeeth = Math.min(5, revisions);
      const revisionPoints = [], revisionColours = [];
      for (let tooth = 0; tooth < revisionTeeth; tooth++) {
        const x = -width * .4 + tooth * .031;
        route(revisionPoints, revisionColours, [new THREE.Vector3(x, .032, .008), new THREE.Vector3(x, .047, .008), new THREE.Vector3(x + .017, .047, .008)], GOLD);
      }
      const revisionContacts = hologramLines(revisionPoints, revisionColours, .28);
      revisionContacts.userData.revisionCount = revisions;
      revisionContacts.userData.revisionGroups = Array.from({length: revisionTeeth}, (_, i) => Math.floor((i + 1) * revisions / revisionTeeth) - Math.floor(i * revisions / revisionTeeth));
      carrier.add(revisionContacts);
    });
    rail.userData.lane = lane;
  });
  return {group, entries};
}

function makeCartridge(module, index, atlas, hits) {
  const mount = new THREE.Group();
  mount.name = `state-cartridge-${module.id}`;
  const angle = [-.16, .49, 1.15, 1.86, 2.56, 3.24][index];
  const radius = 2.22 + (index % 2) * .12;
  const restPosition = polar(radius, angle, (index % 3 - 1) * .18);
  mount.position.copy(restPosition); mount.rotation.z = angle;
  const points = [], colours = [];
  for (const y of [-.13, .13]) {
    route(points, colours, [new THREE.Vector3(-.38, y, -.055), new THREE.Vector3(.24, y, -.055), new THREE.Vector3(.34, y * .8, -.055)], GOLD);
    route(points, colours, [new THREE.Vector3(-.34, y * .81, -.02), new THREE.Vector3(.22, y * .81, -.02)], COPPER);
  }
  for (const x of [-.3, .12]) for (const y of [-.13, .13]) {
    route(points, colours, [new THREE.Vector3(x, y, -.1), new THREE.Vector3(x + .055, y, -.1), new THREE.Vector3(x + .055, y, -.02)], COPPER);
  }
  mount.add(hologramLines(points, colours, .39));
  const drawer = new THREE.Group(); mount.add(drawer);
  const chassis = frame(.63, .18, .09, GOLD, .38); drawer.add(chassis);
  const backing = panel(.62, .17, .28); backing.position.z = -.04; drawer.add(backing);
  const inner = new THREE.Group(); drawer.add(inner);
  const header = atlasPlane(atlas.texture, atlas.cells[index].header, atlas.dimensions, .86, .86 * 150 / 1024, .94);
  header.position.set(0, .025, .045); inner.add(header);
  const content = atlasPlane(atlas.texture, atlas.cells[index].content, atlas.dimensions, .70, .70 * 210 / 1024, 0);
  content.position.set(.015, -.095, .024); inner.add(content);
  const shutters = [];
  for (const sign of [-1, 1]) {
    const hinge = new THREE.Group(); hinge.position.y = sign * .085;
    const leaf = new THREE.Group(); leaf.position.y = sign * .032;
    const armour = panel(.64, .056, .30), border = frame(.64, .056, .025, COPPER, .32);
    leaf.add(armour, border); hinge.add(leaf); drawer.add(hinge);
    const teeth = [], tints = [];
    for (let tooth = 0; tooth < 5; tooth++) {
      const x = -.24 + tooth * .11;
      route(teeth, tints, [new THREE.Vector3(x, sign * .017, .005), new THREE.Vector3(x + .04, sign * .017, .005), new THREE.Vector3(x + .04, -sign * .011, .005)], COPPER);
    }
    leaf.add(hologramLines(teeth, tints, .28)); shutters.push({hinge, sign});
  }
  const wing = new THREE.Group(); wing.position.x = -.315;
  const wingPlate = panel(.105, .20, .34); wingPlate.position.x = -.052;
  const wingFrame = frame(.105, .20, .02, COPPER, .32); wingFrame.position.x = -.052;
  wing.add(wingPlate, wingFrame); drawer.add(wing);
  const cells = [];
  module.lines.slice(0, 6).forEach((_, row) => {
    const cell = frame(.026, .022, .019, GOLD, .39);
    cell.name=`module-line-contact-${module.id}-${row}`;
    cell.userData.reportedLine=module.lines[row];
    cell.position.set(.325, .078 - row * .031, .022); drawer.add(cell); cells.push(cell);
  });
  const progressValue = Number(module.progress);
  const hasProgress = module.progress !== null && module.progress !== undefined && Number.isFinite(progressValue);
  const progress = new THREE.Mesh(new THREE.PlaneGeometry(.48, .008), new THREE.MeshBasicMaterial({
    color: GOLD, transparent: true, opacity: .75, depthWrite: false, blending: THREE.AdditiveBlending,
  }));
  const shownProgress = hasProgress ? clamp(progressValue) : 0;
  progress.position.set(-.24 + .24 * shownProgress, -.072, .03);
  progress.scale.x = shownProgress; progress.visible = hasProgress;
  drawer.add(progress);
  const hit = hitBox(.76, .32, .15, {kind: 'module', id: module.id, key: `module:${module.id}`});
  drawer.add(hit); hits.push(hit);
  return {module, mount, drawer, backing, inner, header, content, chassis, shutters, wing, cells, progress, hit,
    restPosition, restQuaternion: drawer.quaternion.clone(), amount: 0, hover: 0,
    parentInverse: new THREE.Quaternion(), targetQuaternion: new THREE.Quaternion()};
}

function makeProcessRails(activity, hits) {
  const group = new THREE.Group(); group.name = 'reported-operation-word-carrier';
  const lines = activity ? (activity.lines.length ? activity.lines.slice(0, 4) : [activity.summary].filter(Boolean)) : [];
  const dimensions = [2048, 256];
  const texture = makeAtlas(...dimensions, ctx => {
    lines.forEach((line, index) => {
      const x = (index % 2) * 1024, y = Math.floor(index / 2) * 128;
      drawFitted(ctx, line, x + 18, y + 76, 988, 'italic 400 55px "Instrument Serif", Georgia, serif', activity.active ? '#ffe7b2' : '#cda164');
      drawFitted(ctx, `${activity.label} · ${activity.value}`, x + 18, y + 113, 988, '400 23px "Instrument Serif", Georgia, serif', '#a36d30');
    });
  });
  const paths = lines.flatMap((line, lineIndex) => [0, 1, 2].map(copy => ({line, lineIndex, copy})));
  const entries = paths.map(({line, lineIndex, copy}, index) => {
    const pivot = new THREE.Group(), radius = 2.43 + copy * .075;
    const angle = .19 + index * (3.36 / Math.max(1, paths.length - 1));
    pivot.position.copy(polar(radius, angle, .33 + index % 2 * .12));
    pivot.rotation.z = angle + Math.PI / 2;
    const width = .69 + copy * .055;
    const words = atlasPlane(texture, [(lineIndex % 2) * 1024, Math.floor(lineIndex / 2) * 128, 1024, 128], dimensions, width, width * 128 / 1024, .70, true);
    bendWords(words, radius, 1);
    const meaning = {kind: 'module', id: activity.id, key: `module:${activity.id}`, reportedLine: line};
    const hit = hitBox(width, .085, .06, meaning); pivot.add(words, hit); hits.push(hit);
    pivot.userData.physicalCopy = copy; pivot.userData.notAdditionalOperation = true;
    group.add(pivot);
    return {pivot, angle, radius, words};
  });
  group.userData.reportedTextOnly = true;
  group.userData.notHiddenReasoning = true;
  return {group, entries, texture, active: Boolean(activity?.active)};
}

/**
 * Actual text and inspectable mechanism over the available state snapshot.
 * Canvas atlases stay in renderer RAM and are disposed with the scene. The open
 * C-shaped mounts deliberately leave the lower aperture unbridged. Ambient
 * mechanism movement is decorative; only supplied active/progress fields imply
 * work. This layer never renders hidden reasoning or invents process messages.
 */
export function buildSemanticLayers({records = [], modules = [], motion = null} = {}) {
  const actualRecords = records.slice(0, 72).map(record => ({
    ...record, id: String(record.id), title: text(record.title, 140), text: text(record.text, 300), wordText: text(record.wordText, 900),
    type: text(record.type, 42), section: text(record.section, 64), status: text(record.status, 50),
  }));
  const actualModules = modules.slice(0, 6).map(module => ({
    ...module, id: String(module.id), label: text(module.label, 90), value: text(module.value, 130),
    summary: text(module.summary, 300), lines: (module.lines || []).map(line => text(line, 180)).filter(Boolean),
  }));
  const group = new THREE.Group(); group.name = 'meaningful-memory-and-state-mechanism';
  const hits = [], recordAtlas = makeRecordAtlas(actualRecords), moduleAtlas = makeModuleAtlas(actualModules), microAtlas = makeMicroAtlas(actualRecords);
  const micro = makeMicroShell(actualRecords, microAtlas, hits); group.add(micro.group);
  const words = makeWordRails(actualRecords, recordAtlas, hits); group.add(words.group);
  const process = makeProcessRails(actualModules.find(module => module.id === 'activity'), hits); group.add(process.group);
  const cartridges = actualModules.map((module, index) => {
    const cartridge = makeCartridge(module, index, moduleAtlas, hits); group.add(cartridge.mount); return cartridge;
  });
  const restoredRecords = new Map((Array.isArray(motion?.records) ? motion.records : []).map(entry => [entry.id, entry]));
  const restoredModules = new Map((Array.isArray(motion?.modules) ? motion.modules : []).map(entry => [entry.id, entry]));
  words.entries.forEach(entry => {
    const saved = restoredRecords.get(entry.record.id);
    entry.amount = clamp(number(saved?.amount)); entry.hover = clamp(number(saved?.hover));
  });
  cartridges.forEach(entry => {
    const saved = restoredModules.get(entry.module.id);
    entry.amount = clamp(number(saved?.amount)); entry.hover = clamp(number(saved?.hover));
  });
  const groupInverse = new THREE.Quaternion(), facing = new THREE.Quaternion(), worldQuaternion = new THREE.Quaternion();
  const inspection = new THREE.Vector3(), targetPosition = new THREE.Vector3(),orbCenterWorld=new THREE.Vector3();
  const recordIndices = new Map(actualRecords.map((record, index) => [record.id, index]));
  let ambient = Math.max(0, number(motion?.ambient)), disposed = false, initialized = false;

  function update(delta, state = {}) {
    if (disposed) return;
    const dt = clamp(number(delta), 0, .1), paused = Boolean(state.paused);
    if (!paused || !initialized) {
      if (Number.isFinite(state.elapsed)) ambient = state.elapsed;
      else ambient += dt;
    }
    initialized = true;
    group.updateWorldMatrix(true, false);
    micro.updateCutPlane();
    group.getWorldQuaternion(groupInverse).invert();
    group.getWorldPosition(orbCenterWorld);micro.material.uniforms.orbCenterWorld.value.copy(orbCenterWorld);
    if (state.cameraQuaternion?.isQuaternion) facing.copy(groupInverse).multiply(state.cameraQuaternion);
    else facing.identity();
    const choreography = state.choreography || {};
    const selected = identity(state.selectedRecord ?? choreography.selectedRecord), open = identity(state.openModule ?? choreography.selectedModule);
    const opening = clamp(number(choreography.amount)), spread = clamp(number(choreography.spread));
    const focusAngle = number(choreography.focusAngle), twist = clamp(number(choreography.twist), -.22, .22);
    const breath = Number.isFinite(choreography.breathing) ? clamp(choreography.breathing, -1, 1) : Math.sin(ambient * .52);
    const returnPulse = clamp(number(choreography.returnPulse));
    micro.material.uniforms.selected.value = recordIndices.get(String(selected)) ?? -1;
    micro.material.uniforms.hover.value = state.hoverKey?.startsWith('record:') ? recordIndices.get(state.hoverKey.slice(7)) ?? -1 : -1;
    micro.material.uniforms.energy.value = 1.18;
    // The orbital clock belongs to an entire radius layer. Rotating every
    // panel around its own offset pivot would turn parallel word tracks into
    // disconnected curls after a few minutes instead of preserving a machine.
    micro.rotors.forEach(rotor => {
      const layer = rotor.userData.layer, direction = layer % 2 ? -1 : 1;
      rotor.rotation.set(
        [-.12,.21,-.16,.10][layer]+Math.sin(ambient * .07 + layer) * .012 + twist * .05,
        [.23,-.21,.13,-.15][layer]+Math.cos(ambient * .06 + layer) * .012,
        direction * ambient * (.012 + layer * .005) + twist * (.45 + layer * .12),
      );
      rotor.position.z = Math.sin(ambient * .23 + layer * .75) * .026;
      rotor.scale.setScalar(1 + breath * .014);
    });
    micro.panels.forEach(panel => {
      const orbitalAngle = panel.angle + panel.rotor.rotation.z;
      const relative = Math.atan2(Math.sin(orbitalAngle - focusAngle), Math.cos(orbitalAngle - focusAngle));
      const near = Math.exp(-relative * relative * 1.65), side = Math.sign(relative) || (panel.layer % 2 ? -1 : 1);
      const outward = spread * (.11 + panel.layer * .065) + near * opening * .30 + returnPulse * .025;
      const sideways = side * near * spread * .24;
      panel.mesh.position.copy(panel.rest);
      panel.mesh.position.addScaledVector(panel.axis, outward);
      panel.mesh.position.x += -panel.axis.y * sideways;
      panel.mesh.position.y += panel.axis.x * sideways;
      panel.mesh.position.z = -near * opening * .26;
      panel.mesh.rotation.set(
        side * near * opening * .18,
        -near * opening * .15,
        side * near * opening * .10,
      );
    });
    process.entries.forEach((entry, index) => {
      // The carrier rocks gently as a mechanism. Its text is an unchanged
      // supplied report/recorded operation, never a stream of invented thoughts.
      const angle = entry.angle + Math.sin(ambient * .13 + index * .28) * .045 + twist * .7;
      entry.pivot.position.copy(polar(entry.radius, angle, .33 + index % 2 * .12));
      entry.pivot.rotation.z = angle + Math.PI / 2;
      entry.words.material.opacity = (process.active ? .77 : .49) + (state.hoverKey === 'module:activity' ? .12 : 0);
    });
    words.entries.forEach(entry => {
      const isSelected = selected === entry.record.id;
      entry.amount = THREE.MathUtils.damp(entry.amount, isSelected ? 1 : 0, 5.5, dt);
      entry.hover = THREE.MathUtils.damp(entry.hover, state.hoverKey === `record:${entry.record.id}` ? 1 : 0, 9, dt);
      const amount = smooth(entry.amount);
      entry.rail.rotation.z = entry.rail.userData.lane * .19 + ambient * (entry.rail.userData.lane % 2 ? -.023 : .019) + Math.sin(ambient * .08 + entry.rail.userData.lane) * .032 + twist * .7;
      entry.rail.updateWorldMatrix(true, false);
      // A real record detaches along its own rail, turns, then expands into an
      // inspection strip. User-driven inspection continues even while paused.
      entry.rail.getWorldQuaternion(worldQuaternion); entry.parentInverse.copy(worldQuaternion).invert();
      entry.targetQuaternion.copy(entry.parentInverse);
      group.getWorldQuaternion(worldQuaternion);
      entry.targetQuaternion.multiply(worldQuaternion).multiply(facing);
      entry.carrier.quaternion.copy(entry.restQuaternion).slerp(entry.targetQuaternion, phase(amount, .1, .65));
      inspection.set(.83, -.50, 1.90).applyQuaternion(facing);
      targetPosition.copy(inspection); group.localToWorld(targetPosition); entry.rail.worldToLocal(targetPosition);
      entry.carrier.position.copy(entry.anchor).lerp(targetPosition, amount);
      const targetScale = 1.90 / entry.width;
      entry.carrier.scale.setScalar(THREE.MathUtils.lerp(1 + entry.hover * .10, targetScale, phase(amount, .2, .8)));
      entry.words.material.opacity = (.58 + entry.hover * .28) * (1 - phase(amount, .05, .45));
      entry.detail.material.opacity = phase(amount, .12, .65) * .96;
      entry.backing.material.opacity = amount * .24;
      bendWords(entry.words, entry.radius, 1 - amount);
      entry.hit.scale.y = 1 + amount * 1.2;
      entry.hit.userData.meaning.open = isSelected;
    });
    cartridges.forEach((entry, index) => {
      entry.amount = THREE.MathUtils.damp(entry.amount, open === entry.module.id ? 1 : 0, 5, dt);
      entry.hover = THREE.MathUtils.damp(entry.hover, state.hoverKey === `module:${entry.module.id}` ? 1 : 0, 8, dt);
      const amount = smooth(entry.amount), slide = phase(amount, 0, .52), unfold = phase(amount, .25, .7);
      // Unequal but phase-linked structural breath is separate from activity.
      const moduleBreath = breath * .014;
      entry.mount.position.copy(entry.restPosition).multiplyScalar(1 + moduleBreath);
      const radial = Math.hypot(entry.restPosition.x, entry.restPosition.y) || 1;
      const angle = Math.atan2(entry.restPosition.y, entry.restPosition.x), relative = Math.atan2(Math.sin(angle - focusAngle), Math.cos(angle - focusAngle));
      // Upper cartridges advance mainly in depth so the articulated header
      // stays below the status/controls instead of travelling off the viewport.
      const upper=Math.max(0,Math.sin(angle));
      const radialSlide=slide*(.26-.22*upper);
      const clearing = open !== entry.module.id ? Math.exp(-relative * relative * 2.6) * spread * .17 : 0;
      entry.mount.position.x += entry.restPosition.x / radial * (radialSlide + clearing);
      entry.mount.position.y += entry.restPosition.y / radial * (radialSlide + clearing);
      entry.mount.rotation.z = angle + twist * .22 + Math.sign(relative) * clearing * .25;
      entry.drawer.position.set(slide*(.24-.16*upper), 0, slide * .64 + entry.hover * .028);
      entry.mount.updateWorldMatrix(true, false); entry.mount.getWorldQuaternion(entry.parentInverse).invert();
      group.getWorldQuaternion(worldQuaternion);
      entry.targetQuaternion.copy(entry.parentInverse).multiply(worldQuaternion).multiply(facing);
      entry.drawer.quaternion.copy(entry.restQuaternion).slerp(entry.targetQuaternion, phase(amount, .18, .8));
      entry.drawer.scale.setScalar(1 + unfold * .50);
      entry.shutters.forEach(({hinge, sign}) => {
        hinge.rotation.x = sign * unfold * 1.24;
        hinge.position.y = sign * (.085 + phase(amount, .45, .5) * .035);
        hinge.position.z = -unfold * .032;
      });
      entry.wing.rotation.y = -phase(amount, .32, .6) * .96;
      entry.wing.position.x = -.315 - phase(amount, .48, .5) * .045;
      entry.content.material.opacity = unfold * .92;
      entry.content.scale.setScalar(.74 + unfold * .26);
      entry.content.position.z = .026 + unfold * .055;
      entry.header.position.y = .025 + unfold * .075;
      entry.backing.scale.set(1 + unfold * .22, 1 + unfold * .65, 1);
      entry.backing.position.y = -unfold * .018;
      const active = Boolean(entry.module.active);
      const energy = .38 + entry.hover * .18 + (active ? (.5 + Math.sin(ambient * 3.4) * .16) : 0);
      entry.cells.forEach(cell => { if (cell.material.uniforms.alpha) cell.material.uniforms.alpha.value = energy; });
      entry.hit.scale.set(1 + unfold * .35, 1 + unfold * .58, 1);
      entry.hit.userData.meaning.open = open === entry.module.id;
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    const geometries = new Set(), materials = new Set();
    group.traverse(object => {
      if (object.geometry) geometries.add(object.geometry);
      if (object.material) (Array.isArray(object.material) ? object.material : [object.material]).forEach(material => materials.add(material));
    });
    materials.add(micro.material);
    geometries.forEach(geometry => geometry.dispose());
    materials.forEach(material => material.dispose());
    // Removing references releases the in-memory canvas copy of private text.
    for (const texture of [recordAtlas.texture, moduleAtlas.texture, process.texture, microAtlas.texture]) {
      if (texture) { texture.dispose(); texture.image = null; texture.source.data = null; }
    }
    group.clear(); hits.splice(0);
  }

  function snapshotMotion() {
    return {
      ambient,
      records: words.entries.map(entry => ({id: entry.record.id, amount: entry.amount, hover: entry.hover})),
      modules: cartridges.map(entry => ({id: entry.module.id, amount: entry.amount, hover: entry.hover})),
    };
  }

  group.userData.meaningfulRecords = actualRecords.length;
  group.userData.memoryTextPaths = micro.stripCount;
  group.userData.meaningfulModules = actualModules.map(module => module.id);
  group.userData.privateTextInMemoryOnly = true;
  update(0, {elapsed: ambient, paused: true});
  return {group, hits, update, dispose, snapshotMotion};
}
