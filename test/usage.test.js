'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {liveUsage} = require('../src/usage');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vb-usage-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'usage.json');
  let time = new Date(2026, 11, 31, 23, 58).getTime();
  const load = () => liveUsage(file,()=>time,()=>time);
  return {file,load,meter:load(),advance:s=>time+=s*1000};
}

test('one startup charge, cumulative snapshots and late final usage stay isolated by frame and token', t=>{
  const {meter,advance,file,load} = fixture(t);
  const frame = {};
  meter.start('one',frame);
  meter.start('one',frame);
  assert.equal(meter.read().month,15);
  advance(10);
  for (const n of [NaN,Infinity,1.3,-4,'45',99999]) meter.update('one',frame,n);
  meter.update('wrong',frame,50);
  meter.update('one',{},50);
  assert.equal(meter.read().today,15);
  advance(45);
  for (const n of [30,55,55,45]) meter.update('one',frame,n);
  assert.equal(meter.read().today,55);
  meter.end('one');
  meter.start('two',frame);
  meter.update('one',frame,61);
  assert.equal(meter.read().today,76);
  meter.update('one',frame,76);
  assert.equal(load().read().month,76);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),{'2026-12-31':76});
});

test('local midnight and month rollover keep the call on its start date',t=>{
  const {meter,advance,load} = fixture(t);
  const frame = {};
  meter.start('one',frame);
  advance(121);
  meter.update('one',frame,121);
  meter.end('one');
  assert.deepEqual(meter.read(),{today:0,month:0,saved:true});
  meter.start('two',frame);
  meter.end('two');
  advance(86400);
  assert.deepEqual(load().read(),{today:0,month:15,saved:true});
});

test('lost close uses elapsed time and a late final replaces the estimate once',t=>{
  const {meter,advance,load} = fixture(t);
  const frame={};
  meter.start('call',frame);
  advance(20);
  meter.update('call',frame,19);
  assert.equal(meter.read().today,20);
  meter.end('call');
  advance(1);
  assert.equal(load().read().today,20);
  meter.update('call',frame,19);
  assert.equal(load().read().today,19);
  meter.update('call',frame,21);
  assert.equal(meter.read().today,19);
});

test('missing or malformed local totals cannot prevent calls',t=>{
  const {file,load} = fixture(t);
  assert.deepEqual(load().read(),{today:0,month:0,saved:true});
  fs.writeFileSync(file,'broken');
  const meter=load();
  assert.equal(meter.read().saved,false);
  meter.start('one',{});
  assert.equal(meter.read().month,15);
});
