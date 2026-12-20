'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
test('desktop uses the packaged CLI deadline only where supported',async t=>{
  const seen=[];
  t.mock.method(require('node:child_process'),'execFile',(exe,args,opts,cb)=>{
    seen.push(args);
    assert.equal(opts.timeout,18000);
    cb(null,JSON.stringify({ok:true,data:{}}));
    return {stdin:{on(){},end(){}}};
  });
  const cmd=require('../src/agent').desktop('fixture',new AbortController().signal,async()=>{});
  for(const op of ['restore','focus-window','launch','snapshot'])await cmd([op,'target']);
  assert.deepEqual(seen,[['restore','target'],['focus-window','target'],['launch','target','--timeout','15000'],['snapshot','target','--timeout-ms','15000']]);
});
