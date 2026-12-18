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

function setup(check, prompts) {
  const win = { getBounds: () => ({}) };
  const electron = {
    app: { isPackaged: false },
    screen: { getDisplayMatching: () => ({ id: 1 }) },
    dialog: { showMessageBox: async (...args) => { prompts.push(args); return { response: 0 }; } },
  };
  const session = localAgent(electron, win, settings, () => true, { checkAccess: check });
  return { win, session };
}

test('approval belongs to the visible bubble and defaults to Cancel', async () => {
  const prompts = [];
  const { win, session } = setup(async () => {}, prompts);
  assert.equal(await session.request(session.token, request), 'Request cancelled.');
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
  const { preferences, keepHandsFree } = require('../src/logic');
  assert.equal(preferences(settings).handsFree, false);
  assert.equal(preferences({ computer: false, handsFree: true }).handsFree, false);
  const next = { ...settings, handsFree: true };
  assert.equal(keepHandsFree(settings, next), true);
  for (const key of ['serverUrl', 'apiBase', 'model', 'visionModel']) {
    assert.equal(keepHandsFree(settings, { ...next, [key]: 'changed' }), false);
  }
});

test('hands-free reports save locally once, even when the screen is unavailable', async t => {
  t.mock.method(global, 'fetch', () => assert.fail('No diagnostic upload'));
  for (const scenario of ['ok', 'Gaming', 'scan failed', 'hidden', 'storage failed']) {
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
    const session = localAgent(electron, { getBounds: () => ({}) }, { ...settings, handsFree: true },
      () => active, { reports, checkAccess: async () => {
        if (['Gaming', 'scan failed'].includes(scenario)) throw Error(scenario);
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
      assert.equal(screenshots, scenario === 'ok' ? 1 : 0);
      assert.equal(saved[0][1]?.toString(), scenario === 'ok' ? 'image' : undefined);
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
});
