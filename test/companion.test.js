'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {orchestrator}=require('../src/orchestrator');
const {codexTools}=require('../src/codex-tools');
const next=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
  const calls=[],spoken=[],progress=[],events=[];
  const worker={cancel(){},request(_,req){
    const gate=Promise.withResolvers();
    calls.push({...req,finish:()=>gate.resolve({outcome:'control verified',evidence:'app'})});
    return gate.promise;
  }};
  const queue=orchestrator({worker,onProgress:(...p)=>progress.push(p)});
  function attach(){
    const tools=codexTools(worker,{computer:true,voice:'codex',freefallProvider:'9router',handsFree:true,routineActions:true},
      ()=>true,(...event)=>events.push(event),null,queue);
    tools.setAppendText(t=>spoken.push(t));
    return tools;
  }
  return {queue,attach,calls,spoken,progress,events};
}
test('desktop owns live steps, status replies and the bar agree, stale steps cannot return',async()=>{
  const {queue,attach,calls,progress}=fixture(),voice=attach();
  voice.onUserSpeech({text:'Open Studio',turnId:1,final:true});
  await next();const [{id,finish}]=calls;
  for(const step of ['searching start','searching start','untrusted window title'])queue.progress(id,step);
  queue.progress('wrong','launch dispatch');
  assert.deepEqual(progress,[[id,'searching start']]);
  const status=JSON.parse((await voice.run('context',id)).text);
  assert.equal(status.active.phase,'searching start');
  assert.equal(status.active.goal,'app');
  finish();await next();
  queue.progress(id,'using control');
  assert.equal(progress.length,1);
  assert.equal(queue.status(id).last.status,'complete');
  assert.equal(queue.status(id).last.phase,undefined);
  voice.cancel();queue.close();
});
test('desktop keeps ownership across a voice reconnection and ignores stale voice input',async()=>{
  const {queue,attach,calls,spoken}=fixture(),voice=attach();
  await voice.run('act','Open Editor','Editor',{goal:'app'});
  await next();voice.cancel();const again=attach();
  calls[0].finish();await next();
  voice.onUserSpeech({text:'Open Studio',turnId:2,final:true});
  const same=await again.run('act','Open Editor','Editor',{goal:'app'});
  await next();assert.equal(same.id,calls[0].id);
  assert.equal(calls.length,1);
  assert.equal(spoken.length,1);
  again.onUserSpeech({text:'Open Writer',turnId:1,final:true});
  await next();assert.equal(calls[1].app,'Writer');
  again.cancel();queue.close();
});
test('a completion during a spoken correction stays on its card and cannot talk over the user',async()=>{
  const {queue,attach,calls,spoken,events}=fixture(),voice=attach();
  voice.onUserSpeech({text:'Open Editor',turnId:1,final:true});
  await next();
  voice.onUserSpeech({text:'Actually',turnId:2,final:false});
  calls[0].finish();await next();
  assert.equal(events.at(-1)[2],'control verified');
  assert.deepEqual(spoken,[]);
  voice.onUserSpeech({text:'Actually, Studio',turnId:2,final:true});
  await next();assert.equal(calls[1].app,'Studio');calls[1].finish();await next();
  assert.equal(spoken.length,1);
  voice.cancel();queue.close();
});

test('a disconnected early launch never retries an uncertain effect after reattachment',async()=>{
  const {queue,attach,calls}=fixture(),voice=attach();
  voice.onUserSpeech({text:'Open Editor',turnId:1,final:true});
  await next();voice.cancel();
  const again=attach();
  calls[0].finish();await next();
  again.onUserSpeech({text:'What happened?',turnId:1,final:true});
  again.onUserSpeech({text:'Are you still there?',turnId:2,final:true});
  const receipt=await again.run('act','Open Editor','Editor',{goal:'app'});
  await next();assert.equal(receipt.ok,false);assert.equal(calls.length,1);
  assert.equal(queue.status(calls[0].id).last.outcome,'unverified');
  again.onUserSpeech({text:'Open Editor',turnId:3,final:true});
  await next();assert.equal(calls.length,2);
  calls[1].finish();await next();
  again.cancel();queue.close();
});
test('a voiced follow-up sees the current step while unrelated work queues and correction stops stale updates',async()=>{
  const {queue,attach,calls,progress}=fixture(),voice=attach();
  voice.onUserSpeech({text:'Open Editor',turnId:1,final:true});
  await next();const [{id,finish}]=calls;
  queue.progress(id,'finding window');
  const other=queue.submit({app:'Writer',task:'Open Writer',goal:'app'});
  const info=JSON.parse((await voice.run('context','')).text);
  assert.equal(info.active.phase,'finding window');assert.equal(info.queued[0].id,other.id);
  voice.onUserSpeech({text:'Actually Studio',turnId:2,final:true});
  queue.progress(id,'launch dispatch');
  assert.equal(progress.length,1);finish();await next();await next();
  assert.equal(calls[1].app,'Studio');calls[1].finish();await next();await next();
  assert.equal(calls[2].app,'Writer');calls[2].finish();await next();
  voice.cancel();queue.close();
});

test('an app that finishes mid-sentence is reported once after the same turn ends',async()=>{
  const {queue,attach,calls,spoken}=fixture(),voice=attach();
  voice.onUserSpeech({text:'Open Editor and ',turnId:1,final:false});
  await next();calls[0].finish();await next();
  assert.equal(spoken.length,0);
  voice.onUserSpeech({text:'Open Editor and let me know.',turnId:1,final:true});
  assert.deepEqual(spoken,['Editor is open.']);
  voice.cancel();queue.close();
});
