'use strict';
const { spawn, execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function normalize(value) {
  if (typeof value?.app !== 'string' || !value.app.trim() || value.app.length > 80 ||
      /[\x00-\x1f]|1password|bitwarden|keepass|dashlane|lastpass|voice bubble/i.test(value.app) ||
      typeof value.text !== 'string' || !value.text.trim() || value.text.length > 6000 || value.text.includes('\0')) return null;
  const { app, text } = value;
  const markdown = /^(?: {0,3}(?:#{1,6} |[-*+] |\d+[.)] |> |```|~~~|\|.*\|)| {4}\S)|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)|`[^`]+`/m.test(text);
  const styles = [value.bold === true && 'bold', value.italic === true && 'italic'].filter(Boolean);
  return { app, text, format: [markdown ? 'Markdown' : 'text', ...styles].join(', ') };
}

function nativeReader(platform) {
  const source = fs.readFileSync(path.join(__dirname, platform === 'win32' ? 'selection.ps1' : 'selection-mac.js'), 'utf8');
  let child, pending, buffer = '';
  const finish = value => {
    if (!pending) return;
    const done = pending;
    pending = null;
    done(value);
  };
  function stop() {
    const previous = child;
    child = null;
    previous?.kill();
    buffer = '';
    finish(null);
  }
  function read() {
    if (pending) return Promise.resolve(null);
    return new Promise(resolve => {
      // Cold Windows hosts may spend several seconds loading UI Automation.
      // Startup runs in the background. Subsequent reads retain the short deadline.
      const timer = setTimeout(stop, platform === 'win32' && !child ? 12000 : 1200);
      pending = data => {
        clearTimeout(timer);
        try { resolve(normalize(JSON.parse(data))); } catch { resolve(null); }
      };
      if (platform === 'darwin') {
        const proc = child = execFile('/usr/bin/osascript', ['-l','JavaScript','-e',source],
          { maxBuffer:65536, timeout:1200 }, (err, data) => {
            if (child !== proc) return;
            child = null;
            finish(err ? null : data);
          });
        return;
      }
      if (!child) {
        const exe = path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
        const proc = child = spawn(exe, ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',
          Buffer.from(source, 'utf16le').toString('base64')], { windowsHide:true, stdio:['pipe','pipe','ignore'] });
        const drop = () => { if (child === proc) stop(); };
        proc.once('error', drop);
        proc.once('exit', drop);
        proc.stdin.on('error', drop);
        proc.stdout.setEncoding('utf8').on('data', chunk => {
          if (child !== proc) return;
          buffer += chunk;
          if (buffer.length > 65536) return stop();
          if (buffer.includes('\n')) {
            const line = buffer.trim();
            buffer = '';
            finish(line);
          }
        });
      }
      child.stdin.write('read\n');
    });
  }
  return { read, stop };
}

// Keep only a fingerprint between samples. Re-read on demand and never reuse a stale selection.
function watchSelection(notify, reader = nativeReader(process.platform)) {
  let closed = false, timer, last, consumed, pending, revision = 0;
  function refresh() {
    if (closed) return Promise.resolve(null);
    if (pending) return pending;
    clearTimeout(timer);
    pending = reader.read().catch(() => null).then(value => {
      pending = null;
      if (closed) return null;
      timer = setTimeout(refresh, process.platform === 'darwin' ? 850 : 450);
      const fingerprint = value && createHash('sha256').update(JSON.stringify(value)).digest('hex');
      if (fingerprint !== last) {
        last = fingerprint;
        consumed = false;
        notify(value ? {app:value.app, format:value.format, revision:++revision} : null);
      }
      return value;
    });
    return pending;
  }
  void refresh();
  return {
    async take(id) {
      if (closed || consumed || !last || revision !== id) return null;
      const value = await refresh();
      if (closed || consumed || !value || revision !== id) return null;
      consumed = true;
      notify(null);
      return value;
    },
    stop() { closed = true; clearTimeout(timer); reader.stop(); },
  };
}
module.exports = { normalize, watchSelection, nativeReader };
