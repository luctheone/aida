import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {buildFilamentEnvelope} from './filament.js';

function dispose(envelope) {
  const geometries = new Set(), materials = new Set();
  envelope.traverse(object => {
    if (object.geometry) geometries.add(object.geometry);
    if (object.material) materials.add(object.material);
  });
  geometries.forEach(geometry => geometry.dispose());
  materials.forEach(material => material.dispose());
}

function vertices(object) {
  const attributes = object.isLineSegments2
    ? ['instanceStart', 'instanceEnd'] : ['position'];
  return attributes.flatMap(name => {
    const attribute = object.geometry?.getAttribute(name);
    return attribute ? Array.from({length: attribute.count}, (_, index) => new THREE.Vector3().fromBufferAttribute(attribute, index)) : [];
  });
}

test('the principal annulus is physically eccentric and carries attached, uneven contact knots', () => {
  const envelope = buildFilamentEnvelope();
  try {
    const annulus = envelope.getObjectByName('dominant-eccentric-interior-sweep');
    const radius = envelope.userData.geometrySummary.eccentricAnnulus.radius;
    assert.ok(Math.hypot(annulus.position.x, annulus.position.y) > radius * .15);
    assert.ok(Math.abs(annulus.rotation.y) > .5, 'The annulus must occupy an oblique plane, not a front-facing clock face');
    const rail = annulus.getObjectByName('dominant-golden-sweep-rail');
    const fine = annulus.getObjectByName('interior-sweep-companion-filaments');
    assert.ok(rail.material.linewidth > fine.material.linewidth * 3);
    assert.ok(rail.material.opacity > fine.material.opacity * 2);
    const knots = annulus.children.filter(child => child.name.startsWith('annulus-attached-contact-knot-'));
    assert.equal(knots.length, 3);
    const railRoots = knots.map(knot => {
      const paths = vertices(knot.children[0]);
      return paths.filter(point => Math.abs(Math.hypot(point.x, point.y) - radius) < 1e-6 && Math.abs(point.z - .032) < 1e-6);
    });
    assert.ok(railRoots.every(roots => roots.length > 4), 'Each knot must actually begin at its annulus rather than floating near it');
    const densities = knots.map(knot => vertices(knot.children[0]).length);
    assert.ok(new Set(densities).size === 3, 'Knots should have visibly unequal occupied spans and detail, not repeat a motif around the clock');
  } finally { dispose(envelope); }
});

test('annulus lights terminate traced contacts and neutral mounting lips remain sparse', () => {
  const envelope = buildFilamentEnvelope();
  try {
    const annulus = envelope.getObjectByName('dominant-eccentric-interior-sweep');
    const lights = annulus.getObjectByName('annulus-attached-junction-lights');
    const tips = [];
    annulus.traverse(object => {
      if (object !== lights && (object.isLineSegments || object.isLineSegments2)) tips.push(...vertices(object));
    });
    for (const contact of vertices(lights)) {
      assert.ok(tips.some(tip => tip.distanceToSquared(contact) < 1e-10), 'Every bright contact needs an attached traced terminal');
    }
    const supports = annulus.getObjectByName('annulus-smoked-mounting-lips');
    assert.ok(supports.isMesh);
    assert.equal(supports.material.blending, THREE.NormalBlending);
    assert.equal(supports.material.depthWrite, true);
    const occupied = envelope.userData.geometrySummary.eccentricAnnulus.knots.reduce((sum, knot) => sum + knot.span, 0);
    assert.ok(occupied < Math.PI, 'More than half the annulus must remain free of dense contact knots');
    assert.equal(lights.material.uniforms.orbCenterWorld.value.lengthSq(), 0);
    assert.match(lights.material.vertexShader, /viewMatrix\*vec4\(orbCenterWorld,1\.\)/);
  } finally { dispose(envelope); }
});

test('refined structure retains a real lower aperture and stable finite inspection poses', () => {
  const envelope = buildFilamentEnvelope();
  try {
    const summary = envelope.userData.geometrySummary;
    assert.ok(summary.clippedSegments > 0 && summary.omittedSegments > 0);
    assert.equal(summary.exposedCarrier.closed, false);
    assert.ok(summary.exposedCarrier.span < Math.PI * 1.5);
    const annulus = envelope.getObjectByName('dominant-eccentric-interior-sweep');
    envelope.userData.update(12.5, false, {choreography: {amount: .8, spread: .7, focusAngle: 1.7, twist: .5}});
    const pose = annulus.matrix.clone();
    annulus.updateMatrix();
    const frozen = [...annulus.matrix.elements];
    for (let repeat = 0; repeat < 20; repeat++) {
      envelope.userData.update(12.5, false, {choreography: {amount: .8, spread: .7, focusAngle: 1.7, twist: .5}});
      annulus.updateMatrix();
      assert.deepEqual([...annulus.matrix.elements], frozen);
    }
    envelope.userData.update(NaN, false, {strength: Infinity, choreography: {amount: Infinity, spread: NaN, focusAngle: Infinity, twist: Infinity}});
    envelope.updateMatrixWorld(true);
    envelope.traverse(object => {
      assert.ok(object.matrixWorld.elements.every(Number.isFinite));
      assert.ok(vertices(object).every(point => Number.isFinite(point.x + point.y + point.z)));
      assert.equal(object.userData.active, undefined);
      assert.equal(object.userData.operation, undefined);
    });
    assert.notDeepEqual(frozen, [...pose.elements]);
    envelope.userData.update(0, false, {});
    const expected = new THREE.Vector3(...summary.eccentricAnnulus.center);
    assert.ok(annulus.position.distanceTo(expected) < 1e-12, 'Release restores the authored eccentric center exactly');
  } finally { dispose(envelope); }
});
