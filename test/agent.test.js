'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runAgent, endpoint, validRequest, complete } = require('../src/agent');
const { deviceSession, provider, readKey } = require('../src/device');
const req = { id: 'a'.repeat(32), mode: 'act', task: 'Type hello in chat' };
const config = { apiBase: 'https://models.example/v1', model: 'vision', computer: true };
const storage = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s), decryptString: b => b.toString() };
const signal = new AbortController().signal;

test('local and HTTPS providers, encrypted credentials bound to exact base, no redirects', async t => {
  assert.equal(endpoint('http://localhost:11434/v1/'), 'http://localhost:11434/v1');
  for (const url of ['https://key@test/', 'https://test/?key', 'http://example.org', 'file:///tmp']) assert.throws(() => endpoint(url));
  const saved = provider({}, { ...config, key: 'sample' }, storage);
  assert.equal(readKey(saved, storage), 'sample');
  const other = { ...config, apiBase: 'https://other.example/v1' };
  assert.equal(provider(saved, other, storage).encryptedKey, '');
  assert.throws(() => readKey({ ...saved, ...other }, storage));
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(url, config.apiBase + '/chat/completions');
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  });
  assert.equal(await complete(config, [], signal), 'ok');
});

test('one live request, one approval, no replay, cancellation while awaiting approval', async () => {
  let resolve, runs = 0;
  const s = deviceSession({ settings: config, current: () => true,
    approve: () => new Promise(done => { resolve = done; }), execute: async () => { runs++; return 'ok'; } });
  assert.ok(!validRequest({ ...req, mode: 'shell' }));
  assert.ok(!validRequest({ ...req, task: 'a\u202eb' }));
  assert.match(await s.request('wrong', req), /unavailable/);
  const first = s.request(s.token, req);
  assert.match(await s.request(s.token, req), /unavailable/);
  resolve(true);
  assert.equal(await first, 'ok');
  assert.match(await s.request(s.token, req), /unavailable/);
  const second = s.request(s.token, { ...req, id: 'b'.repeat(32) });
  s.end();
  resolve(true);
  assert.match(await second, /cancelled/);
  assert.equal(runs, 1);
});

test('one screenshot on view, no GUI command, cancellation before provider call', async () => {
  let count = 0;
  const view = { ...req, mode: 'view' };
  const opts = { signal, capture: async () => { count++; return 'synthetic'; },
    ask: async m => { assert.equal(m[1].content[1].image_url.url, 'synthetic'); return 'calendar'; } };
  assert.equal(await runAgent(view, opts), 'calendar');
  assert.equal(count, 1);
  const controller = new AbortController();
  await assert.rejects(runAgent(view, { ...opts, signal: controller.signal, capture: async () => controller.abort() }), /abort/i);
});

test('screen answers reject a parroted request without recapturing', async () => {
  const task = 'Take a look at T3 and summarize the side conversation.';
  let count = 0;
  const result = await runAgent({ ...req, mode: 'view', task }, {
    signal, capture: async () => { count++; return 'fixture'; },
    ask: async () => 'You asked me to take a look at T3 and summarize the side conversation.',
  });
  assert.equal(count, 1);
  assert.equal(result.outcome, 'unverified');
  assert.match(result.reply, /read/i);
});

test('agent uses a live ref with stdin, rejects foreign refs, changed windows and late approvals', async () => {
  for (const scenario of ['ok', 'cancel', 'window', 'instance', 'title', 'foreign', 'refuse']) {
    const ctrl = new AbortController();
    const target = { id: 'w-5', pid: 8, app_name: 'Chat', visible: true, accessible: true, title: 'Notes' };
    const writes = [];
    const replies = [{ window: target.id }, { action: 'type', ref: scenario === 'foreign' ? '@other:e2' : '@s4:e1', text: 'hello' }, { reply: 'Drafted.' }];
    const action = runAgent(req, {
      signal: ctrl.signal, ask: async () => JSON.stringify(replies.shift()),
      approve: async () => {
        if (scenario === 'cancel') ctrl.abort();
        if (scenario === 'window') target.pid++;
        if (scenario === 'instance') target.process_instance = 'replacement';
        if (scenario === 'title') target.title = 'Different chat';
        return scenario !== 'refuse';
      },
      command: async (args, input) => {
        if (args[0] === 'list-windows') return [{ ...target }];
        if (args[0] === 'snapshot') return { tree: { ref_id: '@s4:e1', role: 'textfield', name: 'Message', value: writes.length ? 'hello' : '' } };
        writes.push([args, input]);
        target.title = 'Notes *';
      },
    });
    if (scenario === 'ok') assert.equal(await action, 'I verified the text in the field.');
    else if (scenario === 'refuse') await assert.rejects(action, /Cancelled/);
    else await assert.rejects(action);
    assert.deepEqual(writes, scenario === 'ok' ? [[['type', '@s4:e1', '--stdin'], 'hello']] : []);
  }
});

test('a reply before acting or after an ineffective click cannot be counted as completion', async () => {
  for (const early of [true, false]) {
    const events = [];
    const steps = [{ window: 'w-4' }, { action: 'click', ref: '@s1:e1' }, { reply: 'Done.' }];
    const session = deviceSession({
      settings: config, current: () => true, approve: async () => true,
      reports: { record: event => events.push(event) },
      execute: (request, signal) => runAgent(request, {
        signal, approve: async () => true, ask: async () => JSON.stringify(early ? { reply: 'Done.' } : steps.shift()),
        command: async ([cmd]) => cmd === 'list-windows'
          ? [{id:'w-4', visible:true, accessible:true, app_name:'Notes', title:'Notes', pid: 5}]
          : { tree: { name:'Add', role:'button', ref_id:'@s1:e1' } },
      }),
    });
    const answer = await session.request(session.token, {...req, detailed: true});
    assert.equal(answer.outcome, early ? 'no action' : 'unverified');
    assert.ok(!events.includes('task complete'));
    assert.doesNotMatch(answer.reply, /Done/);
  }
});

test('a changed checkbox can be verified independently of the model reply', async () => {
  const replies = [{window:'w-1'},{action:'check',ref:'@s1:e1'},{reply:'Everything is done.'}];
  let checked = false;
  const result = await runAgent(req, {
    signal, approve:async()=>true, ask:async()=>JSON.stringify(replies.shift()),
    command:async ([op]) => {
      if (op === 'list-windows') return [{id:'w-1',visible:true,accessible:true,app_name:'Notes'}];
      if (op === 'check') checked = true;
      return {tree:{role:'checkbox',name:'Show time',ref_id:'@s1:e1',checked}};
    },
  });
  assert.equal(result.outcome,'control verified');
});
