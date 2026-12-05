'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const NAME = /^[A-Za-z]{1,24}$/;

// A page can only ask for a declared desktop action, and only with a plain data payload. Nothing
// workbench action accepts a path, a command line or a URL. The separate login action is
// restricted to official HTTPS sign-in origins again in the main process.
function safeData(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Desktop action data must be an object.');
  const clean = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && item.length <= 4096) clean[key] = item;
    else if (typeof item === 'number' && Number.isFinite(item)) clean[key] = item;
    else if (typeof item === 'boolean') clean[key] = item;
  }
  return clean;
}

contextBridge.exposeInMainWorld('aidaDesktop', Object.freeze({
  isNative: true,
  version: '0.2.0',
  unlock: () => ipcRenderer.invoke('aida:unlock'),
  revealDataFolder: () => ipcRenderer.invoke('aida:reveal-data'),
  openCodexLogin: url => ipcRenderer.invoke('aida:codex-login', url),
  openGoogleLogin: () => ipcRenderer.invoke('aida:google-login'),
  copyCodexCode: details => ipcRenderer.invoke('aida:codex-code-copy', details),
  companionStatus: () => ipcRenderer.invoke('aida:companion-status'),
  setCompanionEnabled: value => ipcRenderer.invoke('aida:companion-enabled',value),
  updateCompanion: value => ipcRenderer.invoke('aida:companion-update',value),
  onCompanionStatus: callback => {
    if(typeof callback!=='function')throw new TypeError('A callback is required.');
    const listener=(_event,status)=>callback(status);
    ipcRenderer.on('aida:companion-status',listener);
    return()=>ipcRenderer.removeListener('aida:companion-status',listener);
  },
  workbench: (name, payload) => {
    if (typeof name !== 'string' || !NAME.test(name)) throw new TypeError('Unknown desktop action.');
    return ipcRenderer.invoke('aida:workbench', name, safeData(payload));
  },
  nativeStatus: () => ipcRenderer.invoke('aida:workbench', 'nativeStatus', {}),
  onWorkbenchState: callback => {
    if (typeof callback !== 'function') throw new TypeError('A callback is required.');
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('aida:workbench-state', listener);
    return () => ipcRenderer.removeListener('aida:workbench-state', listener);
  },
}));
