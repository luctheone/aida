'use strict';
(() => {
  const copy = {
    starting: ['Opening your private workspace', 'Preparing AIDA on this Mac.', 'Your memory stays on this Mac.'],
    'opening-keychain': ['Finishing a one-time upgrade', 'Moving AIDA’s existing access key to local automatic access.', 'Your existing memory is preserved. Normal launches will not use Keychain.'],
    'waiting-keychain': ['Finishing a one-time upgrade', 'macOS is holding the transfer of AIDA’s existing access key.', 'If macOS asks, complete its Keychain prompt directly on your Mac. Never enter your Mac password in AIDA or a chat.'],
    'starting-memory': ['Opening your memory', 'Starting the local memory service.', 'Your data stays on this Mac.'],
    'opening-workspace': ['Preparing your workspace', 'Your memory is available. Loading your board.', 'Your data stays on this Mac.']
  };
  window.aidaStartup?.onPhase(phase => {
    if (typeof phase !== 'string' || !Object.hasOwn(copy, phase)) return;
    const next = copy[phase];
    document.getElementById('phase-title').textContent = next[0];
    document.getElementById('phase-detail').textContent = next[1];
    document.getElementById('phase-note').textContent = next[2];
    document.documentElement.dataset.phase = phase;
  });
})();
