'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {codexTools}=require('../src/codex-tools');
const next=()=>new Promise(resolve=>setImmediate(resolve));
const setup=()=>{
  const calls=[],spoken=[],events=[];
  const session={cancel(){},drafts:{},request:async(_,req)=>{
    calls.push(req);
    return req.brief?{outcome:'task complete',reply:'Violet'}:{outcome:'control verified',evidence:req.goal};
  }};
  const tools=codexTools(session,{computer:true,voice:'codex',freefallProvider:'9router',handsFree:true,routineActions:true},()=>true,(...a)=>events.push(a));
  tools.setAppendText((...a)=>spoken.push(a));
  const hear=(text,turnId=1,final=false)=>tools.onUserSpeech({turnId,text,final});
  return {calls,events,spoken,tools,hear};
};
test('clear launch starts before the final call and is reused, including Hebrew',async()=>{
  for(const text of ['Open Chrome and tell','פתח את כרום ותגיד']){
    const {calls,tools,hear}=setup();
    hear(text); await next();
    assert.equal(calls.length,1);
    assert.equal(calls[0].early,true);
    hear(text+' me more');
    await tools.run('act','Open Chrome','Chrome',{goal:'app'});
    await next();
    assert.equal(calls.length,1);
    hear(text,2);await next();
    assert.equal(calls.length,2);
  }
});
test('correction retires obsolete app and a read waits for the corrected launch',async()=>{
  const {calls,hear,tools}=setup();
  hear('Open Chrome and ');
  hear('Open Chrome, actually Edge and tell me');
  await tools.run('brief','Read the window','Edge');
  await next();await next();await next();
  assert.deepEqual(calls.map(x=>x.app),['Edge','Edge']);
  const stale=await tools.run('act','Open Chrome','Chrome',{goal:'app'});
  assert.equal(stale.ok,false);
  assert.equal(calls.length,2);
});
test('negation, dictation, a bare name, URLs, uncertain prefixes and muted speech never launch',async()=>{
  const {calls,hear,tools}=setup();
  for(const t of ['Don’t open Chrome and','Type “open Chrome”','Chrome and','Open a file in Chrome','Open https://example.org and','Open Chrome','Do not open Chrome','Open Chrome if possible','פתח את כרום אם'])hear(t);
  tools.setMuted(true);hear('Open Chrome and');
  await next();assert.equal(calls.length,0);
});
test('greeting fires once and yields to prior speech',()=>{
  const a=setup();a.tools.ready();a.tools.ready();assert.equal(a.spoken.length,1);
  const b=setup();b.hear('Hello');b.tools.ready();assert.equal(b.spoken.length,0);
});

test('a launch tool preceding late transcript updates starts once',async()=>{
  const {tools,calls,hear}=setup();
  await tools.run('act','Open Editor','Editor',{goal:'app'});
  hear('Open Editor and');hear('Open Editor and wait',1,true);
  await next();assert.equal(calls.length,1);
});
test('observations acknowledge instantly and deliver exactly one result',async()=>{
  const {tools,spoken}=setup();
  const result=await tools.run('brief','Read the panel','Editor');
  assert.match(result.text,/pending/);
  assert.deepEqual(spoken,[]);
  await next();
  assert.equal(spoken.length,1);
  assert.match(spoken[0][0],/Violet/);
});
test('two drafts remain recoverable and clearing prevents queued insertion',async()=>{
  const {workingDrafts}=require('../src/working-drafts');
  const drafts=workingDrafts(()=>{}),calls=[],gate=Promise.withResolvers();
  const session={drafts,cancel(){gate.resolve()},request:async(_,req)=>{
    calls.push(req);await gate.promise;return {outcome:'unverified'};
  }};
  const tools=codexTools(session,{computer:true,voice:'codex',freefallProvider:'9router',handsFree:true,routineActions:true},()=>true,()=>{});
  const write=body=>tools.run('act','Draft in empty editor','Editor',{draftText:body,goal:'draft'});
  const a=await write('A'.repeat(12000)),b=await write('B\nשלום');
  const bad=await write('C'.repeat(12001));
  assert.equal(bad.ok,false);
  assert.equal(drafts.forJob(a.id),'A'.repeat(12000));
  assert.equal(drafts.forJob(b.id),'B\nשלום');
  await next();assert.equal(calls.length,1);
  assert.ok(!JSON.stringify(calls).includes('AAAA'));
  tools.setMuted(true);drafts.clear();await next();await next();
  assert.equal(drafts.forJob(b.id),undefined);
  assert.equal(calls.length,1);
  tools.cancel();
});

