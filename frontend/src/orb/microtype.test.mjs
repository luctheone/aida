import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {buildSemanticLayers} from './semanticLayers.js';
import {deriveOrbMeaning} from './meaning.js';

const now = Date.parse('2026-10-26T01:00:00Z');
const modules = [{id: 'activity', label: 'PROCESS', value: 'IDLE', summary: 'Ready for the next conversation', lines: ['No active agent report'], active: false}];
const shell = model => model.group.getObjectByName('memory-microtype-split-shell');
const batches = model => {
  const found = [];
  shell(model).traverse(object => { if (object.isMesh && object.name.startsWith('memory-word-shell-')) found.push(object); });
  return found;
};
const longContext = 'The fictional team is preparing a robotics demonstration and wants to discuss a site introduction. This is an open question rather than a completed agreement. '.repeat(8).slice(0, 900);
const record = (id, extra = {}) => ({id, title: `Fictional record ${id}`, text: 'A short inspector excerpt.', wordText: longContext, section: 'Research', status: 'Open', type: 'note', revision: 3, sourceCount: 2, ...extra});

function withCanvas(run) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const painted = [], clipped = [];
  Object.defineProperty(globalThis, 'document', {configurable: true, writable: true, value: {
    createElement(name) {
      assert.equal(name, 'canvas');
      const context = {
        clearRect() {}, fillRect() {}, save() {}, restore() {}, beginPath() {}, clip() {},
        rect(x, y, width, height) { clipped.push({x, y, width, height}); },
        measureText(value) { return {width: String(value).length * 12}; },
        fillText(value) { painted.push(String(value)); },
      };
      return {width: 0, height: 0, getContext: kind => kind === '2d' ? context : null};
    },
  }});
  try { return run({painted, clipped}); }
  finally {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else delete globalThis.document;
  }
}

test('dense text occupies articulated batches without treating excerpt paths as additional memories', () => {
  const records = Array.from({length: 24}, (_, index) => record(String(index)));
  const before = JSON.stringify(records), model = buildSemanticLayers({records, modules});
  try {
    const surface = shell(model), draws = batches(model);
    assert.equal(model.group.userData.meaningfulRecords, 24);
    assert.ok(model.group.userData.memoryTextPaths > 1000, 'Long actual excerpts should supply a dense volume');
    assert.ok(draws.length <= 48, 'Typography must stay batched instead of using one mesh per word');
    assert.ok(model.hits.length < 100, 'Hit target count must not grow with individual words');
    assert.equal(surface.userData.repeatedPathsAreNotRecordCounts, true);
    const identities = new Set();
    let containsLaterExcerpt = false;
    surface.traverse(object => {
      for (const key of ['position', 'uv', 'memoryIndex', 'ink']) {
        const values = object.geometry?.attributes[key]?.array;
        if (values) assert.ok([...values].every(Number.isFinite));
      }
      for (const path of object.userData.excerptPaths || []) {
        identities.add(path.id);
        assert.ok(records.some(item => item.id === path.id));
        if (path.field === 'wordText' && path.end > 180) containsLaterExcerpt = true;
      }
    });
    assert.equal(identities.size, 24);
    assert.equal(containsLaterExcerpt, true, 'Word surfaces must use the longer supplied context, not only the inspector excerpt');
    assert.equal(JSON.stringify(records), before);
  } finally { model.dispose(); }
});

test('a batched word triangle raycasts to its own underlying record identity', () => {
  const records = [record('alpha'), record('beta')], model = buildSemanticLayers({records, modules});
  try {
    model.group.updateWorldMatrix(true, true);
    const mesh = batches(model).find(object => object.geometry.index.count > 0);
    const geometry = mesh.geometry, positions = geometry.attributes.position, index = geometry.index;
    const a = new THREE.Vector3().fromBufferAttribute(positions, index.getX(0));
    const b = new THREE.Vector3().fromBufferAttribute(positions, index.getX(1));
    const c = new THREE.Vector3().fromBufferAttribute(positions, index.getX(2));
    const centre = a.clone().add(b).add(c).divideScalar(3);
    const normal = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
    mesh.localToWorld(centre);
    const raycaster = new THREE.Raycaster(centre.clone().addScaledVector(normal, 3), normal.clone().negate());
    const intersections = raycaster.intersectObject(mesh, false);
    assert.ok(intersections.length > 0);
    for (const intersection of intersections) {
      const vertex = index.getX(intersection.faceIndex * 3);
      const expected = records[geometry.attributes.memoryIndex.getX(vertex)].id;
      assert.equal(intersection.object.userData.meaning.kind, 'record');
      assert.equal(intersection.object.userData.meaning.id, expected);
      assert.equal(intersection.object.userData.meaning.key, `record:${expected}`);
    }
  } finally { model.dispose(); }
});

