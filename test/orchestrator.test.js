'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {orchestrator}=require('../src/orchestrator');
const turn=()=>new Promise(resolve=>setImmediate(resolve));
const goal={task:'Open music and play the mix',app:'Chrome',goal:'play',subject:'Workout mix'};

test('capabilities refresh from the host, including missing optional binaries and revoked access',()=>{
  const {capabilities}=require('../src/workers');
  let browser=false;
  const host={platform:'darwin',packaged:true,resources:'/test/resources',exists:p=>p.endsWith('agent-desktop'),browser:()=>browser};
  assert.deepEqual(capabilities(host),['vision','native']);
  browser=true;
  assert.deepEqual(capabilities(host),['vision','native','browser']);
  assert.deepEqual(capabilities({...host,access:false}),[]);
  assert.deepEqual(capabilities({...host,platform:'win32',exists:()=>true}),['vision','native','browser','freefall']);
});

test('portable worker uses the same guarded executor, continues on progress and never retries a failed write',async()=>{
  const {portable}=require('../src/workers');
  const actions=[];
  const args={task:'Select chat and draft',signal:new AbortController().signal,
    observe:async()=>({controls:[{id:1,operation:'press'},{id:2,operation:'type',literal:'Exact words'}]}),
    ask:async()=>actions.length?'2':'1',
    execute:async c=>{actions.push(c);return {done:c.action==='type'};}};
  assert.ok((await portable(args)).done);
  assert.deepEqual(actions,[{id:1,action:'click'},{id:2,action:'type',text:'Exact words'}]);
  await assert.rejects(portable({...args,execute:async c=>{actions.push(c);throw Error('uncertain');}}),/uncertain/);
  assert.equal(actions.length,3);
});

test('accept before worker starts, read independently, deduplicate and never mistake a click for playback',async()=>{
  const gate=Promise.withResolvers(), started=[];
  const worker={request:(_,req)=>{started.push(req.task);return gate.promise;},cancel(){}};
  const read={request:async()=>({outcome:'task complete',reply:'Read result'})};
  const queue=orchestrator({worker,read});
  const first=queue.submit({...goal,requestId:'turn-1'});
  assert.equal(first.ok,true);
  assert.deepEqual(started,[]);
  await turn();
  assert.deepEqual(queue.submit({...goal,requestId:'turn-1'}),first);
  const info=queue.submit({task:'Read my window',app:'Editor',brief:true});
  await turn();
  assert.equal(queue.status(info.id).last.status,'complete');
  assert.equal(queue.status().active.id,first.id);
  gate.resolve({outcome:'control verified',evidence:'tab',reply:'Selected tab'});
  await turn();
  assert.equal(queue.status(first.id).last.status,'partial');
  assert.equal(queue.status(first.id).last.outcome,'partial');
  assert.equal(started.length,1);
});

test('replace queued work, stop uncertain active work, and detach narration independently',async()=>{
  const gate=Promise.withResolvers(),started=[];
  const queue=orchestrator({worker:{request:(_,r)=>{started.push(r.task);return gate.promise;},cancel(){}}});
  const events=[];
  const remove=queue.listen(event=>events.push(event));
  const a=queue.submit(goal),b=queue.submit({...goal,task:'old'});
  remove();
  await turn();
  assert.equal(queue.update(b.id,{...goal,task:'corrected'}).ok,true);
  assert.equal(queue.update(a.id,{...goal,task:'never replay'}).ok,false);
  gate.resolve({outcome:'playing verified',reply:'Playing'});
  await turn();await turn();
  assert.deepEqual(started,[goal.task,'corrected']);
  assert.equal(queue.status(a.id).last.status,'unknown');
  assert.equal(queue.status(b.id).last.status,'complete');
  assert.ok(!events.some(e=>e.outcome));
});

test('minimized capture waits for the writer and releases it before inference',async()=>{
  const writer=Promise.withResolvers(), capture=Promise.withResolvers(), order=[];
  const worker={request:async(_,job)=>{order.push(job.task); await writer.promise;},cancel(){}};
  const queue=orchestrator({worker,read:{}});
  queue.submit({...goal,task:'first'});
  await turn();
  const read=queue.withRestore(new AbortController().signal,async()=>{
    order.push('capture');
    await capture.promise;
    order.push('cleanup');
  });
  queue.submit({...goal,task:'second'});
  await turn();
  assert.deepEqual(order,['first']);
  writer.resolve();
  await turn();
  assert.deepEqual(order,['first','capture']);
  capture.resolve();
  await read;
  await turn();
  assert.deepEqual(order,['first','capture','cleanup','second']);
  queue.close();
});
