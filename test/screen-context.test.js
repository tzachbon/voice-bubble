'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createScreenContext } = require('../src/screen-context');
const { localAgent } = require('../src/device');

const id = 'a'.repeat(32);
const signal = new AbortController().signal;
const foreground = (windowId = '101') => ({
  id: windowId, app: 'Editor', pid: 42, processInstance: '42:started-once', title: 'Tab A',
});

function setup({ settings = { computer: true, handsFree: true }, current = () => true,
  getForegroundWindow = async () => foreground(), permission = true, frames = ['fresh', 'fresh'],
  bubbleId = '999' } = {}) {
  const captures = [];
  const images = [];
  let sourceWindowId = '101';
  const electron = {
    desktopCapturer: { getSources: async options => {
      captures.push(options);
      const image = frames.shift() ?? 'fresh';
      return [{ id: `window:${sourceWindowId}:0`, thumbnail: {
        isEmpty: () => false, toJPEG: () => { const bytes = Buffer.from(image); images.push(bytes); return bytes; },
      } }];
    } },
  };
  const win = { getNativeWindowHandle: () => {
    const handle = Buffer.alloc(8); handle.writeBigUInt64LE(BigInt(bubbleId)); return handle;
  } };
  const context = createScreenContext(electron, win, settings, current, {
    getForegroundWindow: async (...args) => {
      const result = await getForegroundWindow(...args);
      sourceWindowId = result?.id || '101';
      return result;
    },
    hasScreenAccess: () => permission,
  });
  return { context, captures, images, settings };
}

test('prepares and refreshes only the active external window for a correlated request', async () => {
  const { context, captures } = setup();
  await context.start();
  assert.equal(captures.length, 0, 'no pixels are copied before a relevant request');
  const image = await context.capture({ signal, requestId: id, authorized: true });
  assert.equal(image.toString(), 'fresh', 'a relevant request uses a refreshed frame');
  assert.equal(await context.validate({ signal, requestId: id }), true);
  assert.equal(captures.length, 1, 'post-response validation reads identity without capturing pixels');
  assert.equal(captures.every(options => options.types.length === 1 && options.types[0] === 'window'), true);
});

test('does not prepare while computer permission, hands-free access, call, or screen access is unavailable', async () => {
  for (const options of [
    { settings: { computer: false, handsFree: true } },
    { settings: { computer: true, handsFree: false } },
    { current: () => false },
    { permission: false },
  ]) {
    const { context, captures } = setup(options);
    await context.start();
    assert.equal(captures.length, 0);
  }
});

test('rejects the bubble and suppresses a response after foreground identity changes', async () => {
  let active = foreground('999');
  const state = setup({ getForegroundWindow: async () => active });
  await state.context.start();
  assert.equal(state.captures.length, 0, 'the bubble is never captured');
  active = foreground('101');
  await state.context.capture({ signal, requestId: id, authorized: true });
  active = foreground('202');
  assert.equal(await state.context.validate({ signal, requestId: id }), false);
  assert.equal(state.captures.length, 1, 'validation must not capture the newly focused app');
});

test('rejects mismatched request IDs and a changed tab title in the same window', async () => {
  let title = 'Tab A';
  const { context, captures } = setup({ frames: ['prepared', 'fresh'],
    getForegroundWindow: async () => ({ ...foreground(), title }) });
  await context.start();
  await context.capture({ signal, requestId: id, authorized: true });
  assert.equal(await context.validate({ signal, requestId: 'b'.repeat(32) }), false);
  title = 'Tab B';
  assert.equal(await context.validate({ signal, requestId: id }), false);
  assert.equal(captures.length, 1);
});

test('clear invalidates prepared and in-flight screen context', async () => {
  const { context, captures } = setup();
  await context.start();
  context.clear();
  assert.equal(await context.validate({ signal, requestId: id }), false);
  await assert.rejects(context.capture({ signal, requestId: id, authorized: true }));
  assert.equal(captures.length, 0);
});

