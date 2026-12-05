import * as THREE from 'three';

const clamp01 = value => Math.max(0, Math.min(1, Number(value) || 0));
const vec = (x, y, z) => new THREE.Vector3(x, y, z);
const TAU = Math.PI * 2;
const HEART_PERIOD = 3.2;
const phaseAt = elapsed => ((elapsed / HEART_PERIOD) % 1 + 1) % 1;
const heartbeat = phase => Math.min(1, Math.exp(-(((phase - .10) / .036) ** 2)) + .52 * Math.exp(-(((phase - .27) / .052) ** 2)));

function addPath(target, points, closed = false) {
  for (let index = 1; index < points.length; index++) target.push(points[index - 1], points[index]);
  if (closed && points.length > 2) target.push(points[points.length - 1], points[0]);
}

function lines(points, color, opacity, name) {
  const geometry = new THREE.BufferGeometry().setFromPoints(points);
  const material = new THREE.ShaderMaterial({
    transparent: true, opacity, depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      tint: { value: new THREE.Color(color) }, alpha: { value: opacity },
      heartPhase: { value: 0 }, heartHover: { value: 0 }, heartActive: { value: 0 },
    },
    vertexShader: `varying float heartRadius;varying float heartDepth;
      void main(){vec4 p=modelViewMatrix*vec4(position,1.);vec4 c=modelViewMatrix*vec4(0.,0.,0.,1.);
      heartRadius=length(position);heartDepth=(p.z-c.z)/.9;gl_Position=projectionMatrix*p;}`,
    fragmentShader: `uniform vec3 tint;uniform float alpha;uniform float heartPhase;
      uniform float heartHover;uniform float heartActive;varying float heartRadius;varying float heartDepth;
      void main(){float phase=fract(heartPhase-heartRadius*.13+1.);
      float first=exp(-pow((phase-.10)/.036,2.));float second=.52*exp(-pow((phase-.27)/.052,2.));
      float front=smoothstep(-.8,.8,heartDepth);float beat=min(1.,first+second);
      float gain=1.30+beat*.58+heartHover*.22+heartActive*.16;
      gl_FragColor=vec4(tint*gain*mix(.63,1.12,front),alpha*mix(.42,1.,front));}`,
  });
  const object = new THREE.LineSegments(geometry, material);
  object.name = name;
  return object;
}

/** The fourteen faces of a truncated octahedron, with an outward local basis. */
function chambers(unit) {
  const vertices = [];
  for (let zero = 0; zero < 3; zero++) {
    const other = [0, 1, 2].filter(axis => axis !== zero);
    for (const swap of [false, true]) for (const first of [-1, 1]) for (const second of [-1, 1]) {
      const values = [0, 0, 0];
      values[other[0]] = first * unit * (swap ? 2 : 1);
      values[other[1]] = second * unit * (swap ? 1 : 2);
      vertices.push(vec(...values));
    }
  }
  const normals = [];
  for (let axis = 0; axis < 3; axis++) for (const sign of [-1, 1]) {
    const values = [0, 0, 0]; values[axis] = sign;
    normals.push(vec(...values));
  }
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) normals.push(vec(x, y, z).normalize());
  return normals.map((normal, index) => {
    const distance = index < 6 ? unit * 2 : unit * Math.sqrt(3);
    const center = normal.clone().multiplyScalar(distance);
    const reference = Math.abs(normal.y) > .9 ? vec(1, 0, 0) : vec(0, 1, 0);
    const u = new THREE.Vector3().crossVectors(reference, normal).normalize();
    const v = new THREE.Vector3().crossVectors(normal, u).normalize();
    const corners = vertices.filter(point => Math.abs(point.dot(normal) - distance) < 1e-5);
    corners.sort((a, b) => {
      const first = a.clone().sub(center), second = b.clone().sub(center);
      return Math.atan2(first.dot(v), first.dot(u)) - Math.atan2(second.dot(v), second.dot(u));
    });
    return { normal, center, u, v, corners };
  });
}

const inset = (point, face, amount, lift = 0) => face.center.clone().lerp(point, amount).addScaledVector(face.normal, lift);

function triangle(target, a, b, c) {
  target.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
}

