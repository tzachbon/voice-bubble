'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {codexAnswer} = require('../src/codex');
const {voiceSettings, liveAnswer} = require('../src/live');

function fixture(tools) {
  const child = Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
  const sent = [];
  child.stdin.on('data',chunk=>sent.push(JSON.parse(chunk)));
  const controller = new AbortController();
  const answer = codexAnswer('v=0 offer',controller.signal,tools,(exe,args,options)=>{
    assert.ok(args.includes('--stdio'));
    assert.ok(!options.env.OPENAI_API_KEY && !options.env.OP_SERVICE_ACCOUNT_TOKEN);
    return child;
  },'fake');
  const emit = msg=>child.stdout.write(JSON.stringify(msg)+'\n');
  const reply = (id,result)=>emit({id,result});
  const notify = (threadId='ours')=>emit({method:'thread/realtime/sdp',params:{threadId,sdp:'v=0 answer'}});
  function begin(status='disabled') {
    reply(1,{});
    reply(2,{account:{type:'chatgpt'}});
    reply(3,{config:{mcp_servers:{mail:{url:'private'}}}});
    reply(4,{thread:{id:'ours',ephemeral:true},approvalPolicy:'never',sandbox:{type:'readOnly'},modelProvider:'openai'});
    reply(7,{data:[{runtimeStatus:status}]});
  }
  return {answer,controller,sent,emit,reply,notify,begin,child};
}

test('Codex Voice keeps the saved Live key separate and rejects video and repeated offers',async()=>{
  const serverUrl='https://example.org/';
  const settings=voiceSettings({serverUrl,liveKey:'encrypted'},{voice:'codex'},null,serverUrl);
  assert.equal(settings.voice,'codex');
  assert.equal(settings.liveKey,'encrypted');
  assert.equal(voiceSettings({}, {voice:'codex'},null,serverUrl).voice,'codex');
  const offer='v=0\r\nm=audio 9\r\nm=application 9\r\n';
  assert.ok((await liveAnswer(settings,null,{codex:true},offer+'m=video 9')).error);
  assert.ok((await liveAnswer(settings,null,{codex:true,live:{}},offer)).error);
  assert.ok((await liveAnswer(settings,null,{},offer)).error);
});
test('temporary voice-only thread accepts only its SDP, even before the start response',async()=>{
  const f=fixture();
  f.begin();
  const thread=f.sent.find(m=>m.method==='thread/start').params;
  assert.deepEqual(thread.environments,[]);
  assert.equal(thread.sandbox,'read-only');
  assert.deepEqual(thread.config.mcp_servers,{mail:{enabled:false}});
  assert.ok(!JSON.stringify(f.sent).includes('private'));
  const request=f.sent.at(-1);
  assert.equal(request.method,'thread/realtime/start');
  assert.equal(request.params.includeStartupContext,false);
  assert.match(request.params.prompt,/Voice Bubble.*Codex Voice/);
  assert.match(request.params.prompt,/ChatGPT.*sign-in/);
  assert.equal(thread.baseInstructions,request.params.prompt);
  f.notify('other');
  f.notify();
  f.reply(5,{});
  assert.deepEqual(await f.answer,{sdp:'v=0 answer'});
  f.controller.abort();
  assert.equal(f.sent.at(-1).method,'thread/realtime/stop');
});
test('abort beats late SDP and stops the owned session once',async()=>{
  const f=fixture();
  f.begin();
  f.reply(5,{});
  f.controller.abort();
  f.notify();
  assert.ok((await f.answer).error);
  assert.equal(f.sent.filter(m=>m.method==='thread/realtime/stop').length,1);
});
test('a hung local server is terminated after the stop grace period',async()=>{
  const f=fixture();
  f.begin();
  f.child.exitCode=null;
  const killed=new Promise(resolve=>{f.child.kill=resolve;});
  f.controller.abort();
  await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(Error('Codex did not exit')),2000);
    killed.then(()=>{clearTimeout(timeout);resolve();});
  });
});
test('Codex rejects key auth, connected tools and untrusted server requests without leaking errors',async()=>{
  for (const fail of [f=>f.reply(2,{account:{type:'apiKey'}}), f=>f.begin('connected'),
    f=>f.emit({method:'item/tool/call',id:20}),f=>f.emit({id:1,error:{message:'secret'}})]) {
    const f=fixture();
    fail(f);
    assert.doesNotMatch((await f.answer).error,/secret/);
    assert.ok(!f.sent.some(m=>m.method==='thread/realtime/start'));
  }
});

