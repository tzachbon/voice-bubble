'use strict';
const path = require('node:path');
const run = require('node:util').promisify(require('node:child_process').execFile);
const { draftRequest, insertDraft, openNote } = require('./draft');
const { randomUUID } = require('node:crypto');
const { screenAnswer, screenGuide, validRequest, endpoint, runAgent, checkGames, complete, desktop } = require('./agent');
const { freefallEnabled } = require('./logic');
const { safeWindow, sameWindow, createFreefallExecution, validApp, appMatches } = require('./freefall-execution');
const {searchDraft,webSearch}=require('./web-search');
const { inventory, followUp, siteTab } = require('./site-tab');

function provider(settings, values, storage) {
  const apiBase = values.apiBase ? endpoint(values.apiBase) : '';
  const model = String(values.model || '').trim();
  if (values.computer && !values.planComputer && (!apiBase || !model || model.length > 200)) throw Error('Missing endpoint or model');
  let encryptedKey = !values.forget && apiBase === settings.apiBase ? settings.encryptedKey : '';
  if (values.key) {
    if (!apiBase || !storage.isEncryptionAvailable()) throw Error('Encryption unavailable');
    encryptedKey = storage.encryptString(JSON.stringify({ apiBase, key: values.key })).toString('base64');
  }
  return { apiBase, model, visionModel: String(values.visionModel || '').trim().slice(0, 200), encryptedKey };
}

function readKey(settings, storage) {
  if (!settings.encryptedKey) return '';
  const secret = JSON.parse(storage.decryptString(Buffer.from(settings.encryptedKey, 'base64')));
  if (!secret.apiBase || secret.apiBase !== settings.apiBase) throw Error('Wrong provider');
  return secret.key;
}

const failures = new Map([
  ['No player',['player unavailable','I could not identify a matching player.']],
  ['Playback uncertain',['playback unverified','I could not verify playback.']],
  ['Tool unavailable',['tool unavailable','This device does not have a connected tool for that request.']],
  ['Field unavailable', ['controls unavailable', 'I need an empty, editable field that supports background typing. I left its contents alone.']],
  ['Destination unclear', ['no action', 'I couldn’t tell which input you meant. Name the app and field, then tell me what to type.']],
  ['Manual action', ['no action', 'I left that confirmation or submission for you. Nothing was clicked.']],
  ['Foreground required', ['controls unavailable', 'That control requires foreground input. Background controls are still available.']],
  ['T3 only', ['no action', 'I couldn’t match that T3 control. Name a visible chat, question option or message box.']],
  ['Option unavailable', ['controls unavailable', 'I could not match one selectable option in T3. Nothing was clicked. Other tasks are still available.']],
  ['Draft unavailable', ['draft retained', 'I couldn’t identify one empty T3 composer. Your draft is in Settings under Memory.']],
  ['Missing draft', ['no action', 'I don’t have a prompt for this call. Say “Put this in T3” followed by your prompt.']],
  ['Desktop action failed', ['helper failed', 'That app rejected the action. Check its accessibility permissions.']],
  ['Gaming', ['gaming pause', 'Computer access is paused while a game is running. You can enable it in Settings under Computer.']],
  ['No action', ['no action', 'I couldn’t identify a safe action. No control was used. Please name the app and control.']],
  ['No such window', ['window unavailable', 'I couldn’t find an accessible window for that app. Open it and try again.']],
  ['No controls', ['controls unavailable', 'I found the window but it exposed no accessible controls.']],
  ['No tabs', ['tab unavailable', 'I couldn’t find a matching accessible tab.']],
  ['Tab not exposed', ['tab not exposed', 'The site is open but I couldn’t identify its tab in the window. Nothing was clicked.']],
  ['Ambiguous tab', ['ambiguous tab', 'I found more than one matching tab.']],
  ['Ambiguous target', ['ambiguous app', 'Which app or window did you mean?']],
  ['Untrusted shortcut', ['launch blocked', 'Windows could not verify the Start entry.']],
  ['Freefall refused an unverified action', ['no action', 'Freefall could not match a verified action.']],
  ['Unknown control', ['controls unavailable', 'I couldn’t match the requested control in that window.']],
  ['Invalid text', ['invalid text', 'I couldn’t safely enter the requested text in that field.']],
  ['Window changed', ['window changed', 'The window changed. I stopped to avoid using the wrong app.']],
  ['Unverified', ['unverified', 'I tried the action but couldn’t verify the result. Please check the app.']],
  ['Step limit', ['step limit', 'I reached the step limit and couldn’t verify the result.']],
  ['Invalid answer', ['invalid response', 'The action model returned an unreadable response. Check the model in Reasoning settings.']],
  ['Provider failed', ['provider failed', 'The model provider rejected the request. Check Reasoning settings.']],
  ['Freefall unavailable', ['provider failed', 'The selected Freefall provider or access is unavailable. Check the app and its settings before trying again.']],
  ['No display', ['display unavailable', 'I couldn’t read this display. Check screen capture permissions.']],
  ['Cancelled', ['cancelled', 'The confirmation was declined or closed.']],
  ['Desktop unavailable', ['helper failed', 'The desktop helper couldn’t complete that step. Check the app and accessibility permissions.']],
]);

