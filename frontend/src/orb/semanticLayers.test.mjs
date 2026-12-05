import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {buildSemanticLayers} from './semanticLayers.js';

const records = [{
  id: 'record-one', title: 'Fictional working record', text: 'A supplied context excerpt.',
  section: 'Test context', type: 'note', status: 'proposed', sourceCount: 8, revision: 9,
}];
const modules = [
  {id: 'context', label: 'CONTEXT', value: '1', summary: 'One supplied record', lines: ['Fictional working record'], active: false},
  {id: 'index', label: 'RECALL', value: '3/5', summary: 'Three indexed records', lines: ['3 indexed', '2 pending'], progress: .6, active: true},
  {id: 'activity', label: 'PROCESS', value: 'IDLE', summary: 'No active agent report', lines: ['No active agent report'], active: false},
];

function hit(model, kind, id) {
  return model.hits.find(object => object.userData.meaning?.kind === kind && object.userData.meaning?.id === id);
}

function settle(model, state, frames = 160) {
  for (let i = 0; i < frames; i++) model.update(.1, {...state, paused: true});
  model.group.updateWorldMatrix(true, true);
}

function transforms(model) {
  model.group.updateWorldMatrix(true, true);
  const result = [];
  model.group.traverse(object => result.push(object.name, ...object.matrixWorld.elements));
  return result;
}

function near(a, b, tolerance = 1e-9) {
  assert.ok(a.distanceTo(b) < tolerance, `Distance ${a.distanceTo(b)} must be below ${tolerance}`);
}

test('semantic mechanisms keep finite geometry and source/revision aggregates represent supplied counts', () => {
  const before = JSON.stringify({records, modules}), model = buildSemanticLayers({records, modules});
  try {
    model.group.traverse(object => {
      for (const key of ['position', 'instanceStart', 'instanceEnd']) {
        const array = object.geometry?.attributes[key]?.array;
        if (array) assert.ok([...array].every(Number.isFinite));
      }
    });
    const carrier = hit(model, 'record', 'record-one').parent;
    const contacts = carrier.children.find(object => object.userData.sourceCount === 8);
    const revisions = carrier.children.find(object => object.userData.revisionCount === 8);
    assert.equal(contacts.geometry.attributes.position.count, 6);
    assert.equal(contacts.userData.sourceGroups.reduce((total, item) => total + item.count, 0), 8);
    assert.equal(revisions.userData.revisionGroups.length, 5);
    assert.equal(revisions.userData.revisionGroups.reduce((total, count) => total + count, 0), 8);
    assert.equal(JSON.stringify({records, modules}), before);
  } finally { model.dispose(); }
});

test('paused idle geometry is exactly stable while elapsed reports advance', () => {
  const model = buildSemanticLayers({records, modules});
  try {
    const frozen = transforms(model);
    for (let i = 0; i < 30; i++) model.update(.1, {paused: true, elapsed: i * 3});
    assert.deepEqual(transforms(model), frozen);
    assert.equal(model.snapshotMotion().ambient, 0);
    model.update(.1, {paused: false, elapsed: 12});
    assert.notDeepEqual(transforms(model), frozen);
    assert.equal(model.snapshotMotion().ambient, 12);
  } finally { model.dispose(); }
});

test('a selected record unfolds toward camera world orientation and returns to its actual rail', () => {
  const model = buildSemanticLayers({records, modules});
  const parent = new THREE.Group();
  parent.rotation.set(.3, -.4, .2); parent.position.set(.8, .3, -1); parent.add(model.group);
  const cameraQuaternion = new THREE.Quaternion().setFromEuler(new THREE.Euler(-.24, .4, .08));
  try {
    const carrier = hit(model, 'record', 'record-one').parent;
    model.update(0, {paused: true, cameraQuaternion});
    const restingPosition = carrier.position.clone(), restingQuaternion = carrier.quaternion.clone();
    settle(model, {selectedRecord: 'record-one', cameraQuaternion});
    const world = carrier.getWorldQuaternion(new THREE.Quaternion());
    assert.ok(1 - Math.abs(world.dot(cameraQuaternion)) < 1e-10);
    assert.ok(carrier.position.distanceTo(restingPosition) > .5);
    assert.ok(carrier.scale.x > 1.5);
    assert.equal(hit(model, 'record', 'record-one').userData.meaning.open, true);
    settle(model, {selectedRecord: null, cameraQuaternion});
    near(carrier.position, restingPosition);
    assert.ok(1 - Math.abs(carrier.quaternion.dot(restingQuaternion)) < 1e-10);
    assert.ok(Math.abs(carrier.scale.x - 1) < 1e-10);
    assert.equal(hit(model, 'record', 'record-one').userData.meaning.open, false);
    // Reopening follows the same path after a completed return.
    settle(model, {selectedRecord: 'record-one', cameraQuaternion});
    assert.ok(1 - Math.abs(carrier.getWorldQuaternion(new THREE.Quaternion()).dot(cameraQuaternion)) < 1e-10);
  } finally { model.dispose(); }
});

