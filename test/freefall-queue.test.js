'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {codexTools} = require('../src/codex-tools');
const {codexAnswer} = require('../src/codex');

const pending = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise,resolve};
};
const taskId = text => /\b([a-f0-9]{32})\b/i.exec(text)?.[1];
const accept = async promise => {
  let timer;
  const result=await Promise.race([
    promise.then(value=>({done:true,value})),
    new Promise(resolve=>{timer=setTimeout(()=>resolve({done:false}),75);}),
  ]);
  clearTimeout(timer);
  assert.ok(result.done,'queued desktop goals must be acknowledged without waiting for execution');
  return result.value;
};
const nextTurn=()=>new Promise(resolve=>setImmediate(resolve));
const act = async(tools,task) => {
  const receipt=await accept(tools.run('act',task,'T3 Code',{goal:task.startsWith('Draft')?'draft':'selection'}));
  await nextTurn();
  return receipt;
};
const tick = async (check, label) => {
  for (let i=0;i<30;i++) {
    if (check()) return;
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.fail(label || 'condition did not become true');
};

function queueFixture({settings={computer:true},current=()=>true,request}={}) {
  const events=[];
  const calls=[];
  const session={token:'session-token',cancel(){calls.push({cancel:true});},async request(token,req){
    calls.push({token,req});
    return request ? request(token,req) : {outcome:'control verified',reply:'private app text'};
  }};
  const tools=codexTools(session,settings,current,(...event)=>events.push(event));
  return {tools,session,events,calls};
}

const freefallSettings={voice:'codex',computer:true,freefallProvider:'ollama'};
const windowsFreefall={skip:process.platform!=='win32'};

test('Codex queues act goals FIFO and context reports stable IDs while the writer is active',windowsFreefall,async()=>{
  const replies=[];
  const appended=[];
  const f=queueFixture({settings:freefallSettings,request:()=>{
    const reply=pending();
    replies.push(reply);
    return reply.promise;
  }});
  f.tools.setAppendText(text=>appended.push(text));
  const first=await act(f.tools,'Open the named chat');
  const firstId=taskId(first.text);
  assert.ok(first.ok && firstId);
  const second=await act(f.tools,'Draft the requested text');
  const secondId=taskId(second.text);
  assert.ok(second.ok && secondId && secondId!==firstId);
  assert.equal(f.calls.filter(call=>call.req).length,1);
  assert.equal(f.events.filter(([id,mode,outcome])=>id===firstId&&mode==='act'&&outcome===undefined).length,1);
  assert.equal(f.events.filter(([id,mode,outcome])=>id===secondId&&mode==='act'&&outcome===undefined).length,0);

  const context=JSON.parse((await f.tools.run('context','')).text);
  assert.deepEqual(context.active,{id:firstId,mode:'act',status:'active'});
  assert.deepEqual(context.queued,[{id:secondId,mode:'act',status:'queued'}]);

  replies[0].resolve({outcome:'control verified',evidence:'selection',reply:'do not expose this app text'});
  await tick(()=>f.calls.filter(call=>call.req).length===2);
  assert.equal(f.events.filter(([id,mode,outcome])=>id===secondId&&mode==='act'&&outcome===undefined).length,1);
  const afterFirst=JSON.parse((await f.tools.run('context','')).text);
  assert.deepEqual(afterFirst.active,{id:secondId,mode:'act',status:'active'});
  assert.deepEqual(afterFirst.queued,[]);
  assert.deepEqual(afterFirst.last,{id:firstId,mode:'act',status:'complete',outcome:'control verified'});

  replies[1].resolve({outcome:'text verified',reply:'private draft contents'});
  await tick(()=>f.events.some(([id,,outcome])=>id===secondId&&outcome==='text verified'));
  const finished=JSON.parse((await f.tools.run('context','')).text);
  assert.equal(finished.active,null);
  assert.deepEqual(finished.last,{id:secondId,mode:'act',status:'complete',outcome:'text verified'});
  assert.equal(appended.length,2);
  assert.ok(appended.every(text=>!text.includes('private')&&!text.includes('Draft the requested text')&&
    !text.includes(firstId)&&!text.includes(secondId)));
});

test('Codex bounds the waiting queue to eight goals',windowsFreefall,async()=>{
  const replies=[];
  const f=queueFixture({settings:freefallSettings,request:()=>{
    const reply=pending();
    replies.push(reply);
    return reply.promise;
  }});
  const ids=[];
  for (let i=0;i<10;i++) {
    const result=await act(f.tools,`Goal ${i}`);
    if (result.ok) ids.push(taskId(result.text));
    else assert.match(result.text,/queue is full/i);
  }
  assert.equal(ids.length,9);
  assert.equal(f.calls.filter(call=>call.req).length,1);
  const context=JSON.parse((await f.tools.run('context','')).text);
  assert.equal(context.queued.length,8);
  assert.equal(context.queued.at(-1).id,ids.at(-1));
  await f.tools.cancel();
});

test('Codex can cancel queued and active IDs without replaying a late native result',windowsFreefall,async()=>{
  const replies=[];
  const appended=[];
  const f=queueFixture({settings:freefallSettings,request:()=>{
    const reply=pending();
    replies.push(reply);
    return reply.promise;
  }});
  f.tools.setAppendText(text=>appended.push(text));
  const firstId=taskId((await act(f.tools,'First goal')).text);
  const secondId=taskId((await act(f.tools,'Second goal')).text);
  assert.equal((await f.tools.run('cancel',secondId)).ok,true);
  assert.equal((await f.tools.run('cancel',firstId)).ok,true);
  assert.equal(f.calls.filter(call=>call.cancel).length,1);
  replies[0].resolve({outcome:'control verified',reply:'late private result'});
  await tick(()=>f.events.some(([id,,outcome])=>id===firstId&&outcome==='unverified'));
  assert.equal(f.calls.filter(call=>call.req).length,1);
  const context=JSON.parse((await f.tools.run('context','')).text);
  assert.equal(context.active,null);
  assert.deepEqual(context.queued,[]);
  assert.deepEqual(context.last,{id:firstId,mode:'act',status:'unknown',outcome:'unverified'});
  assert.equal(appended.length,2);
  assert.ok(appended.every(text=>!text.includes('private')&&!text.includes('goal')));
});

test('revoking the session invalidates late replies even after unmuting',windowsFreefall,async()=>{
  let isCurrent=true;
  const replies=[];
  const appended=[];
  const f=queueFixture({settings:freefallSettings,current:()=>isCurrent,request:()=>{
    const reply=pending();
    replies.push(reply);
    return reply.promise;
  }});
  f.tools.setAppendText(text=>appended.push(text));
  const firstId=taskId((await act(f.tools,'First goal')).text);
  await act(f.tools,'Second goal');
  f.tools.setMuted(true);
  f.tools.setMuted(false);
  const eventCount=f.events.length;
  isCurrent=false;
  replies[0].resolve({outcome:'control verified',reply:'late private result'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.calls.filter(call=>call.req).length,1);
  assert.equal(f.events.length,eventCount);
  assert.deepEqual(appended,[]);
});

test('Freefall requires an explicit target app and removes the T3-only shortcuts', {skip:process.platform!=='win32'},async()=>{
  const f=queueFixture({settings:freefallSettings});
  assert.equal(f.tools.requiresTargetApp,true);
  assert.ok(!f.tools.modes.some(mode=>['t3_option','t3_draft','t3_focus'].includes(mode)));
  assert.equal((await f.tools.run('act','Open a conversation')).ok,false);
  const accepted=await f.tools.run('act','Open the named conversation','T3 Code');
  assert.equal(accepted.ok,true);
  await nextTurn();
  assert.equal(f.calls.find(call=>call.req).req.app,'T3 Code');
  await f.tools.cancel();
});

test('Freefall stays off unless Windows Codex has computer access and a selected provider',()=>{
  for (const settings of [
    {voice:'self',computer:true,freefallProvider:'ollama'},
    {voice:'codex',computer:false,freefallProvider:'ollama'},
    {voice:'codex',computer:true,freefallProvider:''},
  ]) {
    const f=queueFixture({settings});
    assert.equal(f.tools.requiresTargetApp,false);
    assert.ok(!f.tools.modes.includes('cancel'));
    assert.equal(f.tools.modes.includes('t3_draft'),settings.computer);
  }
  if (!['win32','darwin'].includes(process.platform)) {
    const f=queueFixture({settings:freefallSettings});
    assert.equal(f.tools.requiresTargetApp,false);
  }
});

test('the explicit Notepad tool keeps its existing note path while Freefall is enabled', {skip:process.platform!=='win32'},async()=>{
  const f=queueFixture({settings:freefallSettings});
  await f.tools.run('notepad','Write this synthetic note');
  const req=f.calls.find(call=>call.req).req;
  assert.equal(req.delegated,false);
  assert.equal(req.app,undefined);
  assert.match(req.task,/Put this in Notepad/);
});

function codexFixture(tools) {
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
  const sent=[];
  child.stdin.on('data',chunk=>sent.push(JSON.parse(chunk)));
  const controller=new AbortController();
  const answer=codexAnswer('v=0 offer',controller.signal,tools,()=>child,'fake');
  const emit=msg=>child.stdout.write(JSON.stringify(msg)+'\n');
  const reply=(id,result)=>emit({id,result});
  const notify=()=>emit({method:'thread/realtime/sdp',params:{threadId:'ours',sdp:'v=0 answer'}});
  function begin(){
    reply(1,{});
    reply(2,{account:{type:'chatgpt'}});
    reply(3,{config:{mcp_servers:{}}});
    reply(4,{thread:{id:'ours',ephemeral:true},approvalPolicy:'never',sandbox:{type:'readOnly'},modelProvider:'openai'});
    reply(7,{data:[]});
    notify();
    reply(5,{});
  }
  return {answer,controller,sent,emit,reply,begin};
}

test('one spoken media request survives repeated Codex handoffs and returns one verified result',windowsFreefall,async t=>{
  const gate=pending();
  const f=queueFixture({settings:freefallSettings,request:()=>gate.promise});
  const voice=codexFixture(f.tools);
  t.after(()=>voice.controller.abort());
  voice.begin();
  await voice.answer;
  const transcript=(kind,role='user')=>voice.emit({method:'thread/realtime/transcript/'+kind,params:{threadId:'ours',role,delta:'more',text:'complete'}});
  const act=id=>voice.emit({method:'item/tool/call',id,params:{threadId:'ours',turnId:String(id),callId:'call'+id,
    tool:'voice_bubble',arguments:{mode:'act',goal:'pause',app:id===31?'Example':'example',subject:'current',task:'Pause video '+id}}});
  const response=id=>voice.sent.find(m=>m.id===id)?.result?.contentItems?.[0].text;
  transcript('delta');act(30);transcript('delta');act(31);transcript('done');
  await tick(()=>f.calls.some(c=>c.req));
  gate.resolve({outcome:'pause verified'});
  await tick(()=>response(30)&&response(31));
  transcript('delta','assistant');transcript('done','assistant');act(32);
  await tick(()=>response(32));
  assert.equal(f.calls.filter(c=>c.req).length,1);
  for (const id of [30,31,32]) assert.match(response(id),/Playback is paused/);
  assert.ok(!voice.sent.some(m=>m.method==='thread/realtime/appendSpeech'));
  transcript('delta');transcript('done');act(33);
  await tick(()=>response(33));
  assert.equal(f.calls.filter(c=>c.req).length,2);
});

test('slow media returns a receipt then speaks once, fast failure returns the blocker',windowsFreefall,async t=>{
  const gate=pending(),spoken=[];
  const f=queueFixture({settings:freefallSettings,request:()=>gate.promise});
  t.after(()=>f.tools.cancel());
  f.tools.setAppendText(text=>spoken.push(text));
  const options={goal:'pause',subject:'current',requestId:'one',resultWait:18};
  const receipt=await f.tools.run('act','Pause','Example',options);
  assert.ok(receipt.id);
  gate.resolve({outcome:'ambiguous tab'});
  await tick(()=>spoken.length===1);
  const replay=await f.tools.run('act','Pause that same video','Example',options);
  assert.equal(replay.ok,false);
  assert.match(replay.text,/More than one tab/);
  assert.equal(f.calls.filter(c=>c.req).length,1);
  const last=await f.tools.run('act','Pause','Example',{...options,requestId:'two'});
  assert.match(last.text,/More than one tab/);
  assert.equal(last.ok,false);
  assert.equal(spoken.length,1);
});

test('orchestrated calls require a goal and carry task IDs for cancellation and status',async()=>{
  const calls=[];
  const f=codexFixture({modes:['act','context','cancel'],requiresTargetApp:true,orchestrated:true,
    run:async(...args)=>{calls.push(args);return {ok:true,text:'accepted'};}});
  f.begin();
  await f.answer;
  const schema=f.sent.find(m=>m.method==='thread/start').params.dynamicTools[0].inputSchema;
  assert.deepEqual(schema.then.required,['app','goal']);
  const id='a'.repeat(32);
  for(const [index,args] of [{mode:'act',app:'Browser'},{mode:'context',id},{mode:'cancel',id},
    {mode:'act',app:'Browser',goal:'play',subject:'Mix'}].entries()){
    f.emit({id:30+index,method:'item/tool/call',params:{threadId:'ours',tool:'voice_bubble',callId:String(index),arguments:{task:'test',...args}}});
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls.slice(0,2),[['context',id],['cancel',id]]);
  assert.equal(calls.length,3);
  assert.equal(calls[2][3].goal,'play');
  f.controller.abort();
});

test('Codex requires app for actions, accepts it for inspection, and rejects it on unrelated tools',async()=>{
  const calls=[];
  const f=codexFixture({modes:['act','view','brief','context','cancel'],requiresTargetApp:true,run:async(...args)=>{
    calls.push(args);
    return {ok:true,text:'queued'};
  }});
  f.begin();
  await f.answer;
  const schema=f.sent.find(message=>message.method==='thread/start').params.dynamicTools[0].inputSchema;
  assert.ok(schema.properties.app);
  assert.ok(schema.if && schema.then.required.includes('app'));
  const invoke=(id,arguments_)=>f.emit({id,method:'item/tool/call',params:{threadId:'ours',tool:'voice_bubble',callId:String(id),arguments:arguments_}});
  invoke(20,{mode:'act',task:'Open the chat'});
  invoke(21,{mode:'view',task:'Open or locate T3 and inspect what the user has inside.',app:'T3'});
  invoke(22,{mode:'act',task:'Open the chat',app:'T3 Code'});
  invoke(23,{mode:'context',task:'Last job',app:'T3',subject:'build'});
  invoke(24,{mode:'brief',task:'Check progress',app:'T3 Code',subject:'build'});
  invoke(25,{mode:'view',task:'Inspect it',app:'   '});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,[['view','Open or locate T3 and inspect what the user has inside.','T3'],
    ['act','Open the chat','T3 Code'],['context','Last job','T3'],['brief','Check progress','T3 Code']]);
  f.controller.abort();
});

test('status returns immediately during work and remembers the exact verified result afterward',windowsFreefall,async()=>{
  const work=pending();
  const f=queueFixture({settings:freefallSettings,request:()=>work.promise});
  const first=await f.tools.run('act','Find the music tab','Browser',{goal:'tab'});
  const id=taskId(first.text);
  const check=f.tools.run('context','Check whether task '+id+' is finished.','Browser');
  const second=await accept(f.tools.run('act','Select Inbox','Browser'));
  assert.match(second.text,/queued/);
  assert.equal(JSON.parse((await check).text).active.id,id);
  work.resolve({outcome:'control verified',evidence:'tab',reply:'private'});
  await tick(()=>f.events.some(([task,,outcome])=>task===id&&outcome));
  const result=JSON.parse((await f.tools.run('context',id)).text);
  assert.equal(result.last.id,id);
  assert.equal(result.last.outcome,'control verified');
});

test('Codex appends only a short assistant outcome and ignores append failure',async()=>{
  let registered;
  const tools={modes:['act'],run:async()=>null,setAppendText:fn=>{registered=fn;}};
  const f=codexFixture(tools);
  f.begin();
  await f.answer;
  const appendText=registered;
  assert.equal(appendText('Desktop task 0123456789abcdef0123456789abcdef completed.'),true);
  const append=f.sent.find(message=>message.method==='thread/realtime/appendText');
  assert.deepEqual(append.params,{threadId:'ours',role:'assistant',text:'Desktop task 0123456789abcdef0123456789abcdef completed.'});
  f.emit({id:append.id,error:{message:'private append failure'}});
  f.emit({method:'thread/realtime/sdp',params:{threadId:'ours',sdp:'v=0 still alive'}});
  assert.equal(appendText('A later task completed.'),true);
  assert.equal(f.sent.filter(message=>message.method==='thread/realtime/appendText').length,2);
  f.controller.abort();
  assert.equal(appendText('Too late.'),false);
});

test('Freefall tells the caller why a job failed without sending private reply text', windowsFreefall, async()=>{
  const f=queueFixture({settings:freefallSettings,request:async()=>({outcome:'window unavailable',reply:'private window title'})});
  const summaries=[];
  f.tools.setAppendText(text=>summaries.push(text));
  await act(f.tools,'Switch to a private thread');
  await tick(()=>summaries.length);
  assert.match(summaries[0],/window/i);
  assert.doesNotMatch(summaries[0],/private/);
  const view=await f.tools.run('view','What is on my screen?');
  assert.ok(view.ok);
  await nextTurn();
  assert.equal(f.calls[1].req.brief,true);
});

test('a matching handoff and final transcript start one named read before the tool arrives',windowsFreefall,async t=>{
  const work=pending();
  const q=queueFixture({settings:{...freefallSettings,handsFree:true,routineActions:true},request:()=>work.promise});
  const v=codexFixture(q.tools);
  t.after(()=>v.controller.abort());
  v.begin();await v.answer;
  const signal=(kind,extra)=>v.emit({method:'thread/realtime/'+kind,params:{threadId:'ours',...extra}});
  const text='Look at Editor and summarize the conversation for me.';
  signal('transcript/delta',{role:'user',delta:text});
  const item={type:'handoff_request',handoff_id:'one',input_transcript:text};
  signal('itemAdded',{item});
  await nextTurn();
  assert.equal(q.calls.length,0);
  signal('transcript/done',{role:'user',text});
  signal('itemAdded',{item});
  await tick(()=>q.calls.length===1,'start before the slower tool call');
  assert.equal(q.calls[0].req.task,text);
  assert.equal(q.calls[0].req.app,'Editor');
  const read=(id,task='Summarize the conversation in Editor',app='Editor')=>v.emit({id,method:'item/tool/call',
    params:{threadId:'ours',callId:String(id),tool:'voice_bubble',arguments:{mode:'brief',app,task}}});
  read(91,'Look at the conversation named Editor and summarize the conversation for the user.','Current window');
  work.resolve({outcome:'task complete',reply:'Launch is Thursday.'});
  const speech=()=>v.sent.filter(m=>m.method==='thread/realtime/appendSpeech');
  await tick(()=>speech().length);
  signal('transcript/delta',{role:'assistant',delta:'Launch is Thursday.'});
  signal('transcript/done',{role:'assistant',text:'Launch is Thursday.'});
  read(92);
  await tick(()=>v.sent.some(m=>m.id===92) && v.sent.some(m=>m.id===91));
  assert.equal(q.calls.length,1);
  assert.equal(speech().length,1);
  read(93,'What is the filename?');
  await tick(()=>q.calls.length===2);
});

test('a brief acknowledges early, then explicitly speaks verified findings only once',windowsFreefall,async()=>{
  const work=pending();
  const queue=queueFixture({settings:freefallSettings,request:()=>work.promise});
  const voice=codexFixture(queue.tools);
  voice.begin();
  await voice.answer;
  try {
    const start=voice.sent.find(m=>m.method==='thread/realtime/start').params;
    assert.equal(start.delegationAckFiller,true);
    assert.match(start.prompt,/status update/i);
    assert.match(start.prompt,/paraphrase/i);
    voice.emit({id:92,method:'item/tool/call',params:{threadId:'ours',tool:'voice_bubble',callId:'fresh',
      arguments:{mode:'brief',task:'Give me a status update on the current release.'}}});
    await tick(()=>queue.calls.length===1);
    assert.equal(queue.calls[0].req.mode,'view');
    assert.ok(!voice.sent.some(m=>m.id===92),'a queue receipt is not a screen answer');
    assert.ok(JSON.parse((await queue.tools.run('context','')).text).active);
    const facts='The Windows build passed. The Mac build is still running. ' + '"a" '.repeat(100).trim();
    work.resolve({outcome:'task complete',reply:facts});
    const speech=()=>voice.sent.filter(m=>m.method==='thread/realtime/appendSpeech');
    await tick(()=>speech().length);
    assert.ok(speech()[0].params.text.includes(JSON.stringify(facts)));
    voice.reply(speech()[0].id,{});
    assert.ok(!voice.sent.some(m=>m.id===92),'writing to the pipe does not prove a spoken answer');
    voice.emit({method:'thread/realtime/transcript/delta',params:{threadId:'ours',role:'assistant',delta:'The Windows build passed.'}});
    await tick(()=>voice.sent.some(m=>m.id===92));
    const reply=voice.sent.find(m=>m.id===92).result;
    assert.equal(reply.success,true);
    assert.doesNotMatch(reply.contentItems[0].text,/Windows build/);
    assert.match(reply.contentItems[0].text,/silent/i);
    assert.equal(speech().length,1);
    assert.match((await queue.tools.run('context','')).text,/Windows build passed/);
    assert.equal(queue.calls.length,1);
  } finally { voice.controller.abort(); }
});

test('an answer ready mid-turn waits for the speaker and the acknowledgement to finish',windowsFreefall,async t=>{
  const q=queueFixture({settings:freefallSettings,request:()=>({outcome:'task complete',reply:'The meeting moved to Friday.'})});
  const v=codexFixture(q.tools);
  t.after(()=>v.controller.abort());
  v.begin();await v.answer;
  const say=(role,kind,text)=>v.emit({method:'thread/realtime/transcript/'+kind,params:{threadId:'ours',role,text,delta:text}});
  say('user','delta','Look at Editor');
  v.emit({id:90,method:'item/tool/call',params:{threadId:'ours',tool:'voice_bubble',callId:'read',
    arguments:{mode:'brief',app:'Editor',task:'Look at Editor'}}});
  await tick(()=>q.events.some(e=>e[2]==='task complete'));
  const speech=()=>v.sent.find(m=>m.method==='thread/realtime/appendSpeech');
  assert.ok(!speech());
  say('assistant','delta','Got it');
  say('user','done','Look at Editor');
  assert.ok(!speech());
  say('assistant','done','Got it');
  await tick(speech);
  say('assistant','delta','Okay.');
  await nextTurn();
  assert.ok(!v.sent.some(m=>m.id===90),'an acknowledgement does not count as the answer');
  say('assistant','delta',' The meeting moved to Friday.');
  await tick(()=>v.sent.some(m=>m.id===90));
  assert.equal(q.calls.length,1);
});

for(const condition of ['silent','acknowledgement only','muted','interrupted','stopped']){
  test('speech recovery when '+condition+' never repeats an inspection',windowsFreefall,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const q=queueFixture({settings:freefallSettings,request:()=>({outcome:'task complete',reply:'The release is Tuesday.'})});
    const v=codexFixture(q.tools);
    t.after(()=>v.controller.abort());
    v.begin();await v.answer;
    v.emit({id:90,method:'item/tool/call',params:{threadId:'ours',tool:'voice_bubble',callId:'read',
      arguments:{mode:'brief',app:'Editor',task:'Look at Editor'}}});
    const speech=()=>v.sent.filter(m=>m.method==='thread/realtime/appendSpeech');
    await tick(()=>speech().length===1);
    v.reply(speech()[0].id,{});
    if(condition==='acknowledgement only'){
      const note='Sure, I will take a look at that conversation for you.';
      for(const kind of ['delta','done'])v.emit({method:'thread/realtime/transcript/'+kind,params:{threadId:'ours',role:'assistant',delta:note,text:note}});
    }
    if(condition==='muted'){q.tools.setMuted(true);q.tools.setMuted(false);}
    if(condition==='interrupted')q.tools.onUserSpeech({turnId:2,text:'Actually',final:false});
    if(condition==='stopped')v.controller.abort();
    t.mock.timers.tick(10000);
    await nextTurn();
    const reply=v.sent.find(m=>m.id===90)?.result.contentItems[0].text;
    if(condition==='silent'||condition==='acknowledgement only')assert.match(reply,/release is Tuesday/);
    else assert.doesNotMatch(reply||'',/Tuesday/);
    assert.equal(speech().length,1);
    assert.equal(q.calls.filter(c=>c.req).length,1);
  });
}

