'use strict';
// Local settings window only. Never loaded into the remote bubble page.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('settings', {
  get: () => ipcRenderer.invoke('settings:get'),
  check: (url) => ipcRenderer.invoke('settings:check', url),
  save: (values) => ipcRenderer.invoke('settings:save', values),
  start: () => ipcRenderer.send('settings:start'),
});
