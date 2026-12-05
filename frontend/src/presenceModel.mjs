// The wrapper reports screen and lid observations; a value it never sent stays "not
// reported" instead of becoming a claim about this Mac.

const SCREEN_LABELS = { awake: 'Screen unlocked', locked: 'Screen locked', asleep: 'Asleep' };
const NOT_REPORTED = 'Not reported';

export function describePresence(status = {}, deployed = false) {
  const attended = status.attended !== false;
  const screen = SCREEN_LABELS[status.screen] || NOT_REPORTED;
  const lid = status.lid === true ? 'Open' : status.lid === false ? 'Closed' : NOT_REPORTED;
  const label = deployed ? (attended ? 'This session is open' : 'Session idle') : attended ? 'At this Mac'
    : status.screen === 'locked' ? 'Screen locked'
      : status.screen === 'asleep' ? 'Asleep'
        : status.lid === false ? 'Lid closed'
          : 'Unattended';
  const shared = status.shared || {};
  return { attended, label, screen, lid, reason: status.reason || '', shared,
    surfaces: Object.keys(shared).filter(surface => shared[surface]) };
}

export const PRESENCE_POLICY = [
  'A run keeps answering while you are away. The moment the screen locks, the lid closes or nothing has been opened for three minutes, its command, browser and window tools are withdrawn.',
  'An approval waits for you. If it is never answered it expires, and the responder is told you did not act — it never runs on a timer.',
  'AIDA does not change sleep, display or power settings. A keep-awake app can hold an in-flight answer open; it cannot unlock your screen or return your tool access.',
  'Quitting AIDA stops every run. Nothing carries on after the app is closed, and the encrypted vault stays closed with it.',
];
