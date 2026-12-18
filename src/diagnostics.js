'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Only fixed event names and timings belong here. User text stays in explicit reports.
const events = new Set([
  'tray ready', 'hotkey registered', 'hotkey failed', 'settings saved', 'settings window opened',
  'bubble shown', 'bubble hidden', 'loading', 'page loaded', 'page failed',
  'blocked navigation to', 'blocked window.open', 'session started', 'session ended',
  'system echo cancellation', 'standard echo cancellation', 'voice error',
  'view', 'act', 'capture', 'prompt shown', 'cancelled', 'gaming pause', 'task failed',
  'drafting in T3', 'saving note', 'note saved', 'control verified', 'draft retained',
  'text verified', 'no action', 'window unavailable', 'controls unavailable', 'invalid text', 'window changed',
  'unverified', 'step limit', 'invalid response', 'provider failed', 'display unavailable', 'helper failed',
  'reading screen', 'analyzing screen', 'finding window', 'reading controls', 'checking result',
  'planning action', 'entering text', 'using control',
  'selection read', 'selection unavailable',
  'task complete', 'report saved', 'reply latency',
]);

function diagnostics(directory, version) {
  const log = path.join(directory, 'events.jsonl');
  const recent = [];
  function record(event, ms) {
    if (!events.has(event)) return;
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

module.exports = { diagnostics };
