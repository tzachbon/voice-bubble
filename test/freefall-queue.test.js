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
const act = (tools,task) => accept(tools.run('act',task,'T3 Code'));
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

  replies[0].resolve({outcome:'control verified',reply:'do not expose this app text'});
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

test('mute and session end cancel queued work and invalidate late replies',windowsFreefall,async()=>{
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
  if (process.platform!=='win32') {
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

test('Codex app-server exposes the required target app and accepts it only on act',async()=>{
  const calls=[];
  const f=codexFixture({modes:['act','context','cancel'],requiresTargetApp:true,run:async(...args)=>{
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
  invoke(21,{mode:'view',task:'Look at the screen',app:'T3 Code'});
  invoke(22,{mode:'act',task:'Open the chat',app:'T3 Code'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,[['act','Open the chat','T3 Code']]);
  f.controller.abort();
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
  assert.equal(view.ok,false);
  assert.match(view.text,/Reasoning/);
  assert.equal(f.calls.length,1);
});

test('spoken update acknowledges immediately and hands the findings back to the voice model',windowsFreefall,async()=>{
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
    await tick(()=>voice.sent.some(m=>m.id===92));
    assert.equal(voice.sent.find(m=>m.id===92).result.success,true);
    assert.equal(queue.calls[0].req.mode,'view');
    assert.equal(queue.calls[0].req.brief,true);
    assert.ok(!voice.sent.some(m=>m.method==='thread/realtime/appendSpeech'));
    // A short report can exceed 600 serialized characters after JSON escaping.
    const facts='The Windows build passed. The Mac build is still running. ' + '"a" '.repeat(100).trim();
    work.resolve({outcome:'task complete',reply:facts});
    await tick(()=>voice.sent.some(m=>m.method==='thread/realtime/appendSpeech'));
    const handoffs=voice.sent.filter(m=>m.method==='thread/realtime/appendSpeech');
    assert.equal(handoffs.length,1);
    assert.equal(handoffs[0].params.threadId,'ours');
    assert.ok(handoffs[0].params.text.includes(JSON.stringify(facts)));
    assert.match((await queue.tools.run('context','')).text,/Windows build passed/);
    voice.emit({id:handoffs[0].id,error:{code:-32600,message:'rejected'}});
    await tick(()=>queue.events.some(event=>event[2]==='task failed'));
    const context=JSON.parse((await queue.tools.run('context','')).text);
    assert.equal(context.last.delivery,'failed');
    assert.match(context.screen,/Windows build passed/);
    assert.equal(queue.calls.length,1);
  } finally { voice.controller.abort(); }
});

test('context includes a nonqueued screen check without inventing a job ID',windowsFreefall,async()=>{
  const work=pending();
  const f=queueFixture({settings:{...freefallSettings,planComputer:true},request:()=>work.promise});
  const view=f.tools.run('view','Read the screen');
  assert.equal(JSON.parse((await f.tools.run('context','')).text).active,'view');
  work.resolve({outcome:'task complete',reply:'ok'});
  await view;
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
