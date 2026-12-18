'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { localAgent } = require('../src/device');

const request = { id: 'a'.repeat(32), mode: 'view', task: 'What is on screen?' };
const settings = { serverUrl: 'https://voice.example/', apiBase: 'https://models.example/v1', computer: true, model: 'test' };

function setup(check, prompts) {
  const win = { getBounds: () => ({}) };
  const electron = {
    app: { isPackaged: false },
    screen: { getDisplayMatching: () => ({ id: 1 }) },
    dialog: { showMessageBox: async (...args) => { prompts.push(args); return { response: 0 }; } },
  };
  const session = localAgent(electron, win, settings, () => true, check);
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
