import * as THREE from 'three';
import {hologramLines} from './hologram.js';

const TAU = Math.PI * 2;
const AMBER = new THREE.Color('#d56b08');
const GOLD = new THREE.Color('#ffaf33');
const CARRIER_AMBER = new THREE.Color('#ef9418');
const HOT = new THREE.Color('#ffe1a0').multiplyScalar(2.7);
const LOW = new THREE.Color('#8e3d06');
const finite = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const unit = value => Math.max(0, Math.min(1, finite(value)));
const sphere = (radius, theta, phi) => new THREE.Vector3(
  radius * Math.sin(theta) * Math.cos(phi),
  radius * Math.cos(theta),
  radius * Math.sin(theta) * Math.sin(phi),
);
const wave = (index, salt = 0) => {
  const n = Math.sin(index * 127.1 + salt * 311.7) * 43758.5453123;
  return n - Math.floor(n);
};

function batch(boundary = null) { return {points: [], colours: [], boundary, clipped: 0, omitted: 0}; }
function segment(lines, a, b, tint = AMBER) {
  // Cut the actual line ends, rather than hiding the lower half with a dark
  // mask. The exposed cross-section remains open when the orb is rotated.
  if (lines.boundary) {
    const da = lines.boundary(a), db = lines.boundary(b);
    if (da < 0 && db < 0) { lines.omitted++; return; }
    if (da < 0 || db < 0) {
      const intersection = a.clone().lerp(b, da / (da - db));
      if (da < 0) a = intersection; else b = intersection;
      lines.clipped++;
    }
  }
  lines.points.push(a, b);
  lines.colours.push(tint, tint);
}
function route(lines, radius, coordinates, tint = AMBER, pitch = .04) {
  for (let i = 1; i < coordinates.length; i++) {
    const [ta, pa] = coordinates[i - 1], [tb, pb] = coordinates[i];
    const divisions = Math.max(1, Math.ceil(Math.max(Math.abs(tb - ta), Math.abs(pb - pa)) / pitch));
    for (let j = 0; j < divisions; j++) {
      const a = j / divisions, b = (j + 1) / divisions;
      segment(lines, sphere(radius, ta + (tb - ta) * a, pa + (pb - pa) * a), sphere(radius, ta + (tb - ta) * b, pa + (pb - pa) * b), tint);
    }
  }
}
function cartesianPath(lines, vertices, tint = AMBER) {
  for (let i = 1; i < vertices.length; i++) segment(lines, vertices[i - 1], vertices[i], tint);
}
function arc(lines, radius, from, span, tint = AMBER, z = 0) {
  const divisions = Math.max(2, Math.ceil(Math.abs(span) * radius * 32));
  for (let i = 0; i < divisions; i++) {
    const a = from + span * i / divisions, b = from + span * (i + 1) / divisions;
    segment(lines, new THREE.Vector3(Math.cos(a) * radius, Math.sin(a) * radius, z), new THREE.Vector3(Math.cos(b) * radius, Math.sin(b) * radius, z), tint);
  }
}
function radialPoint(radius, angle, z = 0) {
  return new THREE.Vector3(Math.cos(angle) * radius, Math.sin(angle) * radius, z);
}

/** Narrow smoked mounting lips give a few rails an actual front and back.
 * They are attached structural supports, never opaque panels across the orb. */
function mountingLips(parent, ranges, name, opacity = .88) {
  const vertices = [];
  for (const {radius, width, from, span, z = 0} of ranges) {
    const steps = Math.max(2, Math.ceil(Math.abs(span) * radius * 24));
    for (let i = 0; i < steps; i++) {
      const a = from + span * i / steps, b = from + span * (i + 1) / steps;
      const quad = [radialPoint(radius - width * .5, a, z), radialPoint(radius + width * .5, a, z), radialPoint(radius + width * .5, b, z), radialPoint(radius - width * .5, b, z)];
      for (const index of [0, 1, 2, 0, 2, 3]) vertices.push(...quad[index].toArray());
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  const material = new THREE.MeshBasicMaterial({color: '#15191d', side: THREE.DoubleSide, transparent: true, opacity, depthWrite: true});
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.userData.visualOnly = true;
  mesh.userData.meaning = 'Narrow neutral structural supports attached behind luminous rails; not data or activity.';
  parent.add(mesh);
  return mesh;
}
function addBatch(parent, data, name, opacity, width = 0) {
  const object = hologramLines(data.points, data.colours, opacity, width);
  if(width>0)object.material.uniforms.energy.value=1.45;
  object.name = name;
  object.userData.visualOnly = true;
  parent.add(object);
  return object;
}

/** Small lights are attached junctions of the traced structure, never particles. */
function contactLights(positions, colours, boundary = null) {
  if (boundary) {
    const kept = positions.flatMap((position, i) => boundary(position) >= 0 ? [{position, tint: colours[i]}] : []);
    positions = kept.map(item => item.position); colours = kept.map(item => item.tint);
  }
  const geometry = new THREE.BufferGeometry().setFromPoints(positions);
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colours.flatMap(c => [c.r, c.g, c.b]), 3));
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, vertexColors: true,
    uniforms: {
      presence: {value: 0}, presencePhase: {value: 0},
      cursorWorld: {value: new THREE.Vector3(0, 0, 1000)}, cursorStrength: {value: 0},
      orbCenterWorld: {value: new THREE.Vector3()},
    },
    vertexShader: `varying vec3 tint;varying float front;varying vec3 worldPoint;uniform vec3 orbCenterWorld;
      void main(){vec4 p=modelViewMatrix*vec4(position,1.);vec4 c=viewMatrix*vec4(orbCenterWorld,1.);
      front=smoothstep(-.8,.8,(p.z-c.z)/2.7);tint=color;worldPoint=(modelMatrix*vec4(position,1.)).xyz;
      float gain=max(max(color.r,color.g),color.b);gl_PointSize=clamp((15.+gain*6.)/max(-p.z,.5),1.,7.);gl_Position=projectionMatrix*p;}`,
    fragmentShader: `varying vec3 tint;varying float front;varying vec3 worldPoint;
      uniform vec3 cursorWorld;uniform float cursorStrength;uniform float presence;
      void main(){float d=length(gl_PointCoord-.5)*2.;if(d>1.)discard;
      float local=exp(-dot(worldPoint-cursorWorld,worldPoint-cursorWorld)*4.)*cursorStrength;
      float core=exp(-d*d*19.);float halo=exp(-d*d*4.8)*.35;
      vec3 colour=mix(tint,vec3(1.,.67,.22)*max(1.,tint.r),core*.25);
      gl_FragColor=vec4(colour*(1.5+local*.55+presence*.08)*mix(.18,1.,front),(core+halo)*mix(.12,.9,front));}`,
  });
  const points = new THREE.Points(geometry, material);
  points.name = 'filament-attached-junction-lights';
  points.userData.visualOnly = true;
  return points;
}

