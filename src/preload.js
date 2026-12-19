'use strict';
// The only API exposed to the remote bubble page.
const { contextBridge, ipcRenderer } = require('electron');

// Only a show from main or a genuine start/resume click can authorize one paid offer.
let canStartLive = false;
window.addEventListener('click', event => {
  if (event.isTrusted && event.target.closest?.('.orb, .pause, .active') &&
      ['error', 'paused', 'disconnected'].includes(document.querySelector('.bubble')?.dataset.state)) canStartLive = true;
}, true);
const showCbs = [];
const hideCbs = [];

ipcRenderer.on('bubble:show', () => {
  canStartLive = true;
  for (const cb of showCbs) { try { cb(); } catch (e) { console.error(e); } }
});

// Main waits for the ack (or a short timeout) before hiding, so the page can release the mic first.
ipcRenderer.on('bubble:hide', async () => {
  canStartLive = false;
  await Promise.allSettled(hideCbs.map(async (cb) => cb()));
  ipcRenderer.send('bubble:hidden');
});

contextBridge.exposeInMainWorld('bubble', {
  onShow: (cb) => { if (typeof cb === 'function') showCbs.push(cb); },
  onHide: (cb) => { if (typeof cb === 'function') hideCbs.push(cb); },
  hide: () => ipcRenderer.send('bubble:request-hide'),
  openSettings: () => ipcRenderer.send('bubble:settings'),
  layout: (count, compact, result) => ipcRenderer.send('bubble:layout', count, compact, result),
  voiceReady: (token,allow) => ipcRenderer.send('bubble:ready',token,allow),
  timing: (token,event) => ipcRenderer.send('bubble:metric',token,event),
  openResult: (token,id) => ipcRenderer.send('bubble:result',token,id),
  onSelection: cb => ipcRenderer.on('bubble:selection-info', (_, token, info, previous) => cb(token, info, previous)),
  takeSelection: (token, revision, request) => ipcRenderer.invoke('bubble:selection', token, revision, request),
  replaceSelection: (token, id, text) => ipcRenderer.invoke('bubble:replace', token, id, text),
  compact: value => ipcRenderer.send('bubble:compact', value),
  onCodexTask: cb => ipcRenderer.on('bubble:codex-task', (_,token,id,mode,outcome,detail)=>cb(token,id,mode,outcome,detail)),
  codexMute: (token,muted) => ipcRenderer.send('bubble:codex-mute',token,muted),
  onProgress: cb => ipcRenderer.on('bubble:progress', (_, token, id, phase) => cb(token, id, phase)),
  suggest: (token, text) => ipcRenderer.send('bubble:suggest', token, text),
  onReview: cb => ipcRenderer.on('bubble:review', (_, token, pending = true) => cb(token, pending)),
  reason: (token,id,packet) => ipcRenderer.send('bubble:reason',token,id,packet),
  onReason: cb => ipcRenderer.on('bubble:reason-result',(_,token,id,part)=>cb(token,id,part)),
  liveUsage: (token, seconds) => ipcRenderer.send('bubble:usage', token, seconds),
  liveAnswer: (token, offer) => {
    if (!canStartLive) return Promise.resolve(null);
    canStartLive = false;
    return ipcRenderer.invoke('bubble:live', token, offer);
  },
  beginSession: () => ipcRenderer.invoke('bubble:begin'),
  recordStart: token => ipcRenderer.invoke('bubble:record-start',token),
  recordChunk: (token,bytes) => ipcRenderer.invoke('bubble:audio',token,bytes),
  recordStop: token => ipcRenderer.send('bubble:record-stop',token),
  onStopRecorder: cb => ipcRenderer.on('bubble:stop-recorder',(_,token)=>cb(token)),
  endSession: (token) => {
    canStartLive = false;
    ipcRenderer.send('bubble:end', token);
  },
  request: (token, request) => ipcRenderer.invoke('bubble:task', token, request),
  cancelTask: (token,id) => ipcRenderer.send('bubble:cancel-task',token,id),
  transcript: (token, role, text) => ipcRenderer.send('bubble:transcript', token, role, text),
  metric: (token, event, ms) => ipcRenderer.send('bubble:metric', token, event, ms),
});