test('a state cartridge opens its drawer and shutters in world camera orientation, then closes', () => {
  const model = buildSemanticLayers({records, modules});
  const parent = new THREE.Group(); parent.rotation.set(-.42, .27, -.11); parent.add(model.group);
  const cameraQuaternion = new THREE.Quaternion().setFromEuler(new THREE.Euler(.13, -.32, .21));
  try {
    const drawer = hit(model, 'module', 'index').parent;
    const restingPosition = drawer.position.clone(), restingQuaternion = drawer.quaternion.clone();
    settle(model, {openModule: 'index', cameraQuaternion});
    assert.ok(drawer.position.z > .3);
    assert.ok(drawer.scale.x > 1.3);
    assert.ok(1 - Math.abs(drawer.getWorldQuaternion(new THREE.Quaternion()).dot(cameraQuaternion)) < 1e-10);
    assert.equal(hit(model, 'module', 'index').userData.meaning.open, true);
    settle(model, {openModule: null, cameraQuaternion});
    near(drawer.position, restingPosition);
    assert.ok(1 - Math.abs(drawer.quaternion.dot(restingQuaternion)) < 1e-10);
    assert.ok(Math.abs(drawer.scale.x - 1) < 1e-10);
  } finally { model.dispose(); }
});

test('progress geometry follows supplied ratios and absent progress remains hidden', () => {
  const model = buildSemanticLayers({modules});
  try {
    const progressFor = id => hit(model, 'module', id).parent.children.find(object => object.isMesh && object.geometry?.parameters?.height === .008);
    const indexProgress = progressFor('index'), absentProgress = progressFor('context');
    assert.equal(indexProgress.visible, true);
    assert.equal(indexProgress.scale.x, .6);
    assert.equal(absentProgress.visible, false);
    assert.equal(absentProgress.scale.x, 0);
  } finally { model.dispose(); }
});

test('mechanical phase and inspection state restore after a layer rebuild', () => {
  const first = buildSemanticLayers({records, modules});
  let rebuilt;
  try {
    first.update(.1, {paused: false, elapsed: 17, selectedRecord: 'record-one', openModule: 'index'});
    const motion = first.snapshotMotion();
    rebuilt = buildSemanticLayers({records, modules, motion});
    assert.deepEqual(rebuilt.snapshotMotion(), motion);
    assert.equal(rebuilt.snapshotMotion().ambient, 17);
  } finally { first.dispose(); rebuilt?.dispose(); }
});

test('disposal releases each unique geometry/material and clears transient hit targets', () => {
  const model = buildSemanticLayers({records, modules});
  const resources = new Set(), events = new Map();
  model.group.traverse(object => {
    if (object.geometry) resources.add(object.geometry);
    if (object.material) resources.add(object.material);
  });
  resources.forEach(resource => resource.addEventListener('dispose', () => events.set(resource, (events.get(resource) || 0) + 1)));
  model.dispose(); model.dispose();
  assert.equal(model.hits.length, 0);
  assert.equal(model.group.children.length, 0);
  assert.equal(events.size, resources.size);
  assert.ok([...events.values()].every(count => count === 1));
  const disposed = model.snapshotMotion();
  model.update(.1, {elapsed: 30, selectedRecord: 'record-one'});
  assert.deepEqual(model.snapshotMotion(), disposed);
});

test('text atlases contain supplied display text only and release their canvas references on disposal', () => {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const painted = [], canvases = [];
  // A synthetic 2D surface exercises texture ownership without a browser,
  // WebGL context, filesystem export or external service.
  Object.defineProperty(globalThis, 'document', {configurable: true, writable: true, value: {
    createElement(name) {
      assert.equal(name, 'canvas');
      const context = {
        clearRect() {}, fillRect() {}, save() {}, restore() {}, beginPath() {}, rect() {}, clip() {},
        measureText(value) { return {width: String(value).length * 14}; },
        fillText(value) { painted.push(String(value)); },
      };
      const canvas = {width: 0, height: 0, getContext: kind => kind === '2d' ? context : null};
      canvases.push(canvas); return canvas;
    },
  }});
  let model;
  try {
    model = buildSemanticLayers({records, modules});
    const textures = new Set();
    model.group.traverse(object => { if (object.material?.map) textures.add(object.material.map); });
    assert.equal(textures.size, 3);
    assert.ok(painted.includes(records[0].title));
    assert.ok(painted.includes(records[0].text));
    assert.ok(painted.includes('No active agent report'));
    assert.ok([...textures].every(texture => texture.userData.privateInMemory && canvases.includes(texture.image)));
    const released = new Map();
    textures.forEach(texture => texture.addEventListener('dispose', () => released.set(texture, (released.get(texture) || 0) + 1)));
    model.dispose(); model.dispose();
    assert.ok([...textures].every(texture => texture.image === null && texture.source.data === null));
    assert.equal(released.size, textures.size);
    assert.ok([...released.values()].every(count => count === 1));
  } finally {
    model?.dispose();
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else delete globalThis.document;
  }
});
