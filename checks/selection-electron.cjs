'use strict';
// On Windows, run with electron checks/selection-electron.cjs. Never inspect the user's desktop.
const {app, BrowserWindow} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const {promisify} = require('node:util');
const assert = require('node:assert/strict');
const exec = promisify(require('node:child_process').execFile);
app.disableHardwareAcceleration();
app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'vb-doc-')));
app.whenReady().then(async () => {
  const win = new BrowserWindow({show:false, skipTaskbar:true, opacity:0, focusable:false,
    x:-30000, y:-30000, width:600, height:400, webPreferences:{backgroundThrottling:false}});
  await win.loadURL('data:text/html,' + encodeURIComponent(
    '<p>Before</p><article><strong>Selected</strong> words only</article><textarea>Draft</textarea>'));
  win.showInactive();
  await win.webContents.executeJavaScript('getSelection().selectAllChildren(document.querySelector("article")); void 0');
  const handle = win.getNativeWindowHandle().readUInt32LE();
  const source = fs.readFileSync(path.resolve(__dirname, '../src/selection.ps1'), 'utf8');
  const code = source.slice(0, source.indexOf('while ($null'))
    .replaceAll('[Windows.Automation.AutomationElement]::FocusedElement', '$window')
    .replaceAll('[VoiceEdit]::GetForegroundWindow()', '$fixture')
    .replaceAll('$source.ProcessName', () => "'T3 Code (Nightly)'");
  assert.doesNotMatch(code, /FocusedElement|\[VoiceEdit\]::GetForegroundWindow/);
  const script = code + `
$fixture = [IntPtr]${handle}
$window = [Windows.Automation.AutomationElement]::FromHandle($fixture)
if ($window.Current.ProcessId -ne ${process.pid}) { throw 'Wrong process' }
for ($n=0; $n -lt 10; $n++) {
    $value = Read-VoiceSelection
    if ($value) { $value | ConvertTo-Json -Compress; break }
    Start-Sleep -Milliseconds 160
}
`;
  const {stdout} = await exec('powershell.exe', ['-NoProfile','-NonInteractive','-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {windowsHide:true, timeout:12000});
  assert.deepEqual(JSON.parse(stdout), {app:'T3 Code (Nightly)', text:'Selected words only'});
  console.log('Read just the selected conversation text, with no write target.');
  app.exit(0);
}).catch(err => { console.error(err.message.slice(-300)); app.exit(1); });