test('Codex tools stay native, reject renderer actions, and end on hide without Live charges',async t=>{
  const vm=require('node:vm');
  const file=require.resolve('../src/main');
  const handlers={};
  const electron={
    app:Object.assign(new EventEmitter(),{requestSingleInstanceLock:()=>true,whenReady:()=>new Promise(()=>{})}),
    ipcMain:Object.assign(new EventEmitter(),{handle(name,fn){handlers[name]=fn;}}),
  };
  const sender={mainFrame:{url:'https://example.org/bubble/'}};
  const event={sender,senderFrame:sender.mainFrame};
  const context=vm.createContext({
    process,__dirname,sender,
    require:id=>id==='electron'?electron:id==='./selection'?{watchSelection:()=>({stop(){}})}:id==='./live'?{
      liveAnswer:async(_,storage,device)=>{device.live={abort(){}};return {sdp:'v=0 answer'};},
    }:require('node:module').createRequire(file)(id),
  });
  vm.runInContext(require('node:fs').readFileSync(file,'utf8')+`
    settings={...settings,voice:'codex',serverUrl:'https://example.org/',selection:true,liveSelection:true,
      editSelection:true,computer:true,handsFree:true,planVoice:true,planComputer:false};
    reports={record(){}}; transcript={enabled:()=>false}; meter={};
    bubble={webContents:sender,isVisible:()=>true};state='shown';
  `,context);
  const fs=require('node:fs');
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'vb-ipc-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  context.store=require('../src/recording').recordings(dir,()=>{});
  vm.runInContext('recording=store',context);
  context.store.arm(true);
  const call=handlers['bubble:begin'](event);
  const other={sender,senderFrame:{...sender.mainFrame}};
  const start=handlers['bubble:record-start'], audio=handlers['bubble:audio'];
  assert.equal(start(other,call.token),false);
  assert.equal(start(event,'wrong'),false);
  assert.equal(start(event,call.token),true);
  assert.equal(start(event,call.token),false);
  const header=Uint8Array.of(26,69,223,163);
  assert.equal(audio(other,call.token,header),false);
  assert.equal(audio(event,call.token,header),true);
  assert.equal(call.voice,'codex');
  assert.equal(call.computer,true);
  assert.equal(call.selection,['win32','darwin'].includes(process.platform));
  assert.equal(await handlers['bubble:selection'](event,call.token,1,{}),null);
  assert.equal(await handlers['bubble:replace'](event,call.token,'id','text'),false);
  assert.ok(!await handlers['bubble:task'](event,call.token,{mode:'act'}));
  assert.equal((await handlers['bubble:live'](event,call.token,'offer')).sdp,'v=0 answer');
  electron.ipcMain.emit('bubble:end',event,call.token);
  assert.equal(context.store.closing,true);
  assert.equal(audio(event,call.token,header),true);
  electron.ipcMain.emit('bubble:record-stop',event,call.token);
  assert.equal(audio(event,call.token,header),false);
  assert.equal(context.store.armed,false);
  assert.equal(await handlers['bubble:live'](event,call.token,'offer'),null);
});

