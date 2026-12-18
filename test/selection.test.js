'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const { normalize, watchSelection, nativeReader } = require('../src/selection');
const { preferences } = require('../src/logic');

test('selection is opt-in, bounded and preserves Markdown and the source', () => {
  assert.equal(preferences({}).selection,false);
  assert.equal(preferences({selection:true}).selection,true);
  const text = '# Hello\n\n- **Bold**\n- שלום\n';
  assert.deepEqual(normalize({app:'Editor',text}),{app:'Editor',text,format:'Markdown'});
  assert.equal(normalize({app:'Notes',text:'hello',bold:true}).format,'text, bold');
  for (const value of [null,{app:'1Password',text},{app:'App',text:'x'.repeat(6001)},{app:'Editor',text:'   '}]) assert.equal(normalize(value),null);
});

test('only metadata is announced, re-read and release a selection at most once', async () => {
  const events = [];
  let value = {app:'Notes',text:'Private',format:'text'};
  const watcher = watchSelection(x=>events.push(x),{async read(){return value;},stop(){}});
  try {
    await tick();
    assert.deepEqual(events,[{app:'Notes',format:'text',revision:1}]);
    assert.equal(await watcher.take(0),null);
    const results = await Promise.all([watcher.take(1),watcher.take(1)]);
    assert.equal(results.filter(Boolean).length,1);
    assert.equal(results[0].text,'Private');
    assert.equal(events.at(-1),null);
    assert.equal(await watcher.take(1),null);
  } finally {watcher.stop();}
});

test('focus change and stopping mid-read discard the old selection', async () => {
  for (const cancel of [false,true]) {
    let release, calls=0;
    const watcher = watchSelection(()=>{},{
      read:async()=> ++calls===1 ? {app:'First',text:'old'} : new Promise(resolve=>{release=resolve;}),
      stop(){},
    });
    await tick();
    const pending = watcher.take(1);
    if(cancel)watcher.stop();
    release({app:'Other',text:'new'});
    assert.equal(await pending,null);
    watcher.stop();
  }
});

test('Windows reader transports UTF-8 and clears without accessing the live desktop', {skip:process.platform!=='win32'}, async t => {
  const fs = require('node:fs');
  const real = fs.readFileSync;
  t.mock.method(fs,'readFileSync',(file,...args)=>{
    const body = real(file,...args);
    if(!String(file).endsWith('selection.ps1')) return body;
    const start=body.indexOf('function Read-VoiceSelection'), end=body.indexOf('while ($null');
    assert.ok(start>0 && end>start);
    return body.slice(0,start)+"function Read-VoiceSelection { if (!$script:once) { $script:once=1; return @{app='Notes'; text='שלום'} } }\n"+body.slice(end);
  });
  const reader = nativeReader('win32');
  try {
    assert.deepEqual(await reader.read(), {app:'Notes',text:'שלום',format:'text'});
    assert.equal(await reader.read(),null);
  } finally {reader.stop();}
});

test('a new selection is announced within 180ms without waiting for speech', async () => {
  let selected = null;
  const events = [];
  const watcher = watchSelection(info => events.push(info), {read:async()=>selected,stop(){}});
  try {
    await tick();
    selected = {app:'Editor',text:'new',format:'text'};
    await new Promise(resolve=>setTimeout(resolve,180));
    assert.equal(events.at(-1)?.app,'Editor');
  } finally {watcher.stop();}
});

test('only an explicit edit can replace the same selected range, once', async () => {
  const {editIntent} = require('../src/selection');
  for (const question of ['Don’t rewrite this', 'Read this', 'What does rewrite this mean?', 'Rewrite this but do not edit it']) assert.equal(editIntent(question),false);
  for (const instruction of ['Rewrite this clearly.', 'Fix the grammar', 'תתקן את זה']) assert.equal(editIntent(instruction),true);
  const permissions = {selection:true, computer:true, handsFree:true, editSelection:true};
  assert.equal(preferences(permissions).editSelection, true);
  for (const flag of Object.keys(permissions)) assert.equal(preferences({...permissions,[flag]:false}).editSelection,false);
  for (const change of [null, 'target', 'text', 'app', 'stop', 'cancel']) {
    const value = {app:'Notes',text:'Original',target:'field1:2',format:'text'};
    const writes = [];
    const watcher = watchSelection(()=>{}, {read:async()=>({...value}),stop(){},replace:async(...args)=>!!writes.push(args)});
    const id = 'f'.repeat(32);
    try {
      await tick();
      assert.equal((await watcher.take(1)).target,undefined);
      assert.equal(await watcher.take(1,{revisit:true}),null);
      assert.equal(await watcher.replace(id,'Changed'),false);
      const payload = await watcher.take(1,{id,instruction:'Rewrite this clearly.',revisit:true});
      assert.equal(payload.text,'Original');
      if (change === 'stop') watcher.stop();
      else if (change === 'cancel') await watcher.replace(id,'');
      else if (change) value[change] = 'different';
      assert.equal(await watcher.replace('wrong','Changed'),false);
      assert.equal(await watcher.replace(id,'Changed'),!change);
      assert.equal(await watcher.replace(id,'Changed'),false);
      assert.deepEqual(writes,change?[]:[['field1:2','Original','Changed']]);
    } finally {watcher.stop();}
  }
});

test('mute revokes an edit immediately while the game check is pending', async () => {
  const writes = [];
  const watcher = watchSelection(()=>{}, {
    read: async()=>({app:'Editor',text:'before',format:'text',target:'box'}),
    replace:async(...args)=>writes.push(args),stop(){}
  });
  try {
    await tick();
    const id = 'a'.repeat(32);
    await watcher.take(1,{id,instruction:'Rewrite this.'});
    let release;
    const commit = watcher.replace(id,'after',()=>new Promise(resolve=>{release=resolve;}));
    await watcher.replace(id,'',()=>assert.fail('cancellation must skip the guard'));
    release();
    assert.equal(await commit,false);
    assert.deepEqual(writes,[]);
  } finally {watcher.stop();}
});

test('a confirmation dialog can take focus but cannot redirect the edit', async () => {
  for (const change of ['same','different','muted']) {
    let focus = 'field', writes = 0;
    const watcher = watchSelection(()=>{},{
      read:async()=>focus ? {target:focus,app:'Editor',text:'Original',format:'text'} : null,
      replace:async()=>!!++writes,stop(){}
    });
    try {
      await tick();
      const id = 'e'.repeat(32);
      await watcher.take(1,{id,instruction:'Rewrite this'});
      const approved = await watcher.confirm(id,async()=>{
        focus = null;
        await new Promise(resolve=>setTimeout(resolve,120));
        if (change === 'muted') await watcher.replace(id,'');
        focus = change === 'different' ? 'another field' : 'field';
        return true;
      });
      if (approved) await watcher.replace(id,'Edited');
      assert.equal(writes,change === 'same' ? 1 : 0);
    } finally {watcher.stop();}
  }
});
