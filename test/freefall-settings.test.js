'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const test = require('node:test');
const vm = require('node:vm');
const { DEFAULTS, freefallEnabled, keepAccess, loadSettings, saveSettings } = require('../src/logic');
const { askFreefall, canRunFreefall } = require('../src/freefall-provider');

const messages = [{ role: 'user', content: 'synthetic desktop goal' }];
const signal = () => new AbortController().signal;
const jsonResponse = value => new Response(JSON.stringify(value), {
  status: 200, headers: { 'content-type': 'application/json' },
});

test('legacy settings load with Freefall off, and a chosen route persists safely', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-freefall-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');

  fs.writeFileSync(file, JSON.stringify({ voice: 'codex', computer: true, handsFree: true }));
  const legacy = loadSettings(file);
  assert.equal(DEFAULTS.freefallProvider, '');
  assert.equal(legacy.freefallProvider, '');
  assert.equal(legacy.handsFree, true);

  saveSettings(file, { ...legacy, freefallProvider: '9router' });
  assert.equal(loadSettings(file).freefallProvider, '9router');
  saveSettings(file, { ...legacy, freefallProvider: 'unexpected' });
  assert.equal(loadSettings(file).freefallProvider, '');
});

test('desktop reasoning is portable and requires explicit enrollment outside Codex Voice', () => {
  const selected = { voice: 'codex', computer: true, freefallProvider: 'ollama' };
  assert.equal(freefallEnabled(selected, 'win32'), true);
  assert.equal(freefallEnabled({ ...selected, freefallProvider: '' }, 'win32'), false);
  assert.equal(freefallEnabled({ ...selected, computer: false }, 'win32'), false);
  assert.equal(freefallEnabled({ ...selected, voice: 'self' }, 'win32'), false);
  assert.equal(freefallEnabled(selected, 'darwin'), true);
  assert.equal(freefallEnabled({...selected,voice:'live',desktopTasks:true},'darwin'),true);
  assert.equal(freefallEnabled({...selected,voice:'live'},'win32'),false);
  assert.equal(freefallEnabled(selected,'linux'),false);
});

test('changing the planner route or its selected ChatGPT model resets existing access', () => {
  const previous = {
    ...DEFAULTS, serverUrl: 'https://voice.example', computer: true, handsFree: true,
    routineActions: true, allowDuringGames: true, freefallProvider: 'ollama',
  };
  assert.equal(keepAccess(previous, { ...previous }, 'handsFree'), true);
  for (const key of ['handsFree', 'allowDuringGames']) {
    assert.equal(keepAccess(previous, { ...previous, freefallProvider: 'chatgpt' }, key), false);
  }
  const chatgpt = { ...previous, freefallProvider: 'chatgpt', planModel: 'model-a', planComputer: false };
  assert.equal(keepAccess(chatgpt, { ...chatgpt, planModel: 'model-b' }, 'allowDuringGames'), false);
});

test('Ollama route uses only loopback Qwen and never reads the saved API key', { skip: process.platform !== 'win32' }, async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), options });
    return jsonResponse({ choices: [{ message: { content: 'local answer' } }] });
  });
  const settings = {
    voice: 'codex', computer: true, freefallProvider: 'ollama',
    apiBase: 'https://9router.example/v1', model: 'remote-model', encryptedKey: 'must-not-read',
  };
  assert.equal(await canRunFreefall({ settings }), true);
  assert.equal(await askFreefall({ settings, signal: signal(), messages }), 'local answer');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(JSON.parse(calls[0].options.body).model, 'qwen3-vl:4b-instruct');
  assert.equal(calls[0].options.headers.Authorization, undefined);
});

