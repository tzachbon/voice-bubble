'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {orchestrator}=require('../src/orchestrator');
const next=()=>new Promise(resolve=>setImmediate(resolve));

test('status for a completed observation never identifies an unrelated active write as its active task',async t=>{
  const gate=Promise.withResolvers();
  const worker={request:()=>gate.promise,cancel:()=>gate.resolve({outcome:'unknown'})};
  const read={request:async()=>({outcome:'task complete',reply:'Document is open.'})};
  const q=orchestrator({worker,read});
  t.after(()=>q.close());
  const write=q.submit({app:'Editor',task:'Focus editor',goal:'focus'});
  const view=q.submit({app:'Viewer',task:'Describe the window',brief:true});
  assert.ok(write.ok && view.ok);
  await next();
  assert.equal(q.status().active.id,write.id);
  const status=q.status(view.id);
  assert.equal(status.last.id,view.id);
  assert.equal(status.screen,'Document is open.');
  assert.equal(status.active,null,'unrelated active job leaked into a finished task lookup');
});

test('a late launch intent orders a not-yet-dispatched matching read without waiting on speech',async t=>{
  const calls=[];
  const lane={request:async(_,req)=>{
    calls.push(req.mode);
    return req.brief?{outcome:'task complete',reply:'Ready'}:{outcome:'control verified',evidence:'app'};
  }};
  const q=orchestrator({worker:lane,read:{...lane}});
  t.after(()=>q.close());
  const read=q.submit({app:'Chrome',brief:true,task:'Open Chrome and check status'});
  q.submit({app:'Google Chrome',goal:'app',task:'Open Google Chrome',early:true});
  await next();await next();await next();
  assert.deepEqual(calls,['act','view']);
  assert.equal(q.status(read.id).screen,'Ready');
});
