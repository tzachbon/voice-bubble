'use strict';
const {parse}=require('tldts');

// Only this fixed operation runs in the pinned tab. Inputs are JSON data, never page programs.
async function player({url,goal,subject,probe,expected}) {
  const normalize=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  const wanted=normalize(subject);
  const matches=value=>wanted && (' '+normalize(value)+' ').includes(' '+wanted+' ');
  const players=()=>[...document.querySelectorAll('audio,video')].filter(n=>n.currentSrc);
  const [media,...others]=players();
  if (location.href!==url) return 'changed';
  if (probe && others.length) return 'ambiguous';
  if (!media || others.length || media.ended) return 'player unavailable';
  const source=media.currentSrc;
  const title=()=>navigator.mediaSession?.metadata?.title || document.title;
  const initial=title();
  const pause=goal==='pause';
  const identified=()=>wanted==='current' || matches(title()) ||
    (goal!=='play' && matches(document.title));
  if (expected && (source!==expected.source || initial!==expected.title || media.paused!==expected.paused)) return 'changed';
  if (!identified()) return 'player unavailable';
  if (probe) return {source,title:initial,paused:media.paused};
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
function candidates(pages,app,subject,goal) {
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
  if (!options.length) throw Error('No player');
  if (options.length===1) return options;
  const hits=options.filter(named);
  if (hits.length===1) return hits;
  if (goal!=='pause') throw Error('Ambiguous tab');
  // Tab titles often omit the episode name. Let the player identify it locally.
  const tabs=hits.length?hits:options;
  if (tabs.length>5) throw Error('Ambiguous tab');
  return tabs;
}
async function playback(reader,req,guard,progress,signal) {
  if (!reader?.bind || !reader.evaluate) throw Error('Tool unavailable');
  try {
    progress('reading tabs');
    const pages=await reader.list(signal);
    if (!pages) throw Error('Tool unavailable');
    const tabs=candidates(pages,req.app,req.subject,req.goal);
    const deadline=Date.now()+6000;
    async function evaluatePlayer(tab,probe,expected) {
      signal.throwIfAborted();
      if (tabs.length>1 && Date.now()>deadline) throw Error('Ambiguous tab');
      const bound=await reader.bind(tab.tabId);
      if (!bound || bound.targetId!==tab.targetId || bound.url!==tab.url || bound.title!==tab.title) throw Error('Window changed');
      await guard();
      signal.throwIfAborted();
      if (tabs.length>1 && Date.now()>deadline) throw Error('Ambiguous tab');
      if (!probe) progress('using control');
      const data=JSON.stringify({url:tab.url,goal:req.goal,subject:req.subject,probe,expected});
      const result=await reader.evaluate('('+player.toString()+')('+data+')');
      signal.throwIfAborted();
      if (result==='changed') throw Error('Window changed');
      return result;
    }
    let tab=tabs[0],expected;
    if (tabs.length>1) {
      const matches=[];
      for (const candidate of tabs) {
        const match=await evaluatePlayer(candidate,true);
        if (match==='player unavailable') continue;
        if (typeof match?.source!=='string' || !match.source || typeof match.title!=='string' || typeof match.paused!=='boolean')
          throw Error('Ambiguous tab');
        matches.push({tab:candidate,expected:{source:match.source,title:match.title,paused:match.paused}});
      }
      if (!matches.length) throw Error('No player');
      // A sole paused player still needs readback, never a toggle.
      const choices=matches.length===1?matches:matches.filter(m=>!m.expected.paused);
      if (choices.length!==1) throw Error('Ambiguous tab');
      ({tab,expected}=choices[0]);
    }
    const result=await evaluatePlayer(tab,false,expected);
    if (result==='player unavailable') throw Error('No player');
    if (result!==(req.goal==='pause'?'pause verified':'playing verified')) throw Error('Playback uncertain');
    progress('checking result');
    const after=await reader.list(signal);
    if (!after?.some(p=>p.targetId===tab.targetId && p.url===tab.url)) throw Error('Playback uncertain');
    return {outcome:result,reply:result};
  } finally { reader.close(); }
}
module.exports={playback};