function darkBands(faces) {
  const positions = [], colors = [];
  faces.forEach((face, faceIndex) => {
    const color = new THREE.Color(faceIndex % 3 === 0 ? '#352719' : '#211d18');
    for (let edge = 0; edge < face.corners.length; edge++) {
      // The missing segment is an intentional aperture, rather than a solid cap.
      if (edge === faceIndex % face.corners.length) continue;
      const next = (edge + 1) % face.corners.length;
      const outerA = inset(face.corners[edge], face, .89, -.006);
      const outerB = inset(face.corners[next], face, .89, -.006);
      const innerA = inset(face.corners[edge], face, .69, -.006);
      const innerB = inset(face.corners[next], face, .69, -.006);
      triangle(positions, outerA, outerB, innerB);
      triangle(positions, outerA, innerB, innerA);
      for (let vertex = 0; vertex < 6; vertex++) colors.push(color.r, color.g, color.b);
    }
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide }));
  mesh.name = 'heart-cutout-baffles';
  return mesh;
}

function angularCarrier(radius, width, name, color) {
  const points = [];
  // Eight flat facets, fine registration teeth and unequal interrupted returns.
  // There are no continuous circular hoops in the central mechanism.
  for (let face = 0; face < 8; face++) {
    const a = face * TAU / 8 + .026, b = (face + 1) * TAU / 8 - .026;
    const outerA = vec(Math.cos(a) * radius, Math.sin(a) * radius, 0);
    const outerB = vec(Math.cos(b) * radius, Math.sin(b) * radius, 0);
    const innerA = outerA.clone().multiplyScalar((radius - width) / radius);
    const innerB = outerB.clone().multiplyScalar((radius - width) / radius);
    addPath(points, [innerA, outerA, outerB, innerB]);
    if (face % 3 !== 1) points.push(innerA, innerB);
    for (let tooth = 0; tooth < 5; tooth++) {
      const first = outerA.clone().lerp(outerB, .15 + tooth * .14);
      const next = first.clone().multiplyScalar(1 - (tooth === 2 ? .047 : .025));
      points.push(first, next);
    }
    if (face % 2 === 0) {
      const a0 = innerA.clone().lerp(innerB, .34), b0 = innerA.clone().lerp(innerB, .67);
      const insetA = a0.clone().multiplyScalar(.87), insetB = b0.clone().multiplyScalar(.87);
      addPath(points, [a0, insetA, insetB, b0]);
    }
  }
  return lines(points, color, .77, name);
}

function irisMechanism() {
  const iris = new THREE.Group();
  iris.name = 'heart-angular-iris';
  iris.position.z = .055;
  const profile = [[-.027, .095], [-.041, .143], [-.031, .221], [-.014, .247], [.030, .247], [.045, .222], [.025, .151], [.012, .110]];
  const shape = new THREE.Shape();
  shape.moveTo(...profile[0]);
  profile.slice(1).forEach(point => shape.lineTo(...point));
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: .012, bevelEnabled: true, bevelSegments: 1, steps: 1, bevelSize: .002, bevelThickness: .002 });
  const blades = new THREE.InstancedMesh(geometry, new THREE.MeshBasicMaterial({ color: '#ffffff' }), 8);
  blades.name = 'heart-iris-blades';
  for (let blade = 0; blade < 8; blade++) blades.setColorAt(blade, new THREE.Color(blade % 3 === 0 ? '#c28a3b' : '#815324'));
  blades.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  if (blades.instanceColor) blades.instanceColor.needsUpdate = true;
  blades.boundingSphere = new THREE.Sphere(vec(0, 0, 0), .34);

  const lineGeometry = new THREE.BufferGeometry();
  const linePositions = new Float32Array(8 * profile.length * 6);
  lineGeometry.setAttribute('position', new THREE.BufferAttribute(linePositions, 3).setUsage(THREE.DynamicDrawUsage));
  const outline = lines([], '#efb85e', .81, 'heart-iris-conductors');
  outline.geometry.dispose(); outline.geometry = lineGeometry;
  lineGeometry.boundingSphere = new THREE.Sphere(vec(0, 0, 0), .34);
  iris.add(blades, outline);

  const matrix = new THREE.Matrix4(), rotation = new THREE.Quaternion();
  const position = new THREE.Vector3(), axis = vec(0, 0, 1), unit = vec(1, 1, 1), point = new THREE.Vector3();
  const update = (time, beat, hover) => {
    const opening = .006 + beat * .021 + hover * .012;
    const cam = time * .035 + beat * .035;
    for (let blade = 0; blade < 8; blade++) {
      const angle = blade * TAU / 8 + cam;
      position.set(-Math.sin(angle) * opening, Math.cos(angle) * opening, (blade % 2) * .008);
      rotation.setFromAxisAngle(axis, angle + beat * .044);
      matrix.compose(position, rotation, unit);
      blades.setMatrixAt(blade, matrix);
      for (let edge = 0; edge < profile.length; edge++) {
        const offset = (blade * profile.length + edge) * 6;
        const a = profile[edge], b = profile[(edge + 1) % profile.length];
        point.set(a[0], a[1], .015).applyMatrix4(matrix).toArray(linePositions, offset);
        point.set(b[0], b[1], .015).applyMatrix4(matrix).toArray(linePositions, offset + 3);
      }
    }
    blades.instanceMatrix.needsUpdate = true;
    lineGeometry.attributes.position.needsUpdate = true;
  };
  iris.userData.update = update;
  update(0, 0, 0);
  return iris;
}

