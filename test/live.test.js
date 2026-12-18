'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const {voiceSettings,liveAnswer} = require('../src/live');
const {DEFAULTS} = require('../src/logic');

const serverUrl = 'https://voice.example/';
const openAIKey = 'sk-' + 'example'.repeat(4);
const storage = {
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from(text).reverse(),
  decryptString: data => data.reverse().toString(),
};
const saved = {serverUrl, ...voiceSettings({serverUrl}, {voice:'live',openAIKey}, storage, serverUrl)};
const offer = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';

test('existing installs stay self-hosted, sharing requires consent and keys are independently removable', () => {
  assert.equal(DEFAULTS.voice, 'self');
  assert.equal(saved.liveSelection,false);
  assert.ok(saved.liveKey && !JSON.stringify(saved).includes(openAIKey));
  const self = voiceSettings(saved, {voice:'self'}, storage, serverUrl);
  assert.equal(self.liveKey, saved.liveKey);
  assert.equal(voiceSettings(saved, {forgetLive:true}, storage, serverUrl).liveKey, '');
  assert.equal(voiceSettings(saved, {}, storage, 'https://changed.example/').liveKey, '');
  assert.throws(() => voiceSettings(saved, {voice:'live'}, storage, 'https://changed.example/'), /project key/);
  assert.throws(() => voiceSettings(saved, {openAIKey}, {isEncryptionAvailable:()=>false}, serverUrl), /unavailable/);
});
test('one audio-only Live exchange with a fixed URL, explicit client delegation and no key returned', async () => {
  const session = {};
  let calls = 0;
  const request = async (url, options) => {
    calls++;
    assert.equal(url,'https://api.openai.com/v1/live/sessions');
    assert.equal(options.headers.Authorization, 'Bearer ' + openAIKey);
    assert.equal(options.redirect,'error');
    const body = JSON.parse(options.body);
    assert.deepEqual(body.transport,{type:'webrtc',sdp:offer});
    assert.equal(body.session.model,'gpt-live-1.2');
    assert.equal(body.session.delegation.type,'client');
    assert.match(body.session.instructions,/prefer short answers/);
    return {ok:true,json:async()=>({transport:{sdp:'v=0 answer'}, ignored:openAIKey})};
  };
  const result = await liveAnswer({...saved,memory:'prefer short answers'},storage,session,offer,request);
  assert.deepEqual(result,{sdp:'v=0 answer'});
  for (const [config,call,sdp] of [[saved,session,offer],[DEFAULTS,{},offer],[saved,{},offer+'m=video 9'],
    [{...saved,serverUrl:'https://changed.example/'},{},offer]]) {
    assert.ok((await liveAnswer(config,storage,call,sdp,request)).error);
  }
  assert.equal(calls,1);
});
test('ending a call cancels the offer, suppresses late answers and never exposes provider errors',async()=>{
  const session = {};
  const result = await liveAnswer(saved,storage,session,offer,async(_url,{signal})=>{
    session.live.abort();
    assert.ok(signal.aborted);
    return {ok:true,json:async()=>({transport:{sdp:'v=0 late'}})};
  });
  assert.ok(result.error);
  const failed = await liveAnswer(saved,storage,{},offer,async()=>{throw Error(openAIKey);});
  assert.ok(failed.error && !failed.error.includes(openAIKey));
  for (const status of [401,429,500]) {
    const error = await liveAnswer(saved,storage,{},offer,async()=>({status,ok:false}));
    assert.ok(error.error && !error.sdp);
  }
});
test('preload requires a show or real user click per offer, and revokes on hide', async()=>{
  let bridge, click, calls=0;
  const events = {};
  const electron = {contextBridge:{exposeInMainWorld:(_,api)=>{bridge=api;}},
    ipcRenderer:{on:(type,cb)=>{events[type]=cb;},invoke:()=>{calls++;},send(){}}};
  vm.runInNewContext(readFileSync(require.resolve('../src/preload'),'utf8'),
    {require:()=>electron,document:{querySelector:()=>({dataset:{state:'paused'}})},window:{addEventListener:(_,cb)=>{click=cb;}}});
  const start=()=>bridge.liveAnswer('token',offer);
  await start();
  click({isTrusted:false});
  await start();
  assert.equal(calls,0);
  events['bubble:show']();
  await start();
  await start();
  assert.equal(calls,1);
  click({isTrusted:true,target:{closest:()=>true}});
  await start();
  assert.equal(calls,2);
  events['bubble:show']();
  await events['bubble:hide']();
  await start();
  assert.equal(calls,2);
});

test('Live IPC only permits read-only selection, even with saved editing access', async () => {
  const {EventEmitter} = require('node:events');
  const file = require.resolve('../src/main');
  const handlers = {};
  const electron = {
    app: Object.assign(new EventEmitter(), {requestSingleInstanceLock:()=>true,whenReady:()=>new Promise(()=>{})}),
    ipcMain: {on(){},handle(name,fn){handlers[name]=fn;}},
  };
  const sender = { mainFrame: {url:serverUrl+'bubble/'} };
  const event = {sender,senderFrame:sender.mainFrame};
  const calls = [];
  const context = vm.createContext({
    process, __dirname, sender, calls, saved,
    require: id => id === 'electron' ? electron : require('node:module').createRequire(file)(id),
  });
  vm.runInContext(readFileSync(file,'utf8') + `
    settings = {...saved, selection:true, liveSelection:true, editSelection:true, handsFree:true, computer:true};
    device = {token:'live', selection:{
      take:(revision,args)=>{calls.push(args);return {text:'selected'};},
      replace:()=>{calls.push('changed');return true;},
    }};
    reports = {record(){}};
    bubble = {webContents:sender,isVisible:()=>true};
    state = 'shown';
  `,context);
  const read = await handlers['bubble:selection'](event,'live',1,{instruction:'rewrite this',id:'x'});
  assert.equal(read.text,'selected');
  assert.equal(await handlers['bubble:replace'](event,'live','x','new'),false);
  assert.equal(JSON.stringify(calls),'[{}]');
  for (const token of ['expired','live']) {
    if (token === 'live') vm.runInContext("state = 'hidden'",context);
    assert.equal(await handlers['bubble:live'](event,token,offer),null);
  }
});
