'use strict';
const {parse}=require('tldts');

// Only this fixed operation runs in the pinned tab. Inputs are JSON data, never page programs.
async function player({url,goal,subject}) {
  const normalize=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  const wanted=normalize(subject);
  const matches=value=>wanted && (' '+normalize(value)+' ').includes(' '+wanted+' ');
  const players=()=>[...document.querySelectorAll('audio,video')].filter(n=>n.currentSrc);
  const [media,...others]=players();
  if (location.href!==url || !media || others.length || media.ended) return 'player unavailable';
  const source=media.currentSrc;
  const title=()=>navigator.mediaSession?.metadata?.title || document.title;
  const initial=title();
  const pause=goal==='pause';
  const identified=()=>wanted==='current' || matches(title()) ||
    (goal!=='play' && matches(document.title));
  if (!identified()) return 'player unavailable';
  const same=()=>location.href===url && players().length===1 && players()[0]===media &&
    source===media.currentSrc && initial===title() && identified() && !media.ended;
  try {
    if (pause && !media.paused) media.pause();
    if (!pause && media.paused) await media.play();
    let at=media.currentTime;
    for (let i=0;i<8;i++) {
      await new Promise(resolve=>setTimeout(resolve,140));
      if (!same() || media.paused!==pause) break;
      if (pause && media.currentTime===at) return 'pause verified';
      if (!pause && media.readyState>=2 && media.currentTime>at && media.currentTime-at<2) return 'playing verified';
      at=media.currentTime;
    }
  } catch { /* A rejected play request is not completion. */ }
  return 'playback unverified';
}
function target(pages,app,subject) {
  const clean=value=>value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  const requested=clean(app), title=clean(subject);
  const named=p=>title!=='current' && title && (' '+clean(p.title)+' ').includes(' '+title+' ');
  const options=pages.filter(p=>{
    if(p.type!=='page'||!p.targetId||!/^t\d+$/.test(p.tabId)||!p.title) return false;
    const url=URL.parse(p.url);
    if(url?.protocol!=='https:'||url.username||url.password) return false;
    if (requested==='chrome'||requested==='google chrome') return named(p);
    const {domainWithoutSuffix:site,subdomain}=parse(url.hostname);
    return !!site && [site,site+' '+(subdomain||''),url.hostname].some(name=>clean(name)===requested);
  });
  const hits=options.length>1?options.filter(named):options;
  if(hits.length!==1) throw Error(options.length>1?'Ambiguous tab':'No player');
  return hits[0];
}
async function playback(reader,req,guard,progress,signal) {
  if (!reader?.bind || !reader.evaluate) throw Error('Tool unavailable');
  try {
    progress('reading tabs');
    const pages=await reader.list(signal);
    if (!pages) throw Error('Tool unavailable');
    const tab=target(pages,req.app,req.subject);
    const bound=await reader.bind(tab.tabId);
    if (!bound || bound.targetId!==tab.targetId || bound.url!==tab.url || bound.title!==tab.title) throw Error('Window changed');
    await guard();
    signal.throwIfAborted();
    progress('using control');
    const data=JSON.stringify({url:tab.url,goal:req.goal,subject:req.subject});
    const result=await reader.evaluate('('+player.toString()+')('+data+')');
    signal.throwIfAborted();
    if (result==='player unavailable') throw Error('No player');
    if (result!==(req.goal==='pause'?'pause verified':'playing verified')) throw Error('Playback uncertain');
    progress('checking result');
    const after=await reader.list(signal);
    if (!after?.some(p=>p.targetId===tab.targetId && p.url===tab.url)) throw Error('Playback uncertain');
    return {outcome:result,reply:result};
  } finally { reader.close(); }
}
module.exports={playback,target};
