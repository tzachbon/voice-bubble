'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFreefallExecution, launchOnly, validDraft, appMatches, registeredMacApp } = require('../src/freefall-execution');

function fixture({ app = 'T3 Code (Nightly)', task = '', fieldName, fieldValue = '\n', duplicate = false, dirty = false,
  chats = ['Previous', 'Chief-of-Staff Orchestrator'] } = {}) {
  const target = { id: 'w-42', pid: 22, process_instance: 'fixture', app_name: app + '.exe', title: 'Fixture', visible: true, accessible: true };
  const decoy = app === 'Editor' ? 'T3 Code.exe' : 'Editor.exe';
  const windows = [target, { id: 'w-77', pid: 23, process_instance: 'other', app_name: decoy, title: 'Other', visible: true, accessible: true }];
  if (duplicate) windows.push({ ...target, id: 'w-43', title: 'Second window' });
  let activeChat = 'Previous';
  let currentFieldName = fieldName || 'Message Previous';
  let value = fieldValue;
  let focused = false;
  let generation = 0;
  let refs = new Map();
  const native = [];
  let sends = 0;

  const snapshot = () => {
    generation++;
    refs = new Map();
    const add = (descriptor, element) => {
      const ref = '@s' + generation + ':e' + refs.size;
      refs.set(ref, { ...descriptor, element });
      return { ...descriptor, ref_id: ref };
    };
    const navigation = chats.map(chat => {
      const row = app === 'Editor' ? {role:'listitem',name:chat} : {role:'button',name:chat + ', No project'};
      return add({ ...row, available_actions: ['Click'], states: activeChat === chat ? ['selected'] : [] }, { kind: 'chat', chat });
    });
    const children = [
      add({ role: 'group', name: 'Threads', children: navigation }, { kind: 'group' }),
      add({ role: 'textbox', name: currentFieldName, value, available_actions: ['SetValue', 'TypeText', 'SetFocus'], states: focused ? ['focused'] : [] }, { kind: 'field' }),
      add({ role: 'textbox', name: 'Private notes', value: 'synthetic unrelated content', available_actions: ['SetValue', 'TypeText', 'SetFocus'], states: [] }, { kind: 'other field' }),
      add({ role: 'button', name: 'Send', available_actions: ['Click'] }, { kind: 'send' }),
    ];
    return { complete: true, tree: { role: 'window', name: 'Fixture', children } };
  };

  const command = async (args, input) => {
    native.push({ args: [...args], input });
    if (args[0] === 'list-windows') return windows.map(window => ({ ...window }));
    if (args[0] === 'snapshot') {
      assert.equal(args[args.indexOf('--window-id') + 1], target.id);
      return snapshot();
    }
    const item = refs.get(args[1]);
    assert.ok(item, 'native action must use a ref from the fresh snapshot');
    if (args[0] === 'click' && item.element.kind === 'chat') {
      activeChat = item.element.chat;
      target.title = activeChat;
      currentFieldName = 'Message ' + activeChat;
      value = '\n';
    } else if (args[0] === 'click' && item.element.kind === 'send') {
      sends++;
    } else if (args[0] === 'set-value' && item.element.kind === 'field') {
      value = input + '\n';
      if (dirty) target.title = '*' + target.title;
    } else if (args[0] === 'focus' && item.element.kind === 'field') {
      focused = true;
    } else {
      assert.fail('unexpected native action: ' + args[0]);
    }
    return { done: true };
  };

  return { target, windows, native, command, get sends() { return sends; }, get value() { return value; }, get currentFieldName() { return currentFieldName; }, task };
}

const signal = () => new AbortController().signal;

test('Freefall chat navigation uses the requested app and verifies the named chat', async () => {
  const task = 'Switch to the Chief-of-Staff Orchestrator chat in T3 Code (Nightly)';
  const f = fixture({ task });
  const executor = createFreefallExecution({ app: 'T3 Code (Nightly)', task, signal: signal(), command: f.command,
    checkAccess: async () => {}, current: () => true });

  const observation = await executor.observe();
  const chat = observation.controls.find(control => control.name.startsWith('Chief-of-Staff'));
  assert.ok(chat);
  assert.equal(observation.controls.some(control => control.name === 'Send' || control.name === 'Private notes'), false);
  assert.deepEqual(await executor.execute({ action: 'click', id: chat.id }), { done: true });
  assert.equal(executor.result.outcome, 'control verified');
  assert.equal(f.currentFieldName, 'Message Chief-of-Staff Orchestrator');
  assert.equal(f.sends, 0);
  assert.ok(f.native.some(call => call.args[0] === 'click'));
  const snapshots = f.native.filter(call => call.args[0] === 'snapshot');
  assert.ok(snapshots.length > 0);
  assert.ok(snapshots.every(call => call.args.includes(f.target.id) && call.args.includes('--force-electron-a11y')));
});

