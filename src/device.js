'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { validRequest, endpoint, runAgent, checkGames, complete, desktop } = require('./agent');

function provider(settings, values, storage) {
  const apiBase = values.apiBase ? endpoint(values.apiBase) : '';
  const model = String(values.model || '').trim();
  if (values.computer && (!apiBase || !model || model.length > 200)) throw Error('Missing endpoint or model');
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

function deviceSession({ settings, current, approve, execute }) {
  const token = randomUUID();
  const seen = new Set();
  const close = new AbortController();
  let busy = false;
  return {
    token,
    end: () => close.abort(),
    async request(id, req) {
      if (id !== token || !settings.computer || !current() || close.signal.aborted || busy ||
          !validRequest(req) || seen.has(req.id) || seen.size >= 100) return 'Request unavailable.';
      seen.add(req.id);
      busy = true;
      const signal = AbortSignal.any([close.signal, AbortSignal.timeout(150000)]);
      try {
        if (!await approve(req, signal) || !current() || signal.aborted) return 'Request cancelled.';
        const reply = await execute(req, signal);
        return current() && !signal.aborted ? reply.slice(0, 600) : '';
      } catch (e) {
        if (signal.aborted) return 'Computer task stopped.';
        return e.message === 'Gaming' ? 'Computer access is paused while a game is running.'
          : 'I couldn’t complete that task. Check the app, model and desktop permissions.';
      } finally {
        busy = false;
      }
    },
  };
}

function localAgent(electron, win, settings, current, checkAccess = checkGames) {
  const { app, safeStorage, dialog, desktopCapturer, screen } = electron;
  const binary = app.isPackaged
    ? path.join(process.resourcesPath, process.platform === 'win32' ? 'agent-desktop.exe' : 'agent-desktop')
    : path.join(__dirname, '../node_modules/agent-desktop/bin', 'agent-desktop-' + process.platform + '-' + process.arch + (process.platform === 'win32' ? '.exe' : ''));
  let display;
  const modelFor = req => req.mode === 'view' && settings.visionModel ? settings.visionModel : settings.model;
  const confirm = async (message, detail, button, signal) => {
    if (signal.aborted || !current()) return false;
    const choice = await dialog.showMessageBox(win, {
      type: 'question', title: 'Voice Bubble', message, detail, signal,
      buttons: ['Cancel', button], defaultId: 0, cancelId: 0, noLink: true,
    });
    return choice.response === 1 && !signal.aborted && current();
  };
  return deviceSession({
    settings, current,
    approve: async (req, signal) => {
      await checkAccess(signal);
      if (signal.aborted || !current()) return false;
      const view = req.mode === 'view';
      display = screen.getDisplayMatching(win.getBounds());
      const data = view ? 'one screenshot of ' + (display.label || 'display ' + display.id) : 'open window titles and selected app controls';
      return confirm(view ? 'Share one screenshot?' : 'Let the agent use your apps?',
        req.task + '\n\nShare ' + data + ' with ' + modelFor(req) + ' at ' + settings.apiBase +
        '. A short reply goes to ' + new URL(settings.serverUrl).origin + '. Hide the bubble to stop.',
        view ? 'Share once' : 'Start task', signal);
    },
    async execute(req, signal) {
      const key = readKey(settings, safeStorage);
      return runAgent(req, {
        signal,
        ask: messages => complete({ apiBase: settings.apiBase, model: modelFor(req), key }, messages, signal),
        command: desktop(binary, signal),
        async capture() {
          await checkGames(signal);
          signal.throwIfAborted();
          const screens = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1600, height: 1000 } });
          const source = screens.find(s => s.display_id === String(display.id));
          if (!source || source.thumbnail.isEmpty()) throw Error('No display');
          return 'data:image/jpeg;base64,' + source.thumbnail.toJPEG(83).toString('base64');
        },
        approve: (target, item, action) => confirm('Confirm ' + action.action + ' in ' + target.app_name,
          [target.title, item.role + ' · ' + item.name, action.text || '', 'Requested task: ' + req.task].join('\n'),
          'Allow action', signal),
      });
    },
  });
}

module.exports = { provider, readKey, deviceSession, localAgent };
