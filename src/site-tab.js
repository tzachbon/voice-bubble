'use strict';
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {randomUUID}=require('node:crypto');
const {readFileSync,existsSync}=require('node:fs');
const path=require('node:path');
const {getDomainWithoutSuffix}=require('tldts');
const run=promisify(execFile);

function siteTab(pages,task) {
  const words=' '+task.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim()+' ';
  const matches=[];
  for (const page of pages) {
    if (page.type!=='page'||!page.targetId||!page.title) continue;
    let url;
    try { url=new URL(page.url); } catch { continue; }
    if (url.protocol!=='https:' || url.username || url.password) continue;
    const host=url.hostname;
    const label=getDomainWithoutSuffix(host,{allowPrivateDomains:true});
    if (!label || label.length<3 || !/^[a-z][a-z0-9]*$/.test(label)) continue;
    if (words.includes(' '+label+' tab ') || words.includes(' tab '+label+' '))
      matches.push({targetId:page.targetId,title:page.title,host});
  }
  if (!matches.length) return null;
  if (matches.length!==1 || pages.filter(p=>p.title===matches[0].title).length!==1) throw Error('Ambiguous tab');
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
  async function read() {
    let pages;
    try {
      pending=run(exe,[...args,'--pin-tab','tab','list','--json'],
        {signal,windowsHide:true,timeout:2400,maxBuffer:2000000});
      const {stdout}=await pending;
      pages=JSON.parse(stdout).data.tabs;
    } catch { return null; }
    return Array.isArray(pages)?siteTab(pages,task):null;
  }
  read.close=async()=>{
    if (!pending) return;
    await pending.catch(()=>{});
    await run(exe,[...args,'close'],{windowsHide:true,timeout:3000}).catch(()=>{});
  };
  return read;
}
module.exports={siteTab,siteReader};