test('incomplete or conflicting handoffs cannot start an early read',windowsFreefall,async t=>{
  const q=queueFixture({settings:{...freefallSettings,handsFree:true,routineActions:true}});
  t.after(()=>q.tools.cancel());
  for(const [index,app] of ['Editor or Calendar','Editor and Calendar','Editor'].entries()){
    const text='Look at '+app+' and summarize the conversation.';
    q.tools.onUserSpeech({turnId:index+1,text,final:true});
    q.tools.onHandoff(index===2?text.replace('Editor','Calendar'):text);
    await nextTurn();
  }
  assert.equal(q.calls.length,0);
});

test('screen questions use the selected Freefall queue and can be tracked while speaking',windowsFreefall,async()=>{
  const work=pending();
  const f=queueFixture({settings:{...freefallSettings,planComputer:true},request:()=>work.promise});
  const view=await accept(f.tools.run('view','Read the screen'));
  const job=JSON.parse((await f.tools.run('context','')).text).active;
  assert.equal(job.mode,'view');
  assert.equal(job.id,taskId(view.text));
  await nextTurn();
  assert.equal(f.calls[0].req.brief,true);
  work.resolve({outcome:'task complete',reply:'ok'});
  await tick(()=>f.events.some(e=>e[2]==='task complete'));
});

