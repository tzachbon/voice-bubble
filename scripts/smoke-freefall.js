'use strict';
// Verify the packaged files on a clean Windows runner. No model or desktop requests.
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

const resources = path.resolve(process.argv[2]);
const root = path.join(resources, 'freefall');
const python = path.join(root, 'python/python.exe');
const worker = path.join(root, 'freefall_worker.py');
for (const file of ['LICENSE.txt', 'python/LICENSE.txt', 'python/Lib/site-packages/freefall/brain/loop.py']) {
  assert.ok(existsSync(path.join(root, file)), file);
}
assert.deepEqual(readFileSync(worker), readFileSync(path.join(__dirname, '../src/freefall_worker.py')));

let child;
const spawn = cp.spawn;
cp.spawn = (file, args, options) => {
  assert.equal(file, python);
  assert.ok(args.includes(worker) && args.includes('-I') && args.includes('-B'));
  assert.ok(options.windowsHide && !options.shell);
  return child = spawn(file, args, options);
};
process.resourcesPath = resources;
process.defaultApp = false;
const { runFreefall } = require('../src/freefall-bridge');

async function smoke(fail) {
  let asks = 0, writes = 0;
  const result = runFreefall({
    id: 'a'.repeat(32), task: 'Type "synthetic draft" into Composer',
    signal: AbortSignal.timeout(20000),
    observe: async () => ({ controls: [{id:23, role:'AXTextField', name:'Composer', value:'', group:''}] }),
    ask: async () => {
      const handle = cp.execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-Process -Id ' + child.pid + ' -ErrorAction Stop).MainWindowHandle'], {windowsHide:true});
      assert.equal(handle.toString().trim(), '0');
      assert.equal(++asks, 1);
      if (fail) throw Error('Synthetic provider failure');
      return 'type #23 "synthetic draft"';
    },
    execute: async action => {
      assert.deepEqual(action, {action:'type', id:23, text:'synthetic draft'});
      writes++;
      return {done:true};
    },
    onProgress() {},
  });
  if (fail) await assert.rejects(result);
  else await result;
  assert.equal(asks, 1);
  assert.equal(writes, fail ? 0 : 1);
  assert.ok(child.exitCode !== null || child.signalCode !== null);
}
smoke(false).then(() => smoke(true)).then(() => console.log('Hidden Freefall worker and failure cleanup passed.'));
