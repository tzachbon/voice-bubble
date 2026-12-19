'use strict';
const path = require('node:path');
const { spawn } = require('node:child_process');

const MAX_BYTES = 5_500_000;
const phases = new Set(['reading controls', 'planning action', 'using control', 'entering text', 'checking result']);

// Do not inherit account tokens, Python configuration or an external interpreter.
function launch() {
  const packaged = process.resourcesPath && !process.defaultApp;
  const root = packaged ? path.join(process.resourcesPath, 'freefall') : path.resolve(__dirname, '../build/freefall');
  const python = path.join(root, 'python');
  const worker = path.join(packaged ? root : __dirname, 'freefall_worker.py');
  const { SystemRoot, TEMP, TMP } = process.env;
  return spawn(path.join(python, 'python.exe'), ['-I', '-B', worker], {
    cwd: root, env: { SystemRoot, WINDIR: SystemRoot, TEMP, TMP, PATH: python },
    windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
  });
}

// Reject oversized or unfinished lines before parsing. Chunks can split UTF-8.
async function* packets(stdout) {
  let rest = '';
  for await (const chunk of stdout.setEncoding('utf8')) {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    if (Buffer.byteLength(rest) > MAX_BYTES) throw Error('Invalid response');
    for (const line of lines) {
      if (Buffer.byteLength(line) > MAX_BYTES) throw Error('Invalid response');
      try { yield JSON.parse(line); } catch { throw Error('Invalid response'); }
    }
  }
  throw Error('Freefall unavailable');
}

function validateMessages(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 24) throw Error('Invalid response');
  return messages.map(m => {
    if (!['system', 'assistant', 'user'].includes(m?.role) || typeof m.content !== 'string')
      throw Error('Invalid response');
    return {role:m.role, content:m.content};
  });
}

async function runFreefall({id, task, signal = AbortSignal.timeout(150000), ask, observe, execute, onProgress, brief=false}) {
  if (process.platform !== 'win32') throw Error('Freefall unavailable');
  if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(id) || !task?.trim() || task.length > 12000) throw Error('Invalid text');
  signal.throwIfAborted();
  let observation = brief ? undefined : await observe();
  signal.throwIfAborted();
  const child = launch();
  const closed = new Promise(resolve => child.once('close', resolve));
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once:true });
    child.on('error', () => reject(Error('Freefall unavailable')));
    child.stdin.on('error', () => reject(Error('Freefall unavailable')));
  });
  function write(data) {
    signal.throwIfAborted();
    const line = JSON.stringify({id, ...data}) + '\n';
    if (Buffer.byteLength(line) > MAX_BYTES) throw Error('Invalid response');
    child.stdin.write(line);
  }

  async function work() {
    write({type:'start', task, observation, brief});
    let findings;
    let seq = 0;
    for await (const msg of packets(child.stdout)) {
      signal.throwIfAborted();
      if (msg?.id !== id) throw Error('Invalid response');
      if (msg.type === 'progress') {
        if (phases.has(msg.phase)) onProgress?.(msg.phase);
        continue;
      }
      if (brief && msg.type === 'findings' && findings && msg.text === findings) return {findings};
      if (brief && (seq || msg.type !== 'provider_request')) throw Error('Unverified');
      if (msg.type === 'error' || msg.type === 'result') {
        if (!brief && observation.controls.every(c=>c.role==='tab') && msg.code==='unverified_completion') throw Error('No tabs');
        throw Error('Freefall refused an unverified action');
      }
      if (msg.requestId !== ++seq || seq > 36) throw Error('Invalid response');
      let result;
      if (msg.type === 'provider_request') {
        const messages = validateMessages(msg.messages);
        let text;
        try {
          text = !brief && observation.press ? 'press #'+observation.press : await ask(messages);
        } catch { throw Error('Freefall unavailable'); }
        if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw Error('Invalid response');
        if (brief) {
          findings = text.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu,' ').trim().slice(0,480);
          if (!findings || findings.toLowerCase() === task.toLowerCase()) throw Error('Unverified');
          text = findings;
        }
        result = {text};
      } else if (msg.type === 'command_request') {
        const command = msg.command;
        if (!['click','focus','type'].includes(command?.action) || !Number.isSafeInteger(command.id) ||
            !observation.controls.some(item => item.id === command.id)) throw Error('Unknown control');
        const action = await execute(command);
        signal.throwIfAborted();
        // Only an independent native readback can end a job successfully.
        if (action?.done === true) return {done:true};
        if (action?.done !== false) throw Error('Unverified');
        observation = await observe();
        result = {done:false, observation};
      } else throw Error('Invalid response');
      write({type:'response', requestId:seq, ok:true, result});
    }
  }

  try {
    return await Promise.race([work(), stopped]);
  } finally {
    signal.removeEventListener('abort', abort);
    child.stdin.destroy();
    if (child.pid && child.exitCode === null) child.kill();
    await closed;
  }
}

module.exports = { runFreefall };