for (const [app,task] of [
  ['T3 Code','Can you open T3 and take a look at what I have there inside?'],
  ['Chrome','Check whether the Plex tab is open without switching tabs'],
]) test('inspect '+app+' through the window and voice handoff without using controls',windowsFreefall,async t=>{
  const {localAgent}=require('../src/device');
  const settings={...freefallSettings,handsFree:true,routineActions:true,allowDuringGames:true};
  const steps=[],work=pending();
  const source=id=>({id,thumbnail:{isEmpty:()=>false,toJPEG:()=>Buffer.from(id)}});
  const agent=localAgent({app:{isPackaged:false},screen:{getDisplayMatching:()=>({id:1})},
    desktopCapturer:{getSources:async({types})=>{
      steps.push(...types);
      return [source('window:89:0'),source('window:42:0')];
    }}},{getBounds:()=>({})},settings,()=>true,{
      appWindow:async()=>'42',command:async()=>{steps.push('control');throw Error('No controls');},
      onProgress:(_,id,phase)=>steps.push(phase),
    });
  t.mock.method(global,'fetch',async(_,options)=>{
    const parts=JSON.parse(options.body).messages.at(-1).content;
    assert.equal(parts[0].text,task);
    assert.equal(Buffer.from(parts[1].image_url.url.split(',')[1],'base64').toString(),'window:42:0');
    steps.push('model');
    return {ok:true,json:async()=>({choices:[{message:{content:await work.promise}}]})};
  });
  const tools=codexTools(agent,settings,()=>true,(_,mode,outcome)=>steps.push(outcome||mode));
  const voice=codexFixture(tools);
  t.after(()=>voice.controller.abort());
  voice.begin();
  await voice.answer;
  voice.emit({id:93,method:'item/tool/call',params:{threadId:'ours',tool:'voice_bubble',callId:'look',
    arguments:{mode:'act',task,app}}});
  await tick(()=>steps.includes('view'));
  assert.ok(!voice.sent.some(m=>m.id===93));
  assert.equal(steps[0],'view');
  assert.equal(JSON.parse((await tools.run('context','')).text).active.mode,'view');
  work.resolve('The build is waiting for review.');
  for(let i=0;i<250&&!steps.includes('task complete');i++) await new Promise(resolve=>setTimeout(resolve,20));
  assert.deepEqual(steps,['view','reading screen','window','analyzing screen','model','task complete']);
  await tick(()=>voice.sent.some(m=>m.method==='thread/realtime/appendSpeech'));
  const speech=voice.sent.find(m=>m.method==='thread/realtime/appendSpeech');
  voice.emit({id:speech.id,error:{code:-32601}});
  await tick(()=>voice.sent.some(m=>m.id===93));
  assert.match(voice.sent.find(m=>m.id===93).result.contentItems[0].text,/waiting for review/);
  assert.equal(voice.sent.filter(m=>m.method==='thread/realtime/appendSpeech').length,1);
  assert.match((await tools.run('context','')).text,/waiting for review/);
});

