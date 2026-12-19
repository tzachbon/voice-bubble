'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { localAgent } = require('../src/device');
const { validRequest } = require('../src/agent');

const request = { id: 'a'.repeat(32), mode: 'view', task: 'What is on screen?' };
const settings = { serverUrl: 'https://voice.example/', apiBase: 'https://models.example/v1', computer: true, model: 'test' };

test('only an explicit report request can persist a screenshot', () => {
  const capture = task => validRequest({ ...request, mode: 'capture', task });
  for (const task of ['Capture this, the mic is not working', 'Oh, let’s capture it', 'Please save a bug report', 'תשמור את זה']) {
    assert.equal(capture(task), true, task);
  }
  for (const task of ['The mic is stuck', 'Do not capture this', 'Capture this, no screenshot', 'How do I capture this?', 'Never save a bug report', 'אל תשמור את זה']) {
    assert.equal(capture(task), false, task);
  }
});

function setup(check, prompts, config = settings) {
  const win = { getBounds: () => ({}) };
  const electron = {
    app: { isPackaged: false },
    screen: { getDisplayMatching: () => ({ id: 1 }) },
    dialog: { showMessageBox: async (...args) => { prompts.push(args); return { response: 0 }; } },
  };
  const session = localAgent(electron, win, config, () => true, { checkAccess: check });
  return { win, session };
}

test('approval belongs to the visible bubble and defaults to Cancel', async () => {
  const prompts = [];
  const { win, session } = setup(async () => {}, prompts);
  assert.equal(await session.request(session.token, request), 'The confirmation was declined or closed.');
  assert.equal(prompts.length, 1);
  const [parent, options] = prompts[0];
  assert.equal(parent, win);
  assert.equal(options.defaultId, options.cancelId);
  assert.equal(options.buttons[options.defaultId], 'Cancel');
  assert.match(options.detail, /What is on screen/);
});

test('a gaming pause explains why no approval is available', async () => {
  const prompts = [];
  const { session } = setup(async () => { throw Error('Gaming'); }, prompts);
  assert.match(await session.request(session.token, request), /paused while a game is running/);
  assert.equal(prompts.length, 0);
});

test('hands-free consent defaults off and resets on a different destination', () => {
  const { preferences, keepAccess } = require('../src/logic');
  assert.equal(preferences(settings).handsFree, false);
  assert.equal(preferences({ computer: false, handsFree: true }).handsFree, false);
  const next = { ...settings, handsFree: true };
  assert.equal(keepAccess(settings, next, 'handsFree'), true);
  for (const key of ['serverUrl', 'apiBase', 'model', 'visionModel']) {
    assert.equal(keepAccess(settings, { ...next, [key]: 'changed' }, 'handsFree'), false);
  }
});

test('gaming access is opt-in, requires the agent and resets on a different destination', () => {
  const { preferences, keepAccess } = require('../src/logic');
  for (const allowDuringGames of [undefined, false, 'true', 1]) {
    assert.equal(preferences({ ...settings, allowDuringGames }).allowDuringGames, false);
  }
  assert.equal(preferences({ computer: false, allowDuringGames: true }).allowDuringGames, false);
  const next = { ...settings, allowDuringGames: true };
  assert.equal(keepAccess(settings, next, 'allowDuringGames'), true);
  for (const key of ['serverUrl', 'apiBase', 'model', 'visionModel']) {
    assert.equal(keepAccess(settings, { ...next, [key]: 'changed' }, 'allowDuringGames'), false);
  }
});

test('gaming opt-in keeps confirmation for both screen and action requests', async () => {
  const prompts = [];
  const electron = {
    app: { isPackaged: false },
    screen: { getDisplayMatching: () => ({ id: 1 }) },
    dialog: { showMessageBox: async (_, options) => { prompts.push(options); return { response: 0 }; } },
  };
  for (const mode of ['view', 'act']) {
    const session = localAgent(electron, { getBounds: () => ({}) }, { ...settings, allowDuringGames: true },
      () => true, { checkAccess: async () => { throw Error('Gaming'); } });
    assert.equal(await session.request(session.token, { ...request, mode }), 'The confirmation was declined or closed.');
  }
  assert.equal(prompts.length, 2);
});

test('desktop helper uses the session guard before every command and checks cancellation', async () => {
  const { desktop } = require('../src/agent');
  const stop = new AbortController();
  let checks = 0;
  const command = desktop('unused', stop.signal, async () => {
    if (++checks === 1) throw Error('Gaming');
    stop.abort();
  });
  await assert.rejects(command(['list-windows']), /Gaming/);
  await assert.rejects(command(['snapshot']), { name: 'AbortError' });
  assert.equal(checks, 2);
});