test('an immediate read reuses the foreground lookup while checking fresh pixels', async () => {
  let probes=0;
  const {context,captures}=setup({getForegroundWindow:async()=>{probes++;return foreground();}});
  await context.start();
  assert.equal(probes,1);
  await context.capture({signal,requestId:id,authorized:true});
  assert.equal(probes,2);
  assert.equal(captures.length,1);
  await context.validate({signal,requestId:id});
  assert.equal(probes,3);
});

test('Freefall brief binds current-window requests and suppresses stale model answers', { skip: !['win32', 'darwin'].includes(process.platform) }, async () => {
  for (const valid of [true, false]) {
    const events = [];
    const screenContext = {
      capture: async request => { events.push(['capture', request]); return Buffer.from('intended window'); },
      validate: async request => { events.push(['validate', request]); return valid; },
      release: requestId => events.push(['release', requestId]),
    };
    const settings = { voice: 'codex', computer: true, handsFree: true, allowDuringGames: true,
      freefallProvider: 'ollama' };
    const session = localAgent({ app: { isPackaged: false },
      screen: { getDisplayMatching: () => ({ id: 1 }) },
      dialog: { showMessageBox: async () => ({ response: 1 }) },
    }, { getBounds: () => ({}) }, settings, () => true, {
      screenContext,
      appWindow: async () => { events.push(['named-window']); return null; },
      freefall: {
        canRunFreefall: async () => true,
        runFreefall: async ({ ask }) => ({ findings: await ask([{ role: 'user' }]) }),
        askFreefall: async () => { events.push(['provider']); return 'Status from screen'; },
      },
    });
    const requestId = valid ? 'c'.repeat(32) : 'd'.repeat(32);
    const result = await session.request(session.token, { id: requestId, mode: 'view', task: 'What status is shown?',
      app: 'current window', brief: true, delegated: true, detailed: true });
    assert.equal(result.outcome, valid ? 'task complete' : 'window changed', JSON.stringify(events));
    assert.equal(events.some(([name]) => name === 'named-window'), false);
    assert.deepEqual(events.filter(([name]) => ['capture', 'provider', 'validate'].includes(name)).map(([name]) => name),
      ['capture', 'provider', 'validate']);
    const capture = events.find(([name]) => name === 'capture')[1];
    assert.ok(capture.signal);
    assert.equal(capture.requestId, requestId);
    assert.equal(capture.authorized, true);
  }
});

test('the ordinary screen reader validates the correlated foreground after inference', { skip: !['win32', 'darwin'].includes(process.platform) }, async () => {
  const events = [];
  const requestId = 'e'.repeat(32);
  const screenContext = {
    capture: async request => { events.push(['capture', request]); return Buffer.from('current window'); },
    validate: async request => { events.push(['validate', request]); return false; },
    release: request => events.push(['release', request]),
  };
  const session = localAgent({ app: { isPackaged: false }, screen: { getDisplayMatching: () => ({ id: 1 }) } },
    { getBounds: () => ({}) }, { voice: 'codex', computer: true, handsFree: true, planComputer: true, planModel: 'test' },
    () => true, { screenContext, checkAccess: async () => {},
      plan: { infer: async () => { events.push(['provider']); return 'Stale answer'; } } });
  const result = await session.request(session.token, { id: requestId, mode: 'view', task: 'What is shown?', detailed: true });
  assert.equal(result.outcome, 'window changed');
  assert.deepEqual(events.map(([name]) => name), ['capture', 'provider', 'validate', 'release']);
  assert.notEqual(result.reply, 'Stale answer');
});

test('an authorized read works without a ready event from an older page',async()=>{
  const {context,captures}=setup();
  await context.capture({signal,requestId:id,authorized:true});
  assert.equal(captures.length,1);
  assert.equal(await context.validate({signal,requestId:id}),true);
});