test('inspection routing cannot turn dictation, navigation or a mismatched app into a capture',windowsFreefall,async()=>{
  const f=queueFixture({settings:freefallSettings});
  for(const [task,app] of [['Type "open T3 and take a look inside" into Message','T3'],
    ['Open the Look Inside chat in T3','T3'],['Open T3 and inspect it','Editor'],['Open T3 and type "hello" into Message','T3']]){
    await f.tools.run('act',task,app);
    await nextTurn();
    assert.equal(f.calls.at(-1).req.mode,'act');
  }
});

test('window inspection preserves the app through the queue even if the question omits it',windowsFreefall,async()=>{
  const f=queueFixture({settings:freefallSettings});
  for(const mode of ['view','brief']){
    assert.ok((await f.tools.run(mode,'What is happening here?','T3 Code')).ok);
    await nextTurn();
    assert.equal(f.calls.at(-1).req.app,'T3 Code');
    await nextTurn();
    assert.equal(f.calls.at(-1).req.brief,true);
  }
  await f.tools.run('act','Open T3 if needed and inspect what is visible.','T3 Code');
  await nextTurn();
  assert.equal(f.calls.at(-1).req.brief,true);
  await f.tools.run('act','Open Editor and look inside','Editor');
  await nextTurn();
  assert.equal(f.calls.at(-1).req.app,'Editor');
  await nextTurn();
  assert.equal(f.calls.at(-1).req.brief,true);
});