test('long word context respects the 900-character bound, explicit protected selection and lock', () => withCanvas(({painted, clipped}) => {
  const ordinaryBody = 'Opening context '.repeat(22) + 'LaterContextSentinel ' + 'Additional recorded detail '.repeat(60) + 'BeyondLimitSentinel';
  const secret = 'ProtectedWordContextSentinel';
  const nodes = [
    {id: 'ordinary', title: 'Ordinary title', body: ordinaryBody, type: 'note', sensitivity: 'private', status: 'active'},
    {id: 'protected', title: secret, body: secret, type: 'note', sensitivity: 'restricted', status: 'active'},
  ];
  const snapshot = {nodes, stats: {semantic_index: {state: 'ready', indexed: 2, total: 2, pending: 0}}};
  const hidden = deriveOrbMeaning(snapshot, now);
  assert.equal(hidden.records.find(item => item.id === 'ordinary').wordText.length, 900);
  const model = buildSemanticLayers(hidden);
  try {
    assert.ok(painted.some(value => value.includes('LaterContextSentinel')));
    assert.ok(!painted.some(value => value.includes('BeyondLimitSentinel')));
    assert.ok(!painted.some(value => value.includes(secret)));
    assert.ok(clipped.length > 0);
    assert.ok(clipped.every(bounds => bounds.width === 512 && bounds.height === 32), 'Each microtext row must clip glyphs to its own atlas cell');
  } finally { model.dispose(); }
  const selected = deriveOrbMeaning(snapshot, now, {selectedId: 'protected'}), revealed = buildSemanticLayers(selected);
  try { assert.ok(painted.some(value => value.includes(secret))); }
  finally { revealed.dispose(); }
  const locked = buildSemanticLayers(deriveOrbMeaning({...snapshot, locked: true}, now));
  try {
    assert.equal(locked.group.userData.meaningfulRecords, 0);
    assert.equal(locked.group.userData.memoryTextPaths, 0);
    assert.equal(shell(locked).children.length, 0);
  } finally { locked.dispose(); }
}));

test('custom-uniform atlases and shared microtext materials release exactly once', () => withCanvas(() => {
  const model = buildSemanticLayers({records: [record('alpha')], modules});
  const textures = new Set(), materials = new Set(), released = new Map();
  model.group.traverse(object => {
    const material = object.material;
    if (!material) return;
    materials.add(material);
    if (material.map) textures.add(material.map);
    if (material.uniforms?.atlas?.value) textures.add(material.uniforms.atlas.value);
  });
  assert.equal(textures.size, 4, 'The custom shader atlas must be owned alongside the three ordinary texture maps');
  const resources = new Set([...textures, ...materials]);
  resources.forEach(resource => resource.addEventListener('dispose', () => released.set(resource, (released.get(resource) || 0) + 1)));
  model.dispose(); model.dispose();
  assert.equal(released.size, resources.size);
  assert.ok([...released.values()].every(count => count === 1));
  assert.ok([...textures].every(texture => texture.image === null && texture.source.data === null));
  assert.equal(model.group.children.length, 0);
  assert.equal(model.hits.length, 0);
}));

test('paused word-shell time stays fixed while explicit opening and return still articulate the mechanism', () => {
  const model = buildSemanticLayers({records: [record('alpha')], modules});
  const pose = () => {
    const values = [];
    shell(model).traverse(object => values.push(...object.position.toArray(), ...object.rotation.toArray().slice(0, 3), ...object.scale.toArray()));
    return values.map(value => value === 0 ? 0 : value);
  };
  try {
    model.update(.1, {elapsed: 14});
    const resting = pose();
    const base = {amount: 0, spread: 0, focusAngle: .6, twist: 0, breathing: Math.sin(14 * .52), phase: 14};
    model.update(.1, {elapsed: 99, paused: true, choreography: base});
    assert.deepEqual(pose(), resting);
    model.update(.1, {elapsed: 100, paused: true, choreography: {...base, amount: 1, spread: 1, twist: .16}});
    assert.notDeepEqual(pose(), resting);
    assert.equal(model.snapshotMotion().ambient, 14);
    model.update(.1, {elapsed: 101, paused: true, choreography: base});
    assert.deepEqual(pose(), resting);
    const snapshot = model.snapshotMotion(), rebuilt = buildSemanticLayers({records: [record('alpha')], modules, motion: snapshot});
    try { assert.deepEqual(rebuilt.snapshotMotion(), snapshot); }
    finally { rebuilt.dispose(); }
  } finally { model.dispose(); }
});

