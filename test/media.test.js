'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {runInNewContext}=require('node:vm');
const {codexTools}=require('../src/codex-tools');
const {localAgent}=require('../src/device');
const windows={skip:process.platform!=='win32'};

test('pause resolves a unique playing tab without guessing, replaying or touching other sites',async()=>{
  const {playback}=require('../src/playback');
  async function run(states,{goal='pause',subject='current',change,expected,app='Plex'}={}) {
    const controller=new AbortController(),writes=[],visits=[];
    const pages=states.map((state,i)=>({url:'https://app.plex.tv/watch/'+i,title:'Plex',targetId:'id'+i,tabId:'t'+i,type:'page'}));
    const tabs=pages.map((page,i)=>{
      const player={currentSrc:'blob:'+i,paused:states[i]!=='playing',ended:false,currentTime:12,readyState:4,
        pause(){writes.push(i);this.paused=true;},play(){writes.push(i);}};
      const metadata={title:'Episode '+i};
      return {player,metadata,ctx:{location:{href:page.url},navigator:{mediaSession:{metadata}},
        document:{title:page.title,querySelectorAll:()=>states[i]==='empty'?[]:[player]},setTimeout:fn=>setImmediate(fn)}};
    });
    pages.push({url:'https://elsewhere.test/',title:'Other site',targetId:'outside',tabId:'t99',type:'page'});
    let n;
    const reader={list:async()=>pages,close(){},
      bind:async id=>{
        n=pages.findIndex(p=>p.tabId===id);
        assert.ok(n>=0&&n<tabs.length);
        if(visits.includes(n))change?.(tabs[n]);
        visits.push(n);
        return pages[n];
      },
      evaluate:async script=>{
        if(states[n]==='fail')throw Error('Tool unavailable');
        if(states[n]==='abort')controller.abort();
        return runInNewContext(script,tabs[n].ctx);
      }};
    const result=playback(reader,{app,goal,subject},async()=>{},()=>{},controller.signal);
    if(expected)await assert.rejects(result,expected);
    else assert.equal((await result).outcome,'pause verified');
    assert.deepEqual(writes,expected||!states.includes('playing')?[]:[states.indexOf('playing')]);
    return visits;
  }
  await run(['paused','playing','empty']);
  await run(['playing','paused'],{subject:'Episode 0'});
  await run(['playing','playing'],{expected:/Ambiguous/});
  await run(['paused','empty']);
  await run(['empty','paused'],{change:t=>t.player.paused=false,expected:/changed/i});
  await run(['empty','empty'],{expected:/No player/});
  await run(['paused','paused'],{expected:/Ambiguous/});
  await run(['paused','paused','playing']);
  await run(['playing','fail'],{expected:/Tool unavailable/});
  await run(['playing','abort'],{expected:/abort/i});
  await run(['playing','paused'],{change:t=>t.player.currentSrc='blob:new',expected:/changed/i});
  await run(['playing','paused'],{change:t=>t.metadata.title='New episode',expected:/changed/i});
  assert.deepEqual(await run(Array(20).fill('paused'),{expected:/Ambiguous/}),[]);
  for(const goal of ['play','resume'])assert.deepEqual(await run(['playing','paused'],{goal,expected:/Ambiguous/}),[]);
  assert.deepEqual(await run(['playing','paused'],{app:'Chrome',expected:/No player/}),[]);
});

