'use strict';
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {randomUUID}=require('node:crypto');
const {readFileSync,existsSync}=require('node:fs');
const path=require('node:path');
const {getDomainWithoutSuffix}=require('tldts');
const run=promisify(execFile);

function sites(pages) {
  const result=[];
  for (const page of pages) {
    if (page.type!=='page'||!page.targetId||!page.title) continue;
    let url;
    try { url=new URL(page.url); } catch { continue; }
    if (url.protocol!=='https:' || url.username || url.password) continue;
    const host=url.hostname;
    const label=getDomainWithoutSuffix(host,{allowPrivateDomains:true});
    if (!label || label.length<3 || !/^[a-z][a-z0-9]*$/.test(label)) continue;
    result.push({targetId:page.targetId,title:page.title,host,label});
  }
  return result;
}

function siteTab(pages,task) {
  const words=' '+task.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim()+' ';
  const matches=sites(pages).filter(({label})=>words.includes(' '+label+' tab ') || words.includes(' tab '+label+' '));
  if (!matches.length) return null;
  if (matches.length!==1 || pages.filter(p=>p.title===matches[0].title).length!==1) throw Error('Ambiguous tab');
  const {targetId,title,host}=matches[0];
  return {targetId,title,host};
}

// Keep page identity local to one call. Only site labels and counts are spoken.
function inventory(pages) {
  const entries=sites(pages);
  const counts=new Map();
  for (const {label} of entries) counts.set(label,(counts.get(label)||0)+1);
  if (!counts.size) throw Error('No tabs');
  const names=[...counts].map(([label,n])=>n===1?label:label+' ('+n+')');
  const count=pages.filter(p=>p.type==='page').length;
  return {entries,reply:count+' authorized Chrome tabs. Sites include '+names.join(', ').slice(0,385)+'.'};
}

function followUp(entries,app,task) {
  const [goal,...checks]=task.trim().toLowerCase().replace(/[.?!]+$/,'').split(/\.\s+/);
  const match=/^(?:(?:can you|please|could you|would you)[ ,]+)*(?:open|show|activate|select|switch to|go to|bring up) (?:the )?(?:existing )?([a-z0-9]+)(?: tab)?(?: in (?:google )?chrome)?(?: by selecting it)?$/.exec(goal);
  if (!match) return;
  const label=match[1];
  // These are guarantees of the existing-tab operation. Other instructions must stay intact.
  if (checks.some(s=>s!=='do not create a new tab' && s!=='do not open a new tab' &&
      s!=='verify that the '+label+' tab is active' && s!=='verify that it is active')) return;
  if (!/^(?:google )?chrome(?:\.exe)?$/i.test(app) && app.toLowerCase()!==label) return;
  const matches=entries.filter(e=>e.label===label);
  if (matches.length>1) throw Error('Ambiguous tab');
  if (!matches.length && goal.includes('existing ') && goal.includes(' tab')) throw Error('No tabs');
  return matches[0];
}

// Optional metadata from an already configured relay. Never attach to a tab or change browser state.
function siteReader(task,signal) {
  const exe=path.join(process.env.APPDATA,'npm/node_modules/agent-browser/bin/agent-browser-win32-x64.exe');
  try {
    const config=path.join(require('node:os').homedir(),'.agent-browser/config.json');
    if (!existsSync(exe) || JSON.parse(readFileSync(config,'utf8')).provider!=='panerelay') return;
  } catch { return; }
  const args=['--session','voice-bubble-'+randomUUID(),'--provider','panerelay'];
  let pending;
  async function list(activeSignal=signal) {
    let pages;
    try {
      pending=run(exe,[...args,'--pin-tab','tab','list','--json'],
        {signal:activeSignal,windowsHide:true,timeout:2400,maxBuffer:2000000});
      const {stdout}=await pending;
      pages=JSON.parse(stdout).data.tabs;
    } catch { return null; }
    return Array.isArray(pages)?pages:null;
  }
  async function read() {
    const pages=await list();
    return pages && siteTab(pages,task);
  }
  read.list=list;
  read.close=async()=>{
    if (!pending) return;
    await pending.catch(()=>{});
    await run(exe,[...args,'close'],{windowsHide:true,timeout:3000}).catch(()=>{});
  };
  return read;
}
module.exports={siteTab,siteReader,inventory,followUp};
