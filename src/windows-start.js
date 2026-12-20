'use strict';
const path=require('node:path');
const fs=require('node:fs/promises');
const run=require('node:util').promisify(require('node:child_process').execFile);
const script=require('node:fs').readFileSync(path.join(__dirname,'windows-start.ps1'),'utf8');

async function query(params,signal) {
  let stdout;
  try {
    ({stdout}=await run(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',script],
    {env:{...process.env,VB_PIDS:'',VB_USERAPP:'',VB_LINK:'',VB_AUMID:'',...params},signal,timeout:5000,windowsHide:true}));
  } catch (err) {
    signal?.throwIfAborted();
    if (err.stderr?.includes('Ambiguous target')) throw Error('Ambiguous target');
    if (/Untrusted shortcut|Invalid shortcut|Target changed/.test(err.stderr)) throw Error('Untrusted shortcut');
    throw Error('Unverified');
  }
  return JSON.parse(stdout.trim()||'[]');
}

async function startApp(app,signal) {
  app=app?.replace(/ \(Nightly\)$/i,' Nightly');
  if(process.platform!=='win32'||!app?.trim()||!/^[\p{L}\p{N} .'-]+$/u.test(app))return null;
  const roots=[process.env.ProgramFiles,process.env['ProgramFiles(x86)']].filter(Boolean);
  const entries=await query({VB_APP:app,ProgramFilesX86:roots[1]||roots[0]},signal);
  const matches=entries.some(i=>i.exact)?entries.filter(i=>i.exact):entries;
  if(matches.length>1)throw Error('Ambiguous target');
  const entry=matches[0];
  if(!entry)return null;
  const allowedRoots=entry.userApp?[path.join(process.env.LOCALAPPDATA,'Programs')]:roots;
  const file=await fs.realpath(entry.path);
  if(file.toLowerCase()!==entry.path.toLowerCase()||!allowedRoots.some(root=>file.toLowerCase().startsWith(root.toLowerCase()+'\\')))return null;
  if(!require('./freefall-execution').validApp(entry.name))return null;
  if(!entry.aumid && !entry.userApp && (await fs.realpath(entry.link)).toLowerCase()!==entry.link.toLowerCase())return null;
  entry.open=()=>query(entry.userApp?{VB_USERAPP:'1',VB_FILE:file,VB_PRODUCT:entry.product,VB_DIGEST:entry.digest}:
    entry.aumid?{VB_AUMID:entry.aumid,VB_FILE:file}:
    {VB_LINK:entry.link,VB_FILE:file,VB_DIGEST:entry.digest},signal);
  const client=file.replace(/\.exe$/i,'Client.exe');
  // Associate a separate UI only by verified process path and product, never a title.
  const linked=entry.aumid||entry.userApp?null:await fs.realpath(client).catch(()=>null);
  entry.matchWindows=async windows=>{
    const candidates=windows.filter(w=>typeof w.app_name==='string' && [file,client].some(p=>path.basename(p).toLowerCase()===w.app_name.toLowerCase()));
    if(!candidates.length)return [];
    const pids=await query({VB_PIDS:candidates.map(w=>w.pid).join(','),VB_FILE:file,
      VB_CLIENT:linked?.toLowerCase()===client.toLowerCase()?client:'',VB_PRODUCT:entry.product},signal);
    return candidates.filter(w=>pids.includes(Number(w.pid)));
  };
  return entry;
}
module.exports={startApp};
