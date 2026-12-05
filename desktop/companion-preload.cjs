'use strict';
const {contextBridge,ipcRenderer}=require('electron');

contextBridge.exposeInMainWorld('aidaCompanion',Object.freeze({
  state:()=>ipcRenderer.invoke('aida:companion-state'),
  onState:callback=>{
    if(typeof callback!=='function')throw new TypeError('A callback is required.');
    const listener=(_event,state)=>callback(state);
    ipcRenderer.on('aida:companion-public-state',listener);
    return()=>ipcRenderer.removeListener('aida:companion-public-state',listener);
  },
  openMain:()=>ipcRenderer.invoke('aida:companion-open'),
  menu:()=>ipcRenderer.invoke('aida:companion-menu'),
  beginDrag:()=>ipcRenderer.invoke('aida:companion-drag-start'),
  drag:()=>ipcRenderer.send('aida:companion-drag'),
  endDrag:()=>ipcRenderer.invoke('aida:companion-drag-end')
}));
