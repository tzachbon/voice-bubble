'use strict';
const path = require('node:path');
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, screen, session, systemPreferences } = require('electron');
const { DEFAULTS, preferences, keepAccess, freefallProvider: normalizeFreefallProvider, freefallEnabled, parseServerUrl, bubbleUrl, checkServer, sameOrigin, allowPermission, loadSettings, saveSettings } = require('./logic');
const { voiceSettings, liveAnswer } = require('./live');
const { localAgent, provider } = require('./device');
const { checkGames } = require('./agent');
const { watchSelection, nativeReader } = require('./selection');
const { diagnostics, temporaryTranscript } = require('./diagnostics');

const SIZE = 260;
const MARGIN = 24;
const HIDE_ACK_TIMEOUT_MS = 800;
const isMac = process.platform === 'darwin';

let reports, transcript, recording;
const log = event => {
  reports?.record(event);
  console.log('[voice-bubble]', event);
};

if (!app.requestSingleInstanceLock()) app.exit(0);

const {chatGPT,reasoningSession} = require('./chatgpt');
let settingsFile, plan, meter;
function account() {
  if (!plan) plan = chatGPT(path.join(app.getPath('userData'),'chatgpt.json'),
    require('electron').safeStorage, url=>require('electron').shell.openExternal(url));
  return plan;
}
let settings = { ...DEFAULTS };
let origin = null; // the only origin the bubble may load, navigate to or get the mic for
let startupError = '';
let tray = null;
let bubble = null;
let settingsWin = null;
let onboarding = false;
let state = 'hidden'; // 'hidden' | 'shown' | 'hiding'
let askedMic = false;
let device, desktopTasks, screenContext;
const resultCard=require('./result-card')(require('electron'));
const localOrigin='https://voice-bubble.invalid';
const localPage=()=>!settings.serverUrl && ['live','codex'].includes(settings.voice);
const pageUrl=()=>localPage()?localOrigin+'/index.html':bubbleUrl(settings.serverUrl).href;
function stopTasks() { screenContext?.clear();screenContext=null;desktopTasks?.close(); desktopTasks=null; }
let liveStartAllowed = false;
const { suggestion } = require('./draft');
let pendingMemory = '';
let latestDraft = '';
const drafts=require('./working-drafts').workingDrafts(text=>{
  latestDraft=text;
  if (!text)resultCard.close();
  notifyPersonal();
});
function notifyPersonal() {
  settingsWin?.webContents.send('settings:personal', { pendingMemory, latestDraft });
}

let standbyReader;
function prepareReader() {
  if (app.isQuitting || !settings.selection || !origin) {
    standbyReader?.stop();
    standbyReader = null;
  } else if (!device && !standbyReader && process.platform === 'win32') {
    standbyReader = nativeReader('win32');
    standbyReader.warm();
  }
}

function endDevice() {
  resultCard.close();
  screenContext?.clear();
  desktopTasks?.forgetScreen();
  recording?.finish();
  if (device) reports.record('session ended');
  device?.reasoning?.stop();
  if (device?.live && !device.codex) meter.end(device.token);
  if (device?.codex && !device.live) device.codex.cancel();
  device?.live?.abort();
  device?.selection?.stop();
  device?.end?.();
  device = null;
  prepareReader();
}

