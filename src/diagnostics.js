'use strict';
const fs = require('node:fs');
const path = require('node:path');

// The rotating log and its report history accept only fixed event names and timings.
const events = new Set([
  'tray ready', 'hotkey registered', 'hotkey failed', 'settings saved', 'settings window opened',
  'bubble shown', 'bubble hidden', 'loading', 'page loaded', 'page failed',
  'blocked navigation to', 'blocked window.open', 'session started', 'session ended',
  'system echo cancellation', 'standard echo cancellation', 'voice error',
  'view', 'act', 'capture', 'prompt shown', 'cancelled', 'gaming pause', 'task failed',
  'drafting in T3', 'saving note', 'note saved', 'control verified', 'draft retained',
  'text verified', 'ambiguous app', 'launch blocked', 'no action', 'window unavailable', 'controls unavailable', 'invalid text', 'window changed',
  'unverified', 'step limit', 'invalid response', 'provider failed', 'display unavailable', 'helper failed',
  'reading screen', 'analyzing screen', 'finding window', 'reading controls', 'checking result',
  'tab unavailable', 'ambiguous tab', 'tab not exposed', 'reading tabs',
  'playing verified','pause verified','player unavailable','playback unverified','tool unavailable',
  'worker started','goal finished','first action','launch intent','launch dispatch','searching start','restoring window','reply audio','speech ended','intent received',
  'planning action', 'entering text', 'using control',
  'selection read', 'selection unavailable',
  'task complete', 'report saved', 'reply latency',
]);

// Opt-in for one day. Only the local tray can enable it. Never include this file in issue reports.
function temporaryTranscript(directory, onExpire, now = Date.now) {
  const file = path.join(directory, 'conversation.jsonl');
  const marker = path.join(directory, 'debug-until');
  const day = 24 * 3600000;
  let until = 0, timer;
  function disable() {
    until = 0;
    clearTimeout(timer);
    for (const name of [marker, file]) {
      try { fs.unlinkSync(name); } catch (e) { if (e.code !== 'ENOENT') console.warn('Could not remove temporary transcript data'); }
    }
  }
  function enabled() {
    if (until && now() >= until) {
      disable();
      onExpire();
    }
    return until > 0;
  }
  function start(deadline) {
    until = deadline;
    timer = setTimeout(() => { disable(); onExpire(); }, until - now());
    timer.unref();
  }
  function enable() {
    disable();
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const deadline = now() + day;
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      fs.writeFileSync(marker, String(deadline), { flag: 'wx', mode: 0o600 });
      start(deadline);
    } catch { disable(); }
  }
  try {
    const deadline = Number(fs.readFileSync(marker, 'utf8'));
    if (deadline > now() && deadline <= now() + day) start(deadline);
    else disable();
  } catch { disable(); }
  function write(event, text) {
    if (!enabled()) return;
    const row = { at: new Date(now()).toISOString(), event };
    if (event === 'user' || event === 'assistant') {
      if (typeof text !== 'string' || !text.trim()) return;
      row.text = text.slice(0, 12000);
    } else if (!events.has(event)) return;
    try {
      const line = JSON.stringify(row) + '\n';
      const info = fs.lstatSync(file);
      if (info.isFile() && info.nlink === 1 && info.size + Buffer.byteLength(line) <= 512 * 1024)
        fs.appendFileSync(file, line, { mode: 0o600 });
    } catch { /* A failed diagnostic write must not interrupt the call. */ }
  }
  return { enabled, enable, disable, write };
}

function diagnostics(directory, version, transcript) {
  const log = path.join(directory, 'events.jsonl');
  const recent = [];
  function record(event, ms) {
    if (!events.has(event)) return;
    transcript?.write(event);
    const item = { at: new Date().toISOString(), event };
    if (Number.isFinite(ms)) item.ms = Math.max(0, Math.round(ms));
    recent.push(item);
    if (recent.length > 80) recent.shift();
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (fs.statSync(log, { throwIfNoEntry: false })?.size >= 512 * 1024) {
        fs.renameSync(log, path.join(directory, 'events.previous.jsonl'));
      }
      fs.appendFileSync(log, JSON.stringify(item) + '\n', { mode: 0o600 });
    } catch { /* Logging must never prevent a voice session. */ }
  }

  function save(issue, image, status) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const at = new Date().toISOString();
    const folder = fs.mkdtempSync(path.join(directory, 'issue-' + at.replace(/[:.]/g, '-') + '-'));
    const report = { at, version, platform: process.platform, issue, screenshot: status, events: recent };
    if (image) fs.writeFileSync(path.join(folder, 'screen.jpg'), image, { mode: 0o600 });
    fs.writeFileSync(path.join(folder, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
    record('report saved');
  }
  return { directory, record, save };
}

module.exports = { diagnostics, temporaryTranscript };