function fixture(opts={}) {
  const settings={voice:'codex',computer:true,freefallProvider:'9router',handsFree:true,routineActions:true,allowDuringGames:true};
  const actions=[];
  const url='https://music.youtube.com/watch?v=private';
  const page={targetId:'abc',tabId:'t4',type:'page',url,title:opts.tab || 'YouTube Music'};
  const pages=opts.duplicate?[page,{...page,tabId:'t8',targetId:'xyz'}]:[page];
  let clock=5;
  const player={paused:!opts.playing,currentSrc:'blob:123',ended:false,readyState:4,
    get currentTime(){if(!this.paused&&!opts.stalled) clock+=.25;return clock;},
    async play(){actions.push('play');if(opts.reject)throw Error();this.paused=false;},
    pause(){actions.push('pause');this.paused=true;}};
  const metadata={title:opts.title || 'DOOM WORKOUT MIX Doom Eternal Ancient Gods'};
  const button={ariaLabel:'Play Doom workout mix',checkVisibility:()=>true,closest:()=>null,
    click:()=>{actions.push('button');metadata.title='Doom workout mix';player.paused=false;}};
  const ctx={location:{href:url},navigator:{mediaSession:{metadata}},document:{title:page.title,
    querySelectorAll:q=>q.includes('video')?[player]:(opts.buttons?Array(opts.buttons).fill(button):[])},
    setTimeout:fn=>setImmediate(fn)};
  const session=localAgent({app:{isPackaged:false},screen:{getDisplayMatching:()=>({})}},{getBounds:()=>({})},settings,()=>true,{
    command:async()=>{actions.push('desktop');throw Error('unexpected desktop');},
    siteReader:()=>({list:async()=>pages,close(){},bind:async()=>{if(opts.cancel)session.cancel();return opts.changed?{...page,targetId:'xyz'}:page;},
      evaluate:script=>runInNewContext(script,ctx)}),
    freefall:{canRunFreefall:async()=>true},
  });
  const tools=codexTools(session,settings,()=>true,()=>{});
  async function ask(mode,task,app) {
    const spoken=new Promise(resolve=>tools.setAppendText(resolve));
    const ack=await tools.run('act',mode+' '+task,app,{goal:mode,subject:task});
    assert.ok(ack?.ok,'playback must enter the delegated queue');
    const reply=await spoken;
    return {reply,...JSON.parse((await tools.run('context','')).text).last};
  }
  return {actions,ask,session,tools,player};
}

test('named playback and pause verify the actual player, without switching tabs or scanning Windows',windows,async t=>{
  const f=fixture();
  t.after(()=>f.session.end());
  const result=await f.ask('play','Doom workout mix','YouTube Music');
  assert.equal(result.outcome,'playing verified');
  assert.match(result.reply,/playing/);
  assert.equal((await f.ask('pause','Doom workout mix','YouTube Music')).outcome,'pause verified');
  assert.deepEqual(f.actions,['play','pause']);
});

test('selecting a tab cannot complete a playback goal',windows,async()=>{
  const tools=codexTools({request:async()=>({outcome:'control verified',reply:'The requested item is selected.'})},
    {voice:'codex',computer:true,freefallProvider:'9router'},()=>true,()=>{});
  const done=new Promise(resolve=>tools.setAppendText(resolve));
  await tools.run('act','Go to YouTube Music and play the Doom workout mix','Chrome');
  assert.match(await done,/unconfirmed/i);
  assert.notEqual(JSON.parse((await tools.run('context','')).text).last.status,'complete');
});
test('title-only resume, wrong track, duplicate, cancellation, rejected play and stalled clock',windows,async t=>{
  for(const [opts,expected,actions] of [
    [{title:'Other track'},'player unavailable',[]],
    [{duplicate:true},'ambiguous tab',[]],
    [{changed:true},'window changed',[]],
    [{cancel:true},'cancelled',[]],
    [{reject:true},'playback unverified',['play']],
    [{stalled:true},'playback unverified',['play']],
    [{playing:true},'playing verified',[]],
  ]){
    const f=fixture(opts);
    t.after(()=>f.session.end());
    assert.equal((await f.ask('play','Doom workout mix','YouTube Music')).outcome,expected);
    assert.deepEqual(f.actions,actions);
  }
  const f=fixture({tab:'Cyberpunk video',title:'Episode 2'});
  t.after(()=>f.session.end());
  assert.equal((await f.ask('resume','Cyberpunk','Chrome')).outcome,'playing verified');
  assert.deepEqual(f.actions,['play']);
});
