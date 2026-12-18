'use strict';
// Pure logic, no Electron imports, so `node --test` can cover it.
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = Object.freeze({
  serverUrl: '',
  hotkey: 'CommandOrControl+Shift+Space',
  launchAtLogin: true,
});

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
  return out;
}

function saveSettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
  fs.renameSync(tmp, file);
}

module.exports = { DEFAULTS, parseServerUrl, bubbleUrl, sameOrigin, allowPermission, loadSettings, saveSettings };