function deviceSession({ settings, current, approve, execute, reports, onProgress, reset, releaseScreen }) {
  const token = randomUUID();
  const seen = new Set();
  const close = new AbortController();
  let busy = false, active;
  return {
    token,
    end() { close.abort(); reset?.(); },
    cancel() { active?.abort(); reset?.(); },
    async request(id, req) {
      const freefall = freefallEnabled(settings, process.platform) && req?.mode === 'act' && req.delegated === true;
      if (id !== token || !settings.computer || !current() || close.signal.aborted || busy ||
          !validRequest(req) || (freefall && !validApp(req.app)) ||
          seen.has(req.id) || seen.size >= 100) return 'Request unavailable.';
      seen.add(req.id);
      busy = true;
      const started = Date.now();
      reports?.record(req.mode);
      const finish = (outcome, reply, evidence) => {
        reports?.record(outcome, Date.now() - started);
        return req.detailed === true ? { outcome, reply, ...(evidence && {evidence}) } : reply;
      };
      let firstAction=true;
      const progress = phase => {
        if (!current() || signal.aborted) return;
        if(firstAction && ['launch dispatch','using control','entering text','reading tabs','reading screen'].includes(phase)) {
          reports?.record('first action',Date.now()-started);
          firstAction=false;
        }
        reports?.record(phase, Date.now() - started);
        onProgress?.(token, req.id, phase);
      };
      active = new AbortController();
      const signal = AbortSignal.any([close.signal, active.signal, AbortSignal.timeout(150000)]);
      const interrupted = () => finish('cancelled', signal.reason?.name==='TimeoutError'
        ? 'The computer task timed out. Check the app before trying again.'
        : 'Task cancelled because the call changed or stopped.');
      try {
        const allowed = await approve(req, signal);
        if (signal.aborted || !current()) return interrupted();
        if (!allowed) return finish('cancelled','The confirmation was declined or closed.');
        const reply = await execute(req, signal, progress);
        if (!current() || signal.aborted) return interrupted();
        if (typeof reply === 'object') return finish(reply.outcome, reply.reply, reply.evidence);
        return finish(req.mode === 'act' ? 'text verified' : 'task complete', reply.slice(0, 600));
      } catch (e) {
        if (signal.aborted || !current()) return interrupted();
        if (req.mode === 'capture') return finish('task failed', 'I couldn’t save the report. Check your local storage.');
        const failure = failures.get(e.message) || ['task failed', 'I couldn’t complete that task. Check the app, model and desktop permissions.'];
        return finish(...failure);
      } finally {
        releaseScreen?.(req.id);
        active = null;
        busy = false;
      }
    },
  };
}

// Identify the native process, not a browser tab with the app in its title.
async function findAppWindow(signal, name) {
  if (process.platform !== 'darwin') return null;
  const t3 = appMatches(name,'T3');
  const args = ['-l','JavaScript','-e',
    "ObjC.import('CoreGraphics'); ObjC.import('Foundation'); const name=ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey('VB_TARGET_APP')); ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(17,0)).filter(w=>w.kCGWindowLayer===0 && (name==='T3' ? /^T3([ -]?Code)?( \\(Nightly\\))?$/i.test(w.kCGWindowOwnerName) : w.kCGWindowOwnerName.toLowerCase()===name.toLowerCase())).map(w=>w.kCGWindowNumber).join(',')"];
  const env = {...process.env, VB_TARGET_APP:t3?'T3':appMatches(name,'Chrome')?'Google Chrome':name.replace(/\.exe$/i,'')};
  const result = await run('/usr/bin/osascript',args,{windowsHide:true,signal,timeout:3000,env}).catch(()=>null);
  const id = result?.stdout.trim();
  return /^[1-9]\d*$/.test(id) ? id : null;
}

