import * as THREE from 'three';
import { hologramLines } from './hologram.js';

const copper = new THREE.Color('#a56a27');
const gold = new THREE.Color('#dba047');
const pale = new THREE.Color('#f0ca80');

function segment(points, colors, a, b, color) {
  points.push(a, b); colors.push(color, color);
}

function path(points, colors, vertices, color) {
  for (let index = 1; index < vertices.length; index++) segment(points, colors, vertices[index - 1], vertices[index], color);
}

function triangle(positions, a, b, c) {
  positions.push(...a.toArray(), ...b.toArray(), ...c.toArray());
}

// An interrupted angular return path. Its central aperture and open side stay
// empty; these are folded bus brackets, rather than solid circuit-board tiles.
function bracket(width, height) {
  return [
    [-width * .34, height * .72], [-width * .76, height * .72],
    [-width, height * .38], [-width, -height * .64],
    [-width * .70, -height], [width * .58, -height],
    [width, -height * .55], [width, height * .56],
    [width * .72, height], [width * .24, height],
  ];
}

/**
 * Four fixed, asymmetric interlayer assemblies. They expose their depth through
 * separated open planes and folded connectors, leaving the central sightline
 * clear. This is visual architecture only, with no implied memory or activity.
 */
export function buildInterlayer() {
  const group = new THREE.Group();
  group.name = 'interlayer-circuit-stacks';
  const fine = [], fineColors = [], rails = [], railColors = [];
  const contacts = [], contactColors = [], baffles = [];
  const definitions = [
    { normal: [.76, .38, -.53], roll: .31, width: .37, height: .25, levels: [1.08, 1.40, 1.73] },
    { normal: [-.66, .66, -.36], roll: -.43, width: .32, height: .29, levels: [1.01, 1.31, 1.64] },
    { normal: [-.56, -.56, .61], roll: .55, width: .38, height: .23, levels: [1.12, 1.44, 1.76] },
    { normal: [.73, -.59, .34], roll: -.24, width: .29, height: .31, levels: [1.06, 1.36, 1.69] },
  ];

  definitions.forEach((definition, stackIndex) => {
    const normal = new THREE.Vector3(...definition.normal).normalize();
    const u = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), normal).normalize();
    const v = new THREE.Vector3().crossVectors(normal, u).normalize();
    u.applyAxisAngle(normal, definition.roll); v.applyAxisAngle(normal, definition.roll);
    const world = (x, y, radial) => normal.clone().multiplyScalar(radial).addScaledVector(u, x).addScaledVector(v, y);
    const planes = [];

    definition.levels.forEach((radial, level) => {
      const width = definition.width * [ .88, 1, .93 ][level];
      const height = definition.height * [1, .84, 1.06][level];
      const offsetX = (level - 1) * .043;
      const offsetY = level === 1 ? .042 : -.018;
      const flip = (stackIndex + level) % 3 === 0 ? -1 : 1;
      const map = ([x, y], depth = radial) => world(x * flip + offsetX, y + offsetY, depth);
      const outline = bracket(width, height);
      planes.push({ radial, outline, map, width, height, flip, offsetX, offsetY });

      // Each plane is a distinct interrupted ribbon, not a repeated square grid.
      for (let lane = 0; lane < 10; lane++) {
        const inset = 1 - lane * .032;
        const vertices = outline.map(([x, y]) => map([x * inset, y * inset], radial + (lane % 2) * .005));
        const begin = lane % 3 === 0 ? 1 : 0;
        const end = vertices.length - (lane % 4 === 1 ? 1 : 0);
        path(fine, fineColors, vertices.slice(begin, end), lane === 2 || lane === 7 ? gold : copper);
      }
      const rail = outline.map(point => map(point, radial + .008));
      // Only two short chassis sections carry the stronger line weight.
      path(rails, railColors, rail.slice(1, 5), copper);
      path(rails, railColors, rail.slice(6, 9), gold);

      // Narrow graphite lips occlude the plane behind them while preserving the
      // large opening. They are partial strips, never opaque rectangular caps.
      for (let edge = 1; edge < outline.length - 2; edge++) {
        if ((edge + stackIndex + level) % 3 === 0) continue;
        const a = outline[edge], b = outline[edge + 1];
        const innerA = a.map(value => value * .87), innerB = b.map(value => value * .87);
        triangle(baffles, map(a, radial - .006), map(b, radial - .006), map(innerB, radial - .006));
        triangle(baffles, map(a, radial - .006), map(innerB, radial - .006), map(innerA, radial - .006));
      }

      // Aligned contact combs turn through an elbow into their own return bus.
      for (let bank = 0; bank < 2; bank++) {
        const side = bank ? 1 : -1;
        const y = side * height * .72;
        for (let contact = 0; contact < 7; contact++) {
          const x = width * (-.48 + contact * .12);
          const a = map([x, y], radial + .012);
          const b = map([x, y - side * .033], radial + .012);
          const c = map([x + .012, y - side * .045], radial + .012);
          path(fine, fineColors, [a, b, c], contact === 3 ? gold : copper);
        }
        // Contact blocks vary by assembly/plane, following one authored bus.
        const x0 = width * (bank ? .18 : -.54), y0 = y - side * .057;
        const packagePath = [[x0, y0], [x0 + .078, y0], [x0 + .09, y0 + side * .015], [x0 + .09, y0 + side * .041], [x0 + .012, y0 + side * .041]];
        path(fine, fineColors, packagePath.map(point => map(point, radial + .015)), gold);
        for (let pin = 0; pin < 4; pin++) {
          const x = x0 + .017 + pin * .016;
          segment(contacts, contactColors, map([x, y0], radial + .018), map([x, y0 - side * .015], radial + .018), pin === 1 && level === 1 ? pale : gold);
        }
      }
    });

    // Short, folded links attach consecutive planes at their own rail anchors.
    // Parallel leads expose thickness without a radial web across the heart.
    for (let level = 0; level < planes.length - 1; level++) {
      const first = planes[level], next = planes[level + 1];
      for (const anchor of [2, 4, 6, 8]) for (let lane = 0; lane < 3; lane++) {
        const a = first.map(first.outline[anchor], first.radial);
        const b = next.map(next.outline[anchor], next.radial);
        const lift = .014 * (lane - 1);
        a.addScaledVector(v, lift); b.addScaledVector(v, lift);
        const middleRadial = (first.radial + next.radial) * .5;
        const firstElbow = a.clone().addScaledVector(normal, middleRadial - first.radial);
        const secondElbow = b.clone().addScaledVector(normal, middleRadial - next.radial);
        path(fine, fineColors, [a, firstElbow, secondElbow, b], lane === 1 ? gold : copper);
      }
    }

    // Two mounting leads terminate at the outer carrier region. Their bends
    // follow the assembly's basis rather than converging on the globe's center.
    const outer = planes.at(-1);
    for (const anchor of [3, 7]) {
      const a = outer.map(outer.outline[anchor], outer.radial);
      const b = a.clone().addScaledVector(normal, 1.96 - outer.radial);
      const c = b.clone().addScaledVector(u, anchor === 3 ? .055 : -.055);
      path(rails, railColors, [a, b, c], copper);
      path(fine, fineColors, [a.clone().addScaledVector(v, .017), b.clone().addScaledVector(v, .017), c.clone().addScaledVector(v, .017)], gold);
      segment(contacts, contactColors, c, c.clone().addScaledVector(v, .037), gold);
    }
  });

  const baffleGeometry = new THREE.BufferGeometry();
  baffleGeometry.setAttribute('position', new THREE.Float32BufferAttribute(baffles, 3));
  const baffleMesh = new THREE.Mesh(baffleGeometry, new THREE.MeshBasicMaterial({ color: '#241d13', side: THREE.DoubleSide }));
  baffleMesh.name = 'interlayer-open-baffles';
  const traceLayer = hologramLines(fine, fineColors, .45);
  traceLayer.name = 'interlayer-folded-fine-circuits';
  const railLayer = hologramLines(rails, railColors, .40, .48);
  railLayer.name = 'interlayer-mounting-brackets';
  const contactLayer = hologramLines(contacts, contactColors, .53);
  contactLayer.name = 'interlayer-contact-combs';
  group.add(baffleMesh, traceLayer, railLayer, contactLayer);
  group.userData.visualOnly = true;
  group.userData.designRadius = 2.05;
  return group;
}