test('muting suppresses late spoken status and removes discarded findings',windowsFreefall,async()=>{
  const work=pending(),spoken=[];
  const f=queueFixture({settings:freefallSettings,request:()=>work.promise});
  f.tools.setAppendText((...args)=>spoken.push(args));
  assert.ok((await f.tools.run('brief','Give me a status update')).ok);
  f.tools.setMuted(true);
  work.resolve({outcome:'task complete',reply:'discard me'});
  await new Promise(resolve=>setImmediate(resolve));
  f.tools.setMuted(false);
  assert.deepEqual(spoken,[]);
  assert.doesNotMatch((await f.tools.run('context','')).text,/discard/);
});

test('interrupting a voice read settles its tool call and never speaks old results over the next turn',windowsFreefall,async()=>{
  const work=pending(),spoken=[];
  const f=queueFixture({settings:freefallSettings,request:()=>work.promise});
  f.tools.setAppendText(text=>spoken.push(text));
  f.tools.onUserSpeech({turnId:1,text:'Look at T3',final:true});
  const read=f.tools.run('brief','Summarize the conversation','T3',{awaitFindings:true});
  await nextTurn();
  assert.equal(JSON.parse((await f.tools.run('context','')).text).active.mode,'view');
  f.tools.onUserSpeech({turnId:2,text:'Actually',final:false});
  assert.equal((await read).ok,false);
  work.resolve({outcome:'task complete',reply:'Old answer'});
  await nextTurn();
  f.tools.onUserSpeech({turnId:2,text:'Actually, stop speaking',final:true});
  assert.deepEqual(spoken,[]);
  f.tools.cancel();
});
