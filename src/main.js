'use strict';
const path = require('node:path');
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, screen, session, systemPreferences } = require('electron');
const { DEFAULTS, parseServerUrl, bubbleUrl, sameOrigin, allowPermission, loadSettings, saveSettings } = require('./logic');

const SIZE = 260;
const MARGIN = 24;
const HIDE_ACK_TIMEOUT_MS = 800;
const isMac = process.platform === 'darwin';

const log = (...a) => console.log('[voice-bubble]', ...a);

if (!app.requestSingleInstanceLock()) app.exit(0);

let settingsFile;
let settings = { ...DEFAULTS };
let origin = null; // the only origin the bubble may load, navigate to or get the mic for
let startupError = '';
let tray = null;
let bubble = null;
let settingsWin = null;
let state = 'hidden'; // 'hidden' | 'shown' | 'hiding'
let askedMic = false;

function setOrigin() {
  try { origin = parseServerUrl(settings.serverUrl).origin; } catch { origin = null; }
}

function applyLoginItem() {
  // Only packaged builds: in dev, execPath is the bare electron binary.
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: settings.launchAtLogin });
}

function registerHotkey(accelerator) {
  globalShortcut.unregisterAll();
  try {
    if (globalShortcut.register(accelerator, toggleBubble)) return true;
  } catch { /* invalid accelerator */ }
  return false;
}

// ---- bubble window -------------------------------------------------------

function bubbleSession() {
  const ses = session.fromPartition('persist:bubble');
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(allowPermission(permission, details.requestingUrl, details.mediaTypes, origin));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) =>
    allowPermission(permission, requestingOrigin, [details.mediaType], origin));
  ses.setDevicePermissionHandler(() => false);
  return ses;
}

function createBubble() {
  bubble = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: true,
    webPreferences: {
      session: bubbleSession(),
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  bubble.setAlwaysOnTop(true, 'floating');
  const wc = bubble.webContents;
  // Top-level navigations and redirects must stay on the configured origin.
  const guard = (e) => { if (e.isMainFrame && !sameOrigin(e.url, origin)) { e.preventDefault(); log('blocked navigation to', e.url); } };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  // ponytail: all popups denied, even same-origin. Add a same-origin allow when a page needs one.
  wc.setWindowOpenHandler(({ url }) => { log('blocked window.open', url); return { action: 'deny' }; });
  wc.on('did-finish-load', () => { log('page loaded', wc.getURL()); if (state === 'shown') wc.send('bubble:show'); });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => { if (isMainFrame) log('page failed', code, desc, url); });
  bubble.on('close', (e) => { if (!app.isQuitting) { e.preventDefault(); hideBubble(); } });
  loadBubblePage();
}

function loadBubblePage() {
  const url = bubbleUrl(settings.serverUrl).href;
  log('loading', url);
  bubble.loadURL(url).catch(() => { /* reported by did-fail-load */ });
}

async function showBubble() {
  if (!origin) return openSettings();
  if (!bubble) createBubble();
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  bubble.setBounds({ x: area.x + area.width - SIZE - MARGIN, y: area.y + area.height - SIZE - MARGIN, width: SIZE, height: SIZE });
  if (isMac && !askedMic) {
    askedMic = true;
    await systemPreferences.askForMediaAccess('microphone');
  }
  state = 'shown';
  bubble.show();
  if (isMac) app.focus({ steal: true });
  bubble.focus();
  if (!bubble.webContents.isLoading()) bubble.webContents.send('bubble:show');
  log('bubble shown');
}

// Tell the page first, wait for it to release the mic (or time out), then hide.
function hideBubble() {
  if (!bubble || state !== 'shown') return Promise.resolve();
  state = 'hiding';
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      ipcMain.removeListener('bubble:hidden', onAck);
      bubble.hide();
      state = 'hidden';
      log('bubble hidden');
      resolve();
    };
    const onAck = (e) => { if (e.sender === bubble.webContents) done(); };
    const timer = setTimeout(done, HIDE_ACK_TIMEOUT_MS);
    ipcMain.on('bubble:hidden', onAck);
    bubble.webContents.send('bubble:hide');
  });
}

function toggleBubble() {
  if (state === 'shown') hideBubble();
  else if (state === 'hidden') showBubble();
}

ipcMain.on('bubble:request-hide', (e) => { if (bubble && e.sender === bubble.webContents) hideBubble(); });

// ---- settings window -----------------------------------------------------

function openSettings() {
  if (settingsWin) return settingsWin.focus();
  settingsWin = new BrowserWindow({
    width: 420,
    height: 300,
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: 'Voice Bubble Settings',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'settings-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  settingsWin.webContents.on('will-navigate', (e) => e.preventDefault());
  settingsWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  settingsWin.on('closed', () => { settingsWin = null; });
  settingsWin.loadFile(path.join(__dirname, 'settings.html'));
  log('settings window opened');
}

const fromSettings = (e) => settingsWin && e.sender === settingsWin.webContents;

ipcMain.handle('settings:get', (e) => (fromSettings(e) ? { ...settings, error: startupError } : null));

ipcMain.handle('settings:save', async (e, values) => {
  if (!fromSettings(e)) return { ok: false, error: 'Not allowed' };
  let serverUrl;
  try {
    serverUrl = parseServerUrl(values?.serverUrl).href;
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const hotkey = String(values?.hotkey ?? '').trim();
  if (!registerHotkey(hotkey)) {
    registerHotkey(settings.hotkey);
    return { ok: false, error: `Could not register the hotkey "${hotkey}". It may be invalid or used by another app.` };
  }
  const urlChanged = serverUrl !== settings.serverUrl;
  settings = { ...settings, serverUrl, hotkey };
  saveSettings(settingsFile, settings);
  setOrigin();
  applyLoginItem();
  startupError = '';
  if (urlChanged && bubble) { await hideBubble(); loadBubblePage(); }
  if (!bubble) createBubble();
  buildTrayMenu();
  settingsWin?.close();
  log('settings saved');
  return { ok: true };
});

// ---- tray ----------------------------------------------------------------

function buildTrayMenu() {
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Settings', click: openSettings },
    {
      label: 'Launch at login',
      type: 'checkbox',
      checked: settings.launchAtLogin,
      click: (item) => {
        settings = { ...settings, launchAtLogin: item.checked };
        saveSettings(settingsFile, settings);
        applyLoginItem();
      },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
}

// ---- lifecycle -----------------------------------------------------------

app.on('second-instance', openSettings);
app.on('window-all-closed', () => { /* stay in the tray */ });
app.on('before-quit', () => { app.isQuitting = true; });
app.on('will-quit', () => globalShortcut.unregisterAll());

app.whenReady().then(() => {
  if (isMac) app.dock.hide();
  settingsFile = path.join(app.getPath('userData'), 'settings.json');
  settings = loadSettings(settingsFile);
  setOrigin();

  tray = new Tray(path.join(__dirname, '..', 'assets', 'trayTemplate.png'));
  tray.setToolTip('Voice Bubble');
  buildTrayMenu();
  log('tray ready');

  if (!registerHotkey(settings.hotkey)) {
    startupError = `Could not register the hotkey "${settings.hotkey}". Pick another one.`;
    log(startupError);
  } else {
    log('hotkey registered', settings.hotkey);
  }

  if (!origin) return openSettings(); // first run
  applyLoginItem();
  createBubble();
  if (startupError) openSettings();
});
