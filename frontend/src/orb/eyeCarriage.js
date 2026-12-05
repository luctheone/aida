const finite = (value, fallback = 0) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const OMEGA = 11.5, DAMPING = .58;
const DECAY = OMEGA * DAMPING, FREQUENCY = OMEGA * Math.sqrt(1 - DAMPING * DAMPING);

function spring(position, velocity, target, delta) {
  const error = position - target, attenuation = Math.exp(-DECAY * delta);
  if (attenuation < 1e-12 || (Math.abs(error) < 1e-8 && Math.abs(velocity) < 1e-8)) return [target, 0];
  const cosine = Math.cos(FREQUENCY * delta), sine = Math.sin(FREQUENCY * delta);
  const next = target + attenuation * (error * cosine + (velocity + DECAY * error) / FREQUENCY * sine);
  const speed = attenuation * (velocity * cosine - (DECAY * velocity + OMEGA * OMEGA * error) / FREQUENCY * sine);
  return Math.abs(next - target) < 1e-8 && Math.abs(speed) < 1e-8 ? [target, 0] : [next, speed];
}

/** Whole-eye suspension. Only directions and velocities are retained, never context. */
export function createEyeCarriage(snapshot = null) {
  const saved = snapshot && typeof snapshot === 'object' ? snapshot : {};
  let x = clamp(finite(saved.x), -1, 1), y = clamp(finite(saved.y), -1, 1);
  let vx = clamp(finite(saved.vx), -20, 20), vy = clamp(finite(saved.vy), -20, 20);
  const bound = () => {
    const radius = Math.hypot(x, y);
    if (radius <= 1) return;
    x /= radius; y /= radius;
    const outward = Math.max(0, x * vx + y * vy);
    vx -= x * outward; vy -= y * outward;
  };
  bound();

  function update(delta = 0, input = {}) {
    const options = input && typeof input === 'object' ? input : {};
    const direction = options.focus || (options.cursor?.active ? options.cursor : null);
    let targetX = direction ? clamp(finite(direction.x), -1, 1) * .88 : 0;
    let targetY = direction ? clamp(finite(direction.y), -1, 1) * .88 : 0;
    const radius = Math.hypot(targetX, targetY), scale = radius > .8 ? .8 / radius : 1;
    targetX *= scale; targetY *= scale;
    // Exact constant-target solution: changing frame rate does not change the
    // suspension. Releasing the pointer/selection targets the exact centre.
    // Explicit movement can finish while ambient animation is paused.
    const step = Math.max(0, finite(delta));
    [x, vx] = spring(x, vx, targetX, step);
    [y, vy] = spring(y, vy, targetY, step);
    bound();
    return {bodyX: x, bodyY: y};
  }

  const snapshotMotion = () => ({version: 1, x, y, vx, vy});
  return {update, snapshotMotion};
}