test('Freefall resolves the explicit T3 Code app to one visible nightly process', async () => {
  const task = 'Switch to the Chief-of-Staff Orchestrator chat in T3 Code';
  const f = fixture({ task });
  const executor = createFreefallExecution({ app: 'T3 Code', task, signal: signal(), command: f.command,
    checkAccess: async () => {}, current: () => true });
  const observation = await executor.observe();
  const chat = observation.controls.find(control => control.name.startsWith('Chief-of-Staff'));
  assert.ok(chat);
  assert.deepEqual(await executor.execute({ action: 'click', id: chat.id }), { done: true });
  assert.equal(executor.result.outcome, 'control verified');
  assert.equal(f.sends, 0);
});

test('Freefall types only exact requested text into a named empty field and reads it back', async () => {
  const task = 'Type "open notebook" in the Control computer field in Editor';
  const f = fixture({ app: 'Editor', task, fieldName: 'Control computer' });
  const executor = createFreefallExecution({ app: 'Editor', task, signal: signal(), command: f.command,
    checkAccess: async () => {}, current: () => true });

  const observation = await executor.observe();
  const field = observation.controls.find(control => control.name === 'Control computer');
  assert.ok(field);
  assert.equal(observation.controls.some(control => control.name === 'Private notes'), false);
  assert.equal(field.value, '');
  assert.deepEqual(await executor.execute({ action: 'type', id: field.id, text: 'open notebook' }), { done: true });
  assert.deepEqual(executor.result, { outcome: 'text verified', reply: 'I verified the text in the field. It is unsent.' });
  assert.deepEqual(f.native.filter(call => ['type', 'set-value'].includes(call.args[0])).map(call => [call.args[0], call.input]), [['set-value', 'open notebook']]);
  assert.equal(f.value, 'open notebook\n');
  assert.equal(f.sends, 0);
});

test('Freefall does not expose Send and rejects forged or unsupported commands before native dispatch', async () => {
  const task = 'Switch to the Chief-of-Staff Orchestrator chat in T3 Code (Nightly). Do not click Send.';
  const f = fixture({ task });
  const executor = createFreefallExecution({ app: 'T3 Code (Nightly)', task, signal: signal(), command: f.command,
    checkAccess: async () => {}, current: () => true });
  const observation = await executor.observe();
  const send = observation.controls.find(control => control.name === 'Send');
  assert.equal(send, undefined);
  const before = f.native.length;
  await assert.rejects(executor.execute({ action: 'click', id: 500 }), /Unknown control/);
  await assert.rejects(executor.execute({ action: 'press', id: 500, key: 'Enter' }), /Unknown control/);
  assert.equal(f.native.slice(before).some(call => ['click', 'type', 'set-value', 'press'].includes(call.args[0])), false);
  assert.equal(f.sends, 0);
});

test('Freefall stops on ambiguous or changed targets, non-empty fields, stale IDs and lost readback', async () => {
  for (const scenario of ['ambiguous', 'changed target', 'non-empty', 'stale id', 'lost readback']) {
    const task = 'Type "open notebook" in the Control computer field in Editor';
    const f = fixture({ app: 'Editor', task, fieldName: 'Control computer', fieldValue: scenario === 'non-empty' ? 'existing\n' : '\n', duplicate: scenario === 'ambiguous' });
    let current = true;
    let checks = 0;
    const checkAccess = async () => {
      checks++;
      if (scenario === 'changed target' && checks > 3) f.windows[0] = { ...f.target, id: 'w-99', pid: 99, process_instance: 'replacement' };
    };
    if (scenario === 'lost readback') {
      const original = f.command;
      f.command = async (args, input) => {
        if (args[0] === 'set-value') {
          f.native.push({ args: [...args], input });
          return { done: true };
        }
        return original(args, input);
      };
    }
    const executor = createFreefallExecution({ app: 'Editor', task, signal: signal(), command: f.command,
      checkAccess, current: () => current });
    let observation;
    if (scenario !== 'ambiguous') observation = await executor.observe();
    else await assert.rejects(executor.observe(), /Ambiguous target/);
    if (scenario === 'ambiguous') {
      assert.equal(f.native.filter(call => call.args[0] === 'set-value').length, 0);
      continue;
    }
    if (scenario === 'stale id') {
      const stale = observation.controls.find(control => control.name === 'Control computer');
      observation = await executor.observe();
      await assert.rejects(executor.execute({ action: 'type', id: stale.id, text: 'open notebook' }), /Unknown control/);
    } else {
      const field = observation.controls.find(control => control.name === 'Control computer');
      await assert.rejects(executor.execute({ action: 'type', id: field.id, text: 'open notebook' }));
    }
    assert.equal(f.native.filter(call => call.args[0] === 'set-value').length, scenario === 'lost readback' ? 1 : 0);
    assert.equal(f.sends, 0);
  }
});

test('Freefall rechecks the game and session guard before every native call', async () => {
  const task = 'Switch to the Chief-of-Staff Orchestrator chat in T3 Code (Nightly)';
  const f = fixture({ task });
  let allowed = true;
  let checks = 0;
  const executor = createFreefallExecution({ app: 'T3 Code (Nightly)', task, signal: signal(), command: f.command,
    checkAccess: async () => { checks++; if (!allowed) throw Error('Gaming'); }, current: () => true });
  const observation = await executor.observe();
  allowed = false;
  const chat = observation.controls.find(control => control.name.startsWith('Chief-of-Staff'));
  await assert.rejects(executor.execute({ action: 'click', id: chat.id }), /Gaming/);
  assert.ok(checks >= 2);
  assert.equal(f.native.some(call => call.args[0] === 'click'), false);
});