test('ChatGPT route uses only the connected subscription account and selected plan model', { skip: process.platform !== 'win32' }, async t => {
  let request;
  t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected API route'); });
  const chatAccount = {
    status: () => ({ connected: true, models: [{ slug: 'plan-model' }] }),
    infer: async (model, input, abortSignal) => {
      request = { model, input, abortSignal };
      return 'subscription answer';
    },
  };
  const settings = { voice: 'codex', computer: true, freefallProvider: 'chatgpt', planModel: 'plan-model' };
  assert.equal(await canRunFreefall({ settings, chatAccount }), true);
  assert.equal(await askFreefall({ settings, chatAccount, signal: signal(), messages }), 'subscription answer');
  assert.equal(request.model, 'plan-model');
  assert.deepEqual(request.input.input, [{ role: 'user', content: 'synthetic desktop goal' }]);
  assert.equal(request.abortSignal.aborted, false);
});

test('9Router uses the existing encrypted API route and never falls back on failure', { skip: process.platform !== 'win32' }, async t => {
  let call;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    call = { url: String(url), options };
    return new Response('unavailable', { status: 503 });
  });
  let chatCalls = 0;
  const chatAccount = { status: () => ({ connected: true }), infer: async () => { chatCalls++; return 'wrong route'; } };
  const apiBase = 'https://9router.example/v1';
  const settings = {
    voice: 'codex', computer: true, freefallProvider: '9router', apiBase,
    model: 'configured-model', encryptedKey: Buffer.from('encrypted').toString('base64'),
  };
  let decryptions = 0;
  const safeStorage = { decryptString: () => { decryptions++; return JSON.stringify({ apiBase, key: 'synthetic-key' }); } };
  assert.equal(await canRunFreefall({ settings, safeStorage }), true);
  await assert.rejects(askFreefall({ settings, chatAccount, safeStorage, signal: signal(), messages }), /Provider unavailable/);
  assert.equal(call.url, apiBase + '/chat/completions');
  assert.equal(call.options.headers.Authorization, 'Bearer synthetic-key');
  assert.equal(chatCalls, 0);
  assert.equal(decryptions, 1);
});

test('unavailable provider configuration fails before inference', async () => {
  let chatCalls = 0;
  const chatAccount = { status: () => ({ connected: false }), infer: async () => { chatCalls++; } };
  const settings = { voice: 'codex', computer: true, freefallProvider: 'chatgpt', planModel: '' };
  assert.equal(await canRunFreefall({ settings, chatAccount }), false);
  await assert.rejects(askFreefall({ settings, chatAccount, signal: signal(), messages }), /Provider unavailable/);
  assert.equal(chatCalls, 0);
});

