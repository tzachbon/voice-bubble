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
