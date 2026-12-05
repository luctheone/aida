import {createEyeCarriage} from './eyeCarriage.js';

const PERIOD = 17.6;
const CURIOSITY_PERIOD = 47.2;
const MAX_PHASE = 1e9;
const finite = (value, fallback = 0) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const clamp = (value, low = 0, high = 1) => Math.max(low, Math.min(high, value));
const smooth = value => { const t = clamp(value); return t * t * (3 - 2 * t); };
const damp = (value, target, rate, delta) => {
  const next=target+(value-target)*Math.exp(-rate*delta);
  return Math.abs(next-target)<1e-10?target:next;
};
const point = value => value && typeof value === 'object' ? {x: clamp(finite(value.x), -1, 1), y: clamp(finite(value.y), -1, 1)} : null;
const kind = value => ['record', 'module', 'cursor', 'ambient'].includes(value) ? value : 'module';
const mix = (a, b, t) => ({x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t});

// Fixed, unequal glances with long dwells. This is a decorative mechanical
// schedule, not random thought, camera tracking, emotion or attention telemetry.
const GLANCES = Object.freeze([
  [{x: .46, y: .24}, {x: -.34, y: -.18}],
  [{x: -.39, y: .30}, {x: .43, y: -.11}],
  [{x: .32, y: -.24}, {x: -.47, y: .15}],
  [{x: -.25, y: .22}, {x: .36, y: .29}],
  [{x: .42, y: .11}, {x: -.31, y: -.25}],
]);

function heldAdjustment(target, age, start, end, direction) {
  // One small metered readjustment during a held glance, followed by a return
  // to the intended bearing. No continuously oscillating/jittering pupil.
  const enter = smooth((age - start) / .12), leave = 1 - smooth((age - end) / .12);
  const amount = enter * leave;
  return {x: target.x + direction * .038 * amount, y: target.y - direction * .023 * amount};
}

function ambientAt(elapsed) {
  const cycle = Math.floor(elapsed / PERIOD), age = elapsed % PERIOD;
  const [first, second] = GLANCES[cycle % GLANCES.length];
  const rest = {x: -.025, y: .018};
  if (age < 5.35) return rest;
  if (age < 5.69) return mix(rest, first, smooth((age - 5.35) / .34));
  if (age < 6.71) return heldAdjustment(first, age, 6.01, 6.54, -1);
  if (age < 7.15) return mix(first, rest, smooth((age - 6.71) / .44));
  if (age < 11.55) return rest;
  if (age < 11.84) return mix(rest, second, smooth((age - 11.55) / .29));
  if (age < 13.04) return heldAdjustment(second, age, 12.17, 12.87, 1);
  if (age < 13.49) return mix(second, rest, smooth((age - 13.04) / .45));
  return rest;
}

function diaphragm(age, close = .075, hold = .035, release = .17) {
  if (age < 0 || age >= close + hold + release) return 0;
  if (age < close) return smooth(age / close);
  if (age < close + hold) return 1;
  return 1 - smooth((age - close - hold) / release);
}

function ambientBlink(phase) {
  const age = phase % PERIOD;
  return Math.max(diaphragm(age - 7.02), diaphragm(age - 13.43));
}

function curiosityAt(phase) {
  // These sparse, unequal windows belong to the decorative clock, never to
  // mouse entry or movement. A window samples a bearing once, then loses
  // interest. In particular, moving/re-entering cannot puppeteer the eye.
  const cycle = Math.floor(phase / CURIOSITY_PERIOD), age = phase % CURIOSITY_PERIOD;
  const windows = [[8.2, 8.55, 9.55, 10.65, .94], [30.4, 30.85, 32, 33.2, .82]];
  for (let index = 0; index < windows.length; index++) {
    const [start, arrived, release, end, strength] = windows[index];
    if (age >= start && age < end) return {
      epoch: cycle * windows.length + index,
      weight: smooth((age - start) / (arrived - start)) * (1 - smooth((age - release) / (end - release))) * strength,
    };
  }
  return {epoch: null, weight: 0};
}