test('Freefall honors focus-only requests without typing into the field', async () => {
  const task = 'Focus the Control computer field in Editor';
  const f = fixture({ app: 'Editor', task, fieldName: 'Control computer' });
  const executor = createFreefallExecution({ app: 'Editor', task, signal: signal(), command: f.command,
    checkAccess: async () => {}, current: () => true });
  const first = await executor.observe();
  const firstField = first.controls.find(control => control.name === 'Control computer');
  await assert.rejects(executor.execute({ action: 'type', id: firstField.id, text: 'Control computer' }), /Invalid text/);
  assert.equal(f.native.some(call => call.args[0] === 'set-value'), false);
  const next = await executor.observe();
  const field = next.controls.find(control => control.name === 'Control computer');
  assert.deepEqual(await executor.execute({ action: 'focus', id: field.id }), { done: true });
  assert.equal(executor.result.outcome, 'control verified');
  assert.ok(f.native.some(call => call.args[0] === 'focus'));
  assert.equal(f.native.some(call => call.args[0] === 'set-value'), false);
});

test('localAgent preflights the selected provider before starting the Freefall bridge', async t => {
  if (process.platform !== 'win32') return t.skip('Freefall is Windows-only');
  const { localAgent } = require('../src/device');
  const task = 'Type "open notebook" in the Control computer field in Editor';
  const f = fixture({ app: 'Editor', task, fieldName: 'Control computer' });
  let started = 0;
  const settings = { voice: 'codex', computer: true, freefallProvider: 'ollama', handsFree: true, routineActions: true, allowDuringGames: true };
  const electron = { app: { isPackaged: false }, screen: { getDisplayMatching: () => ({}) },
    dialog: { showMessageBox: async () => { throw Error('Unexpected dialog'); } }, safeStorage: {} };
  const session = localAgent(electron, { getBounds: () => ({}) }, settings, () => true, {
    command: f.command,
    freefall: {
      canRunFreefall: async () => true,
      askFreefall: async ({ messages }) => { assert.deepEqual(messages, [{ role: 'user', content: 'synthetic' }]); return 'unused'; },
      runFreefall: async ({ observe, execute, ask, onProgress }) => {
        started++;
        assert.equal(typeof onProgress, 'function');
        const observation = await observe();
        await ask([{ role: 'user', content: 'synthetic' }]);
        const field = observation.controls.find(control => control.name === 'Control computer');
        await execute({ action: 'type', id: field.id, text: 'open notebook' });
        return { done: true };
      },
    },
  });
  const result = await session.request(session.token, { id: 'a'.repeat(32), mode: 'act', task, app: 'Editor', delegated: true, detailed: true });
  assert.equal(started, 1);
  assert.equal(result.outcome, 'text verified');
  assert.equal(f.sends, 0);

  let rejectedStarted = 0;
  const unavailable = localAgent(electron, { getBounds: () => ({}) }, settings, () => true, {
    command: f.command,
    freefall: { canRunFreefall: async () => false, runFreefall: async () => { rejectedStarted++; }, askFreefall: async () => '' },
  });
  const rejected = await unavailable.request(unavailable.token, { id: 'b'.repeat(32), mode: 'act', task, app: 'Editor', delegated: true, detailed: true });
  assert.equal(rejected.outcome, 'provider failed');
  assert.equal(rejectedStarted, 0);
  const before = f.native.length;
  assert.equal(await unavailable.request(unavailable.token, { id: 'c'.repeat(32), mode: 'act', task, delegated: true, detailed: true }), 'Request unavailable.');
  assert.equal(rejectedStarted, 0);
  assert.equal(f.native.length, before);
});

test('Freefall rejects partial quoted text and missing or mismatched apps before dispatch', async () => {
  const task = 'Type "open notebook safely" in the Control computer field in Editor';
  const f = fixture({ app: 'Editor', task, fieldName: 'Control computer' });
  const executor = createFreefallExecution({ app: 'Editor', task, signal: signal(), command: f.command,
    checkAccess: async () => {}, current: () => true });
  const observation = await executor.observe();
  const field = observation.controls.find(control => control.name === 'Control computer');
  await assert.rejects(executor.execute({ action: 'type', id: field.id, text: 'open notebook' }), /Invalid text/);
  assert.equal(f.native.some(call => call.args[0] === 'set-value'), false);
  assert.throws(() => createFreefallExecution({ app: '', task, signal: signal(), command: f.command }), /No such window/);
  const wrongApp = createFreefallExecution({ app: 'Notes', task, signal: signal(), command: f.command,
    resolveApp: async () => null });
  await assert.rejects(wrongApp.observe(), /No such window/);
});

