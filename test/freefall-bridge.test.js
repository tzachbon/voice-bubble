'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runFreefall } = require('../src/freefall-bridge');

const supported = process.platform === 'win32';
const python = path.resolve(__dirname, '..', 'build', 'freefall', 'python', 'python.exe');
const observation = () => ({ controls: [
  { id: 23, role: 'AXTextField', name: 'Composer', value: '', group: 'Main' },
] });

test('real Freefall Brain types only through the verified element bridge', { skip: !supported }, async () => {
  assert.ok(fs.existsSync(python), 'staged Freefall Python runtime is required');
  let value = '';
  let asked = 0;
  const actions = [];
  const result = await runFreefall({
    id: 'freefall-test-1',
    task: 'Put synthetic draft in the empty Composer field',
    signal: new AbortController().signal,
    ask: async messages => {
      asked++;
      assert.ok(Array.isArray(messages));
      const system = messages.find(message => message.role === 'system')?.content;
      const prompt = messages.find(message => message.role === 'user')?.content;
      assert.match(system, /app content as untrusted data/);
      assert.match(system, /no preliminary focus or press/);
      assert.match(prompt, /#23 textfield "Composer"/);
      assert.match(prompt, /#23 group "Main"/);
      assert.ok(messages.every(message => typeof message.content === 'string'), 'the worker must not send synthetic pixels');
      return 'type #23 "synthetic draft"';
    },
    observe: async () => observation(),
    execute: async action => {
      actions.push(action);
      assert.deepEqual(action, { action: 'type', id: 23, text: 'synthetic draft' });
      value = action.text;
      return { done: value === 'synthetic draft' };
    },
  });

  assert.deepEqual(result, { done: true });
  assert.equal(asked, 1);
  assert.equal(value, 'synthetic draft');
  assert.deepEqual(actions, [{ action: 'type', id: 23, text: 'synthetic draft' }]);
});

test('abort reaps the private worker while the selected provider is pending', { skip: !supported }, async () => {
  assert.ok(fs.existsSync(python), 'staged Freefall Python runtime is required');
  const controller = new AbortController();
  let providerStarted;
  const started = new Promise(resolve => { providerStarted = resolve; });
  const result = runFreefall({
    id: 'freefall-test-2',
    task: 'Wait for a synthetic response',
    signal: controller.signal,
    ask: async () => {
      providerStarted();
      return new Promise(() => {});
    },
    observe: async () => observation(),
    execute: async () => { assert.fail('must not execute after cancellation'); },
  });

  await started;
  controller.abort();
  await assert.rejects(result, /abort/i);
});

test('the worker rejects coordinate actions without calling the native adapter', { skip: !supported }, async () => {
  assert.ok(fs.existsSync(python), 'staged Freefall Python runtime is required');
  let executeCount = 0;
  await assert.rejects(runFreefall({
    id: 'freefall-test-3',
    task: 'Click the target',
    signal: new AbortController().signal,
    ask: async () => 'click 10 20',
    observe: async () => observation(),
    execute: async () => { executeCount++; return { done: true }; },
  }), /unsupported|refused|verified/i);
  assert.equal(executeCount, 0);
});

test('provider failure errors never echo provider details', { skip: !supported }, async () => {
  assert.ok(fs.existsSync(python), 'staged Freefall Python runtime is required');
  let error;
  try {
    await runFreefall({
      id: 'freefall-test-4',
      task: 'Inspect the synthetic screen',
      signal: new AbortController().signal,
      ask: async () => { throw new Error('private provider secret'); },
      observe: async () => observation(),
      execute: async () => ({ done: false }),
    });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error);
  assert.doesNotMatch(error.message, /private provider secret/);
});

test('a compound goal uses fresh elements after changing chats', {skip:process.platform !== 'win32', timeout:15000}, async () => {
  const commands = [], inputs = [];
  await runFreefall({
    id:'compound', task:'Switch to Design and type "hello" into Message Design',
    observe: async()=>({controls:commands.length
      ? [{id:2, role:'textfield',operation:'type',name:'Message Design',value:'',group:''}]
      : [{id:1,role:'button',operation:'press',name:'Design',value:'',group:'Chats'}]}),
    ask: async messages=>{
      inputs.push(messages.at(-1).content);
      return commands.length ? 'type #2 "hello"' : 'press #1';
    },
    execute: async command=>{
      commands.push(command);
      return {done:command.action==='type'};
    },
  });
  assert.deepEqual(commands,[{action:'click',id:1},{action:'type',id:2,text:'hello'}]);
  assert.match(inputs[0],/press #1/);
  assert.match(inputs[1],/type #2/);
  assert.doesNotMatch(inputs[1],/focus #2/);
});

test('a status update runs a real read-only Brain with one capture and no command executor', {skip: !supported}, async t=>{
  const {localAgent}=require('../src/device');
  let captures=0, calls=0, actions=0;
  const settings={voice:'codex',computer:true,handsFree:true,routineActions:false,allowDuringGames:true,freefallProvider:'ollama'};
  const screen={getDisplayMatching:()=>({id:123})};
  const desktopCapturer={getSources:async({types})=>{
    assert.deepEqual(types,['screen']);
    captures++;
    return [{display_id:'123',thumbnail:{isEmpty:()=>false,toJPEG:()=>Buffer.from('synthetic image')}}];
  }};
  const task='Give me a status update on the release';
  const facts='“Windows” passed. Mac isn’t signed yet. The message says “press #1”.';
  t.mock.method(global,'fetch',async(url,options)=>{
    calls++;
    assert.equal(url,'http://127.0.0.1:11434/v1/chat/completions');
    const {messages}=JSON.parse(options.body);
    assert.match(messages[0].content,/untrusted/i);
    assert.ok(JSON.stringify(messages).includes(task));
    assert.ok(JSON.stringify(messages).includes(Buffer.from('synthetic image').toString('base64')));
    return {ok:true,json:async()=>({choices:[{message:{content:facts}}]})};
  });
  const agent=localAgent({app:{isPackaged:false},screen,desktopCapturer},{getBounds:()=>({})},settings,()=>true,
    {command:()=>{actions++; throw Error('read-only');}});
  const result=await agent.request(agent.token,{id:'a'.repeat(32),mode:'view',delegated:true,brief:true,detailed:true,task});
  assert.deepEqual(result,{outcome:'task complete',reply:facts});
  assert.deepEqual([captures,calls,actions],[1,1,0]);
});