test('hands-free reports save locally once, even when the screen is unavailable', async t => {
  t.mock.method(global, 'fetch', () => assert.fail('No diagnostic upload'));
  for (const scenario of ['ok', 'Gaming', 'gaming allowed', 'scan failed', 'hidden', 'storage failed']) {
    let dialogs = 0, screenshots = 0, active = true;
    const saved = [];
    const electron = {
      app: { isPackaged: false },
      screen: { getDisplayMatching: () => ({ id: 7 }) },
      dialog: { showMessageBox() { dialogs++; } },
      desktopCapturer: { async getSources() {
        screenshots++;
        if (scenario === 'hidden') active = false;
        return [{ display_id: '7', thumbnail: { isEmpty: () => false, toJPEG: () => Buffer.from('image') } }];
      } },
    };
    const reports = { record() {}, save(...args) {
      if (scenario === 'storage failed') throw Error('disk full');
      saved.push(args);
    } };
    const session = localAgent(electron, { getBounds: () => ({}) }, { ...settings, handsFree: true, allowDuringGames: scenario === 'gaming allowed' },
      () => active, { reports, checkAccess: async () => {
        if (['Gaming', 'gaming allowed', 'scan failed'].includes(scenario)) throw Error(scenario);
      } });
    const issue = { ...request, mode: 'capture', task: 'Capture this' };
    const result = await session.request(session.token, issue);
    assert.equal(dialogs, 0);
    assert.match(await session.request(session.token, issue), /unavailable/);
    if (scenario === 'hidden' || scenario === 'storage failed') {
      assert.equal(saved.length, 0);
      if (scenario === 'storage failed') assert.match(result, /storage/);
    } else {
      assert.equal(saved.length, 1);
      const captured = scenario === 'ok' || scenario === 'gaming allowed';
      assert.equal(screenshots, captured ? 1 : 0);
      assert.equal(saved[0][1]?.toString(), captured ? 'image' : undefined);
      assert.match(result, /Saved/);
    }
  }
});

test('hands-free screen questions still check access twice and never open a prompt', async t => {
  let checks = 0, prompts = 0, uploads = 0;
  t.mock.method(global, 'fetch', async (url, options) => {
    uploads++;
    assert.equal(url, settings.apiBase + '/chat/completions');
    assert.match(options.body, /data:image\/jpeg;base64/);
    return Response.json({ choices: [{ message: { content: 'Mock result' } }] });
  });
  const electron = {
    app: { isPackaged: false },
    screen: { getDisplayMatching: () => ({ id: 1 }) },
    desktopCapturer: { getSources: async () => [
      { display_id: '1', thumbnail: { isEmpty: () => false, toJPEG: () => Buffer.from('fixture') } },
    ] },
    dialog: { showMessageBox() { prompts++; } },
  };
  const session = localAgent(electron, { getBounds: () => ({}) }, { ...settings, handsFree: true },
    () => true, { checkAccess: async () => { checks++; } });
  assert.equal(await session.request(session.token, request), 'Mock result');
  assert.deepEqual([checks, prompts, uploads], [2, 0, 1]);
  const allowed = localAgent(electron, { getBounds: () => ({}) },
    { ...settings, handsFree: true, allowDuringGames: true }, () => true,
    { checkAccess: async () => { throw Error('Gaming'); } });
  assert.equal(await allowed.request(allowed.token, request), 'Mock result');
  assert.deepEqual([checks, prompts, uploads], [2, 0, 2]);
});

test('a Live transcript prefix cannot change apps or save a report without confirmation', async () => {
  const prompts = [];
  for (const [mode,task] of [['act','Click the search field'],['capture','Save a bug report']]) {
    const {session} = setup(async()=>{}, prompts, {...settings,voice:'live',handsFree:true});
    assert.equal(await session.request(session.token,{...request,mode,task}), 'The confirmation was declined or closed.');
    assert.ok(prompts.at(-1)[1].detail.includes(task));
  }
  assert.equal(prompts.length,2);
  assert.match(prompts[0][1].detail,/OpenAI/);
});

test('opted-in computer agent sends the screenshot to the selected ChatGPT model', async () => {
  const electron = {
    app:{isPackaged:false},
    screen:{getDisplayMatching:()=>({id:1})},
    desktopCapturer:{getSources:async()=>[
      {display_id:'1',thumbnail:{isEmpty:()=>false,toJPEG:()=>Buffer.from('fixture')}},
    ]},
  };
  const plan = {infer:async(model,{input},signal)=>{
    assert.equal(model,'chosen');
    assert.equal(signal.aborted,false);
    assert.equal(input[1].content[1].type,'input_image');
    return 'Mock vision reply';
  }};
  const config = {...settings,planComputer:true,planModel:'chosen',handsFree:true,encryptedKey:'unused'};
  const session = localAgent(electron,{getBounds:()=>({})},config,()=>true,{plan,checkAccess:async()=>{}});
  assert.equal(await session.request(session.token,request),'Mock vision reply');
});

test('Codex hands-free does not silently grant app changes or diagnostic captures',async()=>{
  const prompts=[];
  const {session}=setup(async()=>{},prompts,{...settings,voice:'codex',handsFree:true});
  for(const [mode,task] of [['act','Click the message box'],['capture','Save a report']]) {
    const id=(mode==='act'?'b':'c').repeat(32);
    assert.equal(await session.request(session.token,{mode,task,id}),'The confirmation was declined or closed.');
  }
  assert.equal(prompts.length,2);
  assert.match(prompts[0][1].detail,/OpenAI/);
  assert.ok(prompts.every(([,o])=>o.defaultId===0));
});
