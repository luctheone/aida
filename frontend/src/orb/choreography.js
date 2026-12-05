const TAU = Math.PI * 2;
const MODULE_ANGLES = Object.freeze({
  context: -.16,
  sources: .49,
  revisions: 1.15,
  index: 1.86,
  activity: 2.56,
  open_loops: 3.24,
});
const RECORD_ANGLE = -.25;
const HANDOFF_DURATION = .55;
const HANDOFF_DIP = .65;
const finite = (value, fallback = 0) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const clamp = (value, low = 0, high = 1) => Math.max(low, Math.min(high, value));
const identifier = value => {
  const id = typeof value === 'object' && value ? value.id : value;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
};
const moduleId = value => {
  const id = identifier(value);
  return Object.hasOwn(MODULE_ANGLES, id) ? id : null;
};
const damp = (value, target, rate, delta) => target + (value - target) * Math.exp(-rate * delta);
const shortestArc = (from, to) => ((to - from + Math.PI) % TAU + TAU) % TAU - Math.PI;
const smoothStage = (value, start, end) => {
  const t = clamp((value - start) / (end - start));
  return t * t * (3 - 2 * t);
};
const returnEnvelope = age => {
  if (age === null || age <= .28 || age >= .9) return 0;
  return Math.sin((age - .28) / .62 * Math.PI) ** 2;
};
const handoffEnvelope = (age, start = 1) => {
  if (age === null) return 1;
  const middle = HANDOFF_DURATION / 2;
  return age <= middle
    ? start + (HANDOFF_DIP - start) * smoothStage(age, 0, middle)
    : HANDOFF_DIP + (1 - HANDOFF_DIP) * smoothStage(age, middle, HANDOFF_DURATION);
};
const hoveredModule = key => moduleId(key?.startsWith('module:') ? key.slice(7) : key);

/**
 * Shared, visual-only pose for the orb's articulated parts. This controller
 * knows about inspection and a mechanical clock, never records or model work.
 *
 * amount/spread/returnPulse are [0,1]; breathing is a unit oscillator [-1,1].
 * phase is elapsed seconds, held while paused. focusAngle is a continuous
 * orb-local XY angle, deliberately not wrapped at ±PI; twist is ±.22 radians.
 * A valid open module sets the focus angle; record-only inspection uses -.25.
 * Selected IDs report the current inputs immediately, including while closing.
 *
 * Pass the caller's pause-aware absolute elapsed clock when available. Without
 * one, unpaused delta advances the same clock. Explicit open/close/hover input
 * eases even while ambient motion is paused. Exponential responses and the
 * analytic return/handoff envelopes are independent of the rendered frame count.
 * Switching explicit inspection keeps the assembly open but briefly releases
 * shared spread to .65 and presents the new sector over .55 seconds. Hovering
 * never triggers that cycle. An interrupted handoff starts from its current
 * clearance rather than snapping all the neighbouring mechanisms back open.
 */
export function createOrbChoreography(snapshot = null) {
  const saved = snapshot && typeof snapshot === 'object' ? snapshot : {};
  let amount = clamp(finite(saved.amount));
  let focusAngle = finite(saved.focusAngle, RECORD_ANGLE);
  let phase = Math.max(0, finite(saved.phase));
  let hoverAmount = clamp(finite(saved.hoverAmount));
  let returnAge = typeof saved.returnAge === 'number' && Number.isFinite(saved.returnAge) && saved.returnAge >= 0 && saved.returnAge < .9 ? saved.returnAge : null;
  let handoffAge = typeof saved.handoffAge === 'number' && Number.isFinite(saved.handoffAge) && saved.handoffAge >= 0 && saved.handoffAge < HANDOFF_DURATION ? saved.handoffAge : null;
  let handoffStart = clamp(finite(saved.handoffStart, 1), HANDOFF_DIP, 1);
  let selectedModule = moduleId(saved.selectedModule);
  let selectedRecord = identifier(saved.selectedRecord);
  let hoverKey = identifier(saved.hoverKey);

  function update(delta = 0, input = {}) {
    const options = input && typeof input === 'object' ? input : {};
    const step = Math.max(0, finite(delta));
    const nextModule = moduleId(options.openModule);
    const nextRecord = identifier(options.selectedRecord);
    const nextHover = identifier(options.hoverKey);
    const wasInspecting = Boolean(selectedModule || selectedRecord);
    const inspecting = Boolean(nextModule || nextRecord);

    if (wasInspecting && inspecting && (nextModule !== selectedModule || nextRecord !== selectedRecord)) {
      handoffStart = handoffEnvelope(handoffAge, handoffStart);
      handoffAge = 0;
    }
    if (handoffAge !== null) {
      handoffAge += step;
      if (handoffAge >= HANDOFF_DURATION) { handoffAge = null; handoffStart = 1; }
    }

    if (wasInspecting && !inspecting) returnAge = 0;
    else if (inspecting) returnAge = null;
    if (returnAge !== null) {
      returnAge += step;
      if (returnAge >= .9) returnAge = null;
    }

    selectedModule = nextModule;
    selectedRecord = nextRecord;
    hoverKey = nextHover;
    amount = clamp(damp(amount, inspecting ? 1 : 0, inspecting ? 5.8 : 4.8, step));
    hoverAmount = clamp(damp(hoverAmount, hoverKey ? 1 : 0, 9, step));

    const hovered = hoveredModule(hoverKey);
    const targetAngle = selectedModule ? MODULE_ANGLES[selectedModule]
      : selectedRecord ? RECORD_ANGLE
      : hovered ? MODULE_ANGLES[hovered]
      : focusAngle;
    // Use a continuous nearest equivalent of the destination rather than
    // interpolating canonical angles across the long way around the chamber.
    focusAngle += shortestArc(focusAngle, targetAngle) * (1 - Math.exp(-5.2 * step));

    if (!options.paused) {
      phase = typeof options.elapsed === 'number' && Number.isFinite(options.elapsed)
        ? Math.max(0, options.elapsed)
        : finite(phase + step, phase);
    }
    const cycle = (phase % 6.4) / 6.4;
    const breathing = Math.sin(cycle * TAU) * .78 + Math.sin(cycle * TAU * 2 + .35) * .22;
    // Mountings yield first; their neighbouring assemblies then make room.
    // The same spread value drives every consumer, avoiding independent pulses.
    const spread = clamp(smoothStage(amount, .12, .88) + .04 * hoverAmount * (1 - amount)) * handoffEnvelope(handoffAge, handoffStart);
    const twist = clamp(
      (.145 * amount + .055 * spread) * Math.sin(focusAngle + .75)
      + .018 * breathing * (1 - .45 * amount)
      + .018 * hoverAmount * Math.cos(focusAngle),
      -.22, .22,
    );
    return {
      amount, focusAngle, spread, twist, breathing, phase,
      selectedModule, selectedRecord, returnPulse: returnEnvelope(returnAge),
    };
  }

  function snapshotMotion() {
    return {version: 1, amount, focusAngle, phase, hoverAmount, returnAge, handoffAge, handoffStart, selectedModule, selectedRecord, hoverKey};
  }

  return {update, snapshotMotion};
}