test('only the active Codex thread can call a declared tool once and receive its reply',async()=>{
  const calls=[];
  const f=fixture({modes:['view'],run:async(...args)=>{
    calls.push(args);
    return {ok:true,text:'Test result'};
  }});
  f.begin();
  const thread=f.sent.find(m=>m.method==='thread/start').params;
  assert.deepEqual(thread.dynamicTools[0].inputSchema.properties.mode.enum,['view']);
  f.notify();
  f.reply(5,{});
  await f.answer;
  const invoke=(id,extra={})=>f.emit({id,method:'item/tool/call',params:{
    threadId:'ours',tool:'voice_bubble',callId:String(id),arguments:{mode:'view',task:'Look at T3'},...extra,
  }});
  invoke(10,{threadId:'other'});
  invoke(11,{tool:'exec'});
  invoke(12,{arguments:{mode:'act',task:'Click'}});
  invoke(13,{arguments:{mode:'view',task:'Read',extra:true}});
  invoke(14);
  invoke(15,{callId:'14'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,[['view','Look at T3']]);
  const results=f.sent.filter(m=>m.result);
  assert.equal(results.length,6);
  assert.deepEqual(results.filter(m=>m.result.success).map(m=>m.id),[14]);
  assert.equal(results.find(m=>m.id===14).result.contentItems[0].text,'Test result');
  f.controller.abort();
  invoke(16);
  assert.equal(calls.length,1);
});

const {codexTools}=require('../src/codex-tools');
const {deviceSession}=require('../src/device');
test('Codex uses one local device task, reports progress and cancels work across mute',async()=>{
  const events=[];
  let finish;
  const settings={computer:true};
  const session=deviceSession({settings,current:()=>true,approve:async()=>true,
    execute:(_,signal)=>new Promise(resolve=>{finish=()=>resolve('private');signal.onabort=finish;})});
  const tools=codexTools(session,settings,()=>true,(...args)=>events.push(args));
  const first=tools.run('view','Look at T3');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(typeof finish,'function');
  assert.match((await tools.run('act','Click')).text,/did not start/);
  tools.setMuted(true);
  tools.setMuted(false);
  assert.equal(await first,undefined);
  assert.equal(events[0][1],'view');
  assert.equal(events.at(-1)[2],'cancelled');
  tools.setMuted(true);
  assert.equal(await tools.run('view','Read screen'),undefined);
  assert.deepEqual(codexTools(session,{},()=>true,()=>{}).modes,[]);
});
test('Codex reads one selection and replaces only its approved edit ticket',async()=>{
  const changes=[];
  const session={revision:12,cancel(){},selection:{
    async take(rev,req){assert.equal(rev,12);session.ticket=req.id;return {app:'Editor',format:'Markdown',text:'**test**'};},
    confirm(id,ask){assert.equal(id,session.ticket);return ask();},
    async replace(id,text){assert.equal(id,session.ticket);changes.push(text);return true;},
  }};
  let allow=false;
  const tools=codexTools(session,{computer:true,handsFree:true,editSelection:true},()=>true,()=>{},async()=>allow);
  assert.equal(await tools.run('replace','x'),undefined);
  const read=await tools.run('selection','Rewrite this');
  assert.equal(JSON.parse(read.text).format,'Markdown');
  assert.equal((await tools.run('replace','x')).ok,false);
  assert.deepEqual(changes,['']);
  allow=true;
  await tools.run('selection','Rewrite this');
  assert.equal((await tools.run('replace','New')).ok,true);
  assert.equal(await tools.run('replace','Again'),undefined);
  assert.deepEqual(changes,['','New']);
});

test('conversation: explicit partial speech reaches preparation before the final tool call',async t=>{
  const partials=[];
  const f=fixture({modes:['act'],requiresTargetApp:true,orchestrated:true,
    onUserSpeech:event=>partials.push(event)});
  t.after(()=>f.controller.abort());
  f.begin();f.notify();f.reply(5,{});await f.answer;
  const emit=(role,delta,threadId='ours')=>f.emit({method:'thread/realtime/transcript/delta',params:{threadId,role,delta}});
  emit('user','Open Mail','old'); emit('assistant','Open Mail');
  emit('user','Open '); emit('user','Chrome and ');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(partials.at(-1)?.text,'Open Chrome and ');
  assert.ok(partials.every(e=>!e.text.includes('Mail')));
});

test('conversation: multiline body reaches the voice draft boundary separately from the goal',async t=>{
  const received=[];
  const f=fixture({modes:['act'],requiresTargetApp:true,orchestrated:true,
    async run(mode,task,app,options){received.push({task,app,body:options?.draftText});return {ok:true,text:'Saved'};}});
  t.after(()=>f.controller.abort());
  f.begin();f.notify();f.reply(5,{});await f.answer;
  const body='שלום\n\n'+ 'An English paragraph. '.repeat(35)+'\nDo not send.';
  const prompt=f.sent.find(m=>m.method==='thread/realtime/start').params.prompt;
  assert.match(prompt,/Draft in search field.*site hostname/);
  const task='Draft in the empty editor';
  f.emit({id:81,method:'item/tool/call',params:{threadId:'ours',callId:'d1',tool:'voice_bubble',
    arguments:{mode:'act',goal:'draft',app:'Editor',task,draftText:body}}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(received.length,1,'draft dropped at tool boundary');
  assert.deepEqual(received[0],{task,app:'Editor',body});
});

test('conversation: a draft without a destination is saved for copying and never submitted to the writer',async t=>{
  const body='A draft without an app.\n\nשלום';
  const writes=[];
  const drafts={text:'',changed(){}};
  const tools=codexTools({drafts,cancel(){}},
    {voice:'codex',computer:true,handsFree:true,routineActions:true,freefallProvider:'9router'},
    ()=>true,()=>{},async()=>false,
    require('../src/orchestrator').orchestrator({worker:{request:async(_,args)=>{writes.push(args);return {outcome:'no action'};}}}));
  const f=fixture(tools);
  t.after(()=>{f.controller.abort();tools.cancel();});
  f.begin();f.notify();f.reply(5,{});await f.answer;
  f.emit({id:82,method:'item/tool/call',params:{threadId:'ours',callId:'d2',tool:'voice_bubble',
    arguments:{mode:'act',goal:'draft',task:'Prepare a draft',draftText:body}}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(writes,[]);
  assert.equal(drafts.text,body,'draft lost before destination resolution');
});

test('conversation: Codex final tool call alone starts one task without waiting for transcript events',async t=>{
  const starts=[];
  const f=fixture({modes:['act'],requiresTargetApp:true,orchestrated:true,
    run:async(mode,task,app,options)=>{starts.push([mode,app,options.goal]);return {ok:true,text:'Accepted'};}});
  t.after(()=>f.controller.abort());
  f.begin();f.notify();f.reply(5,{});await f.answer;
  const send=id=>f.emit({id,method:'item/tool/call',params:{threadId:'ours',callId:'late',
    tool:'voice_bubble',arguments:{mode:'act',goal:'app',app:'Editor',task:'Open Editor'}}});
  send(91);send(92);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(starts,[['act','Editor','app']]);
});

test('a ready call requests one spoken greeting as a developer event, never as user speech',async t=>{
  const tools=require('../src/codex-tools').codexTools({cancel(){}},{voice:'codex'},()=>true,()=>{});
  const f=fixture(tools);
  t.after(()=>f.controller.abort());
  f.begin();f.notify();f.reply(5,{});await f.answer;
  tools.ready();tools.ready();
  const events=f.sent.filter(x=>x.method?.startsWith('thread/realtime/append'));
  assert.equal(events.length,1);
  assert.equal(events[0].method,'thread/realtime/appendText');
  assert.equal(events[0].params.role,'developer');
  assert.match(events[0].params.text,/greeting/);
});

test('requested fallback crosses the Codex boundary without repeating the draft body',async t=>{
  const calls=[];
  const f=fixture({modes:['act'],requiresTargetApp:true,orchestrated:true,
    async run(mode,task,app,options){calls.push({app,options});return {ok:true,text:'Accepted'};}});
  t.after(()=>f.controller.abort());
  f.begin();f.notify();f.reply(5,{});await f.answer;
  for(const [index,extra] of [{},{draftText:'conflicting body'}].entries()){
    f.emit({id:91+index,method:'item/tool/call',params:{threadId:'ours',callId:'fallback'+index,tool:'voice_bubble',
      arguments:{mode:'act',goal:'draft',task:'Draft in empty editor',app:'Notepad',reuseDraft:true,...extra}}});
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,1);
  assert.equal(calls[0].options.reuseDraft,true);
  assert.equal(calls[0].options.draftText,undefined);
});
