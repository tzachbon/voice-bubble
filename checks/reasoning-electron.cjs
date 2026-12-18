'use strict';
// Run from the repo root with electron checks/reasoning-electron.cjs. No network or real credentials.
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const assert = require('node:assert/strict');
const fs = require('node:fs');
app.disableHardwareAcceleration();
app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'vb-reasoning-')));
setTimeout(() => { console.error('Settings check timed out'); app.exit(1); }, 15000);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show:false, width:540, height:646, frame:false,
    webPreferences:{ offscreen:true, preload:path.resolve('src/settings-preload.js') } });
  const read = script => win.webContents.executeJavaScript(script);
  const click = id => read(`byId('${id}').click()`);
  const savedRequest = Promise.withResolvers();
  ipcMain.handle('settings:get', () => ({
    ...require(path.resolve('src/logic')).DEFAULTS, serverUrl:'https://example.org/', hasKey:true,
    apiBase:'https://example.org/v1', model:'action', visionModel:'vision', isWindows:true,
    selection:true, computer:true, handsFree:true, allowDuringGames:true, editSelection:true,
  }));
  ipcMain.handle('settings:plan', (_, action) => ({
    connected:action === 'login', models:[{name:'Example',slug:'example'}],
  }));
  ipcMain.handle('settings:save', (_, values) => { savedRequest.resolve(values); return {ok:true}; });
  await win.loadFile(path.resolve('src/settings.html'));
  await read('document.fonts.ready.then(()=>true)');
  await read('new Promise(resolve=>{function ready(){if(!main.hidden) resolve(true); else setTimeout(ready,10)}ready()})');
  await click('providerTab');
  await click('configureModels');
  assert.ok(await read('!apiOptions.hidden && apiComputer.checked && !reasoning.hidden'));
  await click('chatSource');
  await read('new Promise(resolve=>{function ready(){if(!byId("signOut").disabled) resolve(true); else setTimeout(ready,10)}ready()})');
  assert.ok(await read('!signIn.hidden && apiComputer.checked && handsFree.checked'));
  await click('signIn');
  await read('new Promise(resolve=>{function ready(){if(!byId("signOut").disabled) resolve(true); else setTimeout(ready,10)}ready()})');
  await click('planVoice');
  await click('planComputer');
  assert.ok(await read('!apiComputer.checked && !handsFree.checked && !editSelection.checked && !allowDuringGames.checked'));
  await click('apiSource');
  assert.ok(await read('planComputer.checked && !apiComputer.checked'));
  await click('apiComputer');
  await click('next');
  const saved = await savedRequest.promise;
  assert.ok(saved.planVoice && !saved.planComputer && saved.planModel === 'example');
  assert.equal(saved.model, 'action');
  assert.equal(saved.key, '');
  assert.equal(saved.forget, false);
  assert.ok(await read('document.documentElement.scrollHeight <= innerHeight'));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