function setOrigin() {
  if (localPage()) { origin=localOrigin; return; }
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
  const ses = session.fromPartition(localPage()?'bubble-direct':'persist:bubble');
  if (localPage() && !ses.directPageRegistered) {
    ses.directPageRegistered=true;
    ses.protocol.handle('https',request=>{
      const url=new URL(request.url);
      const files={'/index.html':'text/html','/direct.js':'text/javascript','/direct.css':'text/css'};
      if (url.origin!==localOrigin || !Object.hasOwn(files,url.pathname) || request.method!=='GET') return new Response(null,{status:403});
      const bytes=require('node:fs').readFileSync(path.join(__dirname,'direct',url.pathname.slice(1)));
      return new Response(bytes,{headers:{'Content-Type':files[url.pathname]+'; charset=utf-8',
        'Content-Security-Policy':"default-src 'none'; style-src 'self'; script-src 'self'; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}});
    });
  }
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(allowPermission(permission, details.requestingUrl, details.mediaTypes, origin));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) =>
    allowPermission(permission, requestingOrigin, [details.mediaType], origin));
  // An older server page may always POST /start. Never let that silently switch a Live call.
  ses.webRequest.onBeforeRequest((details, done) => {
    done({cancel: settings.voice !== 'self' && details.method === 'POST' &&
      sameOrigin(details.url, origin) && new URL(details.url).pathname.endsWith('/start')});
  });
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
    movable: true,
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
  bubble.setAlwaysOnTop(true, 'screen-saver');
  if (isMac) bubble.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  bubble.setOpacity(settings.opacity / 100);
  const wc = bubble.webContents;
  wc.on('did-start-navigation', () => {stopTasks();endDevice();});
  wc.on('render-process-gone', stopTasks);
  wc.on('render-process-gone', endDevice);
  // Top-level navigations and redirects must stay on the configured origin.
  const guard = (e) => { if (e.isMainFrame && !sameOrigin(e.url, origin)) { e.preventDefault(); log('blocked navigation to'); } };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  // ponytail: all popups denied, even same-origin. Add a same-origin allow when a page needs one.
  wc.setWindowOpenHandler(() => { log('blocked window.open'); return { action: 'deny' }; });
  wc.on('did-finish-load', () => { log('page loaded'); if (state === 'shown' && (settings.voice === 'self' || liveStartAllowed)) wc.send('bubble:show'); });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => { if (isMainFrame) log('page failed'); });
  bubble.on('close', (e) => { if (!app.isQuitting) { e.preventDefault(); hideBubble(); } });
  loadBubblePage();
}

function loadBubblePage() {
  const url = pageUrl();
  log('loading');
  bubble.loadURL(url).catch(() => { /* reported by did-fail-load */ });
}

async function showBubble() {
  if (!origin) return openSettings();
  if (onboarding) settingsWin?.close();
  if (!bubble) createBubble();
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  bubble.setBounds({ x: area.x + area.width - SIZE - MARGIN, y: area.y + area.height - SIZE - MARGIN, width: SIZE, height: SIZE });
  if (isMac && !askedMic) {
    askedMic = true;
    await systemPreferences.askForMediaAccess('microphone');
  }
  state = 'shown';
  liveStartAllowed = true;
  bubble.setAlwaysOnTop(true, 'screen-saver');
  if (settings.selection || settings.voice==='codex') bubble.showInactive();
  else {
    bubble.show();
    if (isMac) app.focus({ steal: true });
    bubble.focus();
  }
  if (!bubble.webContents.isLoading()) bubble.webContents.send('bubble:show');
  log('bubble shown');
}

