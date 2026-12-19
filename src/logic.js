'use strict';
// Pure logic, no Electron imports, so `node --test` can cover it.
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = Object.freeze({
  serverUrl: '',
  voice: 'self',
  freefallProvider: '',
  desktopTasks: false,
  planModel: '',
  planVoice: false,
  planComputer: false,
  liveKey: '',
  liveSelection: false,
  hotkey: 'CommandOrControl+Shift+Space',
  launchAtLogin: true,
  opacity: 100,
  instructions: '',
  displayName: '',
  selection: false,
  editSelection: false,
  memory: '',
  computer: false,
  handsFree: false,
  routineActions: false,
  allowDuringGames: false,
  apiBase: '',
  model: '',
  visionModel: '',
  encryptedKey: '',
});

const FREEFALL_PROVIDERS = new Set(['', 'ollama', 'chatgpt', '9router']);

function freefallProvider(value) {
  return typeof value === 'string' && FREEFALL_PROVIDERS.has(value) ? value : '';
}

function freefallEnabled(settings, platform) {
  return ['win32','darwin'].includes(platform) && settings?.computer === true &&
    (settings.voice === 'codex' || settings.desktopTasks === true) &&
    !!freefallProvider(settings.freefallProvider);
}

function preferences(input) {
  return {
    freefallProvider: freefallProvider(input?.freefallProvider),
    opacity: Number.isFinite(input?.opacity) ? Math.min(100, Math.max(35, Math.round(input.opacity))) : 100,
    selection: input?.selection === true,
    editSelection: input?.selection === true && input.computer === true && input.handsFree === true && input.editSelection === true,
    displayName: typeof input?.displayName === 'string' ? input.displayName.trim().slice(0, 60) : '',
    memory: typeof input?.memory === 'string' ? input.memory.trim().slice(0, 1500) : '',
    instructions: typeof input?.instructions === 'string' ? input.instructions.trim().slice(0, 1500) : '',
    computer: input?.computer === true,
    allowDuringGames: input?.computer === true && input.allowDuringGames === true,
    handsFree: input?.computer === true && input.handsFree === true,
    routineActions: input?.voice === 'codex' && input.computer === true && input.handsFree === true && input.routineActions === true,
  };
}

function keepAccess(previous, next, key) {
  return next.computer && next[key] === true && previous.serverUrl === next.serverUrl &&
    previous.voice===next.voice &&
    freefallProvider(previous.freefallProvider) === freefallProvider(next.freefallProvider) &&
    !!previous.planComputer === !!next.planComputer &&
    (!(previous.planComputer || next.planComputer || previous.freefallProvider === 'chatgpt' || next.freefallProvider === 'chatgpt') || previous.planModel === next.planModel) &&
    previous.apiBase === next.apiBase && previous.model === next.model && previous.visionModel === next.visionModel;
}

function parseServerUrl(input) {
  let url;
  try {
    url = new URL(String(input ?? '').trim());
  } catch {
    throw new Error('Enter a full URL, like https://your-server.example:8464');
  }
  if (url.protocol !== 'https:') throw new Error('The server URL must start with https://');
  if (url.username || url.password) throw new Error('The server URL must not contain a username or password');
  return url;
}

// <serverURL>/bubble/ ; keeps any path prefix, drops query and hash.
function bubbleUrl(serverUrl) {
  const url = parseServerUrl(serverUrl);
  url.search = '';
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return new URL('bubble/', url);
}

// Probe the page without rendering it or opening a microphone session.
async function checkServer(input, request = fetch) {
  const server = parseServerUrl(input);
  server.search = '';
  server.hash = '';
  server.pathname = server.pathname.replace(/\/bubble\/?$/, '/');
  let page = bubbleUrl(server);
  const signal = AbortSignal.timeout(8000);
  for (let redirects = 0; redirects <= 5; redirects++) {
    let response;
    try {
      response = await request(page.href, { credentials: 'omit', redirect: 'manual', signal });
      await response.body?.cancel();
    } catch {
      throw new Error('Couldn’t reach the bubble page. Check the address and your network, then try again.');
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      const target = location && URL.parse(location, page);
      if (!target || target.protocol !== 'https:' || target.origin !== server.origin || target.username || target.password) {
        throw new Error('The server redirected outside the allowed address. Check the URL.');
      }
      page = target;
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error('Access denied. Check that this device is signed in to the right network.');
    }
    if (!response.ok || !/^text\/html\b/i.test(response.headers.get('content-type') || '')) {
      throw new Error('No bubble page found. Check the server address and port.');
    }
    return server.href;
  }
  throw new Error('Too many redirects. Check the server address.');
}

function sameOrigin(url, origin) {
  if (!origin) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

// Only microphone access, only for the configured origin.
function allowPermission(permission, requestingUrl, mediaTypes, origin) {
  return permission === 'media'
    && sameOrigin(requestingUrl, origin)
    && Array.isArray(mediaTypes)
    && mediaTypes.length > 0
    && mediaTypes.every((t) => t === 'audio');
}

function loadSettings(file) {
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {};
  } catch {
    // Missing or corrupt file: fall back to defaults.
  }
  const out = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (typeof data[key] === typeof DEFAULTS[key]) out[key] = data[key];
  }
  return { ...out, ...preferences(out) };
}

function saveSettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
  fs.renameSync(tmp, file);
}

module.exports = { DEFAULTS, preferences, keepAccess, freefallProvider, freefallEnabled, parseServerUrl, bubbleUrl, checkServer, sameOrigin, allowPermission, loadSettings, saveSettings };