test('a Windows retry can reach the desktop even without a model tool call',async()=>{
  const {hear,calls}=setup();
  hear('Try to open Notepad in Windows.',1,true);
  await next();
  assert.deepEqual(calls.map(r=>[r.app,r.task,r.goal]),[['Notepad','Open Notepad','app']]);
});
test('an ambiguous app asks once without guessing or replaying the request',async()=>{
  const spoken=[];
  const session={cancel(){},request:async()=>({outcome:'ambiguous app'})};
  const tools=codexTools(session,{computer:true,voice:'codex',freefallProvider:'9router',handsFree:true,routineActions:true},()=>true,()=>{});
  tools.setAppendText(text=>spoken.push(text));
  tools.onUserSpeech({text:'Open Notes',turnId:1,final:true});
  await next();await next();
  assert.equal(spoken.length,1);assert.match(spoken[0],/Which app/);
  tools.cancel();
});

test('repeating a pending launch reuses one job and the new turn can still correct it',async()=>{
  const gate=Promise.withResolvers(),requests=[];
  const session={cancel(){gate.resolve({outcome:'unverified'})},request:async(_,req)=>{requests.push(req.app);return gate.promise;}};
  const tools=codexTools(session,{computer:true,voice:'codex',freefallProvider:'9router',handsFree:true,routineActions:true},()=>true,()=>{});
  tools.onUserSpeech({text:'Open Writer',turnId:1,final:true});await next();
  tools.onUserSpeech({text:'Open Writer',turnId:2,final:true});
  assert.equal(JSON.parse((await tools.run('context','')).text).queued.length,0);
  tools.onUserSpeech({text:'Actually, Editor',turnId:3,final:true});await next();await next();
  assert.deepEqual(requests,['Writer','Editor']);tools.cancel();
});

test('a launch reports verified or blocked once even when the voice model has stopped talking',async()=>{
  for(const outcome of ['control verified','window unavailable']){
    const spoken=[],events=[];
    const session={cancel(){},request:async()=>({outcome,evidence:'app'})};
    const tools=codexTools(session,{computer:true,voice:'codex',freefallProvider:'9router',handsFree:true,routineActions:true},()=>true,(...a)=>events.push(a));
    tools.setAppendText((...a)=>spoken.push(a));
    tools.onUserSpeech({text:'Open Studio',turnId:1,final:true});
    await next();await next();
    assert.equal(spoken.length,1);
    assert.equal(spoken[0][1],true);
    assert.match(spoken[0][0],outcome==='control verified'?/Studio is open/:/couldn.t find/i);
    assert.equal(events.at(-1)[3].launch,true);
    tools.cancel();
  }
});

test('a background read finishing during a new turn stays available without answering the new question',async()=>{
  const gate=Promise.withResolvers(),spoken=[],events=[];
  const session={cancel(){},request:()=>gate.promise};
  const tools=codexTools(session,{computer:true,voice:'codex',freefallProvider:'9router',handsFree:true,routineActions:true},()=>true,(...a)=>events.push(a));
  tools.setAppendText(text=>spoken.push(text));
  const first=await tools.run('brief','Read old task','Viewer');
  await next();
  tools.onUserSpeech({turnId:2,text:'What about the blue panel?'});
  gate.resolve({outcome:'task complete',reply:'Earlier result'});
  await next();
  assert.equal(JSON.parse((await tools.run('context',first.id)).text).screen,'Earlier result');
  assert.equal(events.at(-1)[3].text,'Earlier result');
  assert.deepEqual(spoken,[]);
  tools.cancel();
});

test('late final after a partial and matching tool never launches twice',async()=>{
  const {tools,calls,hear}=setup();
  hear('Hello',1,true);
  hear('Open Chrome',2);
  await tools.run('act','Open Chrome','Chrome',{goal:'app'});
  hear('Open Chrome',2,true);
  await next();await next();
  assert.equal(calls.length,1);
});
test('an ambiguous early app does not block independent named observations or cause a retry',async()=>{
  const seen=[];
  const session={cancel(){},request:async(_,req)=>{
    seen.push(req.mode);return req.brief?{outcome:'task complete',reply:'Ready'}:{outcome:'window unavailable'};
  }};
  const tools=codexTools(session,{computer:true,voice:'codex',freefallProvider:'9router',handsFree:true,routineActions:true},()=>true,()=>{});
  tools.onUserSpeech({text:'Open Chrome and tell me',turnId:1});
  await tools.run('brief','Read status','Chrome');
  await next();await next();
  assert.deepEqual(seen,['act','view']);
  assert.equal((await tools.run('act','Open Chrome','Chrome',{goal:'app'})).ok,false);
  tools.cancel();
});
