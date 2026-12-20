'use strict';
const { spawn } = require('node:child_process');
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
  let child, pending, warming, stopped = false, buffer = '';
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
  function exchange(command) {
    if (pending) return Promise.resolve(null);
    return new Promise(resolve => {
      const timer = setTimeout(stop, !child ? 12000 : command ? 3500 : 1200);
      pending = data => {
        clearTimeout(timer);
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      };
      if (!child) {
        const win = platform === 'win32';
        const exe = win ? path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe') : '/usr/bin/osascript';
        const args = win ? ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',
          Buffer.from(source, 'utf16le').toString('base64')] : ['-l','JavaScript','-e',source];
        const proc = child = spawn(exe, args, { windowsHide:true, stdio:['pipe','pipe','ignore'] });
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
      child.stdin.write((typeof command === 'string' ? command : command ? Buffer.from(JSON.stringify(command)).toString('base64') : 'read') + '\n');
    });
  }
  return {
    stamp() { return exchange('clock'); },
    warm() { warming = exchange('warm').finally(() => { warming = null; }); },
    async read() {
      if (warming) await warming;
      if (stopped) return null;
      const raw = await exchange();
      const value = normalize(raw);
      if (value && raw.target) value.target = raw.target;
      return value;
    },
    async replace(target, original, text) { return await exchange({target, original, text}) === true; },
    stop() { stopped = true; stop(); },
  };
}

function editIntent(text) {
  return typeof text === 'string' && text.length <= 1000 &&
    /^(?:please[ ,]+)?(?:(?:rewrite|rephrase|edit|shorten|proofread|translate|replace|correct|revise) (?:this|that|it|the (?:selection|selected text|highlighted text))\b|(?:fix|correct) (?:the |my )?(?:spelling|grammar|typos|punctuation)\b|make (?:this|it|the selection) (?:more |less |shorter|longer|clearer|formal|friendlier|concise|professional)|(?:תקן|תתקן|כתוב מחדש|תכתוב מחדש|שכתב|תשכתב|קצר|תקצר|תחליף|תרגם|תתרגם) (?:את )?(?:זה|הטקסט|הבחירה|השגיאות))/iu.test(text.trim()) &&
    !/\b(?:don['’]?t|do not|instead|without (?:editing|changing|replacing)|cancel|never)\b|אל (?:ת|ל)/iu.test(text);
}

// Keep only a fingerprint between samples. Re-read on demand and never reuse a stale selection.
function watchSelection(notify, reader = nativeReader(process.platform)) {
  let closed = false, writing = false, lease, timer, last, consumed, pending, revision = 0;
  function refresh() {
    if (closed) return Promise.resolve(null);
    if (pending) return pending;
    clearTimeout(timer);
    pending = reader.read().catch(() => null).then(value => {
      pending = null;
      if (closed) return null;
      timer = setTimeout(refresh, 85);
      const fingerprint = value && createHash('sha256').update(JSON.stringify(value)).digest('hex');
      if (fingerprint !== last) {
        lease = null;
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
    async take(id, request = {}) {
      const editing = editIntent(request.instruction) && /^[a-f0-9]{32}$/.test(request.id);
      const revisit = editing && request.revisit === true;
      if (lease && Date.now() >= lease.expires) lease = null;
      if (closed || writing || (consumed && !revisit) || !last || revision !== id || lease) return null;
      const value = await refresh();
      if (closed || writing || (consumed && !revisit) || !value || revision !== id || lease) return null;
      consumed = true;
      if (editing && value.target) lease = { id:request.id, expires:Date.now()+30000 };
      notify(null, id);
      const {app,text,format} = value;
      return {app,text,format};
    },
    // A native preview temporarily owns focus. Resume sampling before any
    // write so replace() still verifies the original range, field and text.
    async confirm(id, ask) {
      await pending;
      if (closed || !lease || lease.id !== id || Date.now() >= lease.expires) return false;
      clearTimeout(timer);
      try {
        return await ask() && !closed && lease?.id === id;
      } finally {
        if (!closed) void refresh();
      }
    },
    async replace(id, text, checkAccess) {
      if (!lease || lease.id !== id || closed) return false;
      const ticket = lease;
      if (typeof text !== 'string' || !text.trim() || text.length > 6000 || text.includes('\0')) {
        lease = null;
        return false;
      }
      if (checkAccess) {
        try { await checkAccess(AbortSignal.timeout(4500)); }
        catch { if (ticket === lease) lease = null; return false; }
        if (closed || ticket !== lease) return false;
      }
      const value = await refresh();
      if (closed || ticket !== lease) return false;
      lease = null;
      if (!value?.target || Date.now() >= ticket.expires || text === value.text) return false;
      clearTimeout(timer);
      writing = true;
      const ok = await reader.replace(value.target, value.text, text).catch(() => false);
      writing = false;
      void refresh();
      return !closed && ok === true;
    },
    stop() { closed = true; clearTimeout(timer); reader.stop(); },
  };
}
module.exports = { normalize, watchSelection, nativeReader, editIntent };