/**
 * An engineered visual heart with a decorative mechanical double heartbeat.
 * It does not encode memory counts, hidden thought or measured telemetry.
 * The rigid outer cage remains within .83 units; iris and carriers move only
 * within that cage. The caller owns elapsed time, rendering and disposal.
 */
export function buildHeart() {
  const heart = new THREE.Group();
  heart.name = 'engineered-heart';
  const faces = chambers(.36);
  const structural = [], copper = [], gold = [], white = [], terminals = [], components = [];
  const uniqueEdges = new Set();

  faces.forEach((face, faceIndex) => {
    const count = face.corners.length;
    face.corners.forEach((point, edge) => {
      const next = face.corners[(edge + 1) % count];
      const key = [point, next].map(p => p.toArray().map(n => n.toFixed(4)).join(',')).sort().join('/');
      if (!uniqueEdges.has(key)) { structural.push(point, next); uniqueEdges.add(key); }

      // Parallel inset paths have purposeful breaks and a stepped return lane.
      for (let lane = 0; lane < 3; lane++) {
        if ((edge + faceIndex + lane) % count === 0) continue;
        const scale = .94 - lane * .105;
        const a = inset(point, face, scale, .003 + lane * .002);
        const b = inset(next, face, scale, .003 + lane * .002);
        const direction = b.clone().sub(a).normalize();
        const inward = face.center.clone().sub(a.clone().lerp(b, .5)).normalize();
        const begin = a.clone().lerp(b, .08);
        const elbow = a.clone().lerp(b, .7);
        const returnPoint = elbow.clone().addScaledVector(inward, .019);
        const end = b.clone().addScaledVector(direction, -.016).addScaledVector(inward, .019);
        addPath(lane === 0 ? gold : copper, [begin, elbow, returnPoint, end]);
      }

      const a = inset(point, face, .79, .008), b = inset(next, face, .79, .008);
      const along = b.clone().sub(a).normalize();
      const inward = face.center.clone().sub(a.clone().lerp(b, .5)).normalize();
      const basis = new THREE.Matrix4().makeBasis(along, inward, face.normal);
      const rotation = new THREE.Quaternion().setFromRotationMatrix(basis);
      // Contact combs and rectangular packages are aligned to their own facet.
      for (let contact = 0; contact < 5; contact++) {
        const position = a.clone().lerp(b, .19 + contact * .115).addScaledVector(inward, .026);
        const bright = (contact + edge * 2 + faceIndex) % 11 === 0;
        components.push({ position, rotation, scale: vec(.008, bright ? .039 : .024, .007), color: bright ? '#ffdd9b' : '#b2722a' });
        const outer = position.clone().addScaledVector(inward, -.035);
        const lead = outer.clone().addScaledVector(inward, .017);
        copper.push(outer, lead);
      }
      if ((edge + faceIndex) % 3 === 0) {
        const middle = a.clone().lerp(b, .53).addScaledVector(inward, .093);
        components.push({ position: middle, rotation, scale: vec(.055, .024, .013), color: '#795024' });
        // Two narrow parallel rails terminate at this package, not arbitrary rays.
        for (const offset of [-.012, .012]) {
          const begin = a.clone().lerp(b, .2).addScaledVector(inward, .053 + offset);
          const corner = middle.clone().addScaledVector(along, -.064).addScaledVector(inward, offset);
          const end = middle.clone().addScaledVector(along, -.03).addScaledVector(inward, offset);
          addPath(copper, [begin, corner, end]);
        }
      }
      // White light is a rare edge accent, keeping the amber body readable.
      if ((faceIndex * 3 + edge) % 7 === 0) {
        const a0 = inset(point, face, .93, .013), b0 = inset(next, face, .93, .013);
        white.push(a0.clone().lerp(b0, .38), a0.clone().lerp(b0, .49));
        terminals.push(a0.clone().lerp(b0, .49));
      }
    });
  });

  heart.add(darkBands(faces));
  const frame = lines(structural, '#bd762c', .57, 'heart-faceted-frame');
  const traces = lines(copper, '#b57932', .48, 'heart-fine-circuits');
  const buses = lines(gold, '#f1b44e', .78, 'heart-gold-buses');
  const highlights = lines(white, '#ffe7b0', .84, 'heart-white-contacts');
  heart.add(frame, traces, buses, highlights);

  const packages = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshBasicMaterial({ color: '#ffffff' }),
    components.length,
  );
  packages.name = 'heart-contact-packages';
  const matrix = new THREE.Matrix4();
  components.forEach((component, index) => {
    matrix.compose(component.position, component.rotation, component.scale);
    packages.setMatrixAt(index, matrix);
    packages.setColorAt(index, new THREE.Color(component.color));
  });
  packages.instanceMatrix.needsUpdate = true;
  if (packages.instanceColor) packages.instanceColor.needsUpdate = true;
  packages.computeBoundingSphere();
  heart.add(packages);

  // A separately oriented inner chamber is visible through the outer apertures.
  const inner = new THREE.Group();
  inner.name = 'heart-inner-chamber';
  const innerCopper = [], innerGold = [];
  const innerFaces = chambers(.208);
  innerFaces.forEach((face, faceIndex) => {
    addPath(innerCopper, face.corners, true);
    const nested = face.corners.map(point => inset(point, face, .73));
    for (let edge = 0; edge < nested.length; edge++) {
      if ((edge + faceIndex) % 3 === 0) continue;
      innerGold.push(nested[edge], nested[(edge + 1) % nested.length]);
      if (edge % 2 === 0) {
        const a = nested[edge].clone().lerp(nested[(edge + 1) % nested.length], .3);
        const b = a.clone().multiplyScalar(.75);
        innerCopper.push(a, b);
      }
    }
    // Recessed, stepped inner returns make the chamber dense at close range
    // while keeping the center of each face as a dark inspection aperture.
    for (let lane = 0; lane < 3; lane++) {
      const scale = .61 - lane * .075;
      const points = face.corners.map(point => inset(point, face, scale, -.014 * lane));
      const start = (faceIndex + lane) % points.length;
      for (let edge = 0; edge < points.length - 2; edge++) {
        const a = points[(start + edge) % points.length], b = points[(start + edge + 1) % points.length];
        (lane === 1 ? innerGold : innerCopper).push(a, b);
      }
    }
  });
  // The small nucleus is faceted, with three cross-braced angular apertures.
  const nucleus = [vec(.24, 0, 0), vec(-.24, 0, 0), vec(0, .24, 0), vec(0, -.24, 0), vec(0, 0, .24), vec(0, 0, -.24)];
  for (let a = 0; a < nucleus.length; a++) for (let b = a + 1; b < nucleus.length; b++) {
    if ((a >> 1) !== (b >> 1)) innerGold.push(nucleus[a], nucleus[b]);
  }
  for (let plane = 0; plane < 3; plane++) {
    const axisA = (plane + 1) % 3, axisB = (plane + 2) % 3;
    const loop = [[-.14, -.08], [-.08, -.14], [.08, -.14], [.14, -.08], [.14, .08], [.08, .14], [-.08, .14], [-.14, .08]].map(([a, b]) => {
      const values = [0, 0, 0]; values[plane] = .047 * (plane - 1); values[axisA] = a; values[axisB] = b;
      return vec(...values);
    });
    addPath(innerGold, loop, true);
  }
  // Closely spaced angular lamellae form a deep central aperture. Each return
  // terminates on a rail; there are no free-floating marks or random rays.
  for (let layer = 0; layer < 7; layer++) {
    const width = .080 + layer * .014, height = .056 + layer * .009;
    const depth = -.105 + layer * .027;
    const route = [
      [-width, -height * .42], [-width, height * .55], [-width * .54, height],
      [width * .61, height], [width, height * .42], [width, -height * .58],
      [width * .50, -height], [-width * .31, -height],
    ].map(([x, y]) => vec(x, y, depth));
    addPath(layer % 2 === 0 ? innerGold : innerCopper, route);
    for (let contact = 0; contact < 3; contact++) {
      const x = -.035 + contact * .029;
      innerCopper.push(vec(x, height, depth), vec(x, height + .018, depth));
    }
  }
  const innerFrame = lines(innerCopper, '#a86c2d', .48, 'heart-inner-structure');
  const innerLight = lines(innerGold, '#ffc365', .85, 'heart-inner-conduction');
  inner.add(innerFrame, innerLight);
  const firstCarrier = angularCarrier(.304, .024, 'heart-inner-cam-carrier', '#e8ab4b');
  const secondCarrier = angularCarrier(.367, .021, 'heart-outer-cam-carrier', '#b77c31');
  firstCarrier.rotation.set(.23, -.14, .12);
  secondCarrier.rotation.set(1.13, .55, -.21);
  firstCarrier.position.z = .018;
  const iris = irisMechanism();
  inner.add(firstCarrier, secondCarrier, iris);
  const restRotation = new THREE.Euler(.22, -.31, .16);
  inner.scale.setScalar(1.17);
  inner.rotation.copy(restRotation);
  heart.add(inner);

  const pointGeometry = new THREE.BufferGeometry().setFromPoints(terminals);
  const points = new THREE.Points(pointGeometry, new THREE.PointsMaterial({
    color: '#ffe2a0', size: .009, transparent: true, opacity: .88,
    depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true,
  }));
  points.name = 'heart-terminal-points';
  heart.add(points);

  const illuminatedMaterials = [];
  heart.traverse(object => {
    if (object.material?.uniforms?.heartPhase) illuminatedMaterials.push(object.material);
  });

  /**
   * Pure elapsed-time poses make freezing elapsed freeze all ambient machinery.
   * interaction.hover is 0..1; optional point is a heart-local Vector3 or xyz
   * array. Only the supplied real active flag changes the activity light gain.
   */
  heart.userData.update = (elapsed = 0, active = false, strength = 1, interaction = {}) => {
    const time = Number.isFinite(elapsed) ? elapsed : 0;
    const amount = active === true ? clamp01(strength) : 0;
    const hover = clamp01(interaction?.hover);
    const point = interaction?.point;
    const rawX = Array.isArray(point) ? point[0] : point?.x;
    const rawY = Array.isArray(point) ? point[1] : point?.y;
    const pointX = Number.isFinite(rawX) ? Math.max(-1, Math.min(1, rawX / .83)) : 0;
    const pointY = Number.isFinite(rawY) ? Math.max(-1, Math.min(1, rawY / .83)) : 0;
    const phase = phaseAt(time), beat = heartbeat(phase);
    const echo = heartbeat((phase - .043 + 1) % 1);

    // These synchronized detents, not whole-body scaling, form the idle beat.
    inner.rotation.set(
      restRotation.x + Math.sin(time * .19) * .018 + hover * pointY * .035,
      restRotation.y + Math.sin(time * .13) * .027 + hover * pointX * .045,
      restRotation.z + Math.sin(time * .15) * .012,
    );
    firstCarrier.rotation.z = .12 + time * .061 + beat * .038;
    secondCarrier.rotation.z = -.21 - time * .043 - echo * .029;
    firstCarrier.position.z = .018 + beat * .009;
    iris.userData.update(time, beat, hover);

    // A delayed warm pulse conducts through the fixed etched paths. It is an
    // explicitly decorative heartbeat, never a packet count or thought trace.
    innerLight.material.opacity = .85 + amount * .065 + hover * .035;
    highlights.material.opacity = .80 + amount * .065 + hover * .045;
    buses.material.opacity = .75 + amount * .055 + hover * .025;
    points.material.opacity = .72 + echo * .14 + hover * .08;
    for (const material of illuminatedMaterials) {
      material.uniforms.heartPhase.value = phase;
      material.uniforms.heartHover.value = hover;
      material.uniforms.heartActive.value = amount;
      material.uniforms.alpha.value = material.opacity;
    }
    heart.userData.pulse = beat;
    heart.userData.phase = phase;
    return beat;
  };
  heart.userData.visualOnly = true;
  heart.userData.ambientHeartbeat = true;
  heart.userData.heartbeatPeriod = HEART_PERIOD;
  heart.userData.designRadius = .83;
  heart.userData.update(0, false, 0);
  return heart;
}
