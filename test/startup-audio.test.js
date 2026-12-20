'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm'),fs=require('node:fs');
const source=fs.readFileSync(require.resolve('../src/direct/startup.js'),'utf8');
function fixture(){
  let gate;
  const events=[];
  vm.runInNewContext(source,{sampleRate:8000,AudioWorkletProcessor:class {
    constructor(){this.port={postMessage:value=>events.push(value)};}
  },registerProcessor(name,Processor){gate=new Processor();}});
  function send(data){gate.port.onmessage({data});}
  function stream(blocks,x=0){
    const chunks=[];
    for(let i=0;i<blocks;i++){
      const out=new Float32Array(80);
      gate.process([[new Float32Array(80).fill(x)]],[[out]]);
      chunks.push(out[0]);
    }
    return chunks;
  }
  return {events,stream,send,gate};
}
test('startup is silent until Ready, replayed once in order, then caught up with live sound',()=>{
  const {stream,send,events}=fixture();
  stream(500);
  assert.ok(stream(40,1).every(x=>!x));
  send('ready');send('ready');
  const audio=[...stream(25,2),...stream(300)].filter(Boolean);
  assert.deepEqual(audio,[...Array(40).fill(1),...Array(25).fill(2)]);
  assert.deepEqual(events,['replay']);
  assert.deepEqual(stream(2,3),[3,3]);
});
test('mute clears queued audio before ready and during playback',()=>{
  for(const early of [true,false]){
    const {send,stream,gate}=fixture();
    stream(30,1);
    if(!early)send('ready');
    send('mute');
    assert.ok(gate.samples.every(x=>!x));
    stream(20,1);send('unmute');send('ready');
    assert.ok(stream(50).every(x=>!x));
  }
});

test('a complete short early command survives a long silent wait and leaves no stored sound',()=>{
  const {stream,send,events,gate}=fixture();
  stream(60,1);stream(600);send('ready');
  assert.deepEqual(events,['replay']);
  assert.equal(stream(200).filter(Boolean).length,60);
  assert.ok(gate.samples.every(x=>!x));
});
test('overflow requests one repeat, suppresses the rest of the clipped command',()=>{
  const {stream,send,events}=fixture();
  stream(450,1);send('ready');send('ready');
  assert.deepEqual(events,['repeat']);
  assert.ok(stream(35,2).every(x=>!x));
  stream(40);
  assert.deepEqual(stream(1,3),[3]);
});
test('unavailable worklet gates the only track, cancellation prevents a late replay',async()=>{
  const window={};
  vm.runInNewContext(source,{window});
  for(const stop of [true,false]){
    const track={enabled:true,stop(){this.stopped=true;}},events=[];
    const gate=await window.startupAudio({}, {getAudioTracks:()=>[track]});
    assert.equal(track.enabled,false);
    if(stop)gate.stop();
    gate.ready(e=>events.push(e));gate.ready(e=>events.push(e));
    assert.equal(track.enabled,!stop);
    assert.deepEqual(events,stop?[]:['repeat']);
  }
});
