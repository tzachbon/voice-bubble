'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const cp = require('node:child_process');

test('invalid worker input cannot reach the desktop, and verified writes cannot repeat', {skip:process.platform !== 'win32'}, async t => {
  const id = 'fixture';
  const action = {type:'command_request', id, requestId:1, command:{action:'type',id:1,text:'note'}};
  const provider = {type:'provider_request', id, requestId:1, messages:[{role:'user',content:'Type note'}]};
  let input, child;
  t.mock.method(cp, 'spawn', (_, args, options) => {
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, false);
    assert.ok(args.includes('-I') && args.includes('-B'));
    assert.deepEqual(Object.keys(options.env).sort(), ['PATH','SystemRoot','TEMP','TMP','WINDIR']);
    child = Object.assign(new EventEmitter(), {
      stdout:new PassThrough(), stdin:new PassThrough(), pid:1, exitCode:null,
      kill() { this.killed = true; this.emit('close', null); },
    });
    child.stdin.once('data', () => child.stdout.write(input));
    return child;
  });
  const {runFreefall} = require('../src/freefall-bridge');
  let writes=0;
  const run = () => runFreefall({id, task:'Type note',
    observe:async()=>({controls:[{id:1, role:'textfield', name:'Message', value:'', group:''}]}),
    execute:async()=>{writes++;return {done:true};}, ask:async()=> 'type #1 "note"',
  });
  const lines = (...messages) => messages.map(m=>JSON.stringify(m)+'\n').join('');
  for (input of [
    'invalid\n', lines({...action,id:'other'}), lines({...action,requestId:2}),
    lines(provider,action), lines({...action,command:{...action.command,id:2}}),
    lines({id,type:'result',result:{done:true}}),
    lines({...provider,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'https://example.org'}}]}]}, {...action,requestId:2}),
  ]) {
    await assert.rejects(run());
    assert.equal(writes,0);
    assert.ok(child.killed);
  }
  input=lines(action,{...action,requestId:2});
  assert.deepEqual(await run(), {done:true});
  assert.equal(writes,1);
  assert.ok(child.killed);
});