test('the orbital clock preserves rigid word bands instead of curling individual offset panels', () => {
  const model = buildSemanticLayers({records: [record('alpha'), record('beta')], modules});
  try {
    const rotor = shell(model).children[0];
    const panels = rotor.children;
    assert.ok(panels.length >= 2);
    const samples = panels.slice(0, 3).map(mesh => ({mesh, point: new THREE.Vector3().fromBufferAttribute(mesh.geometry.attributes.position, 0)}));
    const points = () => { model.group.updateWorldMatrix(true, true); return samples.map(({mesh, point}) => mesh.localToWorld(point.clone())); };
    model.update(0, {elapsed: 0, choreography: {breathing: 0}});
    const first = points(), restPanelQuaternions = panels.map(panel => panel.quaternion.toArray());
    const restRotorAngle = rotor.rotation.z;
    model.update(.1, {elapsed: 7200, choreography: {breathing: 0}});
    const later = points();
    assert.notEqual(rotor.rotation.z, restRotorAngle);
    panels.forEach((panel, index) => assert.deepEqual(panel.quaternion.toArray(), restPanelQuaternions[index]));
    for (let i = 1; i < samples.length; i++) {
      assert.ok(Math.abs(first[0].distanceTo(first[i]) - later[0].distanceTo(later[i])) < 1e-9, 'A whole word layer should preserve distances as it orbits');
    }
  } finally { model.dispose(); }
});

test('the microtype shader cuts assembled orb-local positions through one fixed 3D plane', () => {
  const model = buildSemanticLayers({records: [record('alpha'), record('beta')], modules});
  try {
    const parent = new THREE.Group();
    parent.position.set(3, 4, -2); parent.rotation.set(.43, -.37, .61); parent.scale.set(1.25, .8, 1.4);
    parent.add(model.group);
    model.group.position.set(-.3, .7, .4); model.group.rotation.set(-.31, .22, -.19);
    const surface = shell(model), material = batches(model)[0].material;
    surface.position.set(.13, -.04, .07); surface.rotation.set(.17, -.28, .12); surface.scale.set(.95, 1.1, .87);
    const plane = material.uniforms.lowerCutPlane.value;
    assert.deepEqual(plane.toArray(), [-.13, 1, -.065, 1.42]);
    assert.match(material.vertexShader, /world=modelMatrix\*vec4\(position,1\.\)/);
    assert.match(material.vertexShader, /shellPoint=\(shellWorldInverse\*world\)\.xyz/);
    assert.match(material.fragmentShader, /if\(dot\(lowerCutPlane,vec4\(shellPoint,1\.\)\)<0\.\)discard/);
    assert.ok(material.fragmentShader.indexOf('lowerCutPlane,vec4(shellPoint') < material.fragmentShader.indexOf('texture2D(atlas'), 'The physical aperture clips before glyph sampling');
    for (const elapsed of [0, 197.5, 7200]) {
      model.update(0, {elapsed, choreography: {breathing: 0}});
      parent.updateWorldMatrix(true, true);
      const inverse = material.uniforms.shellWorldInverse.value;
      const expected = surface.matrixWorld.clone().invert();
      inverse.elements.forEach((value, index) => assert.ok(Math.abs(value - expected.elements[index]) < 1e-12));
      for (const mesh of batches(model)) {
        const positions = mesh.geometry.attributes.position;
        for (const index of [0, Math.floor(positions.count / 2), positions.count - 1]) {
          const world = new THREE.Vector3().fromBufferAttribute(positions, index).applyMatrix4(mesh.matrixWorld);
          const rendered = world.clone().applyMatrix4(inverse);
          const local = surface.worldToLocal(world.clone());
          assert.ok(rendered.distanceTo(local) < 1e-12, 'The shader sees the assembled position after rotor, panel and scene transforms');
          assert.ok(Math.abs(plane.dot(new THREE.Vector4(rendered.x, rendered.y, rendered.z, 1)) - (local.y + 1.42 - .13 * local.x - .065 * local.z)) < 1e-12);
        }
      }
    }
    assert.ok(batches(model).length <= 48);
    assert.equal(surface.userData.repeatedPathsAreNotRecordCounts, true);
    assert.equal(surface.userData.textPathsIncludeCurrentlyClippedSurfaces, true);
  } finally { model.dispose(); }
});

