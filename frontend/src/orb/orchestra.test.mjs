import test from 'node:test';
import assert from 'node:assert/strict';
import {createOrbChoreography} from './choreography.js';
import {buildInstrument, aidaState} from './instrument.js';

const moduleIds = ['context', 'sources', 'revisions', 'index', 'activity', 'open_loops'];
const nodes = [{id: 'fictional-memory', title: 'Fictional memory', revision: 3}];
const sources = [{id: 'fictional-source'}];
const idle = aidaState({semantic: {state: 'ready', indexed: 2, total: 2, pending: 0}});

function system(saved = null) {
  const conductor = createOrbChoreography(saved?.conductor);
  const instrument = buildInstrument(nodes, sources, saved?.instrument);
  return {
    instrument, conductor,
    step(delta = .1, input = {}) {
      const options = {paused: true, ...input};
      const choreography = conductor.update(delta, options);
      instrument.update(delta, idle, options.paused, {choreography});
      instrument.shell.updateWorldMatrix(true, true);
      return choreography;
    },
    settle(input = {}, frames = 130) { for (let i = 0; i < frames; i++) this.step(.1, input); },
    snapshot() { return {conductor: conductor.snapshotMotion(), instrument: instrument.snapshotMotion()}; },
    dispose() {
      const geometries = new Set(), materials = new Set();
      instrument.shell.traverse(object => {
        if (object.isInstancedMesh) object.dispose();
        if (object.geometry) geometries.add(object.geometry);
        if (object.material) materials.add(object.material);
      });
      geometries.forEach(geometry => geometry.dispose()); materials.forEach(material => material.dispose());
    },
  };
}

function pose(object) {
  object.updateWorldMatrix(true, true);
  return [...object.matrixWorld.elements];
}

function allPoses(model) {
  model.shell.updateWorldMatrix(true, true);
  const poses = new Map(); model.shell.traverse(object => poses.set(object.uuid, pose(object)));
  return poses;
}

function distance(a, b) { return Math.hypot(...a.map((value, i) => value - b[i])); }
function closePose(actual, expected, tolerance = 1e-10) {
  assert.ok(distance(actual, expected) < tolerance, `Pose displacement ${distance(actual, expected)} exceeds ${tolerance}`);
}

test('all six inspection destinations produce distinct coordinated instrument poses', () => {
  const destinations = [];
  for (const id of moduleIds) {
    const model = system();
    try {
      model.step(0);
      const before = pose(model.instrument.sourceLayer);
      model.settle({openModule: id});
      const after = [
        ...pose(model.instrument.sourceLayer), ...pose(model.instrument.revisionLayer),
        ...pose(model.instrument.gimbals.children[1]), ...pose(model.instrument.evidenceCore.children[0]),
      ];
      assert.ok(distance(pose(model.instrument.sourceLayer), before) > .03, `${id} must move the shared mechanism`);
      destinations.push({id, after});
    } finally { model.dispose(); }
  }
  destinations.forEach((first, index) => destinations.slice(index + 1).forEach(second => {
    assert.ok(distance(first.after, second.after) > .01, `${first.id} and ${second.id} should not have identical staging`);
  }));
});

test('record inspection coordinates nucleus, individual scaffold sections and every named data track', () => {
  const model = system();
  try {
    model.step(0);
    const instrument = model.instrument;
    const participants = [
      instrument.evidenceCore.getObjectByName('heart-inner-chamber'),
      instrument.evidenceCore.getObjectByName('nucleus-folded-rail-iris'),
      instrument.bus.getObjectByName('dominant-eccentric-interior-sweep'),
      ...instrument.bus.userData.geometrySummary.articulatedSections.map(name => instrument.bus.getObjectByName(name)),
      instrument.sourceLayer, instrument.revisionLayer, ...instrument.gimbals.children, instrument.auditLayer,
    ];
    assert.ok(participants.every(Boolean));
    const rest = participants.map(pose);
    model.settle({selectedRecord: 'fictional-memory'});
    participants.forEach((participant, i) => assert.ok(distance(pose(participant), rest[i]) > .01, `${participant.name || 'data track'} must participate in the inspection`));
    assert.equal(instrument.gimbals.children.length, 3);
    assert.equal(instrument.revisionCount, 2);
  } finally { model.dispose(); }
});

test('repeated frozen inspection inputs do not creep and the ambient phase remains paused', () => {
  const model = system();
  try {
    model.settle({openModule: 'sources'});
    const frozen = allPoses(model.instrument), saved = model.snapshot();
    for (let i = 0; i < 40; i++) model.step(.1, {openModule: 'sources', elapsed: 500 + i});
    assert.deepEqual(allPoses(model.instrument), frozen);
    assert.equal(model.conductor.snapshotMotion().phase, saved.conductor.phase);
    assert.equal(model.instrument.snapshotMotion().elapsed, saved.instrument.elapsed);
  } finally { model.dispose(); }
});

test('explicit return removes inspection displacement and restores the same resting mechanism', () => {
  const model = system();
  try {
    model.step(0);
    const resting = allPoses(model.instrument);
    model.settle({openModule: 'open_loops'});
    const returning = model.step(.59);
    assert.ok(returning.returnPulse > .9);
    model.settle({}, 160);
    assert.equal(model.step(0).returnPulse, 0);
    // Exponential easing approaches its rest target; there must be no saved or
    // accumulated displacement after the return, down to numerical precision.
    allPoses(model.instrument).forEach((actual, id) => closePose(actual, resting.get(id)));
    const stable = allPoses(model.instrument);
    model.step(0);
    assert.deepEqual(allPoses(model.instrument), stable);
  } finally { model.dispose(); }
});

test('a scene rebuild preserves in-flight inspection without doubling carrier offsets', () => {
  const first = system(); let rebuilt;
  try {
    first.step(.27, {openModule: 'revisions', paused: false, elapsed: 6.4});
    const saved = first.snapshot();
    rebuilt = system(saved);
    rebuilt.step(0, {openModule: 'revisions'});
    assert.deepEqual(rebuilt.snapshot(), saved);
    const roles = instrument => [instrument.sourceLayer, instrument.revisionLayer, ...instrument.gimbals.children, instrument.auditLayer, instrument.evidenceCore.children[0], instrument.bus.getObjectByName('dominant-eccentric-interior-sweep')];
    roles(first.instrument).forEach((object, index) => closePose(pose(roles(rebuilt.instrument)[index]), pose(object)));
  } finally { first.dispose(); rebuilt?.dispose(); }
});

test('inspection and mechanical movement cannot create a model-work report or transfer activity', () => {
  const model = system(); const originalOperation = JSON.stringify(idle);
  try {
    for (const id of moduleIds) {
      const choreography = model.step(.5, {openModule: id});
      assert.ok(choreography.amount > 0);
      assert.equal(Object.hasOwn(choreography, 'active'), false);
      assert.equal(Object.hasOwn(choreography, 'operation'), false);
      assert.equal(model.instrument.transfers.children.at(-1).visible, false);
      assert.equal(idle.active, false);
      assert.equal(idle.agentReported, false);
    }
    assert.equal(JSON.stringify(idle), originalOperation);
    assert.equal(aidaState({}).active, false);
  } finally { model.dispose(); }
});