/**
 * Privacy-free presentation controller. Inputs are normalized local directions,
 * never text, IDs, images, a webcam or inferred user/model state. Focus takes
 * priority over occasional sampled cursor glances. Ambient motion owns the
 * whole eye; the pointer is never its continuous steering input. Pausing freezes
 * decorative motion, while an explicit context selection can still ease in/out.
 */
export function createEyeGazeController(snapshot = null) {
  const saved = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const carriage = createEyeCarriage(saved.carriage);
  let phase = clamp(finite(saved.phase), 0, MAX_PHASE);
  let x = clamp(finite(saved.x, -.025), -1, 1), y = clamp(finite(saved.y, .018), -1, 1);
  let pupilX = clamp(finite(saved.pupilX, x), -1, 1), pupilY = clamp(finite(saved.pupilY, y), -1, 1);
  let engagement = clamp(finite(saved.engagement));
  let cursorEpoch = Number.isSafeInteger(saved.cursorEpoch) && saved.cursorEpoch >= 0 ? saved.cursorEpoch : null;
  let cursorSample = point(saved.cursorSample);
  let focus = saved.focus && typeof saved.focus === 'object' ? {...point(saved.focus), kind: kind(saved.focus.kind)} : null;
  let focusAge = typeof saved.focusAge === 'number' && Number.isFinite(saved.focusAge) && saved.focusAge >= 0 && saved.focusAge <= .4 ? saved.focusAge : null;
  let priorInput = point(saved.priorInput);
  let fixationAnchor = point(saved.fixationAnchor);
  let fixationAge = saved.fixationAge === null ? null : Math.max(0, finite(saved.fixationAge, 3));
  let fixationKind = ['record','module','cursor'].includes(saved.fixationKind) ? saved.fixationKind : null;
  let explicitReleaseAge = typeof saved.explicitReleaseAge === 'number' && Number.isFinite(saved.explicitReleaseAge)
    ? clamp(saved.explicitReleaseAge, 0, 4.5) : null;

  function update(delta = 0, input = {}) {
    const options = input && typeof input === 'object' ? input : {};
    const step = Math.max(0, finite(delta)), paused = Boolean(options.paused);
    if (!paused) phase = typeof options.elapsed === 'number' && Number.isFinite(options.elapsed)
      ? clamp(options.elapsed, 0, MAX_PHASE) : clamp(finite(phase + step, phase), 0, MAX_PHASE);
    const cursor = point(options.cursor), active = Boolean(options.cursor?.active && cursor);
    const curiosity = curiosityAt(phase);
    if (!paused && curiosity.epoch !== cursorEpoch) {
      cursorEpoch = curiosity.epoch;
      cursorSample = curiosity.epoch !== null && active ? {...cursor} : null;
    }
    const nextFocus = point(options.focus);
    if (nextFocus) nextFocus.kind = kind(options.focus.kind);
    const focusChanged = Boolean(nextFocus) !== Boolean(focus) || Boolean(nextFocus && focus && (
      nextFocus.kind !== focus.kind || Math.hypot(nextFocus.x - focus.x, nextFocus.y - focus.y) > .16
    ));
    if (focusChanged && nextFocus) { focusAge = 0; explicitReleaseAge = null; }
    if (focus && !nextFocus) explicitReleaseAge = 0;
    const releasingExplicit = explicitReleaseAge !== null;
    if (explicitReleaseAge !== null) {
      explicitReleaseAge = finite(explicitReleaseAge + step, 4.5);
      if (explicitReleaseAge >= 4.5) explicitReleaseAge = null;
    }
    if (focusAge !== null) {
      focusAge = finite(focusAge + step, 1);
      if (focusAge > .4) focusAge = null;
    }
    focus = nextFocus;
    const motionStep = paused && !focus && !releasingExplicit ? 0 : step;
    const ambient = ambientAt(phase), attention = cursorSample && cursorEpoch === curiosity.epoch ? curiosity.weight : 0;
    const target = focus ? {x: focus.x * .84, y: focus.y * .84}
      : cursorSample ? mix(ambient, {x: cursorSample.x * .88, y: cursorSample.y * .84}, attention) : ambient;
    const inputDirection = focus || (attention > 0 ? cursorSample : null);
    const inputKind = focus?.kind || (attention > 0 ? 'cursor' : null);
    const inputChanged = Boolean(inputDirection) !== Boolean(priorInput) || Boolean(inputDirection && priorInput && (
      Math.hypot(inputDirection.x - priorInput.x, inputDirection.y - priorInput.y) > 1e-9
    ));
    if(inputDirection&&(!fixationAnchor||inputKind!==fixationKind||Math.hypot(inputDirection.x-fixationAnchor.x,inputDirection.y-fixationAnchor.y)>.09)){
      fixationAge=0;fixationAnchor={x:inputDirection.x,y:inputDirection.y};fixationKind=inputKind;
    }
    if(!inputDirection){fixationAnchor=null;fixationKind=null;fixationAge=null;}
    else if(fixationAge!==null)fixationAge=Math.min(2.2,finite(fixationAge+motionStep,2.2));
    // With no actual input, the analytic dwell schedule is exact at a given
    // phase regardless of frame count. A released interaction eases home first.
    if (!inputDirection && !priorInput && engagement < 1e-8) { x = ambient.x; y = ambient.y; pupilX=ambient.x;pupilY=ambient.y; }
    else {
      // The small internal optic arrives first. The heavier housing follows,
      // giving directional motion depth rather than moving a flat dot alone.
      x=damp(x,target.x,6.8,motionStep);y=damp(y,target.y,6.8,motionStep);
      pupilX=damp(pupilX,target.x,17.5,motionStep);pupilY=damp(pupilY,target.y,17.5,motionStep);
    }
    const settle=fixationAge===null?0:smooth((fixationAge-.36)/.18)*(1-smooth((fixationAge-1.25)/.25));
    const bearing=Math.max(.15,Math.hypot(target.x,target.y));
    const correctionX=settle*(-Math.sign(target.x)*.020-target.y/bearing*.014);
    const correctionY=settle*(-Math.sign(target.y)*.016+target.x/bearing*.012);
    engagement = damp(engagement, focus ? 1 : attention * .82, 7.5, motionStep);
    if (engagement < 1e-10 && !inputDirection) engagement = 0;
    priorInput = inputDirection ? {...inputDirection} : null;
    const blink = Math.max(ambientBlink(phase), focusAge === null ? 0 : diaphragm(focusAge, .055, .018, .15) * .42);
    // The suspension follows the chosen look, not the raw pointer. Ambient
    // glances carry the complete luminous assembly; neutral dwell springs to
    // exact centre. The small rest bias belongs only to the internal optic.
    const ambientBody = {x: (ambient.x + .025) * 1.25, y: (ambient.y - .018) * 1.25};
    const bodyTarget = focus ? {x: focus.x * .82, y: focus.y * .82}
      : cursorSample ? mix(ambientBody, {x: cursorSample.x * .94, y: cursorSample.y * .94}, attention) : ambientBody;
    const body = carriage.update(motionStep, {focus: bodyTarget});
    const reach = clamp(focus ? .16 : attention * (.72 + .28 * Math.min(1, Math.hypot(cursorSample?.x || 0, cursorSample?.y || 0))));
    return {
      ...body,
      x: clamp(x, -1, 1), y: clamp(y, -1, 1),pupilX:clamp(pupilX+correctionX,-1,1),pupilY:clamp(pupilY+correctionY,-1,1), engagement: clamp(engagement), blink: clamp(blink),
      curiosity: focus ? 0 : attention, reach, stretchX: target.x, stretchY: target.y,
      focusKind: focus?.kind || (attention > .12 ? 'cursor' : 'ambient'), ambientPhase: phase,
      inputChanged,
    };
  }

  function snapshotMotion() {
    return {version: 4, carriage: carriage.snapshotMotion(), phase, x, y,pupilX,pupilY, engagement, cursorEpoch, cursorSample:cursorSample?{...cursorSample}:null, explicitReleaseAge,
      focus: focus ? {...focus} : null, focusAge, priorInput: priorInput ? {...priorInput} : null,
      fixationAnchor:fixationAnchor?{...fixationAnchor}:null,fixationAge,fixationKind};
  }

  return {update, snapshotMotion};
}
