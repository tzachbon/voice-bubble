'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {codexAnswer} = require('../src/codex');
const {voiceSettings, liveAnswer} = require('../src/live');

function fixture() {
  const child = Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
  const sent = [];
  child.stdin.on('data',chunk=>sent.push(JSON.parse(chunk)));
  const controller = new AbortController();
  const answer = codexAnswer('v=0 offer',controller.signal,(exe,args,options)=>{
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

test('Codex IPC rejects device actions, selection and retries after hide, with no Live charges',async()=>{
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
    require:id=>id==='electron'?electron:id==='./live'?{
      liveAnswer:async(_,storage,device)=>{device.live={abort(){}};return {sdp:'v=0 answer'};},
    }:require('node:module').createRequire(file)(id),
  });
  vm.runInContext(require('node:fs').readFileSync(file,'utf8')+`
    settings={...settings,voice:'codex',serverUrl:'https://example.org/',selection:true,liveSelection:true,
      editSelection:true,computer:true,handsFree:true,planVoice:true,planComputer:true};
    reports={record(){}}; transcript={enabled:()=>false}; meter={};
    bubble={webContents:sender,isVisible:()=>true};state='shown';
  `,context);
  const call=handlers['bubble:begin'](event);
  assert.equal(call.voice,'codex');
  assert.equal(call.computer,false);
  assert.equal(call.selection,false);
  assert.equal(await handlers['bubble:selection'](event,call.token,1,{}),null);
  assert.equal(await handlers['bubble:replace'](event,call.token,'id','text'),false);
  assert.ok(!await handlers['bubble:task'](event,call.token,{mode:'act'}));
  assert.equal((await handlers['bubble:live'](event,call.token,'offer')).sdp,'v=0 answer');
  electron.ipcMain.emit('bubble:end',event,call.token);
  assert.equal(await handlers['bubble:live'](event,call.token,'offer'),null);
});