test('Freefall accepts an unquoted trailing draft only from the exact requested text', async () => {
  const task = 'In the Control computer input type open notebook';
  const f = fixture({ app: 'Editor', task, fieldName: 'Control computer' });
  const executor = createFreefallExecution({ app: 'Editor', task, signal: signal(), command: f.command,
    checkAccess: async () => {}, current: () => true });
  const observation = await executor.observe();
  const field = observation.controls.find(control => control.name === 'Control computer');
  assert.ok(field);
  assert.deepEqual(await executor.execute({ action: 'type', id: field.id, text: 'open notebook' }), { done: true });
  assert.equal(executor.result.outcome, 'text verified');
  assert.equal(f.value, 'open notebook\n');
  assert.equal(f.sends, 0);
});

test('once a chat switch is verified, a compound goal offers only its draft field', async () => {
  const task = 'Switch to the Chief-of-Staff Orchestrator chat and type "hello" into Message Chief-of-Staff Orchestrator in T3 Code';
  const f = fixture({task});
  const executor = createFreefallExecution({app:'T3 Code',task,signal:signal(),command:f.command});
  const first = await executor.observe();
  assert.deepEqual(await executor.execute({action:'click',id:first.controls[0].id}),{done:false});
  const reads = f.native.length;
  const next = await executor.observe();
  assert.equal(f.native.length, reads, 'reuse the post-click readback for planning');
  assert.deepEqual(next.controls.map(c=>c.name), ['Message Chief-of-Staff Orchestrator']);
  assert.deepEqual(await executor.execute({action:'type',id:next.controls[0].id,text:'hello'}),{done:true});
  const operations = f.native.slice(reads).map(c=>c.args[0]);
  assert.ok(operations.includes('snapshot') && operations.indexOf('snapshot') < operations.indexOf('set-value'));
  assert.equal(f.value, 'hello\n');
  assert.equal(f.sends, 0);
});


test('dictated content cannot nominate a chat or a different field', async () => {
  for (const task of ['Type "Chief-of-Staff Orchestrator and Private notes" into Control computer',
    'In Control computer type Chief-of-Staff Orchestrator and Private notes']) {
    const f = fixture({task, fieldName:'Control computer'});
    const executor = createFreefallExecution({app:'T3 Code',task,command:f.command});
    const {controls} = await executor.observe();
    assert.deepEqual(controls.map(c=>c.name), ['Control computer']);
  }
});

test('a missing value never counts as proof an editor is empty', async () => {
  const task = 'Type "hello" into Control computer';
  const f = fixture({task,fieldName:'Control computer',fieldValue:null});
  const executor = createFreefallExecution({app:'T3 Code',task,command:f.command});
  const {controls} = await executor.observe();
  await assert.rejects(executor.execute({action:'type',id:controls[0].id,text:'hello'}), /Field unavailable/);
  assert.ok(!f.native.some(call=>call.args[0]==='set-value'));
});

test('a different document in the same window cannot receive a pending draft', async () => {
  const task = 'Type "hello" into Text editor';
  const f = fixture({task,fieldName:'Text editor'});
  f.target.title = 'Alice.txt';
  const executor = createFreefallExecution({app:'T3 Code',task,command:f.command});
  const {controls} = await executor.observe();
  f.target.title = 'Bob.txt';
  await assert.rejects(executor.execute({action:'type',id:controls[0].id,text:'hello'}), /Window changed/);
  assert.ok(!f.native.some(call=>call.args[0]==='set-value'));
});

test('a draft can repeat the destination name without hiding the destination', async () => {
  for (const task of ['Type "Design" into Message Design in Editor', 'Type "Design" into "Message Design" in Editor',
    'In Message Design type Design',
    'Type Design into Message Design']) {
    const f = fixture({app:'Editor',task,fieldName:'Message Design'});
    const executor = createFreefallExecution({app:'Editor',task,command:f.command});
    const {controls} = await executor.observe();
    assert.deepEqual(await executor.execute({action:'type',id:controls[0].id,text:'Design'}),{done:true});
    assert.equal(f.value, 'Design\n');
  }
});

test('unquoted dictation preserves prepositions and dirty markers are verified after writing', async () => {
  const task = 'Type meet in Paris into Composer';
  const f = fixture({task,fieldName:'Composer',dirty:true});
  const executor = createFreefallExecution({app:'T3 Code',task,command:f.command});
  const {controls} = await executor.observe();
  assert.equal(controls[0].literal, 'meet in Paris');
  assert.deepEqual(await executor.execute({action:'type',id:controls[0].id,text:'meet in Paris'}),{done:true});
  assert.equal(f.target.title,'*Fixture');
});

test('cursor placement cannot type, and compound jobs cannot draft before navigation', async () => {
  for (const [task,operation] of [['Put the cursor in Composer','focus'],['Put "the cursor" in Composer','type'],
    ['Switch to Chief-of-Staff Orchestrator and type "hello" into Composer','press']]) {
    const f = fixture({task,fieldName:'Composer'});
    const executor = createFreefallExecution({app:'T3 Code',task,command:f.command});
    const {controls} = await executor.observe();
    assert.deepEqual(controls.map(c=>c.operation),[operation]);
    if (operation==='focus') assert.deepEqual(await executor.execute({action:'focus',id:controls[0].id}),{done:true});
  }
});

