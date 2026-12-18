'use strict';
// The only API exposed to the remote bubble page.
const { contextBridge, ipcRenderer } = require('electron');

const showCbs = [];
const hideCbs = [];

ipcRenderer.on('bubble:show', () => {
  for (const cb of showCbs) { try { cb(); } catch (e) { console.error(e); } }
});

// Main waits for the ack (or a short timeout) before hiding, so the page can release the mic first.
ipcRenderer.on('bubble:hide', async () => {
  await Promise.allSettled(hideCbs.map(async (cb) => cb()));
  ipcRenderer.send('bubble:hidden');
});

contextBridge.exposeInMainWorld('bubble', {
  onShow: (cb) => { if (typeof cb === 'function') showCbs.push(cb); },
  onHide: (cb) => { if (typeof cb === 'function') hideCbs.push(cb); },
  hide: () => ipcRenderer.send('bubble:request-hide'),
  openSettings: () => ipcRenderer.send('bubble:settings'),
  layout: (count, compact) => ipcRenderer.send('bubble:layout', count, compact),
  onSelection: cb => ipcRenderer.on('bubble:selection-info', (_, token, info, previous) => cb(token, info, previous)),
  takeSelection: (token, revision, request) => ipcRenderer.invoke('bubble:selection', token, revision, request),
  replaceSelection: (token, id, text) => ipcRenderer.invoke('bubble:replace', token, id, text),
  compact: value => ipcRenderer.send('bubble:compact', value),
  onProgress: cb => ipcRenderer.on('bubble:progress', (_, token, id, phase) => cb(token, id, phase)),
  suggest: (token, text) => ipcRenderer.send('bubble:suggest', token, text),
  onReview: cb => ipcRenderer.on('bubble:review', (_, token, pending = true) => cb(token, pending)),
  beginSession: () => ipcRenderer.invoke('bubble:begin'),
  endSession: (token) => ipcRenderer.send('bubble:end', token),
  request: (token, request) => ipcRenderer.invoke('bubble:task', token, request),
  transcript: (token, role, text) => ipcRenderer.send('bubble:transcript', token, role, text),
  metric: (token, event, ms) => ipcRenderer.send('bubble:metric', token, event, ms),
});
