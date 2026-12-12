const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  floatball: {
    toggle: () => ipcRenderer.invoke('floatball:toggle'),
    showMain: () => ipcRenderer.invoke('floatball:showMain'),
    pauseAll: () => ipcRenderer.invoke('download:pauseAll'),
  },
  download: {
    getActiveCount: () => ipcRenderer.invoke('download:getActiveCount'),
    onCount: cb => { ipcRenderer.on('download:count', (_event, value) => cb(value)); },
  },
});