test('a draft stops if the user typed during the final window identity check', async () => {
  const task = 'Type "hello" into Composer';
  const f = fixture({task,fieldName:'Composer'});
  let snapshots = 0;
  const executor = createFreefallExecution({app:'T3 Code',task,command:async (...args)=>{
    const data=await f.command(...args);
    if (data?.tree && ++snapshots===3) data.tree.children[1].value='user input';
    return data;
  }});
  const {controls} = await executor.observe();
  await assert.rejects(executor.execute({action:'type',id:controls[0].id,text:'hello'}));
  assert.ok(!f.native.some(call=>call.args[0]==='set-value'));
});

test('Open can be an editor name without being a navigation request', async () => {
  for (const task of ['Type "hello" into Open','In Open type hello']) {
    const f=fixture({task,fieldName:'Open'});
    const executor=createFreefallExecution({app:'T3 Code',task,command:f.command});
    assert.deepEqual((await executor.observe()).controls.map(c=>c.operation),['type']);
  }
});

test('a document change during the last snapshot blocks the write', async () => {
  const task='Type "hello" into Composer';
  const f=fixture({task,fieldName:'Composer'});
  let snapshots=0;
  const executor=createFreefallExecution({app:'T3 Code',task,command:async (...args)=>{
    const data=await f.command(...args);
    if (data?.tree && ++snapshots===3) f.target.title='Different document';
    return data;
  }});
  const {controls}=await executor.observe();
  await assert.rejects(executor.execute({action:'type',id:controls[0].id,text:'hello'}),/Window changed/);
  assert.ok(!f.native.some(c=>c.args[0]==='set-value'));
});

test('only the full destination is available when editor names overlap', async () => {
  const task = 'Type "hello" into Message Design in Editor';
  const f = fixture({app:'Editor',task,fieldName:'Message Design'});
  const executor = createFreefallExecution({app:'Editor',task,command:async (...args)=>{
    const data = await f.command(...args);
    if (data?.tree) Object.assign(data.tree.children[2],{name:'Message',value:''});
    return data;
  }});
  const {controls} = await executor.observe();
  assert.deepEqual(controls.map(c=>c.name),['Message Design']);
  assert.deepEqual(await executor.execute({action:'type',id:controls[0].id,text:'hello'}),{done:true});
  assert.equal(f.value,'hello\n');
  assert.equal(f.sends,0);
});

test('a missing full label cannot fall back to its prefix', async () => {
  const task = 'Type "hello" into Message Design in Editor';
  const f = fixture({app:'Editor',task,fieldName:'Message'});
  const executor = createFreefallExecution({app:'Editor',task,command:f.command});
  await assert.rejects(executor.observe(), /Field unavailable/);
  assert.ok(!f.native.some(call=>call.args[0]==='set-value'));
});

test('a literal field name ending in the app name is not shortened', async () => {
  const f = fixture({app:'Editor',fieldName:'Message in Editor'});
  const command = async (...args)=>{
    const data = await f.command(...args);
    if (data?.tree) Object.assign(data.tree.children[2],{name:'Message',value:''});
    return data;
  };
  const executor = createFreefallExecution({app:'Editor',task:'Type "hello" into "Message in Editor"',command});
  const {controls} = await executor.observe();
  assert.deepEqual(controls.map(c=>c.name),['Message in Editor']);
  const ambiguous = createFreefallExecution({app:'Editor',task:'Type "hello" into Message in Editor',command});
  await assert.rejects(ambiguous.observe(), /Destination unclear/);
});

test('a compound draft can navigate only to the full conversation name', async () => {
  const task = 'Switch to Design Review and type "hello" into Message Design Review in Editor';
  const f = fixture({app:'Editor',task,chats:['Design','Design Review']});
  const executor = createFreefallExecution({app:'Editor',task,command:f.command});
  const first = await executor.observe();
  assert.deepEqual(first.controls.map(c=>c.name),['Design Review']);
  await executor.execute({action:'click',id:first.controls[0].id});
  assert.equal(f.currentFieldName,'Message Design Review');
  const next = await executor.observe();
  assert.deepEqual(next.controls.map(c=>c.name),['Message Design Review']);
  await executor.execute({action:'type',id:next.controls[0].id,text:'hello'});
  assert.equal(f.value,'hello\n');
  assert.equal(f.sends,0);
});

test('navigation stops when only a shorter conversation exists', async () => {
  const task = 'Switch to Design Review and type "hello" into Message Design Review in Editor';
  const f = fixture({app:'Editor',task,chats:['Design']});
  const executor = createFreefallExecution({app:'Editor',task,command:f.command});
  await assert.rejects(executor.observe(), /No controls/);
  assert.ok(!f.native.some(c=>['click','set-value'].includes(c.args[0])));
});