// Tell the page first, wait for it to release the mic (or time out), then hide.
function hideBubble() {
  if (!bubble || state !== 'shown') return Promise.resolve();
  state = 'hiding';
  stopTasks();
  liveStartAllowed = false;
  endDevice();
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

function trustedPage(wc, frame) {
  return state === 'shown' && bubble?.isVisible() && wc === bubble.webContents && !!frame
    && frame === wc.mainFrame && frame.url === pageUrl();
}
ipcMain.handle('bubble:record-start',(e,token)=>{
  if (!device?.recordable || device.token !== token || !trustedPage(e.sender,e.senderFrame)) return false;
  device.recordable = false;
  return recording.begin(token,e.senderFrame);
});
ipcMain.handle('bubble:audio',(e,token,bytes)=>{
  if (!recording?.owns(token,e.senderFrame) || e.sender !== bubble?.webContents ||
      e.senderFrame !== e.sender.mainFrame || e.senderFrame.url !== pageUrl() ||
      !(recording.closing || (device?.token===token && trustedPage(e.sender,e.senderFrame)))) return false;
  return recording.write(token,e.senderFrame,bytes);
});
ipcMain.on('bubble:record-stop',(e,token)=>{
  if (recording?.owns(token,e.senderFrame)) recording.stop();
});
ipcMain.on('bubble:settings', (e) => {
  if (trustedPage(e.sender, e.senderFrame)) openSettings();
});
ipcMain.on('bubble:layout', (e, count, compact, result) => {
  if (!trustedPage(e.sender, e.senderFrame) || !Number.isInteger(count) || count < 0 || count > 3) return;
  const bounds = bubble.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const width = Math.min(area.width, 404 + (count ? 21 + 26 * count : 0));
  const height = Math.min(area.height, (compact === true ? 134 : SIZE) + (result===true?128:0));
  bubble.setBounds({ x: Math.max(area.x, Math.min(area.x + area.width, bounds.x + bounds.width) - width),
    y: Math.max(area.y, Math.min(area.y + area.height, bounds.y + bounds.height) - height), width, height });
});
ipcMain.handle('bubble:selection', async (e, token, revision, request) => {
  if (device?.codex || !device?.selection || token !== device.token || !trustedPage(e.sender, e.senderFrame)) return null;
  const current = device;
  const started = Date.now();
  const result = await current.selection.take(revision, settings.voice !== 'live' && settings.editSelection ? request || {} : {});
  reports.record(result ? 'selection read' : 'selection unavailable', Date.now() - started);
  return device === current && trustedPage(e.sender, e.senderFrame) ? result : null;
});
ipcMain.handle('bubble:replace', async (e, token, id, text) => {
  const current = device;
  const allowed = () => current?.selection && current === device && current.token === token &&
    settings.voice === 'self' && settings.editSelection && settings.handsFree && settings.computer && trustedPage(e.sender, e.senderFrame);
  if (!allowed()) return false;
  return current.selection.replace(id, text, settings.allowDuringGames ? null : checkGames);
});
ipcMain.on('bubble:compact', (e, compact) => {
  if (!trustedPage(e.sender, e.senderFrame)) return;
  const bounds = bubble.getBounds();
  const height = compact === true ? 116 : SIZE;
  const area = screen.getDisplayMatching(bounds).workArea;
  bubble.setBounds({ ...bounds, y: Math.max(area.y, bounds.y + bounds.height - height), height });
});
ipcMain.on('bubble:suggest', (e, token, text) => {
  if (!device || device.codex || device.token !== token || !trustedPage(e.sender, e.senderFrame)) return;
  const candidate = suggestion(text);
  if (!candidate || pendingMemory || settings.memory.split('\n').includes(candidate)) return;
  pendingMemory = candidate;
  notifyPersonal();
  e.sender.send('bubble:review', token);
});
ipcMain.handle('bubble:begin', ({ sender, senderFrame }) => {
  if (!trustedPage(sender, senderFrame)) return null;
  endDevice();
  const current = () => device === session && trustedPage(sender, senderFrame);
  const freefallActive = freefallEnabled(settings, process.platform);
  const chatAccount = settings.planComputer || (freefallActive && settings.freefallProvider === 'chatgpt') ? account() : null;
  if (freefallActive && !desktopTasks) {
    const runtimeSettings=settings;
    const browserContext={};
    const authorized=()=>desktopTasks===runtime && trustedPage(sender,senderFrame) && !app.isQuitting;
    if (settings.voice==='codex') screenContext=require('./screen-context').createScreenContext(
      require('electron'),bubble,runtimeSettings,()=>authorized() && !!device?.codex && !device.muted);
    const lane=()=>localAgent(require('electron'),bubble,runtimeSettings,authorized,{
      withRestore:(signal,capture)=>runtime.withRestore(signal,capture),
      plan:chatAccount,reports,drafts,browserContext,screenContext,onProgress:(_,id,phase)=>runtime.progress(id,phase),
    });
    const runtime=require('./orchestrator').orchestrator({worker:lane(),read:lane(),current:authorized,
      onProgress:(id,phase)=>{
        if (authorized() && device) sender.send('bubble:progress',device.token,id,phase);
      },
      describe:async(task,signal)=>{
        const {askFreefall}=require('./freefall-provider');
        const answer=await askFreefall({settings:runtimeSettings,chatAccount,safeStorage:require('electron').safeStorage,
          signal,messages:[{role:'system',content:'Describe the explicit user request as JSON only: {"app":"target app or site","goal":"'+require('./orchestrator').goals.join('|')+'","subject":"short title, or current for the current player"}. Supply one goal from those options. Use play/resume/pause for playback, even with navigation. If unclear return {}. Never invent permission or send.'},{role:'user',content:task}]});
        return JSON.parse(answer);
      },
      metric:(event,ms)=>reports.record(event,ms)});
    desktopTasks=runtime;
  }
  const session = localAgent(require('electron'), bubble, settings, current, {
      plan: chatAccount, reports, drafts, onProgress: (token, id, phase) => sender.send('bubble:progress', token, id, phase),
    });
  if (settings.planVoice && settings.voice === 'self') {
    session.reasoning = reasoningSession(account(),settings.planModel,
      () => device === session && trustedPage(sender,senderFrame),
      (id,part) => sender.send('bubble:reason-result',session.token,id,part));
  }
  session.drafts = drafts;
  session.metric=(name,ms)=>reports.record(name,ms);
  recording?.stop();
  session.recordable = !!recording?.armed;
  device = session;
  if (settings.selection && (settings.voice !== 'live' || settings.liveSelection) && ['win32','darwin'].includes(process.platform)) {
    session.selection = watchSelection((info, previous) => {
      session.revision = info?.revision ?? previous;
      if (current()) sender.send('bubble:selection-info', session.token, info, previous);
    }, standbyReader);
    standbyReader = null;
  }
  reports.record('session started');
  const instructions = [settings.instructions, settings.displayName && 'Preferred name: ' + settings.displayName,
    settings.memory && 'Approved preferences:\n' + settings.memory].filter(Boolean).join('\n');
  if (settings.voice === 'codex') {
    session.resultJobs=new Set();
    session.showDraft=id=>{
      if(current() && !session.muted && bubble?.isVisible())resultCard.open(bubble,()=>drafts.get(id));
    };
    session.codex = require('./codex-tools').codexTools(session,settings,current,
      (id,mode,outcome,detail) => {
        if (!current())return;
        if(detail?.hasDraft)session.resultJobs.add(id);
        sender.send('bubble:codex-task',session.token,id,mode,outcome,detail);
      },
      async (text,signal) => {
        const {response} = await require('electron').dialog.showMessageBox(bubble,{
          type:'question',message:'Replace the selection? Return to the editor after confirming.',detail:text,signal,
          buttons:['Cancel','Replace'],defaultId:0,cancelId:0,noLink:true,
        });
        if (response !== 1 || signal.aborted || !current()) return false;
        // Some systems return focus to the dialog owner instead of the editor.
        for (let i=0; i<50 && !signal.aborted && bubble.isFocused(); i++)
          await require('node:timers/promises').setTimeout(100);
        return !signal.aborted && current() && !bubble.isFocused();
      },desktopTasks);
    session.codex.preferences = instructions;
    return {token:session.token,voice:'codex',computer:settings.computer,selection:!!session.selection,transcript:transcript.enabled()};
  }
  return { token: device.token, planVoice: !!session.reasoning, planComputer: settings.planComputer, voice: settings.voice, transcript: transcript.enabled(), instructions, selection: !!session.selection && (settings.voice !== 'live' || settings.liveSelection), editSelection: settings.voice !== 'live' && !!session.selection && settings.editSelection, review: !!pendingMemory, computer: settings.computer, diagnostics: true };
});
async function prepareScreen(session) {
  if (!screenContext) return;
  try {
    if (!settings.allowDuringGames) await require('./agent').checkGames(AbortSignal.timeout(3000));
    if (device===session && !session.muted) await screenContext?.start();
  } catch { /* No speculative capture if the game check is unavailable. */ }
}
ipcMain.on('bubble:ready',(e,token,allow)=>{
  if(!device?.codex || device.token!==token || !trustedPage(e.sender,e.senderFrame))return;
  if(allow===false){device.codex.ready(false);return;}
  if(device.ready || device.muted)return;
  device.ready=true;
  device.codex.replay();
  const session=device;
  setTimeout(()=>{ if(device===session && !session.muted)session.codex.ready(); },400);
  void prepareScreen(device);
});
ipcMain.on('bubble:result',(e,token,id)=>{
  if(device?.token!==token || !device?.resultJobs?.has(id) || !trustedPage(e.sender,e.senderFrame))return;
  const draftId=drafts.idForJob(id);
  if(draftId)resultCard.open(bubble,()=>drafts.get(draftId));
});
ipcMain.on('bubble:codex-mute',(e,token,muted)=>{
  if (device?.codex && token === device.token && typeof muted === 'boolean' && trustedPage(e.sender,e.senderFrame)) {
    device.muted=muted;
    device.codex.setMuted(muted);
    if(muted){screenContext?.clear();resultCard.close();}
    else if(device.ready)void prepareScreen(device);
  }
});
ipcMain.on('bubble:reason',(e,token,id,packet)=>{
  if (device?.reasoning && device.token === token && trustedPage(e.sender,e.senderFrame))
    void device.reasoning.run(id,packet);
});
ipcMain.handle('bubble:live', async (e, token, offer) => {
  const current = device;
  const valid = () => current && current === device && token === current.token && trustedPage(e.sender, e.senderFrame);
  if (!valid()) return null;
  liveStartAllowed = false;
  const frame = e.senderFrame;
  const answer = await liveAnswer(settings, require('electron').safeStorage, current, offer);
  if (answer.sdp && !current.codex) {
    meter.start(token, frame);
    if (!valid()) meter.end(token);
  }
  return valid() ? answer : null;
});
ipcMain.on('bubble:usage', (e, token, seconds) => {
  if (bubble && e.sender === bubble.webContents && e.senderFrame === e.sender.mainFrame)
    meter.update(token, e.senderFrame, seconds);
});
ipcMain.on('bubble:transcript', (e, token, role, text) => {
  if (device && token === device.token && trustedPage(e.sender, e.senderFrame) &&
      (role === 'user' || role === 'assistant')) transcript.write(role, text);
});
ipcMain.on('bubble:metric', (e, token, event, ms) => {
  if (device && token === device.token && trustedPage(e.sender, e.senderFrame) &&
      ['reply latency','reply audio','speech ended', 'system echo cancellation', 'standard echo cancellation', 'voice error'].includes(event)) {
    reports.record(event, ms);
  }
});
ipcMain.on('bubble:end', (e, token) => {
  if (trustedPage(e.sender, e.senderFrame) && token === device?.token) endDevice();
});
ipcMain.on('bubble:cancel-task',(e,token,id)=>{
  if (device?.token===token && trustedPage(e.sender,e.senderFrame)) desktopTasks?.cancel(id);
});
ipcMain.handle('bubble:task', (e, token, request) => {
  if (!device || device.codex || device.token!==token || !trustedPage(e.sender,e.senderFrame)) return '';
  if (!desktopTasks || request?.mode==='capture') return device.request(token,request);
  if (!require('./agent').validRequest(request)) return '';
  const queue=desktopTasks;
  const ack=queue.submit({task:request.task,brief:request.mode==='view',raw:true,requestId:token+'/'+request.id});
  if (!ack.ok) return {reply:ack.text,outcome:'no action'};
  const sender=e.sender,frame=e.senderFrame;
  if (localPage()) sender.send('bubble:codex-task',token,ack.id,request.mode);
  return new Promise(resolve=>{
    function received(event) {
      if (event?.id!==ack.id || !event.outcome) return;
      detach();
      if (device?.token!==token || !trustedPage(sender,frame)) return resolve('');
      if (localPage()) sender.send('bubble:codex-task',token,ack.id,request.mode,event.outcome);
      resolve({outcome:event.outcome,reply:event.findings||require('./codex-tools').summarize(event.outcome)});
    }
    const detach=queue.listen(received);
    received(queue.status(ack.id).last);
  });
});

// ---- settings window -----------------------------------------------------

function showSettings() {
  const win = settingsWin;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  const { workArea } = bubble?.isVisible()
    ? screen.getDisplayMatching(bubble.getBounds())
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const [width, height] = win.getSize();
  win.setPosition(workArea.x + Math.max(0, Math.round((workArea.width - width) / 2)),
    workArea.y + Math.max(0, Math.round((workArea.height - height) / 2)));
  win.setAlwaysOnTop(true, 'screen-saver');
  win.show();
  win.moveTop();
  win.focus();
}

function openSettings() {
  if (settingsWin) return showSettings();
  onboarding = !origin;
  settingsWin = new BrowserWindow({
    show: false,
    width: onboarding ? 760 : 540,
    height: onboarding ? 560 : 646,
    useContentSize: true,
    backgroundColor: '#0a0a0a',
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    titleBarOverlay: isMac ? false : { color: '#0a0a0a', symbolColor: '#ededed', height: 36 },
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: onboarding ? 'Welcome to Voice Bubble' : 'Voice Bubble Settings',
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
  settingsWin.on('closed', () => {
    plan?.cancel();
    settingsWin = null; onboarding = false;
    bubble?.setOpacity(settings.opacity / 100);
  });
  settingsWin.once('ready-to-show', showSettings);
  settingsWin.on('show', () => log('settings window opened'));
  settingsWin.on('blur', () => settingsWin?.setAlwaysOnTop(false));
  settingsWin.loadFile(path.join(__dirname, 'settings.html'));
}

const fromSettings = (e) => settingsWin && e.sender === settingsWin.webContents
  && e.senderFrame === settingsWin.webContents.mainFrame;

let changingAccount = false;
ipcMain.handle('settings:plan', async (e,action) => {
  if (!fromSettings(e)) return;
  if (action === 'cancel') { plan?.cancel(); return; }
  if (action === 'usage') return require('electron').shell.openExternal('https://chatgpt.com/settings/usage');
  if (changingAccount) return {error:'Finish the current sign-in first.'};
  changingAccount = true;
  try {
    const client = account();
    if (action === 'logout') {
      const next = {...settings,planVoice:false,planComputer:false,planModel:''};
      if (settings.planComputer || settings.freefallProvider === 'chatgpt') Object.assign(next,{handsFree:false,routineActions:false,allowDuringGames:false,editSelection:false});
      saveSettings(settingsFile,next);
      stopTasks();
      settings = next;
      endDevice();
      await hideBubble();
      const revoked = await client.logout();
      return {connected:false,revoked};
    }
    const welcome = action === 'login' && await client.login();
    const status = client.status();
    if (!status.connected) return status;
    try { return {...await client.catalog(),welcome}; }
    catch { return {...status,welcome,error:'Could not fetch models. Retry or sign out and reconnect.'}; }
  } catch {
    return {error:'Could not complete the account change. Check ChatGPT plan access and try again.'};
  } finally { changingAccount=false; }
});

ipcMain.handle('settings:live-usage', e => fromSettings(e) ? meter.read() : null);
ipcMain.handle('settings:get', (e) => {
  if (!fromSettings(e)) return null;
  const { encryptedKey, liveKey, ...publicSettings } = settings;
  return { ...publicSettings, codexInstalled:!!require('./codex').codexPath(), hasLiveKey: !!liveKey, pendingMemory, latestDraft, hasKey: !!encryptedKey, error: startupError, onboarding, isMac, isWindows: process.platform === 'win32' };
});
ipcMain.on('settings:dismiss', (e, key, text) => {
  if (!fromSettings(e)) return;
  if (key === 'memory' && text === pendingMemory) pendingMemory = '';
  if (key === 'draft' && text === latestDraft) {
    drafts.clear();
  }
  notifyPersonal();
  if (device && !pendingMemory) bubble.webContents.send('bubble:review', device.token, false);
});
ipcMain.on('settings:opacity', (e, opacity) => {
  if (fromSettings(e)) bubble?.setOpacity(preferences({ opacity }).opacity / 100);
});

ipcMain.handle('settings:check', async (e, input) => {
  if (!fromSettings(e)) return { error: 'Not allowed' };
  try {
    return { serverUrl: await checkServer(input) };
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.on('settings:start', (e) => {
  if (fromSettings(e) && onboarding && origin) toggleBubble();
});

ipcMain.handle('settings:save', async (e, values) => {
  if (!fromSettings(e)) return { ok: false, error: 'Not allowed' };
  let serverUrl;
  try {
    serverUrl = !values?.serverUrl && ['codex','live'].includes(values?.voice) ? '' : parseServerUrl(values?.serverUrl).href;
    if (serverUrl && parseServerUrl(serverUrl).origin===localOrigin) throw Error('Reserved local address.');
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const hotkey = String(values?.hotkey ?? '').trim();
  const selectedFreefallProvider = normalizeFreefallProvider(values?.freefallProvider);
  const enableTasks=!!selectedFreefallProvider && values?.computer===true;
  const freefallRequested = freefallEnabled({
    voice: values?.voice, desktopTasks:enableTasks, computer: values?.computer === true, freefallProvider: selectedFreefallProvider,
  }, process.platform);
  let agent;
  try {
    const providerValues = freefallRequested && ['ollama', 'chatgpt'].includes(selectedFreefallProvider)
      ? { ...values, computer: false } : values;
    agent = provider(settings, providerValues, require('electron').safeStorage);
    if (freefallRequested && selectedFreefallProvider === '9router' &&
        (!agent.apiBase || !agent.model || !agent.encryptedKey)) {
      return {ok:false,error:'Set the 9Router endpoint, model and API key under Reasoning.'};
    }
  } catch {
    return { ok: false, error: 'Check Reasoning → OpenAI-compatible API. Use HTTPS or localhost, a model ID and a valid key.' };
  }
  let voice;
  try {
    voice = voiceSettings(settings, values, require('electron').safeStorage, serverUrl);
  } catch (err) {
    return {ok:false, error:err.message};
  }
  const usage = {planVoice:values.planVoice === true,planComputer:values.planComputer === true,planModel:''};
  if (changingAccount) return {ok:false,error:'Finish the ChatGPT account change first.'};
  const usesChatGPT = usage.planVoice || usage.planComputer ||
    (freefallRequested && selectedFreefallProvider === 'chatgpt');
  if (usesChatGPT) {
    try {
      const model = typeof values.planModel === 'string' ? values.planModel.trim() : '';
      const status = account().status();
      if (!status.connected || settings.serverUrl !== serverUrl || !model ||
          !(status.models.some(m => m.slug === model) || model === settings.planModel && settings.planModel))
        throw Error();
      usage.planModel = model;
    } catch { return {ok:false,error:'Connect ChatGPT and choose a model under Reasoning.'}; }
  }
  const previous = origin && !startupError ? settings.hotkey : null;
  const restore = () => {
    globalShortcut.unregisterAll();
    if (previous) registerHotkey(previous);
  };
  if (!registerHotkey(hotkey)) {
    restore();
    return { ok: false, error: 'That shortcut is unavailable. Record another combination and try again.' };
  }
  const urlChanged = serverUrl !== settings.serverUrl;
  const launchAtLogin = typeof values.launchAtLogin === 'boolean' ? values.launchAtLogin : settings.launchAtLogin;
  const next = { serverUrl, hotkey, launchAtLogin, ...preferences(values), ...agent, ...voice, ...usage,
    desktopTasks:enableTasks, freefallProvider: selectedFreefallProvider };
  if (urlChanged) Object.assign(next, { displayName:'', memory:'', instructions:'', selection:false, editSelection:false });
  next.handsFree = keepAccess(settings, next, 'handsFree');
  next.routineActions = next.handsFree && next.voice === 'codex' && next.routineActions &&
    (settings.encryptedKey || '') === (next.encryptedKey || '');
  next.allowDuringGames = process.platform === 'win32' && keepAccess(settings, next, 'allowDuringGames');
  next.editSelection = next.editSelection && next.handsFree;
  const reconnect = urlChanged || ['desktopTasks','planVoice','planComputer','planModel','voice', 'freefallProvider', 'liveKey', 'liveSelection', 'selection', 'editSelection', 'computer', 'handsFree', 'routineActions', 'allowDuringGames', 'instructions', 'displayName', 'memory', 'apiBase', 'encryptedKey', 'model', 'visionModel'].some(k => settings[k] !== next[k]);
  try {
    saveSettings(settingsFile, next);
  } catch {
    restore();
    return { ok: false, error: 'Couldn’t save your settings. Check that your profile is writable and try again.' };
  }
  if (urlChanged || (values.reviewed === pendingMemory && pendingMemory)) pendingMemory = '';
  if (urlChanged) {
    drafts.clear();
    transcript.disable();
    recording?.stop();
    setupRecording(next.serverUrl);
  }
  const oldLocal=localPage();
  if (reconnect) stopTasks();
  settings = next;
  bubble?.setOpacity(settings.opacity / 100);
  setOrigin();
  applyLoginItem();
  startupError = '';
  if (reconnect && bubble) {
    endDevice();
    await hideBubble();
    if (oldLocal!==localPage()) {
      bubble.destroy();
      bubble=null;
    } else if (urlChanged) loadBubblePage();
  }
  if (!bubble && !onboarding) createBubble();
  buildTrayMenu();
  if (!onboarding) settingsWin?.close();
  log('settings saved');
  return { ok: true };
});

// ---- tray ----------------------------------------------------------------

function setupRecording(server) {
  recording = require('./recording').recordings(path.join(app.getPath('userData'),'Temp','Recordings'),()=>{
    if (!tray || app.isQuitting) return;
    tray.setToolTip(recording.active ? 'Voice Bubble · Recording locally' : 'Voice Bubble');
    buildTrayMenu();
  }, Date.now, server);
}

function buildTrayMenu() {
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Settings', click: openSettings },
    recording?.active ? {label:'Stop recording',click:()=>{
      recording.stop();
      bubble?.webContents.send('bubble:stop-recorder',device?.token);
    }} : {label:'Record next call locally (24h)',type:'checkbox',checked:!!recording?.armed,
      click:item=>{
        try { recording.arm(item.checked); }
        catch { require('electron').dialog.showErrorBox('Voice Bubble','Could not update recording. Check local storage.'); }
        buildTrayMenu();
      }},
    {label:'Open local recordings',click:()=>{
      try { recording.ensure(); void require('electron').shell.openPath(recording.directory); }
      catch { require('electron').dialog.showErrorBox('Voice Bubble','Could not open local recordings.'); }
    }},
    { label: 'Save local voice transcript for 24 hours', type: 'checkbox', checked: transcript.enabled(),
      click: item => {
        if (item.checked) transcript.enable();
        else transcript.disable();
        buildTrayMenu();
      } },
    { label: 'Open diagnostics', click: () => require('electron').shell.openPath(reports.directory) },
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
app.on('before-quit', () => { app.isQuitting = true; stopTasks(); endDevice(); });
app.on('will-quit', () => globalShortcut.unregisterAll());

app.whenReady().then(() => {
  if (isMac) app.dock.hide();
  meter = require('./usage').liveUsage(path.join(app.getPath('userData'), 'live-usage.json'));
  settingsFile = path.join(app.getPath('userData'), 'settings.json');
  transcript = temporaryTranscript(path.join(app.getPath('userData'), 'Temp'), buildTrayMenu);
  reports = diagnostics(path.join(app.getPath('userData'), 'Diagnostics'), app.getVersion(), transcript);
  settings = loadSettings(settingsFile);
  setupRecording(settings.serverUrl);
  setOrigin();

  tray = new Tray(path.join(__dirname, '..', 'assets', 'trayTemplate.png'));
  tray.setToolTip('Voice Bubble');
  buildTrayMenu();
  log('tray ready');

  if (!origin) return openSettings();
  if (!registerHotkey(settings.hotkey)) {
    startupError = `Could not register the hotkey "${settings.hotkey}". Pick another one.`;
    log('hotkey failed');
  } else {
    log('hotkey registered');
  }

  applyLoginItem();
  prepareReader();
  createBubble();
  if (startupError) openSettings();
});
