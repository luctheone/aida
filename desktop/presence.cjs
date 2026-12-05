'use strict';

// Only the desktop wrapper can see a locked or sleeping Mac. A weak signal (idle input,
// an unsupported platform) is deliberately dropped instead of published, so the backend
// keeps saying "unknown" rather than claiming somebody is at the keyboard.
const SCREEN_STATES = ['awake', 'locked', 'asleep'];
const POLL_SECONDS = 15;
// A short threshold only needs to catch a lock; the backend's own activity clock decides
// whether a person who is simply not typing counts as unattended.
const IDLE_THRESHOLD_SECONDS = 30;

function idleStateToScreen(value) {
  if (value === 'locked') return 'locked';
  if (value === 'active') return 'awake';
  return null;
}

function createPresenceMonitor({ powerMonitor, report, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
  let state = null, timer = null, attached = null;
  const publish = next => {
    if (!attached || !SCREEN_STATES.includes(next) || next === state) return;
    state = next;
    report?.(state);
  };
  const poll = () => {
    let value = null;
    try { value = powerMonitor?.getSystemIdleState?.(IDLE_THRESHOLD_SECONDS) ?? null; } catch { value = null; }
    publish(idleStateToScreen(value));
  };
  return {
    state: () => state,
    start() {
      if (!powerMonitor || attached) return;
      attached = {
        'lock-screen': () => publish('locked'),
        'unlock-screen': () => publish('awake'),
        'suspend': () => publish('asleep'),
        'resume': poll,
      };
      Object.entries(attached).forEach(([name, handler]) => powerMonitor.on?.(name, handler));
      poll();
      timer = setIntervalImpl(poll, POLL_SECONDS * 1000);
    },
    stop() {
      Object.entries(attached || {}).forEach(([name, handler]) => powerMonitor?.off?.(name, handler));
      attached = null;
      if (timer) clearIntervalImpl(timer);
      timer = null;
    },
  };
}

module.exports = { SCREEN_STATES, createPresenceMonitor, idleStateToScreen };
