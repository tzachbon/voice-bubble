'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {recordings} = require('../src/recording');

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voice-audio-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let now=Date.now();
  const store=recordings(dir,()=>{},()=>now);
  return {dir,store,advance:ms=>{now+=ms;}};
}
const header=Uint8Array.of(26,69,223,163,12,34);
test('an arm is server-specific, consumed across restarts, with only a bounded final drain',t=>{
  const {dir}=fixture(t);
  const open=server=>recordings(dir,()=>{},Date.now,server);
  open('a').arm(true);
  assert.equal(open('b').armed,false);
  open('a').arm(true);
  const store=open('a'),frame={};
  assert.equal(store.begin('call',frame),true);
  assert.equal(open('a').armed,false);
  store.finish();
  assert.ok(store.write('call',frame,header));
  assert.equal(store.write('call',frame,new Uint8Array(65536)),false);
  assert.equal(store.active,false);
});
test('one explicit opt-in, bound frame and call, bounded writes and expiry',t=>{
  const {dir,store,advance}=fixture(t);
  const frame={};
  assert.equal(store.begin('a',frame),false);
  store.arm(true);
  assert.equal(store.begin('b',frame),true);
  assert.equal(store.armed,false);
  assert.equal(store.write('a',frame,header),false);
  assert.equal(store.write('b',{},header),false);
  assert.equal(store.write('b',frame,header),true);
  assert.equal(store.write('b',frame,new Uint8Array(300000)),false);
  assert.equal(store.write('b',frame,header),false);
  assert.equal(store.begin('c',frame),false);
  const names=fs.readdirSync(dir);
  assert.equal(names.length,1);
  assert.match(names[0],/\.webm$/);
  assert.deepEqual(fs.readFileSync(path.join(dir,names[0])),Buffer.from(header));
  fs.writeFileSync(path.join(dir,'other.webm'),'stay');
  advance(86400001);
  store.clean();
  assert.deepEqual(fs.readdirSync(dir),['other.webm']);
});
test('closing the call revokes capture, invalid audio is never saved, and a new call needs a new arm',t=>{
  const {dir,store,advance}=fixture(t);
  const frame={};
  store.arm(true);
  store.begin('test',frame);
  assert.equal(store.write('test',frame,Uint8Array.of(1,2,3,4)),false);
  assert.deepEqual(fs.readdirSync(dir),[]);
  store.arm(true);
  store.begin('test2',frame);
  store.stop();
  assert.equal(store.write('test2',frame,header),false);
  store.arm(true);
  store.begin('test3',frame);
  advance(1800001);
  assert.equal(store.write('test3',frame,header),false);
  assert.deepEqual(fs.readdirSync(dir),[]);
});

test('the arm expires before a late call and a new authorization is independent',t=>{
  const {store,advance}=fixture(t);
  store.arm(true);
  advance(86400001);
  assert.equal(store.begin('late',{}),false);
  store.arm(true);
  assert.ok(store.begin('next',{}));
  store.stop();
});
