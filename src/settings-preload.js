'use strict';
// Local settings window only. Never loaded into the remote bubble page.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('settings', {
  onPersonal: cb => ipcRenderer.on('settings:personal', (_, data) => cb(data)),
  dismiss: (key, text) => ipcRenderer.send('settings:dismiss', key, text),
  plan: action => ipcRenderer.invoke('settings:plan',action),
  liveUsage: () => ipcRenderer.invoke('settings:live-usage'),
  get: () => ipcRenderer.invoke('settings:get'),
  previewOpacity: (value) => ipcRenderer.send('settings:opacity', value),
  check: (url) => ipcRenderer.invoke('settings:check', url),
  save: (values) => ipcRenderer.invoke('settings:save', values),
  start: () => ipcRenderer.send('settings:start'),
});
