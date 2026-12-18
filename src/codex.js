'use strict';
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// GUI apps often inherit a shorter PATH than a terminal.
function codexPath() {
  const windows = process.platform === 'win32';
  const dirs = (process.env.PATH || '').split(path.delimiter);
  if (windows && process.env.LOCALAPPDATA)
    dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'));
  if (!windows) dirs.push('/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin'));
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    const exe = path.join(dir, windows ? 'codex.exe' : 'codex');
    try {
      if (fs.statSync(exe).isFile()) return exe;
    } catch { /* Not installed here. */ }
  }
}

const unavailable = 'Install or update Codex CLI and sign in with ChatGPT.';
const failed = 'Codex Voice unavailable. Check your plan or try again.';

// A single visible call owns a private stdio server. No auth data, CLI output
// or arbitrary app-server methods cross the renderer bridge.
function codexAnswer(offer, signal, launch = spawn, executable = codexPath()) {
  if (!executable || signal.aborted) return Promise.resolve({error:unavailable});
  return new Promise(resolve => {
    const cwd = os.tmpdir();
    const env = {};
    for (const [key,value] of Object.entries(process.env)) {
      if (/^(path|home|userprofile|appdata|localappdata|systemroot|windir|temp|tmp|tmpdir|codex_home|lang|username|user|xdg_config_home)$/i.test(key))
        env[key] = value;
    }
    const disabled = ['hooks','plugins','apps','memories','shell_tool','unified_exec'];
    let child;
    try {
      child = launch(executable, ['app-server','--stdio', ...disabled.flatMap(name=>['--disable',name])],
        {cwd, env, windowsHide:true, stdio:['pipe','pipe','ignore']});
    } catch { resolve({error:unavailable}); return; }
    let threadId, closed = false, accepted = false, sdp, ready = false;
    const timer = setTimeout(stop, 15000);
    const abort = () => stop();
    function send(method,params,id) {
      if (child.stdin.writable) child.stdin.write(JSON.stringify({method,params,id})+'\n');
    }
    function stop(error = failed) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
      resolve({error});
      if (threadId) send('thread/realtime/stop',{threadId},6);
      child.stdin.end();
      if (child.exitCode === null) setTimeout(()=>child.kill(), 800).unref();
    }
    child.on('error',()=>stop(unavailable));
    child.once('exit',abort);
    child.stdin.on('error',abort);
    child.stdout.on('error',abort);
    signal.addEventListener('abort',abort,{once:true});
    const lines = createInterface({input:child.stdout});
    lines.on('error',abort);
    lines.on('line',line=>{
      if (closed) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return stop(); }
      const {id,method,params,result,error} = msg || {};
      if (error || (method && id != null)) return stop();
      if (method) {
        if (!threadId || params?.threadId !== threadId) return;
        if (method === 'thread/realtime/closed' || method === 'thread/realtime/error') return stop();
        if (method !== 'thread/realtime/sdp') return;
        if (typeof params.sdp !== 'string' || !params.sdp.startsWith('v=0') || params.sdp.length > 65536) return stop();
        sdp = params.sdp;
      } else if (id === 1) {
        send('initialized',{});
        send('account/read',{refreshToken:false},2);
      } else if (id === 2) {
        if (result?.account?.type !== 'chatgpt') return stop(unavailable);
        send('config/read',{includeLayers:false},3);
      } else if (id === 3) {
        if (!result?.config) return stop();
        const servers = Object.keys(result.config.mcp_servers || {});
        send('thread/start',{cwd,ephemeral:true,modelProvider:'openai',approvalPolicy:'never',
          sandbox:'read-only',environments:[],selectedCapabilityRoots:[],
          config:{project_doc_max_bytes:0,mcp_servers:Object.fromEntries(servers.map(key=>[key,{enabled:false}]))},
          baseInstructions:'Voice conversation only. Do not run tools or take actions.'},4);
      } else if (id === 4) {
        if (!result?.thread?.id || result.approvalPolicy !== 'never' || !result.thread.ephemeral || result.modelProvider !== 'openai' ||
            result.sandbox?.type !== 'readOnly') return stop();
        threadId = result.thread.id;
        send('mcpServerStatus/list',{threadId},7);
      } else if (id === 7) {
        if (!Array.isArray(result?.data) || result.nextCursor ||
            result.data.some(server => server?.runtimeStatus !== 'disabled')) return stop();
        send('thread/realtime/start',{threadId,outputModality:'audio',version:'v3',includeStartupContext:false,
          prompt:'You are Voice Bubble. Have a natural conversation in the caller’s language. Keep replies short. You have no screen or desktop access.',
          transport:{type:'webrtc',sdp:offer}},5);
      } else if (id === 5) accepted = true;
      if (!ready && accepted && sdp) {
        ready = true;
        clearTimeout(timer);
        resolve({sdp});
      }
    });
    send('initialize',{clientInfo:{name:'voice_bubble',title:'Voice Bubble',version:'1.0'},
      capabilities:{experimentalApi:true}},1);
  });
}

module.exports = {codexAnswer, codexPath};