test('a chat switch cannot override an explicitly different draft destination', async () => {
  const task = 'Switch to Design and type "hello" into Message Design Review in Editor';
  const f = fixture({app:'Editor',task,chats:['Design']});
  const executor = createFreefallExecution({app:'Editor',task,command:f.command});
  const {controls} = await executor.observe();
  await executor.execute({action:'click',id:controls[0].id});
  await assert.rejects(executor.observe(), /Field unavailable|Destination unclear/);
  assert.ok(!f.native.some(c=>c.args[0]==='set-value'));
});

test('a newly appearing exact editor cannot redirect a draft planned for a chat alias', async () => {
  const task = 'Type "hello" into Design in Editor';
  for (const appearance of [2,3]) {
    const f = fixture({app:'Editor',task,fieldName:'Message Design'});
    let reads = 0;
    const executor = createFreefallExecution({app:'Editor',task,command:async (...args)=>{
      const data = await f.command(...args);
      if (data?.tree && ++reads >= appearance) Object.assign(data.tree.children[2],{name:'Design',value:''});
      return data;
    }});
    const {controls} = await executor.observe();
    await assert.rejects(executor.execute({action:'type',id:controls[0].id,text:'hello'}), /Field unavailable|Window changed/);
    assert.ok(!f.native.some(call=>call.args[0]==='set-value'));
  }
});

test('Edge aliases match the registered Microsoft Edge product and executable', () => {
  assert.equal(appMatches('Microsoft Edge', 'Edge'), true);
  assert.equal(appMatches('msedge.exe', 'Edge'), true);
  assert.equal(appMatches('Edge', 'msedge'), true);
});

