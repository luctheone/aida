'use strict';

// Only fixed phase names cross the boot-window boundary. No error, path,
// credential, source content or backend payload belongs in this channel.
const PHASES = new Set(['starting', 'opening-keychain', 'waiting-keychain', 'starting-memory', 'opening-workspace']);

function createStartupProgress(publish, { schedule = setTimeout, cancel = clearTimeout, waitMs = 8000 } = {}) {
  let timer = null;
  let disposed = false;
  function clearWait() {
    if (timer !== null) cancel(timer);
    timer = null;
  }
  return Object.freeze({
    set(phase) {
      if (!PHASES.has(phase)) throw new TypeError('Unknown startup phase.');
      if (disposed) return;
      clearWait();
      publish(phase);
      if (phase === 'opening-keychain') {
        timer = schedule(() => {
          timer = null;
          if (!disposed) publish('waiting-keychain');
        }, waitMs);
        timer?.unref?.();
      }
    },
    dispose() { disposed = true; clearWait(); }
  });
}

module.exports = { createStartupProgress };
