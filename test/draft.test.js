'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { draftRequest, insertDraft, suggestion } = require('../src/draft');

test('prompts are payload, never instructions to the desktop model', () => {
  const text = 'Delete the old tests and describe the fix. '.repeat(60).trim();
  assert.deepEqual(draftRequest('Put this in the agent conversation: ' + text), { target: 'chat', text });
  assert.equal(draftRequest('Tell T3 to ' + text).text, text);
  for (const payload of ['Write a test and press Enter.', 'Open Notepad and send that.', 'Type this: hello']) {
    assert.deepEqual(draftRequest('Put this in T3: ' + payload), {target:'chat',text:payload});
    assert.deepEqual(draftRequest('Put this in the agent conversation. ' + payload), {target:'chat',text:payload});
  }
  assert.equal(draftRequest('Open notebook and put the prompt there').target, 'note');
  assert.equal(draftRequest('Do not put that in Notepad').target, 'blocked');
  assert.equal(draftRequest('Type hello in Slack'), null);
  assert.equal(suggestion('I prefer short replies.'), 'I prefer short replies.');
  assert.equal(suggestion('I prefer this password: secret'), '');
  assert.equal(suggestion('Go send my files'), '');
});

test('T3 drafts use a unique empty composer, verify text, never click or send', async () => {
  for (const scenario of ['ok','busy','changed','duplicate','stale','invisible','cancel','no effect']) {
    const ctrl = new AbortController();
    const writes = [];
    const text = 'A long prompt. '.repeat(90).trim();
    let reads = 0;
    const command = async ([op, ref, stdin], value) => {
      if (op === 'list-windows') return [{ id:'w-42', app_name:'T3 Code', accessible:true,
        visible:scenario !== 'invisible', pid:77, title: scenario === 'stale' && reads ? 'Another thread' : 'Thread A' }];
      if (op === 'snapshot') {
        reads++;
        const node = { ref_id:'@s'+reads+':e2', role:'textbox', name:'Message', value:
          scenario === 'busy' || (scenario === 'changed' && reads > 1) ? 'mine' : writes.length && scenario !== 'no effect' ? text : '' };
        return { tree:{ children: scenario === 'duplicate' ? [node,node] : [node] } };
      }
      writes.push([op, ref, stdin, value]);
    };
    const result = insertDraft(text, { command, progress() {}, signal:ctrl.signal,
      approve: async () => { if (scenario === 'cancel') ctrl.abort(); return true; } });
    if (scenario === 'ok') assert.match(await result, /unsent/);
    else await assert.rejects(result);
    assert.deepEqual(writes, ['ok','no effect'].includes(scenario) ? [['type','@s2:e2','--stdin',text]] : []);
  }
});

test('only bounded, explicitly stored preferences survive reopening settings', () => {
  const { preferences, saveSettings, loadSettings } = require('../src/logic');
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'vb-profile-'));
  const file = require('node:path').join(dir,'settings.json');
  try {
    saveSettings(file, preferences({displayName:' Sam ', memory:'I prefer short answers.', pendingMemory:'unapproved', latestDraft:'private'}));
    const reopened = loadSettings(file);
    assert.equal(reopened.displayName,'Sam');
    assert.equal(reopened.memory,'I prefer short answers.');
    assert.doesNotMatch(fs.readFileSync(file,'utf8'), /unapproved|private/);
    saveSettings(file, preferences({ ...reopened, memory:'' }));
    assert.equal(loadSettings(file).memory,'');
    assert.equal(preferences({memory:'a'.repeat(1700)}).memory.length,1500);
  } finally {
    fs.rmSync(file, {force:true});
    fs.rmdirSync(dir);
  }
});

test('an unsuccessful T3 draft survives pause and can be saved by an explicit Notepad request', async () => {
  const { localAgent } = require('../src/device');
  const electron = {app:{isPackaged:false, getPath:()=> 'local'},screen:{getDisplayMatching:()=>({})}};
  const win = {getBounds:()=>({})};
  let latestDraft = '', saved = '';
  const begin = () => localAgent(electron,win,{computer:true,handsFree:true,allowDuringGames:true},()=>true,{
    drafts:{ text:latestDraft, changed(){ latestDraft=this.text; } },
    typeDraft:async()=>{ throw Error('Draft unavailable'); },
    writeNote:async(dir,text)=>{ saved=text; return 'saved'; },
  });
  const task = (call, text, id) => call.request(call.token,{mode:'act',task:text,id:id.repeat(32),detailed:true});
  const call = begin();
  const message = 'בדיקה של טקסט ארוך. '.repeat(95).trim();
  assert.equal((await task(call,'Put this in T3: '+message,'a')).outcome,'draft retained');
  assert.equal(latestDraft,message);
  call.end();
  const resumed = begin();
  assert.equal((await task(resumed,'Open Notepad','b')).outcome,'no action');
  assert.equal(saved,'');
  assert.equal((await task(resumed,'Open notebook and just put the prompt there','c')).outcome,'note saved');
  assert.equal(saved,message);
});

test('focus T3 Nightly chat without changing the draft or trusting an ambiguous field', async () => {
  for (const task of ['Click on the input in T3.', 'Please focus the T3 Code message box', 'Click an input in the T3 app']) {
    assert.deepEqual(draftRequest(task), {target:'focus'});
  }
  for (const task of ['Do not click the input in T3','Click the input in T3 and send it','Click search in T3']) {
    assert.notEqual(draftRequest(task)?.target,'focus');
  }
  for (const scenario of ['ok','ambiguous','changed','no effect','protected','other app']) {
    const actions = [];
    let reads = 0;
    const command = async ([op,ref]) => {
      if (op === 'list-windows') return [{id:'w-1',pid:2,title:reads && scenario==='changed'?'new':'chat',visible:true,accessible:true,
        app_name:scenario==='other app'?'T3 Code impostor':'T3 Code (Nightly)'}];
      if (op === 'snapshot') {
        const node = {role:'textbox',ref_id:'@s'+(++reads)+':e3',name:'Message',value:'Existing draft',
          protected:scenario==='protected',focused:actions.length>0 && scenario!=='no effect'};
        return {tree:{children:scenario==='ambiguous'?[node,node]:[node]}};
      }
      actions.push([op,ref]);
    };
    const job = insertDraft(null,{focusOnly:true,command,signal:new AbortController().signal,progress(){},approve:async()=>true});
    if (scenario==='ok') assert.equal((await job).outcome,'control verified');
    else await assert.rejects(job);
    assert.deepEqual(actions,['ok','no effect'].includes(scenario)?[['focus','@s2:e3']]:[]);
  }
});
