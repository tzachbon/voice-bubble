'use strict';
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const blocked = /voice bubble|terminal|powershell|cmd(?:\.exe)?|console|devtools|1password/i;

async function foregroundWindow(signal) {
  signal?.throwIfAborted();
  let exe, args;
  if (process.platform === 'win32') {
    if (!process.env.SystemRoot) return null;
    exe = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    args = ['-NoProfile', '-NonInteractive', '-Command', String.raw`
$source = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class VoiceBubbleForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
}
'@
Add-Type -TypeDefinition $source
$handle = [VoiceBubbleForeground]::GetForegroundWindow()
if ($handle -eq [IntPtr]::Zero) { exit 1 }
[uint32]$processId = 0
[void][VoiceBubbleForeground]::GetWindowThreadProcessId($handle, [ref]$processId)
$process = Get-Process -Id $processId -ErrorAction Stop
$title = New-Object System.Text.StringBuilder 512
[void][VoiceBubbleForeground]::GetWindowText($handle, $title, $title.Capacity)
[pscustomobject]@{ id=$handle.ToInt64().ToString(); pid=$processId; processInstance=$process.StartTime.ToUniversalTime().Ticks.ToString(); app=$process.ProcessName; title=$title.ToString() } | ConvertTo-Json -Compress`];
  } else if (process.platform === 'darwin') {
    exe = '/usr/bin/osascript';
    args = ['-l', 'JavaScript', '-e', String.raw`
ObjC.import('AppKit'); ObjC.import('CoreGraphics');
const app=$.NSWorkspace.sharedWorkspace.frontmostApplication;
if (!app) throw new Error('No foreground app');
const pid=Number(app.processIdentifier);
const windows=ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(1,0)).filter(w=>w.kCGWindowOwnerPID===pid&&w.kCGWindowLayer===0);
if (!windows.length) throw new Error('No foreground window');
JSON.stringify({id:String(windows[0].kCGWindowNumber),pid,processInstance:String(app.bundleIdentifier||pid),app:ObjC.unwrap(app.localizedName),title:String(windows[0].kCGWindowName||'')})`];
  } else return null;
  try {
    const { stdout } = await run(exe, args, { signal, timeout: 3000, windowsHide: true, maxBuffer: 100000 });
    signal?.throwIfAborted();
    const value = JSON.parse(stdout.trim());
    return validIdentity(value) ? value : null;
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    return null;
  }
}

function validIdentity(value) {
  return !!value && /^\d+$/.test(String(value.id || '')) && String(value.app || '').trim().length > 0 &&
    !blocked.test(value.app) && (value.pid === undefined || Number.isSafeInteger(Number(value.pid)) && Number(value.pid) > 0);
}

function sameIdentity(a, b) {
  return a.id === b.id && String(a.app).toLowerCase() === String(b.app).toLowerCase() &&
    (a.pid == null || b.pid == null || Number(a.pid) === Number(b.pid)) &&
    (a.processInstance == null || b.processInstance == null || a.processInstance === b.processInstance) &&
    (a.title == null || b.title == null || a.title === b.title);
}

function createScreenContext(electron, win, settings, current, options = {}) {
  const { desktopCapturer, systemPreferences } = electron;
  const getForeground = options.getForegroundWindow || foregroundWindow;
  const hasAccess = options.hasScreenAccess || (() => process.platform !== 'darwin' ||
    systemPreferences?.getMediaAccessStatus?.('screen') === 'granted');
  const now = options.now || Date.now;
  let active = true, generation = 0, prepared = null, hint = null;
  const bubbleId = () => {
    try {
      const handle = win.getNativeWindowHandle();
      return handle.length >= 8 ? handle.readBigUInt64LE(0).toString() : String(handle.readUInt32LE(0));
    } catch { return null; }
  };
  const eligible = () => {
    try { return active && settings.computer === true && current() && hasAccess() === true; }
    catch { return false; }
  };
  const config = () => JSON.stringify([settings.voice, settings.computer, settings.planComputer,
    settings.planModel, settings.model, settings.visionModel, settings.apiBase, settings.encryptedKey,
    settings.freefallProvider]);
  const discard = () => {
    prepared?.abort?.signal.removeEventListener('abort', prepared.abort.listener);
    prepared?.image.fill(0);
    prepared = null;
  };
  async function readFrame(call, signal) {
    signal?.throwIfAborted();
    if (call !== generation || !eligible()) throw Error('No display');
    const first = hint && now()-hint.at<1000 ? hint.identity : await getForeground(signal);
    hint = null;
    if (!validIdentity(first) || first.id === bubbleId()) throw Error('No such window');
    const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1600, height: 1000 } });
    signal?.throwIfAborted();
    if (call !== generation || !eligible()) throw Error('No display');
    const matches = sources.filter(source => source.id?.startsWith('window:' + first.id + ':'));
    if (matches.length !== 1 || matches[0].thumbnail.isEmpty()) throw Error('No such window');
    const image = matches[0].thumbnail.toJPEG(83);
    if (!Buffer.isBuffer(image) || !image.length) throw Error('No display');
    const last = await getForeground(signal);
    if (call !== generation || !eligible() || !validIdentity(last) || !sameIdentity(first, last) || first.id === bubbleId()) {
      image.fill(0);
      throw Error('Window changed');
    }
    return { identity: first, image };
  }
  return {
    async start() {
      active = true;
      if (!eligible() || settings.handsFree !== true) return false;
      // Only prepare window identity. A request always gets fresh pixels.
      const call = generation;
      try {
        const identity = await getForeground();
        if (call !== generation || !eligible() || !validIdentity(identity) || identity.id === bubbleId()) return false;
        hint = {identity,at:now()};
        return true;
      } catch { return false; }
    },
    clear() {
      hint = null;
      active = false;
      generation++;
      discard();
    },
    async capture({ signal, requestId, authorized = false } = {}) {
      signal?.throwIfAborted();
      if (!/^[a-f0-9]{32}$/.test(requestId || '') || !eligible() || (!authorized && settings.handsFree !== true)) throw Error('No display');
      const call = generation;
      const frame = await readFrame(call, signal);
      if (call !== generation || !eligible()) { frame.image.fill(0); throw Error('No display'); }
      discard();
      prepared = { ...frame, requestId, generation:call, config:config() };
      if (signal) {
        const listener = () => { if (prepared?.requestId === requestId) discard(); };
        prepared.abort = { signal, listener };
        signal.addEventListener('abort', listener, { once: true });
      }
      return prepared.image;
    },
    async validate({ signal, requestId } = {}) {
      signal?.throwIfAborted();
      if (!prepared || prepared.requestId !== requestId) return false;
      const call = prepared.generation;
      try {
        if (!eligible() || config() !== prepared.config) return false;
        const identity = await getForeground(signal);
        if (call !== generation || !validIdentity(identity) || identity.id === bubbleId()) return false;
        const valid = prepared?.requestId === requestId && prepared.generation === call &&
          sameIdentity(prepared.identity, identity) && config() === prepared.config && eligible();
        return valid;
      } catch (error) {
        if (signal?.aborted) signal.throwIfAborted();
        return false;
      } finally { if (prepared?.requestId === requestId) discard(); }
    },
    release(requestId) { if (prepared?.requestId === requestId) discard(); },
  };
}

module.exports = { createScreenContext };