/**
 * Open, layered mechanical filaments. All marks belong to a route, bracket or
 * tape; none encodes invented memory, throughput or model activity. A complete
 * envelope is deliberately absent, leaving windows into the inner mechanism.
 */
export function buildFilamentEnvelope() {
  const envelope = new THREE.Group();
  envelope.name = 'open-filament-envelope';
  envelope.userData.visualOnly = true;
  // An oblique cut removes the lower scaffold. A separate, larger incomplete
  // carrier remains exposed beneath it, so the outline never resolves into a
  // closed globe. This is a structural aperture, not a memory/operation count.
  const lowerCut = point => point.y + 1.42 - point.x * .13 - point.z * .065;
  const cutBatches = [];
  const cutBatch = () => { const data = batch(lowerCut); cutBatches.push(data); return data; };
  const articulated = [];
  const longitudinal = new THREE.Group();
  longitudinal.name = 'longitudinal-stepped-filaments';
  longitudinal.rotation.set(.05, -.12, -.025);
  const ribs = cutBatch(), fine = cutBatch(), bright = cutBatch();
  const lights = [], lightColours = [];

  // Long unequal meridians establish the spherical volume. Each has a few
  // closely spaced companion strands, a long clear run and attached step-outs.
  // No cells, repeated circuit glyphs or filled armour surfaces are used.
  for (let rib = 0; rib < 11; rib++) {
    const phi = rib * TAU / 11 + (wave(rib, 1) - .5) * .29 + Math.sin(rib * .71) * .11;
    const radius = 2.31 + wave(rib, 2) * .21;
    const start = .14 + wave(rib, 3) * .30;
    const end = Math.PI - .15 - wave(rib, 4) * .34;
    const shoulder = .73 + wave(rib, 5) * .47;
    const hip = 1.83 + wave(rib, 6) * .43;
    const jog = (wave(rib, 7) - .5) * .13;
    const coordinates = [
      [start, phi], [shoulder - .065, phi], [shoulder, phi + jog],
      [hip - .035, phi + jog], [hip, phi + jog * .35], [end, phi + jog * .35],
    ];
    route(ribs, radius, coordinates, rib % 5 === 0 ? GOLD : AMBER);
    for (let companion = 0; companion < 1; companion++) {
      const offset = (companion - .5) * .014;
      const inset = .025 + companion * .009;
      const adjusted = coordinates.map(([theta, azimuth], i) => [theta + (i === 0 ? inset : i === coordinates.length - 1 ? -inset * 2 : 0), azimuth + offset]);
      // Companion runs do not all terminate at the same cross-section.
      if ((rib + companion) % 4 === 0) adjusted.pop();
      route(fine, radius - .025 - companion * .009, adjusted, companion === 1 ? AMBER : LOW, .066);
    }
    // Attached contacts and stepped returns collect into unequal ribbons.
    // Their density is biased to opposite shoulders of the globe, leaving
    // other portions permeable instead of applying a uniform circuit texture.
    const stations = rib % 5 === 0 ? 8 : rib % 3 === 0 ? 5 : 3;
    for (let station = 0; station < stations; station++) {
      const unit = (station + .18 + wave(station + rib * 31, 56) * .62) / stations;
      const biased = Math.cos(phi) > 0 ? unit ** 1.45 : 1 - (1 - unit) ** 1.45;
      const theta = start + (end - start - .08) * biased + .018;
      let azimuth = phi;
      for (let leg = 1; leg < coordinates.length; leg++) {
        if (theta > coordinates[leg][0]) continue;
        const [t0, p0] = coordinates[leg - 1], [t1, p1] = coordinates[leg];
        const u = Math.max(0, Math.min(1, (theta - t0) / (t1 - t0)));
        azimuth = p0 + (p1 - p0) * u;
        break;
      }
      const direction = (station + rib) % 3 ? 1 : -1;
      const extension = .025 + wave(station + rib * 17, 57) * .060;
      const rise = .012 + wave(station + rib * 19, 58) * .027;
      const tint = station % 13 === 0 ? HOT : station % 4 === 0 ? GOLD : station % 3 ? LOW : AMBER;
      const a = [theta - .010, azimuth];
      const b = [theta + .008, azimuth];
      const c = [theta + .020, azimuth + direction * .014];
      const d = [theta + .020, azimuth + direction * extension];
      const e = [theta + .020 + rise, azimuth + direction * (extension + .012)];
      route(fine, radius + .004, [a, b, c, d, e], tint);
      route(fine, radius - .015, [[theta - .006, azimuth - .009], [theta + .003, azimuth - .009], [theta + .014, azimuth + direction * extension * .62], [theta + .014 + rise, azimuth + direction * extension * .62]], station % 5 ? LOW : AMBER);
      route(bright, radius + .009, [b, c], station % 9 === 0 ? HOT : GOLD);
      lights.push(sphere(radius + .010, c[0], c[1]));
      lightColours.push(station % 19 === 0 ? HOT : station % 4 === 0 ? GOLD : LOW);
    }
    for (const [joint, direction] of [[shoulder, 1], [hip, -1]]) {
      const p = phi + (joint === hip ? jog : 0);
      const length = .06 + wave(rib + joint, 8) * .095;
      route(bright, radius + .007, [[joint - .028, p], [joint, p + direction * .025], [joint, p + direction * length]], rib % 3 === 0 ? HOT : GOLD);
      lights.push(sphere(radius + .009, joint, p + direction * .025));
      lightColours.push(rib % 3 === 0 ? HOT : GOLD);
      if (rib % 3 === 0) {
        // A very small physical clamp at a junction, not an arbitrary fleck.
        route(fine, radius - .045, [[joint - .04, p - .02], [joint + .04, p - .02], [joint + .04, p + .035]], AMBER);
      }
    }
  }
  const dense = cutBatch(), denseHot = cutBatch();
  // These are genuinely distinct short mechanisms, not extra tessellation of
  // long curves. Unequal unbounded patches are woven onto local carrier spines.
  // Four routing families, irregular pitch and depth offsets prevent a tiled
  // glyph texture while keeping every small return physically attached.
  const scaffoldPatches = [
    // Two tight shoulders and one recessed return leave large quiet windows.
    // Rows and radial offsets are intentionally unequal, not a tiled texture.
    [2.25, 1.54, 2.41, 1.78, 2.39, 20, 7],
    [2.31, .37, 1.19, .46, .99, 18, 6],
    [1.87, .91, 1.86, 3.20, 3.71, 11, 4],
  ];
  let microMechanisms = 0;
  scaffoldPatches.forEach(([baseRadius, t0, t1, p0, p1, rows, columns], patch) => {
    for (let column = 0; column < columns; column++) {
      const p = p0 + (p1 - p0) * (column + .3 + wave(column, patch + 90) * .28) / columns;
      const radius = baseRadius + (column % 3) * .019;
      const phase = column * 1.73 + patch * .4;
      const azimuthAt = theta => p + Math.sin(theta * 5.1 + phase) * .009;
      const spine = Array.from({length: 30}, (_, i) => {
        const theta = t0 + (t1 - t0) * i / 29;
        return [theta, azimuthAt(theta)];
      });
      route(dense, radius, spine, column % 4 === 0 ? AMBER : LOW);
      for (let row = 0; row < rows; row++) {
        // Ragged ends and a few narrow voids break every rectangular boundary.
        if (row < column % 4 || row > rows - 1 - (column * 3 + patch) % 5 || (row * 7 + column * 11 + patch) % 19 === 0) continue;
        const theta = t0 + (t1 - t0) * (row + .21 + wave(row + column * 37, patch + 91) * .56) / rows;
        const phi = azimuthAt(theta);
        const direction = (row + column) % 4 === 0 ? -1 : 1;
        const x = .023 + wave(row + column * 17, patch + 92) * .038;
        const y = .017 + wave(row + column * 19, patch + 93) * .029;
        const families = [
          [[0, 0], [y * .43, 0], [y * .68, x * .24], [y * .68, x], [y * 1.31, x]],
          [[0, 0], [0, x * .36], [y, x * .36], [y * 1.28, x * .59], [y * 1.28, x]],
          [[0, 0], [-y * .34, x * .29], [-y * .34, x * .82], [y * .73, x * .82]],
          [[0, 0], [y * .65, 0], [y, x * .25], [y, x], [y * .56, x]],
        ];
        const family = families[(row * 3 + column + patch) % 4];
        const coordinates = family.map(([dt, dp]) => [theta + dt, phi + direction * dp]);
        const tint = (row + column * 3 + patch) % 23 === 0 ? GOLD : (row + column) % 4 === 0 ? AMBER : LOW;
        route(dense, radius + .009, coordinates, tint);
        if ((row + column + patch) % 3 === 0) {
          const inset = coordinates.map(([t, q]) => [t + .005, q + .006]);
          route(dense, radius - .025, inset, LOW);
        }
        const terminal = coordinates[coordinates.length - 1];
        const lead = [terminal[0] + .010, terminal[1] + direction * .009];
        route(denseHot, radius + .013, [terminal, lead], (row + column * 7 + patch) % 37 === 0 ? HOT : (row + column) % 5 === 0 ? GOLD : AMBER);
        if ((row + column + patch) % 2 === 0) {
          lights.push(sphere(radius + .014, terminal[0], terminal[1]));
          lightColours.push((row + column * 7 + patch) % 41 === 0 ? HOT : (row + column) % 6 === 0 ? GOLD : LOW);
        }
        microMechanisms++;
      }
    }
  });
  addBatch(longitudinal, dense, 'clustered-short-step-mechanisms', .34, .48);
  addBatch(longitudinal, denseHot, 'clustered-mechanism-connector-tips', .54, .66);
  envelope.userData.microMechanisms = microMechanisms;
  addBatch(longitudinal, fine, 'meridian-companion-hairlines', .14);
  addBatch(longitudinal, ribs, 'unequal-stepped-meridians', .24);
  addBatch(longitudinal, bright, 'meridian-junction-returns', .65);
  longitudinal.add(contactLights(lights, lightColours, lowerCut));
  envelope.add(longitudinal);

  // Interrupted fine latitudes have unequal spans and radial layers. Long open
  // intervals keep them from reading as a latitude/longitude wireframe sphere.
  const latitudes = new THREE.Group();
  latitudes.name = 'broken-latitudinal-traces';
  latitudes.rotation.set(-.055, .055, .07);
  const lat = cutBatch(), latFine = cutBatch(), latJoints = cutBatch();
  for (let level = 0; level < 8; level++) {
    const theta = .30 + level * .313 + (wave(level, 19) - .5) * .11;
    const radius = 2.17 + wave(level, 20) * .30;
    const from = wave(level, 21) * TAU;
    const spans = [.39 + wave(level, 22) * .97, .29 + wave(level, 23) * .85];
    let p = from;
    for (let run = 0; run < spans.length; run++) {
      const span = spans[run], end = p + span;
      route(lat, radius, [[theta, p], [theta, end]], level % 6 === 0 ? GOLD : AMBER);
      for (let lane = 0; lane < 1; lane++) route(latFine, radius - .018 - lane * .011, [[theta + .008 + lane * .007, p + .02], [theta + .008 + lane * .007, end - .035]], AMBER, .066);
      route(latJoints, radius + .008, [[theta, end - .025], [theta, end], [theta + (run % 2 ? -.045 : .045), end + .024]], GOLD);
      p = end + .30 + wave(level + run, 25) * .68;
    }
  }
  addBatch(latitudes, latFine, 'parallel-inset-latitude-strands', .10);
  addBatch(latitudes, lat, 'broken-long-latitude-runs', .20);
  addBatch(latitudes, latJoints, 'latitude-terminal-elbows', .34);
  envelope.add(latitudes);

  const arcs = new THREE.Group();
  arcs.name = 'unequal-open-outer-hoops';
  const arcConfigurations = [
    [2.53, [.22, .23, -.11], -.35, 2.34],
    [2.48, [1.01, -.27, .31], .68, 2.91],
    [2.55, [.51, .97, -.26], 2.83, 1.77],
    [2.40, [-.89, .34, .61], -.53, 2.08],
    [2.29, [.35, -1.02, .45], 3.52, 1.82],
  ];
  arcConfigurations.forEach(([radius, rotation, from, span], index) => {
    const main = batch(), hair = batch(), clamps = batch();
    const transform = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(...rotation));
    // A fractured circular carrier, rather than a closed ring or clock face.
    const split = from + span * (.53 + wave(index, 33) * .11);
    arc(main, radius, from, split - from - .045, index % 2 ? AMBER : GOLD);
    arc(main, radius, split + .08, from + span - split - .08, AMBER);
    for (let strand = 0; strand < 2; strand++) {
      const r = radius - .012 - strand * .009;
      arc(hair, r, from + .035 * strand, span - .08 - .045 * strand, strand === 2 ? AMBER : LOW, (strand % 2) * .006);
    }
    for (const fraction of [.04, .31, .74, .98]) {
      const a = from + span * fraction;
      const radial = r => new THREE.Vector3(Math.cos(a) * r, Math.sin(a) * r, 0);
      const tangent = new THREE.Vector3(-Math.sin(a), Math.cos(a), 0);
      cartesianPath(clamps, [radial(radius - .067), radial(radius + .012), radial(radius + .012).addScaledVector(tangent, .043)], GOLD);
    }
    const carrier = new THREE.Group();
    carrier.name = `hinged-open-outer-carrier-${index + 1}`;
    const pivotAngle = from + span * .21;
    const pivot = new THREE.Vector3(Math.cos(pivotAngle) * radius, Math.sin(pivotAngle) * radius, 0).applyMatrix4(transform);
    carrier.position.copy(pivot);
    for (const [source, name, opacity, width] of [[hair, 'carrier-laminations', .13, 0], [main, 'carrier-primary-rail', .30, .62], [clamps, 'carrier-attached-clamps', .41, 0]]) {
      const clipped = cutBatch();
      for (let i = 0; i < source.points.length; i += 2) {
        segment(clipped, source.points[i].clone().applyMatrix4(transform), source.points[i + 1].clone().applyMatrix4(transform), source.colours[i]);
      }
      clipped.points.forEach(point => point.sub(pivot));
      addBatch(carrier, clipped, `${name}-${index + 1}`, opacity, width);
    }
    carrier.userData.meaning = 'Open structural rail with exposed attachment clamps; decorative framing, not a data meter.';
    articulated.push({object: carrier, rest: pivot.clone(), phase: index * 1.17, amplitude: .024 + index * .003, slide: .012, axis: new THREE.Vector3(index % 2 ? .4 : -.25, .35, index % 2 ? -.7 : .65).normalize()});
    arcs.add(carrier);
  });

  // A larger C-shaped carrier is deliberately not clipped with the scaffold.
  // It projects below the open cross-section and terminates before closing the
  // lower-right quadrant. Its end sleeves make the unfinished edge legible.
  const exposed = new THREE.Group();
  exposed.name = 'exposed-incomplete-lower-carrier';
  exposed.rotation.set(-.09, .23, -.08);
  const exposedMain = batch(), exposedHair = batch(), exposedEnds = batch();
  const exposedRadius = 2.76, exposedFrom = .92, exposedSpan = 3.65;
  arc(exposedMain, exposedRadius, exposedFrom, exposedSpan, GOLD);
  for (let lane = 0; lane < 3; lane++) arc(exposedHair, exposedRadius - .017 - lane * .012, exposedFrom + lane * .019, exposedSpan - lane * .042, lane === 1 ? AMBER : LOW, lane * .008);
  for (const angle of [exposedFrom, exposedFrom + exposedSpan]) {
    const radial = r => new THREE.Vector3(Math.cos(angle) * r, Math.sin(angle) * r, .012);
    const tangent = new THREE.Vector3(-Math.sin(angle), Math.cos(angle), 0);
    cartesianPath(exposedEnds, [radial(exposedRadius - .08).addScaledVector(tangent, -.045), radial(exposedRadius + .025).addScaledVector(tangent, -.045), radial(exposedRadius + .025).addScaledVector(tangent, .055)], GOLD);
    segment(exposedEnds, radial(exposedRadius - .055), radial(exposedRadius + .008), HOT);
  }
  addBatch(exposed, exposedHair, 'exposed-lower-carrier-laminations', .19);
  addBatch(exposed, exposedMain, 'larger-incomplete-C-rail', .47, .68);
  addBatch(exposed, exposedEnds, 'exposed-carrier-terminal-sleeves', .64, .62);
  exposed.userData.meaning = 'The exposed incomplete C rail carries the visual silhouette; its gap is intentional and does not indicate missing data.';
  articulated.push({object: exposed, rest: new THREE.Vector3(), phase: 1.81, amplitude: .018, slide: .024, axis: new THREE.Vector3(-.16, -.65, .25).normalize(), rotation: exposed.rotation.clone()});
  arcs.add(exposed);
  envelope.add(arcs);

  // One eccentric annulus carries the composition. Its center is genuinely
  // offset from the eye, rather than placing another clock dial around it.
  // The high-energy edge is a single rail; copper laminations appear only in
  // local sections, and physically attached mechanisms collect into three knots.
  const sweep = new THREE.Group();
  sweep.name = 'dominant-eccentric-interior-sweep';
  const sweepRest = {position: new THREE.Vector3(-.30, .12, .22), rotation: new THREE.Euler(.34, .73, -.31)};
  sweep.rotation.copy(sweepRest.rotation);
  sweep.position.copy(sweepRest.position);
  const sweepMain = batch(), sweepFine = batch(), sweepBraces = batch(), sweepMounts = batch();
  const sweepRadius = 1.655;
  arc(sweepMain, sweepRadius, -.29, 4.58, CARRIER_AMBER, .032);
  arc(sweepMain, sweepRadius, 4.58, .74, AMBER, -.008);
  // A second edge is recessed and incomplete. Deliberate bare intervals keep
  // the main line unmistakable even when semantic word bands cross the rail.
  arc(sweepFine, 1.618, -.20, 1.36, LOW, -.024);
  arc(sweepFine, 1.618, 1.47, 2.67, AMBER, -.024);
  arc(sweepFine, 1.692, .36, 1.49, LOW, -.014);
  arc(sweepFine, 1.714, 2.54, 1.42, LOW, -.041);
  arc(sweepFine, 1.575, 2.34, .97, LOW, -.060);
  arc(sweepFine, 1.739, 4.73, .46, AMBER, -.030);

  const sweepLights = [], sweepLightColours = [];
  const knotConfigurations = [
    {from: .28, span: .87, stations: 20, depth: .026, reach: .18, density: 3},
    {from: 2.43, span: 1.03, stations: 27, depth: -.012, reach: .23, density: 4},
    {from: 4.73, span: .34, stations: 8, depth: -.055, reach: .11, density: 2},
  ];
  const annulusKnots = [];
  knotConfigurations.forEach(({from, span, stations, depth, reach, density}, knot) => {
    const knotLines = batch(), knotTips = batch();
    const lightStart = sweepLights.length;
    // Every branch starts at the principal rail. Three scales are legible:
    // continuous annulus, stepped bracket/fan, then fine terminal contacts.
    for (let station = 0; station < stations; station++) {
      const u = (station + .19 + wave(station, knot + 62) * .48) / stations;
      const angle = from + span * u;
      const tangent = new THREE.Vector3(-Math.sin(angle), Math.cos(angle), 0);
      const radial = new THREE.Vector3(Math.cos(angle), Math.sin(angle), 0);
      const fan = Math.sin(Math.PI * u) ** .65;
      const r1 = sweepRadius + .035 + fan * reach * (.52 + wave(station, knot + 63) * .48);
      const root = radialPoint(sweepRadius, angle, .032);
      const a = radialPoint(sweepRadius + .038, angle, depth + .038);
      const b = radialPoint(r1, angle, depth + .038);
      const c = b.clone().addScaledVector(tangent, .026 + wave(station, knot + 64) * .061);
      const d = c.clone().addScaledVector(radial, .022 + wave(station, knot + 65) * .033);
      cartesianPath(knotLines, [root, a, b, c, d], station % 9 === 0 ? GOLD : station % 3 ? LOW : AMBER);
      // Local return laminations sit behind their parent bracket. They do not
      // continue around the full circle or establish another complete ring.
      for (let lane = 0; lane < density; lane++) {
        if ((station + lane * 3 + knot) % 7 === 0) continue;
        const inset = .008 + lane * .009;
        const returnStart = root.clone().addScaledVector(tangent, inset).add(new THREE.Vector3(0, 0, -.018 - lane * .012));
        const returnB = b.clone().addScaledVector(tangent, inset).add(new THREE.Vector3(0, 0, -.018 - lane * .012));
        const returnC = c.clone().addScaledVector(tangent, inset).add(new THREE.Vector3(0, 0, -.018 - lane * .012));
        cartesianPath(knotLines, [returnStart, returnB, returnC], lane === 0 && station % 5 === 0 ? AMBER : LOW);
        if (lane === 0 || station % 4 === 0) {
          const terminal = returnC.clone().addScaledVector(radial, .008 + lane * .003);
          segment(knotTips, returnC, terminal, station % 17 === 0 ? GOLD : AMBER);
        }
      }
      if (station % 3 === 0 || station === stations - 1) {
        const contact = c.clone().addScaledVector(radial, .012);
        cartesianPath(knotTips, [b, c, contact], station % 11 === 0 ? HOT : GOLD);
        sweepLights.push(contact);
        sweepLightColours.push(station % 11 === 0 ? HOT : GOLD);
      }
    }
    const cluster = new THREE.Group();
    cluster.name = `annulus-attached-contact-knot-${knot + 1}`;
    cluster.userData.visualOnly = true;
    cluster.userData.meaning = 'Attached structural bracket and terminal contacts; decorative mechanics, not a count of memories or agent operations.';
    addBatch(cluster, knotLines, `annulus-knot-stepped-returns-${knot + 1}`, .53, .55);
    addBatch(cluster, knotTips, `annulus-knot-contact-tips-${knot + 1}`, .80, .76);
    sweep.add(cluster);
    annulusKnots.push({from, span, stations, depth, contacts: sweepLights.length - lightStart});
  });
  const mountAngles = [.38, 1.17, 2.71, 3.47];
  const mountLips = [];
  for (const [index, angle] of mountAngles.entries()) {
    const tangent = new THREE.Vector3(-Math.sin(angle), Math.cos(angle), 0);
    const radial = new THREE.Vector3(Math.cos(angle), Math.sin(angle), 0);
    const root = radialPoint(sweepRadius, angle, .032);
    const corner = radialPoint(1.755 + (index % 2) * .025, angle, .047);
    const end = corner.clone().addScaledVector(tangent, .055 + index * .009);
    cartesianPath(sweepBraces, [root, corner, end], GOLD);
    // The short high-energy insert sits on the mounting shoulder, not afloat.
    segment(sweepMounts, corner, end, HOT);
    segment(sweepMounts, end, end.clone().addScaledVector(radial, -.022), GOLD);
    sweepLights.push(end);
    sweepLightColours.push(HOT);
    mountLips.push({radius: 1.714, width: .10, from: angle - .026, span: .10 + index * .006, z: .012});
  }
  mountingLips(sweep, mountLips, 'annulus-smoked-mounting-lips');
  addBatch(sweep, sweepFine, 'interior-sweep-companion-filaments', .30, .46);
  const principalRail = addBatch(sweep, sweepMain, 'dominant-golden-sweep-rail', .96, 1.50);
  principalRail.material.uniforms.energy.value = 1.70;
  addBatch(sweep, sweepBraces, 'interior-sweep-attached-brackets', .78, .84);
  const hotMounts = addBatch(sweep, sweepMounts, 'annulus-hot-mounts', .94, 1.16);
  hotMounts.material.uniforms.energy.value = 1.96;
  const annulusContacts = contactLights(sweepLights, sweepLightColours);
  annulusContacts.name = 'annulus-attached-junction-lights';
  sweep.add(annulusContacts);
  sweep.userData.meaning = 'A genuinely eccentric structural annulus with three attached contact knots and four physical mounts; no data or work is implied by its light.';
  envelope.add(sweep);

  // Through-volume rails are intentionally in front of, and behind, the core.
  // They give the transparent globe depth without filling its central window.
  const inner = new THREE.Group();
  inner.name = 'through-volume-longitudinal-rails';
  const innerLines = batch(), innerHair = batch();
  for (let index = 0; index < 3; index++) {
    const x = -.88 + index * .86;
    const z = index % 2 ? -1.56 : 1.57;
    const startY = -1.58 + wave(index, 47) * .23;
    const endY = 1.56 - wave(index, 48) * .18;
    const jogY = -.55 + wave(index, 49) * .80;
    const offset = (index % 2 ? -1 : 1) * .075;
    const route = [new THREE.Vector3(x, startY, z), new THREE.Vector3(x, jogY, z), new THREE.Vector3(x + offset, jogY + .09, z - .02), new THREE.Vector3(x + offset, endY, z - .02)];
    cartesianPath(innerLines, route, index === 2 ? GOLD : AMBER);
    for (let strand = 0; strand < 1; strand++) cartesianPath(innerHair, route.map(point => point.clone().add(new THREE.Vector3((strand + 1) * .012, 0, -.014))), LOW);
    // Unequal transverse ties are anchored to the paired long rails.
    for (let tie = 0; tie < 9; tie++) {
      const y = startY + (endY - startY) * (tie + .3) / 9;
      if ((tie + index) % 3 === 1) continue;
      const px = x + (y > jogY + .09 ? offset : 0);
      segment(innerHair, new THREE.Vector3(px, y, z), new THREE.Vector3(px + .08 + wave(tie, index) * .12, y, z), tie % 4 ? AMBER : GOLD);
    }
  }
  // Nested internal ribbons are smaller and more fragmented than the main
  // sweep. Short angular leads and tiny contact combs create depth around the
  // nucleus without drawing an opaque inner shell or labelling decorative data.
  const patches = [[-.83, -.14, .65, 1.49], [2.12, .27, .71, 1.48], [.29, -.42, .80, 1.66], [3.91, .38, .69, 1.42]];
  patches.forEach(([from, depth, innerRadius, outerRadius], patch) => {
    const span = .60 + wave(patch, 73) * .42;
    for (let lane = 0; lane < 3; lane++) {
      const radius = innerRadius + (outerRadius - innerRadius) * lane / 2;
      const begin = from + wave(lane, patch + 74) * .08;
      const end = begin + span - wave(lane, patch + 75) * .20;
      arc(innerHair, radius, begin, end - begin, lane % 4 ? LOW : AMBER, depth + lane * .008);
      for (let junction = 0; junction < 5; junction++) {
        const angle = begin + (end - begin) * (junction + .4) / 5;
        const radial = r => new THREE.Vector3(Math.cos(angle) * r, Math.sin(angle) * r, depth + lane * .008);
        const tangent = new THREE.Vector3(-Math.sin(angle), Math.cos(angle), 0);
        const a = radial(radius);
        const b = radial(radius + .028 + wave(junction + lane * 9, 76) * .035);
        const c = b.clone().addScaledVector(tangent, .018 + wave(junction, lane + 77) * .041);
        cartesianPath(innerHair, [a, b, c], junction % 6 === 0 ? GOLD : LOW);
        if ((junction + lane + patch) % 8 === 0) segment(innerLines, b, c, HOT);
      }
    }
  });
  addBatch(inner, innerHair, 'internal-rail-parallel-returns', .20);
  addBatch(inner, innerLines, 'depth-crossing-long-rails', .42);
  envelope.add(inner);

  // Open ladder/tape columns are the almost-transparent vertical assemblies in
  // the reference. Their sparse rungs bridge continuous rails, without cells.
  const tapes = new THREE.Group();
  tapes.name = 'vertical-transparent-ladder-tapes';
  const tapeConfigurations = [
    [1.25, 2.37, .16, .18, 2.88],
    [2.66, 2.26, .115, .39, 2.63],
    [4.58, 2.43, .13, .13, 2.98],
  ];
  tapeConfigurations.forEach(([phi, radius, width, from, to], index) => {
    const tapeLines = cutBatch(), tapeHair = cutBatch(), tapeFaces = [];
    const tape = new THREE.Group();
    tape.name = `articulated-open-ladder-${index + 1}`;
    const pivot = sphere(radius, from + .14, phi);
    tape.position.copy(pivot);
    const bend = .025 * (index % 2 ? -1 : 1);
    const rail = offset => [[from, phi + offset], [.93, phi + offset + bend], [2.02, phi + offset + bend], [to, phi + offset]];
    route(tapeLines, radius, rail(-width / 2), GOLD);
    route(tapeLines, radius, rail(width / 2), AMBER);
    for (let lane = 0; lane < 2; lane++) route(tapeHair, radius - .013, rail(-width / 2 + width * (lane + .55) / 2), lane === 1 ? AMBER : LOW);
    let theta = from + .055;
    for (let rung = 0; theta < to - .04; rung++) {
      const p = phi + (theta > .93 && theta < 2.02 ? bend : 0);
      route(tapeLines, radius + .003, [[theta, p - width / 2], [theta, p + width / 2]], rung % 5 === 0 ? GOLD : AMBER);
      // End brackets are stepped and physically meet their tape rails.
      if (rung % 6 === 2) route(tapeHair, radius + .015, [[theta, p + width / 2], [theta + .025, p + width / 2 + .025], [theta + .025, p + width / 2 + .085]], GOLD);
      theta += .13 + wave(rung + index * 17, 40) * .15;
    }
    // A barely visible neutral film catches depth between the two rails.
    for (let strip = 0; strip < 38; strip++) {
      const a = from + (to - from) * strip / 38, b = from + (to - from) * (strip + 1) / 38;
      const pa = phi + (a > .93 && a < 2.02 ? bend : 0), pb = phi + (b > .93 && b < 2.02 ? bend : 0);
      const quad = [sphere(radius - .02, a, pa - width / 2), sphere(radius - .02, b, pb - width / 2), sphere(radius - .02, b, pb + width / 2), sphere(radius - .02, a, pa + width / 2)];
      // Clip the transparent substrate at the same real cross-section as its
      // rails. Clipping a convex quad can produce a triangle or pentagon.
      const polygon = [];
      for (let corner = 0; corner < quad.length; corner++) {
        const a = quad[corner], b = quad[(corner + 1) % quad.length];
        const da = lowerCut(a), db = lowerCut(b);
        if (da >= 0) polygon.push(a);
        if ((da >= 0) !== (db >= 0)) polygon.push(a.clone().lerp(b, da / (da - db)));
      }
      for (let corner = 1; corner < polygon.length - 1; corner++) {
        for (const point of [polygon[0], polygon[corner], polygon[corner + 1]]) tapeFaces.push(...point.clone().sub(pivot).toArray());
      }
    }
    const tapeGeometry = new THREE.BufferGeometry();
    tapeGeometry.setAttribute('position', new THREE.Float32BufferAttribute(tapeFaces, 3));
    const film = new THREE.Mesh(tapeGeometry, new THREE.MeshBasicMaterial({color: '#9da2b2', side: THREE.DoubleSide, transparent: true, opacity: .014, depthWrite: false, blending: THREE.AdditiveBlending}));
    film.name = `nearly-transparent-tape-substrate-${index + 1}`;
    film.userData.visualOnly = true;
    tape.add(film);
    tapeLines.points.forEach(point => point.sub(pivot));
    tapeHair.points.forEach(point => point.sub(pivot));
    addBatch(tape, tapeHair, `ladder-inset-strands-${index + 1}`, .23);
    addBatch(tape, tapeLines, `ladder-rails-and-rungs-${index + 1}`, .53);
    tape.userData.meaning = 'Articulated structural ladder and translucent substrate; its rungs are not invented records.';
    articulated.push({object: tape, rest: pivot.clone(), phase: index * 1.71 + .83, amplitude: .018, slide: .028 + index * .004, axis: new THREE.Vector3(Math.cos(phi), -.15, Math.sin(phi)).normalize()});
    tapes.add(tape);
  });
  envelope.add(tapes);

  // Low-amplitude rigid carrier drift is mechanical idle presentation only.
  // Poses depend on absolute elapsed time, so an input expiry cannot re-phase it.
  const focus = new THREE.Vector3(), radial = new THREE.Vector3();
  envelope.userData.update = (elapsed, _active = false, interaction = {}) => {
    const time = Number.isFinite(elapsed) ? elapsed : 0;
    const choreography = interaction.choreography || {};
    const amount = unit(choreography.amount), spread = unit(choreography.spread ?? amount);
    const opening = amount * (.45 + spread * .55), twist = Math.max(-1.2, Math.min(1.2, finite(choreography.twist)));
    const focusAngle = finite(choreography.focusAngle), returnPulse = unit(choreography.returnPulse);
    const breathing = Math.max(-1, Math.min(1, finite(choreography.breathing)));
    focus.set(Math.cos(focusAngle), Math.sin(focusAngle), 0);
    // The inner cage yields behind the inspected text; opposed carriers move
    // apart to make a corridor. This is selection choreography, not agent work.
    longitudinal.rotation.set(.05 + opening * .08 * focus.y, -.12 + time * .006 - opening * .07 * focus.x, -.025 - twist * .30);
    longitudinal.position.set(-focus.x * opening * .045, -focus.y * opening * .045, -opening * .10);
    longitudinal.scale.setScalar(1 + opening * .035 + returnPulse * .008);
    latitudes.rotation.set(-.055 - opening * .09 * focus.y, .055 - time * .0035 + opening * .08 * focus.x, .07 + twist * .55);
    latitudes.position.z = opening * .065;
    latitudes.scale.setScalar(1 + opening * .065);
    arcs.rotation.set(opening * .035 * focus.y, time * .003 - opening * .025 * focus.x, -twist * .24);
    sweep.rotation.set(sweepRest.rotation.x + opening * .14 * focus.y, sweepRest.rotation.y - opening * .17 * focus.x, sweepRest.rotation.z - time * .0045 + twist * .66);
    sweep.position.copy(sweepRest.position).addScaledVector(focus, opening * .065);
    sweep.position.z -= opening * .07;
    sweep.scale.setScalar(1 + opening * .04 + returnPulse * .012);
    inner.rotation.set(opening * .10 * focus.y, Math.sin(time * .09) * .008 - opening * .11 * focus.x, -twist * .45);
    inner.position.z = -opening * .13;
    const hover = Math.min(1, Math.max(0, Number(interaction.strength) || 0));
    tapes.rotation.set(opening * .04 * focus.y, Math.sin(time * .11) * .006 + hover * .002, twist * .24);
    articulated.forEach(({object, rest, phase, amplitude, slide, axis, rotation}, index) => {
      // Absolute-time articulation: local sections rock on their mounting
      // points and slide out of the scaffold independently, rather than all
      // geometry expanding as a uniformly scaled ball. No animation implies
      // that files moved or a thought occurred.
      const rock = Math.sin(time * .13 + phase) - Math.sin(phase);
      const travel = Math.sin(time * .11 + phase * .7) - Math.sin(phase * .7);
      const sector = rest.lengthSq() > .01 ? Math.atan2(rest.y, rest.x) : phase;
      const alignment = .5 + Math.cos(sector - focusAngle) * .5;
      radial.set(Math.cos(sector), Math.sin(sector), 0);
      const clearance = opening * (.08 + alignment * .20);
      object.rotation.set(
        (rotation?.x || 0) + rock * amplitude + opening * Math.sin(sector - focusAngle) * .19,
        (rotation?.y || 0) + travel * amplitude * .7 + opening * Math.cos(sector - focusAngle) * .17,
        (rotation?.z || 0) + rock * amplitude * .35 + twist * (index % 2 ? -.54 : .46),
      );
      object.position.copy(rest).addScaledVector(axis, travel * slide + opening * .065 + returnPulse * .02)
        .addScaledVector(radial, clearance + breathing * opening * .009)
        .addScaledVector(focus, -opening * .045);
      object.position.z += opening * (index % 2 ? -.095 : .075);
    });
  };
  let vertices = 0, lineVertices = 0, minimum = Infinity, maximum = 0;
  envelope.updateMatrixWorld(true);
  envelope.traverse(object => {
    const position = object.geometry?.getAttribute('position');
    // Wide line geometry carries its actual ends in instanceStart/End.
    const attributes = position ? [position] : [];
    if (object.isLineSegments2) attributes.splice(0, attributes.length, object.geometry.getAttribute('instanceStart'), object.geometry.getAttribute('instanceEnd'));
    for (const attribute of attributes) {
      if (!attribute) continue;
      for (let i = 0; i < attribute.count; i++) {
        const point = new THREE.Vector3().fromBufferAttribute(attribute, i).applyMatrix4(object.matrixWorld);
        const radius = point.length(); minimum = Math.min(minimum, radius); maximum = Math.max(maximum, radius); vertices++;
      }
      if (object.isLineSegments || object.isLineSegments2) lineVertices += attribute.count;
    }
  });
  envelope.userData.geometrySummary = {
    vertices, lineVertices, minimumRadius: minimum, maximumRadius: maximum,
    scaffoldCut: {equation: 'y + 1.42 - 0.13*x - 0.065*z >= 0', method: 'Line-segment intersection and convex-substrate polygon clipping; no screen mask.'},
    clippedSegments: cutBatches.reduce((sum, data) => sum + data.clipped, 0),
    omittedSegments: cutBatches.reduce((sum, data) => sum + data.omitted, 0),
    exposedCarrier: {radius: exposedRadius, from: exposedFrom, span: exposedSpan, closed: false},
    articulatedSections: articulated.map(({object}) => object.name),
    eccentricAnnulus: {radius: sweepRadius, center: sweepRest.position.toArray(), tilt: sweepRest.rotation.toArray().slice(0, 3), knots: annulusKnots, mounts: mountAngles.length, principalWidth: principalRail.material.linewidth},
  };
  return envelope;
}
