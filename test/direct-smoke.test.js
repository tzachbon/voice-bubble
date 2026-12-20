const assert=require('node:assert/strict'),{test}=require('node:test'),vm=require('node:vm'),fs=require('node:fs');
test('direct renderer keeps job truth, safe result text and one-shot readiness',async()=>{
  const els={},el=id=>els[id]??={id,dataset:{},style:{setProperty(){}},hidden:id==='result'||id==='cancel',textContent:''};
  const calls=[],b={};
  const shell={onShow(f){b.show=f},onHide(f){b.hide=f},onCodexTask(f){b.task=f},onProgress(f){b.progress=f},
    layout:(...a)=>calls.push(['layout',...a]),voiceReady:(...a)=>calls.push(['ready',...a]),openResult:(...a)=>calls.push(['open',...a]),
    beginSession:async()=>({token:'t',voice:'codex'}),endSession(){},liveAnswer:async()=>({sdp:'x'}),transcript(){},codexMute(){}};
  let channel;
  const pc={addTrack(){},createDataChannel(){return channel={readyState:'open'}},createOffer:async()=>({}),setLocalDescription:async()=>{},
    iceGatheringState:'complete',localDescription:{sdp:''},setRemoteDescription:async()=>{},close(){}};
  const ctx=vm.createContext({window:{bubble:shell,startupAudio:async(_,stream)=>({stream,ready:report=>report('live'),stop(){}})},document:{getElementById:el},navigator:{mediaDevices:{getUserMedia:async()=>({getAudioTracks:()=>[{}],getTracks:()=>[]})}},
    AudioContext:class{createAnalyser(){return {getByteTimeDomainData(){}}}createMediaStreamSource(){return {connect(){}}}close(){}},
    RTCPeerConnection:class{constructor(){return pc}},performance,requestAnimationFrame(){},cancelAnimationFrame(){},setTimeout:()=>0,clearTimeout(){},
    getSelection:()=>({selectAllChildren(){}}),crypto});
  vm.runInContext(fs.readFileSync(__dirname+'/../src/direct/direct.js','utf8'),ctx);
  await b.show();
  const emit=e=>channel.onmessage({data:JSON.stringify(e)});
  emit({type:'session.started'});emit({type:'session.started'});
  assert.equal(el('status').textContent,'Ready');
  emit({type:'input_transcript.added',item:{text:'hi'},start_ms:1,end_ms:2});
  emit({type:'input_transcript.added',item:{text:'again'},start_ms:3,end_ms:4});
  assert.deepEqual(calls.filter(c=>c[0]==='ready'),[['ready','t'],['ready','t',false]]);
  b.task('t','1','act',undefined,{seq:2,state:'active'});
  b.task('t','2','view');
  b.task('t','1','act',undefined,{seq:1,state:'queued'});
  b.task('t',{},'act');b.task('t','9','rm');b.task('old','3','act');
  assert.equal(el('work').textContent,'Computer task · 1 more');
  b.task('t','1','act','control verified',{seq:3,state:'complete',text:'<b>x</b>'});
  assert.equal(el('work').textContent,'Checking screen');
  assert.equal(el('result-text').textContent,'<b>x</b>');
  assert.equal(el('cancel').hidden,false);
  b.task('t','1','act',undefined,{seq:4,state:'active'});
  assert.equal(el('work').textContent,'Checking screen','late packet ignored');
  b.task('t','2','view','draft ready',{state:'partial',text:'Private',hasDraft:true});
  assert.equal(el('result-text').textContent.includes('Private'),false);
  assert.equal(el('copy').hidden,true);
  el('open').onclick();
  assert.deepEqual(calls.at(-1),['open','t','2']);
  assert.equal(el('cancel').hidden,true);
  b.hide();
  assert.equal(el('result').hidden,true);
});
