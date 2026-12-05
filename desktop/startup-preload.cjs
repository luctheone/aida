'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const phases = new Set(['starting', 'opening-keychain', 'waiting-keychain', 'starting-memory', 'opening-workspace']);

// Read-only phase subscription. The splash has no invoke/send channel and no
// access to the main app's unlock, data-folder or other native capabilities.
contextBridge.exposeInMainWorld('aidaStartup', Object.freeze({
  onPhase(callback) {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('aida:startup-phase', (_event, phase) => {
      if (typeof phase === 'string' && phases.has(phase)) callback(phase);
    });
  }
}));