test('rotating words cannot receive hits below the orb aperture even under transformed parents', () => {
  const model = buildSemanticLayers({records: Array.from({length: 6}, (_, index) => record(String(index))), modules});
  try {
    const parent = new THREE.Group(), grandparent = new THREE.Group();
    grandparent.position.set(3, 4, -2); grandparent.rotation.set(.43, -.37, .61); grandparent.scale.set(1.25, .8, 1.4);
    parent.position.set(-.3, .7, .4); parent.rotation.set(-.51, .24, -.19); parent.scale.set(.9, 1.2, .7);
    grandparent.add(parent); parent.add(model.group);
    const surface = shell(model);
    surface.position.set(.13, -.04, .07); surface.rotation.set(.17, -.28, .12); surface.scale.set(.95, 1.1, .87);
    const cut = point => { const local = surface.worldToLocal(point.clone()); return local.y + 1.42 - .13 * local.x - .065 * local.z; };
    let finalHidden;
    for (const elapsed of [0, 31.25, 197.5, 7200]) {
      model.update(0, {elapsed, choreography: {breathing: 0}});
      grandparent.updateWorldMatrix(true, true);
      const candidates = new Map();
      for (const mesh of batches(model).filter(mesh => mesh.parent.userData.layer >= 2)) {
        const {index, attributes: {position}} = mesh.geometry;
        for (let triangle = 0; triangle < index.count; triangle += 3) {
          const [a, b, c] = [0, 1, 2].map(offset => new THREE.Vector3().fromBufferAttribute(position, index.getX(triangle + offset)).applyMatrix4(mesh.matrixWorld));
          const centre = a.clone().add(b).add(c).divideScalar(3);
          const distance = cut(centre), kind = distance < -.08 ? 'hidden' : distance > .08 ? 'visible' : null;
          if (!kind || candidates.has(kind)) continue;
          const normal = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
          const raycaster = new THREE.Raycaster(centre.clone().addScaledVector(normal, .03), normal.clone().negate(), 0, .06);
          const raw = []; THREE.Mesh.prototype.raycast.call(mesh, raycaster, raw);
          if (!raw.some(hit => hit.faceIndex === triangle / 3)) continue;
          candidates.set(kind, {mesh, raycaster, faceIndex: triangle / 3, centre});
          if (candidates.size === 2) break;
        }
        if (candidates.size === 2) break;
      }
      assert.equal(candidates.size, 2, `Phase ${elapsed} must exercise actual geometry on both sides of the fixed plane`);
      finalHidden = candidates.get('hidden');
      for (const [kind, {mesh, raycaster, faceIndex, centre}] of candidates) {
        // The positive world Y confirms a world/screen-bottom mask would be
        // wrong here: this is the orb's own oblique physical cross-section.
        assert.ok(centre.y > 0);
        const accepted = raycaster.intersectObject(mesh, false);
        assert.ok(accepted.every(hit => cut(hit.point) >= -1e-8));
        if (kind === 'hidden') assert.ok(!accepted.some(hit => hit.faceIndex === faceIndex), 'Discarded words must never open a record or show hover');
        else {
          const retained = accepted.find(hit => hit.faceIndex === faceIndex);
          assert.ok(retained, 'A word above the aperture must remain selectable');
          assert.equal(retained.object.userData.meaning.kind, 'record');
        }
      }
    }
    // Parent movement can happen after the last semantic update. Picking must
    // recalculate its inverse rather than reuse a stale render uniform.
    parent.position.add(new THREE.Vector3(.2, -.8, .3)); parent.rotation.y += .6;
    grandparent.updateWorldMatrix(true, true);
    const {mesh, faceIndex} = finalHidden;
    const positions = mesh.geometry.attributes.position, index = mesh.geometry.index;
    const [a, b, c] = [0, 1, 2].map(offset => new THREE.Vector3().fromBufferAttribute(positions, index.getX(faceIndex * 3 + offset)).applyMatrix4(mesh.matrixWorld));
    const centre = a.clone().add(b).add(c).divideScalar(3);
    assert.ok(cut(centre) < -.08);
    const normal = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
    const ray = new THREE.Raycaster(centre.clone().addScaledVector(normal, .03), normal.clone().negate(), 0, .06);
    const raw = []; THREE.Mesh.prototype.raycast.call(mesh, ray, raw);
    assert.ok(raw.some(hit => hit.faceIndex === faceIndex), 'Changed parent transforms must exercise a real clipped triangle');
    assert.ok(!ray.intersectObject(mesh, false).some(hit => hit.faceIndex === faceIndex));
  } finally { model.dispose(); }
});