test('launchOnly launches and presents only the explicit verified app', async () => {
  const entry = { name: 'msedge.exe', product: 'Microsoft Edge', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' };
  const windows = [];
  const operations = [];
  const command = async args => {
    operations.push(args[0]);
    if (args[0] === 'list-windows') return windows.map(window => ({ ...window }));
    if (args[0] === 'launch') {
      assert.equal(args[1], entry.path);
      const window = { id: 'w-edge', pid: 18, process_instance: 'edge', app_name: 'Microsoft Edge', title: '', visible: true, accessible: true, is_focused: false };
      windows.push(window);
      return { window: { ...window } };
    }
    if (args[0] === 'focus-window') {
      const window = windows.find(item => item.id === args[args.indexOf('--window-id') + 1]);
      window.is_focused = true;
      return { done: true };
    }
    assert.fail('unexpected native action: ' + args[0]);
  };
  const result = await launchOnly({ app: 'Edge', command, resolveApp: async () => entry, checkAccess: async () => {} });
  assert.deepEqual(result, { outcome: 'control verified', evidence: 'app', reply: 'The requested app is open.' });
  assert.equal(operations.filter(operation => operation === 'launch').length, 1);
  assert.deepEqual(operations.filter(operation => !['list-windows', 'launch', 'focus-window'].includes(operation)), []);
});

test('launchOnly verifies an already focused app and refuses duplicate windows', async () => {
  const appWindow = { id: 'w-edge', pid: 18, process_instance: 'edge', app_name: 'Microsoft Edge', title: '', visible: true, accessible: true, is_focused: true };
  const existingOps = [];
  const existing = await launchOnly({ app: 'Edge', command: async args => {
    existingOps.push(args[0]);
    if (args[0] === 'list-windows') return [{ ...appWindow }];
    assert.fail('unexpected action for the focused app: ' + args[0]);
  }, resolveApp: async () => assert.fail('installed-app lookup is unnecessary'), checkAccess: async () => {} });
  assert.equal(existing.reply, 'The requested app is already open.');
  assert.deepEqual(existingOps, ['list-windows', 'list-windows']);

  let launches = 0;
  const duplicate = { ...appWindow, id: 'w-edge-2', title: 'Second window' };
  await assert.rejects(launchOnly({ app: 'Edge', command: async args => {
    if (args[0] === 'list-windows') return [{ ...appWindow }, { ...duplicate }];
    if (args[0] === 'launch') launches++;
    assert.fail('unexpected action for duplicate windows: ' + args[0]);
  }, resolveApp: async () => assert.fail('installed-app lookup is unnecessary'), checkAccess: async () => {} }), /Ambiguous/);
  assert.equal(launches, 0);
});

test('Mac app lookup verifies metadata, trusted bundle root and Gatekeeper with mocked commands', async () => {
  const path = '/Applications/Microsoft Edge.app';
  const calls = [];
  const execute = async (exe, args) => {
    calls.push([exe, args]);
    if (exe === '/usr/bin/mdfind') return { stdout: args[args.indexOf('-onlyin') + 1] === '/Applications' ? path + '\0' : '' };
    if (exe === '/usr/bin/mdls' && args.includes('kMDItemDisplayName')) return { stdout: 'Microsoft Edge\n' };
    if (exe === '/usr/bin/mdls' && args.includes('kMDItemCFBundleIdentifier')) return { stdout: 'com.microsoft.edgemac\n' };
    if (exe === '/usr/bin/osascript') { assert.ok(args.at(-1).includes('URLForApplicationWithBundleIdentifier')); return { stdout: path + '\n' }; }
    if (exe === '/usr/sbin/spctl') return { stdout: 'accepted\n' };
    assert.fail('unexpected lookup command: ' + exe);
  };
  const app = await registeredMacApp('Edge', undefined, { execute, realpath: async value => value });
  assert.deepEqual(app, { name: 'Microsoft Edge', product: 'Microsoft Edge', bundleId: 'com.microsoft.edgemac', path });
  assert.ok(calls.some(([exe]) => exe === '/usr/sbin/spctl'));
  assert.ok(calls.filter(([exe]) => exe === '/usr/bin/mdfind').every(([, args]) => args.some(value => String(value).includes('kMDItemContentType'))));
});

test('Mac app lookup rejects untrusted and out-of-root bundles', async () => {
  const path = '/Applications/Microsoft Edge.app';
  const makeExecute = appPath => async (exe, args) => {
    if (exe === '/usr/bin/mdfind') return { stdout: args[args.indexOf('-onlyin') + 1] === '/Applications' ? appPath + '\0' : '' };
    if (exe === '/usr/bin/mdls' && args.includes('kMDItemDisplayName')) return { stdout: 'Microsoft Edge\n' };
    if (exe === '/usr/bin/mdls' && args.includes('kMDItemCFBundleIdentifier')) return { stdout: 'com.microsoft.edgemac\n' };
    if (exe === '/usr/bin/osascript') return { stdout: path + '\n' };
    if (exe === '/usr/sbin/spctl') throw Object.assign(Error('rejected'), { code: 3 });
    assert.fail('unexpected lookup command: ' + exe);
  };
  const untrusted = await registeredMacApp('Edge', undefined, { execute: makeExecute(path), realpath: async value => value });
  assert.equal(untrusted, null);
  const escaped = await registeredMacApp('Edge', undefined, { execute: makeExecute(path), realpath: async () => '/Users/test/Downloads/Microsoft Edge.app' });
  assert.equal(escaped, null);
});

test('validDraft accepts normalized text through 12,000 UTF-16 units and rejects malformed or unsafe text', () => {
  assert.equal(validDraft('שלום\r\nline\t  '), true);
  assert.equal(validDraft('a'.repeat(12000)), true);
  assert.equal(validDraft(('a\r\n').repeat(4000)), true);
  assert.equal(validDraft(('a\r\n').repeat(4001)), false);
  assert.equal(validDraft('a'.repeat(12001)), false);
  assert.equal(validDraft(''), false);
  assert.equal(validDraft('left\u202eright'), false);
  assert.equal(validDraft('bad\u0001text'), false);
  assert.equal(validDraft('\ud800'), false);
});

test('structured drafts keep the body out of observations and verify exact insertion', async () => {
  const body = 'שלום, עולם\nsecond line\t  \n';
  const task = 'Draft in the empty editor';
  const f = fixture({ app: 'Editor', task, fieldName: 'Composer' });
  const executor = createFreefallExecution({ app: 'Editor', task, draftBody: body, command: f.command });
  const { controls } = await executor.observe();
  assert.equal(controls[0].literal, 'draft');
  assert.ok(!JSON.stringify(controls).includes(body));
  await executor.execute({ action: 'type', id: controls[0].id, text: 'draft' });
  assert.equal(f.value, body + '\n');
  assert.deepEqual(f.native.filter(call => call.args[0] === 'set-value').map(call => call.input), [body]);
  assert.equal(executor.result.outcome, 'text verified');
  assert.equal(f.sends, 0);
});

test('structured 12,000-unit drafts verify through the bounded native readback', async () => {
  const body = 'x'.repeat(12000);
  const task = 'Draft in the empty editor';
  const f = fixture({ app: 'Editor', task, fieldName: 'Composer' });
  const executor = createFreefallExecution({ app: 'Editor', task, draftBody: body, command: f.command });
  const { controls } = await executor.observe();
  assert.ok(!JSON.stringify(controls).includes(body));
  await executor.execute({ action: 'type', id: controls[0].id, text: 'draft' });
  assert.equal(f.value, body + '\n');
  assert.equal(executor.result.outcome, 'text verified');
});

test('structured drafts use existing exact chat navigation and never substitute body text', async () => {
  const body = 'The literal body is private to the host.';
  const task = 'Draft in Message in Design';
  const f = fixture({ app: 'T3 Code', task, chats: ['Previous', 'Design'] });
  const executor = createFreefallExecution({ app: 'T3 Code', task, draftBody: body, command: f.command });
  const first = await executor.observe();
  assert.deepEqual(first.controls.map(control => control.name), ['Design, No project']);
  assert.ok(!JSON.stringify(first).includes(body));
  await executor.execute({ action: 'click', id: first.controls[0].id });
  const next = await executor.observe();
  assert.deepEqual(next.controls.map(control => control.name), ['Message Design']);
  assert.ok(!JSON.stringify(next).includes(body));
  await executor.execute({ action: 'type', id: next.controls[0].id, text: 'draft' });
  assert.equal(f.value, body + '\n');
  assert.equal(f.sends, 0);
});

test('structured draft rejects invalid body before native access and keeps legacy limits', async () => {
  const f = fixture({ app: 'Editor', task: 'Draft in the empty editor', fieldName: 'Composer' });
  assert.throws(() => createFreefallExecution({ app: 'Editor', task: 'Draft in the empty editor', draftBody: 'x'.repeat(12001), command: f.command }), /Invalid text/);
  const executor = createFreefallExecution({ app: 'Editor', task: 'Type "hello" into Composer', command: f.command });
  const { controls } = await executor.observe();
  await assert.rejects(executor.execute({ action: 'type', id: controls[0].id, text: 'line one\nline two' }), /Invalid text/);
  assert.ok(!f.native.some(call => call.args[0] === 'set-value'));
});

test('a Start menu launcher can hand off to a verified client window without repeating the launch',async()=>{
  const client={id:'w-123',pid:12,process_instance:'same',app_name:'StudioGGClient.exe',title:'Studio GG',visible:true,accessible:true,is_focused:true};
  let launches=0,reads=0;
  const entry={path:'C:/Program Files/Studio/StudioGG.exe',name:'StudioGG.exe',product:'Studio GG',
    matchWindows:async windows=>windows.filter(w=>w.pid===12)};
  const result=await launchOnly({app:'Studio',resolveApp:async()=>entry,signal:new AbortController().signal,
    command:async args=>{
      if(args[0]==='list-windows')return launches && ++reads>=2?[client]:[];
      assert.equal(args[0],'launch');launches++;throw Error('Unverified');
    }});
  assert.equal(launches,1);
  assert.equal(result.evidence,'app');
});

test('opening an application restores one minimized window from a single process without editing it',async()=>{
  const rows=['w-a','w-b'].map(id=>({id,pid:123,process_instance:'one',app_name:'Writer.exe',visible:true,accessible:true,minimized:true}));
  const result=await launchOnly({app:'Writer',command:async args=>{
    if(args[0]==='list-windows')return structuredClone(rows);
    assert.equal(args.at(-1),'w-a');
    if(args[0]==='restore')rows[0].minimized=false;
    else if(args[0]==='focus-window')rows[0].is_focused=true;
    else assert.fail(args[0]);
  }});
  assert.equal(result.evidence,'app');
  assert.equal(rows[0].minimized,false);
  assert.ok(rows[0].is_focused && rows[1].minimized);
});

test('opening waits for focus after a wrong foreground result, with no second launch',async()=>{
  let reads=0,focus=0;
  const row={id:'w-11',pid:123,process_instance:'p',app_name:'Studio.exe',visible:true,accessible:true};
  const result=await launchOnly({app:'Studio',command:async args=>{
    if(args[0]==='list-windows')return [{...row,is_focused:++reads===4}];
    assert.equal(args[0],'focus-window');
    focus++;
  }});
  assert.equal(focus,1);assert.equal(reads,4);assert.equal(result.evidence,'app');
});

test('an interrupted launch cannot dispatch while looking for the target',async()=>{
  const stop=new AbortController();
  let attempts=0;
  await assert.rejects(launchOnly({app:'Studio',signal:stop.signal,command:async args=>{
    assert.equal(args[0],'list-windows');return [];
  },resolveApp:async()=>{
    stop.abort();
    return {name:'Studio.exe',path:'C:/Studio.exe',open:async()=>attempts++};
  }}),/abort/i);
  assert.equal(attempts,0);
});

test('Windows Start catalog parses in the bundled Windows PowerShell', {skip:process.platform!=='win32'},async()=>{
  assert.equal(await require('../src/windows-start').startApp('VoiceBubbleNonexistentTestFixture9'),null);
});

test('a missing draft destination launches once and still requires exact text readback',async()=>{
  const f=fixture({app:'Editor',fieldName:'Body'});
  f.windows.shift();
  let opens=0;
  const execution=createFreefallExecution({app:'Editor',task:'Draft in empty editor',draftBody:'Only the English prompt',
    command:f.command,resolveApp:async()=>({path:'Editor.exe',name:'Editor.exe',
      open:async()=>{opens++;f.windows.unshift(f.target);return {window:f.target};}})});
  const launch=await execution.observe();
  assert.ok(launch.press);
  assert.deepEqual(await execution.execute({action:'click',id:launch.press}),{done:false});
  assert.equal(execution.result,undefined);
  const form=await execution.observe();
  await execution.execute({action:'type',id:form.controls[0].id,text:'draft'});
  assert.equal(execution.result.outcome,'text verified');
  assert.equal(f.value,'Only the English prompt\n');
  assert.equal(opens,1);
  assert.equal(f.sends,0);
});

test('a preceding launch cannot be replayed just because the editor is missing',async()=>{
  const execution=createFreefallExecution({app:'Editor',task:'Draft in empty editor',draftBody:'English',launchAttempted:true,
    command:async()=>[],resolveApp:async()=>({path:'Editor.exe',name:'Editor.exe'})});
  await assert.rejects(execution.observe(),/No such window/);
});