function asksForT3(task) {
  return /\b(?:open|locate|at|in|on|see|read|check|describe|summari[sz]e|show me|look into|inspect|view|what['’]s happening with)\s+(?:(?:the|my|this|um|uh|at)\W+){0,6}t[ -]?(?:3|three)\b|^\s*t[ -]?(?:3|three)\b/i.test(task);
}

function namesWindow(task,target) {
  const {spokenApp}=require('./voice-turn');
  const words=task.match(/[\p{L}\p{N}]+/gu) || [];
  return words.some((_,i)=>{
    for(let n=1;n<=8 && i+n<=words.length;n++) {
      if(appMatches(target,spokenApp(words.slice(i,i+n).join(' '))))return true;
    }
    return false;
  });
}

function localAgent(electron, win, settings, current, { plan: chatAccount, reports, checkAccess = checkGames, onProgress, drafts = {}, writeNote = openNote, typeDraft = insertDraft, appWindow, command, tabs, siteReader, browserContext={}, freefall: freefallOverrides, screenContext,
  inputClock=()=>require('./selection').nativeReader('win32'), withRestore=(_,capture)=>capture() } = {}) {
  const { app, safeStorage, dialog, desktopCapturer, screen } = electron;
  const guard = settings.allowDuringGames === true ? signal => signal.throwIfAborted() : checkAccess;
  const binary = app.isPackaged
    ? path.join(process.resourcesPath, process.platform === 'win32' ? 'agent-desktop.exe' : 'agent-desktop')
    : path.join(__dirname, '../node_modules/agent-desktop/bin', 'agent-desktop-' + process.platform + '-' + process.arch + (process.platform === 'win32' ? '.exe' : ''));
  let display, targetApp;
  let approvedDraft;
  let approvedFreefall;
  const readSite=siteReader ?? (command ? undefined : require('./site-tab').siteReader);
  function resetBrowser() {
    clearTimeout(browserContext.active?.timer);
    browserContext.active?.reader.close();
    browserContext.active=undefined;
  }
  const routine = settings.voice==='codex' && settings.handsFree===true && settings.routineActions===true;
  const useFreefall = req => freefallEnabled(settings, process.platform) && req.delegated === true &&
    (req.mode === 'act' || (req.mode === 'view' && req.brief === true));
  const freefallConfiguration = () => [settings.voice, settings.computer, settings.freefallProvider,
    settings.planModel, settings.model, settings.visionModel, settings.apiBase, settings.encryptedKey,
    settings.handsFree, settings.routineActions, settings.allowDuringGames];
  const sameFreefallConfiguration = before => freefallConfiguration().every((v,i) => v === before[i]);
  const modelFor = req => settings.planComputer ? settings.planModel : req.mode === 'view' && settings.visionModel ? settings.visionModel : settings.model;
  const confirm = async (message, detail, button, signal, view = false, required = false) => {
    if (signal.aborted || !current()) return false;
    // Live sends transcript fragments with no turn-final event. A pause can split
    // an instruction, so preview the proposed change before acting on a prefix.
    if (!required && settings.handsFree === true && (!['live','codex'].includes(settings.voice) || view)) return true;
    reports?.record('prompt shown');
    const choice = await dialog.showMessageBox(win, {
      type: 'question', title: 'Voice Bubble', message, detail, signal,
      buttons: ['Cancel', button], defaultId: 0, cancelId: 0, noLink: true,
    });
    return choice.response === 1 && !signal.aborted && current();
  };
  async function captureNamedWindow(signal,name,restoreAllowed,scope) {
    const control=command || desktop(binary,signal,guard);
    async function resolve(run=control) {
      const matches=(await run(['list-windows'])).filter(w=>safeWindow(w,name));
      if(matches.length>1)throw Error('Ambiguous target');
      const win=matches[0];
      if(!win || !/^w-[1-9]\d*$/.test(win.id) ||
          typeof win.process_instance!=='string' || !win.process_instance.trim())throw Error('No such window');
      return win;
    }
    const before=await resolve();
    if(scope?.window && (!sameWindow(scope.window,before)||scope.window.title!==before.title))throw Error('Window changed');
    if(scope)scope.window=before;
    scope?.navigation?.prepare(before);
    function check(win,minimized) {
      if(!sameWindow(before,win) || before.title!==win.title || win.minimized!==minimized)throw Error('Window changed');
    }
    function authorized() {
      signal.throwIfAborted();
      if(!current())throw Error('Session ended');
    }
    async function capture() {
      authorized();
      const shot=await control(['screenshot','--window-id',before.id]);
      if(shot?.format!=='png' || !shot.data)throw Error('No display');
      check(await resolve(),false);
      authorized();
      return shot;
    }
    async function temporaryRestore() {
      const clock=inputClock();
      const hwnd=Number(before.id.slice(2));
      let initial, foreground=hwnd, dispatched=false;
      try {
        // Warm the native helper before the final identity check. Never read keys or selection.
        const warm=await clock.stamp();
        if(!Number.isInteger(warm?.input) || warm.input<0)throw Error('Desktop unavailable');
        await control(['restore','--headed','--window-id',before.id],undefined,async()=>{
          check(await resolve(),true);
          if(!await scope?.navigation?.permitted())throw Error('Window changed');
          initial=await clock.stamp();
          authorized();
          if(initial?.input!==warm.input || !initial.foreground || initial.foreground===hwnd)throw Error('Window changed');
          dispatched=true;
        });
        check(await resolve(),false);
        foreground=(await clock.stamp())?.foreground;
        if(foreground!==hwnd && foreground!==initial.foreground)throw Error('Window changed');
        return await capture();
      } finally {
        try {
          if(dispatched && (foreground===hwnd || foreground===initial.foreground)) {
            // A late cancellation must not strand a restored window. Never repeat a mutation.
            const cleanup=command || desktop(binary,AbortSignal.timeout(3500),guard);
            await cleanup(['minimize','--headed','--window-id',before.id],undefined,async()=>{
              const win=await resolve(cleanup);
              check(win,false);
              const now=await clock.stamp();
              if(win.is_focused!==(foreground===hwnd) || now?.input!==initial.input ||
                  now.foreground!==foreground)throw Error('Window changed');
            });
          }
        } catch { /* On takeover or uncertainty leave the user's window alone. */ }
        finally { clock.stop(); }
      }
    }
    authorized();
    if(before.minimized && (!restoreAllowed || !await scope?.navigation?.permitted()))throw Error('No such window');
    const shot=before.minimized ? await withRestore(signal,temporaryRestore) : await capture();
    authorized();
    const pixels=Buffer.from(shot.data,'base64');
    try {
      const image=electron.nativeImage.createFromBuffer(pixels);
      if(image.isEmpty())throw Error('No display');
      const {width,height}=image.getSize();
      const scale=Math.min(1,2048/width,1600/height);
      const jpeg=(scale<1?image.resize({width:Math.round(width*scale)}):image).toJPEG(88);
      if(!jpeg.length)throw Error('No display');
      return jpeg;
    } finally {pixels.fill(0);}
  }
  async function screenshot(signal, name = targetApp, selectedDisplay = display, restoreAllowed = false, scope) {
    await guard(signal);
    signal.throwIfAborted();
    if (!current()) throw Error('Session ended');
    if(name && process.platform==='win32' && !appWindow)return captureNamedWindow(signal,name,restoreAllowed,scope);
    const resolve=appWindow || findAppWindow;
    const identity = name && await resolve(signal,name);
    if (name && !identity) throw Error('No such window');
    signal.throwIfAborted();
    const screens = await desktopCapturer.getSources({ types: [name ? 'window' : 'screen'], thumbnailSize: { width: 1600, height: 1000 } });
    signal.throwIfAborted();
    const source = name ? screens.find(s => s.id.startsWith('window:' + identity.split(':')[0] + ':'))
      : screens.find(s => s.display_id === String(selectedDisplay.id));
    if (name && (!source || source.thumbnail.isEmpty() || await resolve(signal,name) !== identity)) throw Error('No such window');
    signal.throwIfAborted();
    if (!current() || !source || source.thumbnail.isEmpty()) throw Error('No display');
    return source.thumbnail.toJPEG(83);
  }
  async function viewScreenshot(signal, req, scope) {
    if (targetApp) {
      return screenshot(signal, targetApp, display, !!scope?.navigation, scope);
    }
    if (screenContext) {
      await guard(signal);
      return screenContext.capture({ signal, requestId:req.id, authorized:true });
    }
    return screenshot(signal, null, display);
  }
  return deviceSession({
    settings, current, reports, onProgress, reset:resetBrowser,
    releaseScreen:id=>screenContext?.release?.(id),
    approve: async (req, signal) => {
      if (req.mode !== 'capture') await guard(signal);
      if (signal.aborted || !current()) return false;
      const view = req.mode === 'view';
      targetApp = view && asksForT3(req.task) ? 'T3 Code' : null;
      const currentWindow = view && useFreefall(req) && typeof req.app === 'string' && /^current window$/i.test(req.app.trim());
      if (view && useFreefall(req) && req.app !== undefined && !currentWindow) {
        if (!validApp(req.app) || (targetApp && !appMatches(req.app,targetApp))) throw Error('No such window');
        targetApp = req.app;
      }
      display = view && screen.getDisplayNearestPoint
        ? screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) : screen.getDisplayMatching(win.getBounds());
      if (req.mode === 'capture') {
        return confirm('Save a local issue report?', req.task + '\n\nSave this description, recent events and one screenshot if available in Diagnostics on this device.', 'Save report', signal);
      }
      const delegated = settings.voice === 'codex' && req.mode === 'act' && req.delegated === true;
      approvedFreefall = null;
      if (useFreefall(req)) {
        const {capabilities,portable}=require('./workers');
        const availableTools=capabilities({packaged:!!app.isPackaged,access:settings.computer});
        const dependencies = freefallOverrides || {...require('./freefall-provider'),
          runFreefall:availableTools.includes('freefall')?require('./freefall-bridge').runFreefall:portable};
        const configuration = freefallConfiguration();
        if (process.platform==='win32' && delegated && req.draftId && req.goal==='draft' &&
            /^notepad(?:\.exe)?$/i.test(req.app) && /^draft in (?:the )?empty editor$/i.test(req.task)) {
          approvedFreefall={id:req.id,provider:settings.freefallProvider,configuration,dependencies,note:true};
          return routine || confirm('Save a new Notepad draft?', 'Create a new text file in Voice Bubble’s Drafts folder and open it in Notepad.', 'Save draft',signal,false,true);
        }
        if (req.early) {
          if (!routine || !delegated || req.goal!=='app' || req.draftId) throw Error('Tool unavailable');
          approvedFreefall = { id:req.id, provider:settings.freefallProvider, configuration, dependencies };
          return true;
        }
        let available = false;
        try {
          available = await dependencies.canRunFreefall({ settings, chatAccount, safeStorage, signal }) === true;
        } catch (error) {
          if (signal.aborted) throw error;
        }
        signal.throwIfAborted();
        if (!available || !current() || !sameFreefallConfiguration(configuration)) throw Error('Freefall unavailable');
        const listTabs=view && readSite && /\btabs\b/i.test(req.task) &&
          (targetApp ? appMatches(targetApp,'Chrome') : /\bchrome\b/i.test(req.task));
        const media=!view && ['play','resume','pause'].includes(req.goal);
        if (media && (typeof req.subject!=='string'||!req.subject.trim()||req.subject.length>180)) throw Error('No player');
        const followTask=req.goal==='tab' && /^[a-z0-9]{3,60}$/i.test(req.subject||'') && !/\bbackground\b/i.test(req.task)
          ? 'Select the existing '+req.subject+' tab':req.task;
        const previous=!view && !media && (!req.goal || req.goal==='tab') && browserContext.active && sameFreefallConfiguration(browserContext.active.configuration)
          ? followUp(browserContext.active.entries,req.app,followTask) : undefined;
        if (!previous && (!view || listTabs)) resetBrowser();
        approvedFreefall = { id: req.id, provider: settings.freefallProvider, configuration, dependencies, listTabs, previous, media };
        if (media) return routine || confirm('Control playback?',req.app+'\n'+req.goal+' '+req.subject,'Allow once',signal,false,true);
        if (listTabs) return confirm('List Chrome tabs?', 'Share the number of authorized tabs and site names with Codex Voice. Page titles and addresses stay on this PC.', 'List once', signal, true);
        if (previous && !routine) return confirm('Switch Chrome tabs?', 'Select the existing '+previous.label+' tab in Chrome.', 'Switch once', signal);
        if (view) {
          const route = settings.freefallProvider === '9router' ? settings.apiBase : settings.freefallProvider;
          return confirm('Check progress with Freefall?', req.task + '\n\nShare one screenshot of ' + (targetApp || (screenContext ? 'the current window' : 'the current display')) + ' with ' + route +
            '. A short summary goes to Codex Voice.', 'Check once', signal, true);
        }
        if (routine) return true;
        return confirm('Let the desktop agent use this app?', req.app + '\n' + req.task + '\n\nThe selected provider may receive the app’s accessible control names and text.', 'Start task', signal, false, true);
      }
      const plan = req.mode === 'act' && !delegated && draftRequest(req.task);
      approvedDraft = null;
      if (plan) {
        if (plan.target === 'blocked') {
          if (/\bt[ -]?(3|three)\b/i.test(req.task)) throw Error('T3 only');
          throw Error('Destination unclear');
        }
        if (['focus','option'].includes(plan.target)) {
          approvedDraft = plan;
          return true;
        }
        const prior = /what I (?:just )?said/i.test(req.task) ? req.previous : drafts.text || req.previous;
        approvedDraft = { target:plan.target, text:plan.text || prior };
        if (plan.target === 'chat' && routine) return true;
        return confirm(plan.target === 'note' ? 'Save a text file and open Notepad?' : 'Draft in the current T3 chat?',
          approvedDraft.text || 'No draft', 'Continue', signal);
      }
      if (delegated && routine) return true;
      const data = targetApp ? 'one screenshot of the T3 Code window'
        : view ? 'one screenshot of ' + (display.label || 'display ' + display.id) : 'open window titles and selected app controls';
      return confirm(view ? 'Share one screenshot?' : 'Let the agent use your apps?',
        req.task + '\n\nShare ' + data + ' with ' + modelFor(req) + ' at ' + (settings.planComputer ? 'OpenAI via ChatGPT' : settings.apiBase) +
        '. A short reply goes to ' + (['live','codex'].includes(settings.voice) ? 'OpenAI' : new URL(settings.serverUrl).origin) + '. Hide the bubble to stop.',
        view ? 'Share once' : 'Start task', signal, view);
    },
    async execute(req, signal, progress) {
      if (req.mode === 'capture') {
        let image, status = 'saved';
        try {
          image = await screenshot(signal);
        } catch (err) {
          status = err.message === 'Gaming' ? 'gaming pause' : 'unavailable';
          if (status === 'gaming pause') reports.record(status);
        }
        signal.throwIfAborted();
        if (!current()) throw Error('Session ended');
        reports.save(req.task, image, status);
        if (image) return 'Saved the report and screenshot in Diagnostics.';
        return status === 'gaming pause'
          ? 'Saved the report in Diagnostics. Screenshots are paused while gaming.'
          : 'Saved the report in Diagnostics without a screenshot.';
      }
      const plan = approvedDraft;
      if (useFreefall(req)) {
        const approved = approvedFreefall;
        approvedFreefall = null;
        if (!approved || approved.id !== req.id || approved.provider !== settings.freefallProvider) throw Error('Freefall unavailable');
        const dependencies = approved.dependencies;
        const draftBody = req.draftId ? drafts.get?.(req.draftId) : undefined;
        if (req.draftId && (!draftBody || req.goal!=='draft')) throw Error('Invalid text');
        const stillAllowed = () => current() && sameFreefallConfiguration(approved.configuration) &&
          (!req.draftId || drafts.get(req.draftId) === draftBody);
        if (req.early) {
          if (!routine || !stillAllowed()) throw Error('Tool unavailable');
          return require('./freefall-execution').launchOnly({
            progress,id:req.id,runFreefall:dependencies.runFreefall,
            app:req.app, signal, command:command || desktop(binary,signal,s=>s.throwIfAborted()),
            checkAccess:guard, current:stillAllowed,
          });
        }
        if (approved.note) {
          await guard(signal);
          if (!stillAllowed() || !require('./freefall-execution').validDraft(draftBody)) throw Error('Invalid text');
          const control=command || desktop(binary,signal,guard);
          progress('saving note');
          return writeNote(path.join(app.getPath('userData'),'Drafts'),draftBody,signal,async()=>{
            if(!stillAllowed())throw Error('Session ended');
            return control(['list-windows']);
          });
        }
        if (approved.media) {
          return require('./playback').playback(readSite?.(req.task,signal),req,async()=>{
            await guard(signal);
            if (!stillAllowed()) throw Error('Tool unavailable');
          },progress,signal);
        }
        if (approved.listTabs) {
          progress('reading tabs');
          const reader=readSite(req.task,signal);
          try {
            const pages=await reader?.list(signal);
            signal.throwIfAborted();
            if (!pages || !stillAllowed()) throw Error('No tabs');
            const {entries,reply}=inventory(pages);
            browserContext.active={reader,entries,configuration:approved.configuration,timer:setTimeout(resetBrowser,90000)};
            browserContext.active.timer.unref();
            return {outcome:'task complete',reply};
          } finally {
            if (!browserContext.active) reader?.close();
          }
        }
        const ask = async messages => {
          signal.throwIfAborted();
          if (!stillAllowed()) throw Error('Freefall unavailable');
          const answer = await dependencies.askFreefall({settings, chatAccount, safeStorage, signal, messages});
          signal.throwIfAborted();
          if (!stillAllowed()) throw Error('Freefall unavailable');
          if (req.mode === 'view' && !targetApp && screenContext &&
              !await screenContext.validate({signal,requestId:req.id})) throw Error('Window changed');
          return answer;
        };
        if (req.mode === 'view') {
          progress('reading screen');
          // Start the worker while capturing. Only a verified image reaches the model.
          const operation=new AbortController();
          const readSignal=AbortSignal.any([signal,operation.signal]);
          const scope={};
          const navigation=scope.navigation=routine && targetApp && namesWindow(req.task,targetApp)
            ? require('./inspection').inspection({name:targetApp,task:req.task,original:req.inspectionGoal,scope,signal:readSignal,
                run:command || desktop(binary,readSignal,guard),allowed:stillAllowed,exclusive:withRestore,progress}) : null;
          const capture = viewScreenshot(readSignal, req, scope);
          let previous;
          const worker = async()=>dependencies.runFreefall({
            id:req.id, task:req.task, signal:readSignal, brief:true, navigation,
            ask:async messages => {
              const image = await (previous ? viewScreenshot(readSignal,req,scope) : capture);
              if(previous?.equals(image))throw Error('Unverified');
              previous=image;
              if(await navigation?.obstructed())return '[unreadable] Settings covers the requested conversation.';
              progress('analyzing screen');
              const user = messages.at(-1);
              user.content = [{type:'text',text:req.task},
                {type:'image_url',image_url:{url:'data:image/jpeg;base64,' + image.toString('base64')}}];
              return ask([{role:'system',content:screenGuide},user]);
            },
          });
          const [,result] = await Promise.all([capture,worker()]).catch(async error=>{
            operation.abort();
            await capture.catch(()=>{});
            throw error;
          });
          if (!stillAllowed() || !result?.findings) throw Error('Unverified');
          const answer=screenAnswer(req.task,result.findings);
          return typeof answer==='string'?{outcome:'task complete',reply:answer}:answer;
        }
        const control = command || desktop(binary, signal, activeSignal => activeSignal.throwIfAborted());
        const tabReader=tabs || (!command && process.platform==='win32' && require('./windows-tabs')(signal));
        let {task,app:target}=req;
        let site;
        const query=searchDraft(req,draftBody);
        if (query) {
          task='Draft in search field';
          site=readSite?.(task,signal);
        } else if (approved.previous) {
          const previous=approved.previous;
          const reader=browserContext.active?.reader;
          if (!reader) throw Error('Window changed');
          clearTimeout(browserContext.active.timer);
          browserContext.active=undefined;
          target='Chrome';
          task='Select the existing '+previous.label+' tab';
          site=async()=>{
            const pages=await reader.list(signal);
            const match=pages && siteTab(pages,task);
            if (!match || match.targetId!==previous.targetId || match.host!==previous.host || match.title!==previous.title)
              throw Error('Window changed');
            return match;
          };
          site.close=reader.close;
        } else if (appMatches(target,'Chrome') && /\btabs?\b/i.test(task)) {
          site=readSite?.(task,signal);
        }
        if (!query) progress('finding window');
        const execution = query ? webSearch(site,target,query,signal,async()=>{
          await guard(signal);
          if (!stillAllowed()) throw Error('Session ended');
        },progress) : createFreefallExecution({
          tabs: tabReader, progress,
          site,
          app: target,
          draftBody, launchAttempted:req.launchAttempted,
          task,
          signal,
          command: control,
          checkAccess: guard,
          current: stillAllowed,
        });
        const completed = await dependencies.runFreefall({
          id: req.id,
          task,
          signal, ask,
          observe: async () => {
            progress('reading controls');
            return execution.observe();
          },
          execute: execution.execute,
          onProgress: progress,
        }).finally(()=>{tabReader?.close?.();site?.close?.();});
        if (completed?.done !== true || !execution.result) throw Error('Unverified');
        if (!stillAllowed()) throw Error('Freefall unavailable');
        return execution.result;
      }
      const control = command || desktop(binary,signal,guard);
      if (plan?.target === 'focus' || plan?.target === 'option') {
        return typeDraft(null, {
          command:control, signal, progress, focusOnly:!plan.label, option:plan.label,
          approve: (target,item) => plan.label
            ? confirm('Select this T3 option?',target.title + '\n' + item.name,'Select',signal,false,true)
            : routine || confirm('Focus the T3 message box?', target.title + '\n' + item.name, 'Focus', signal),
        }).catch(err => {
          if (err.message === 'Draft unavailable') throw Error('No controls');
          throw err;
        });
      }
      if (plan) {
        const text = plan.text;
        if (typeof text !== 'string' || !text.trim() || text.length > 12000 ||
            /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(text)) throw Error('Missing draft');
        drafts.text = text;
        drafts.changed?.();
        await guard(signal);
        signal.throwIfAborted();
        if (plan.target === 'note') {
          progress('saving note');
          return { outcome:'note saved', reply:await writeNote(path.join(app.getPath('userData'),'Drafts'),text,signal) };
        }
        try {
          progress('drafting in T3');
          return await typeDraft(text, {
            command:control, signal, progress, backgroundOnly:routine,
            approve: (target,item) => routine || confirm('Insert draft into T3?', target.title + '\n' + item.name + '\n\n' + text, 'Insert unsent', signal),
          });
        } catch (err) {
          if (err.message === 'Cancelled') throw err;
          reports?.record(failures.get(err.message)?.[0] || 'helper failed');
          return { outcome:'draft retained', reply:'I couldn’t verify insertion in T3. Your draft is in Settings under Memory. You can say “Put the prompt in Notepad”.' };
        }
      }
      const key = settings.planComputer ? null : readKey(settings, safeStorage);
      const ask = async messages => {
        const answer = settings.planComputer
          ? await chatAccount.infer(settings.planModel, require('./chatgpt').planInput({messages},true), signal)
          : await complete({ apiBase: settings.apiBase, model: modelFor(req), key }, messages, signal);
        signal.throwIfAborted();
        if (req.mode === 'view' && !targetApp && screenContext &&
            !await screenContext.validate({signal,requestId:req.id})) throw Error('Window changed');
        return answer;
      };
      return runAgent(req, {
        delegated: settings.voice === 'codex' && req.delegated === true,
        signal, progress,
        ask,
        command: control,
        async capture() {
          return 'data:image/jpeg;base64,' + (await viewScreenshot(signal, req)).toString('base64');
        },
        approve: (target, item, action) => (routine && action.routine) || confirm('Confirm ' + action.action + ' in ' + target.app_name,
          [target.title, item.role + ' · ' + item.name, action.text || '', 'Requested task: ' + req.task].join('\n'),
          'Allow action', signal, false, action.confirmSend),
      });
    },
  });
}

module.exports = { provider, readKey, deviceSession, localAgent, asksForT3, namesWindow };