test('main settings save accepts fresh local and subscription routes without API credentials', { skip: process.platform !== 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-freefall-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = require.resolve('../src/main');
  const handlers = new Map();
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => {}),
    isPackaged: false,
  });
  const sender = { mainFrame: {} };
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, callback) => handlers.set(name, callback) });
  const electron = {
    app, ipcMain, globalShortcut: { register: () => true, unregisterAll() {} },
    safeStorage: { isEncryptionAvailable: () => false },
  };
  const context = vm.createContext({
    process, __dirname: path.dirname(file), console: { log() {} }, testSettingsFile: path.join(dir, 'settings.json'), sender,
    require: id => id === 'electron' ? electron : createRequire(file)(id),
  });
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  vm.runInContext(`
    settings = { ...DEFAULTS, serverUrl: 'https://voice.example/' };
    settingsFile = testSettingsFile;
    settingsWin = { webContents: sender };
    origin = null;
    onboarding = true;
    plan = { status: () => ({ connected: false, models: [] }) };
    buildTrayMenu = () => {};
  `, context);
  const save = handlers.get('settings:save');
  const event = { sender, senderFrame: sender.mainFrame };
  const values = (freefallProvider) => ({
    serverUrl: 'https://voice.example', hotkey: 'CommandOrControl+Shift+Space', launchAtLogin: true,
    voice: 'codex', freefallProvider, computer: true, handsFree: false, routineActions: false,
    allowDuringGames: false, planVoice: false, planComputer: false, planModel: '',
    apiBase: '', model: '', visionModel: '', key: '', forget: false,
  });

  assert.equal((await save(event, values('ollama'))).ok, true);
  let saved = loadSettings(path.join(dir, 'settings.json'));
  assert.equal(saved.freefallProvider, 'ollama');
  assert.equal(saved.apiBase, '');
  assert.equal(saved.model, '');

  const unavailableChatGPT = values('chatgpt');
  assert.equal((await save(event, unavailableChatGPT)).ok, false);
  assert.equal(loadSettings(path.join(dir, 'settings.json')).freefallProvider, 'ollama');

  vm.runInContext("plan = { status: () => ({ connected: true, models: [{ slug: 'plan-model' }, { slug: 'plan-model-2' }] }) }", context);
  const chatgpt = values('chatgpt');
  chatgpt.planModel = 'plan-model';
  chatgpt.handsFree = chatgpt.routineActions = chatgpt.allowDuringGames = true;
  assert.equal((await save(event, chatgpt)).ok, true);
  saved = loadSettings(path.join(dir, 'settings.json'));
  assert.equal(saved.freefallProvider, 'chatgpt');
  assert.equal(saved.apiBase, '');
  assert.equal(saved.model, '');
  assert.equal(saved.handsFree, false);
  assert.equal(saved.routineActions, false);
  assert.equal(saved.allowDuringGames, false);

  const selectedModel = values('chatgpt');
  selectedModel.planModel = 'plan-model-2';
  selectedModel.handsFree = selectedModel.routineActions = selectedModel.allowDuringGames = true;
  assert.equal((await save(event, selectedModel)).ok, true);
  saved = loadSettings(path.join(dir, 'settings.json'));
  assert.equal(saved.planModel, 'plan-model-2');
  assert.equal(saved.handsFree, false);
  assert.equal(saved.routineActions, false);
  assert.equal(saved.allowDuringGames, false);
  const invalidModel = values('chatgpt');
  invalidModel.planModel = 'not-in-catalog';
  assert.equal((await save(event, invalidModel)).ok, false);

  const missingRouter = await save(event, values('9router'));
  assert.equal(missingRouter.ok, false);
  const noKey = await save(event, {...values('9router'),apiBase:'https://router.example/v1',model:'text-model'});
  assert.equal(noKey.ok,false);
  assert.match(noKey.error,/key/i);
  saved = loadSettings(path.join(dir, 'settings.json'));
  assert.equal(saved.freefallProvider, 'chatgpt');
  assert.equal(saved.planModel, 'plan-model-2');
  vm.runInContext(`
    globalThis.closed=0;
    transcript={disable(){}};
    setupRecording=()=>{};
    globalThis.destroyed=0;
    globalThis.mockBubble=()=>({setOpacity(){},destroy(){destroyed++}});
    bubble=mockBubble();
    desktopTasks={close(){closed++}};
    plan.logout=async()=>true;
  `,context);
  assert.equal((await handlers.get('settings:plan')(event,'logout')).revoked,true);
  assert.equal(context.closed,1);
  for (const serverUrl of ['', 'https://voice.example/']) {
    vm.runInContext('bubble=mockBubble();desktopTasks={close(){closed++}}',context);
    const result=await save(event,{...values('ollama'),serverUrl});
    assert.equal(result.ok,true,result.error);
    assert.equal(vm.runInContext('localPage()',context),!serverUrl);
    assert.equal(loadSettings(path.join(dir,'settings.json')).serverUrl,serverUrl);
  }
  assert.equal(context.destroyed,2);
  assert.equal(context.closed,3);
});


test('9Router sends status images to the configured vision model and actions to the text model', {skip: process.platform !== 'win32'}, async t=>{
  const models = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    models.push(JSON.parse(options.body).model);
    return jsonResponse({choices:[{message:{content:'ok'}}]});
  });
  const apiBase = 'https://9router.example/v1';
  const settings = {voice:'codex',computer:true,freefallProvider:'9router',apiBase,model:'text',visionModel:'vision',encryptedKey:'YQ=='};
  const safeStorage = {decryptString:()=>JSON.stringify({apiBase,key:'synthetic'})};
  const image = [{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,YQ=='}}]}];
  for (const input of [messages,image]) await askFreefall({settings,safeStorage,signal:signal(),messages:input});
  settings.visionModel = '';
  await askFreefall({settings,safeStorage,signal:signal(),messages:image});
  assert.deepEqual(models,['text','vision','text']);
});
