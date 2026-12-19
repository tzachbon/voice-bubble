'use strict';
const shell=window.bubble;
const $=id=>document.getElementById(id);
const bar=$('bar'),status=$('status');
let call, generation=0;
function show(state,text) {
  bar.dataset.state=state;
  status.textContent=text;
}
function stop() {
  generation++;
  const c=call;
  call=null;
  if (!c) return;
  clearTimeout(c.timer);
  clearTimeout(c.delegateTimer);
  cancelAnimationFrame(c.frame);
  c.pc?.close();
  c.input?.getTracks().forEach(t=>t.stop());
  c.audio?.pause();
  c.context?.close();
  shell.endSession(c.token);
  $('work').textContent='';
  $('cancel').hidden=true;
}
function fail(c,reason) {
  if(call!==c)return;
  stop();
  show('error',reason);
  $('pause').textContent='Retry';
}
function updates(c,id,text) {
  if(call!==c||c.channel.readyState!=='open'||c.muted)return;
  c.channel.send(JSON.stringify({type:'session.commentary.append',delegation_id:id,event_id:crypto.randomUUID(),content:text}));
}
function onData(c,event) {
  if(call!==c)return;
  const {type,delegation}=event;
  if(type==='session.started') {
    clearTimeout(c.timer);
    show('idle','Listening');
    return;
  }
  if(type==='session.usage.updated')return shell.liveUsage(c.token,event.usage?.seconds);
  if(type==='session.closed'||type==='error') {
    if(type==='error'&&event.error?.code==='missing_scope'&&event.error.message?.startsWith('History compaction is disabled'))return;
    return fail(c,'Call ended');
  }
  const input=['input_transcript.added','session.input_transcript.delta'].includes(type);
  if(input||['output_transcript.added','session.output_transcript.delta'].includes(type)){
    const text=event.delta??event.item?.text;
    if(typeof text!=='string'||event.client_event_id||(input&&c.muted))return;
    if(c.transcript)shell.transcript(c.token,input?'user':'assistant',text);
    if(input&&Number.isFinite(event.end_ms)&&Number.isFinite(event.start_ms)) {
      if(event.start_ms-c.end>1200)c.words='';
      c.words=(c.words+text).slice(0,12001);
      c.end=event.end_ms;
    }
  }
  if(c.voice==='live'&&type==='session.delegation.created'&&delegation?.target==='client'&&
    typeof delegation.id==='string'&&delegation.id&&!c.muted&&!c.seen.has(delegation.id)){
    const id=delegation.id,offset=event.offset_ms;
    c.seen.add(id);
    clearTimeout(c.delegateTimer);
    c.delegateTimer=setTimeout(async()=>{
      if(c!==call||c.muted)return;
      const task=c.words.trim();
      const fresh=c.end>=offset-5000&&c.end<=offset+500&&c.end>c.used;
      if(!fresh||!task||task.length>12000||!c.computer)return updates(c,id,'No action taken. Check access or clarify the request.');
      c.used=c.end;
      c.words='';
      const result=await shell.request(c.token,{mode:'act',id:crypto.randomUUID().replaceAll('-',''),task,detailed:true});
      updates(c,id,result?.reply||'Unable to verify the task.');
    },350);
  }
}
function levels(c,stream) {
  const analyser=c.context.createAnalyser();
  analyser.fftSize=256;
  c.context.createMediaStreamSource(stream).connect(analyser);
  const bytes=new Uint8Array(analyser.fftSize);
  return ()=>{
    analyser.getByteTimeDomainData(bytes);
    let power=0;
    for (const v of bytes) power+=(v-128)**2;
    return Math.sqrt(power/bytes.length);
  };
}
function animate(c) {
  if(call!==c)return;
  const now=performance.now(),out=c.output?.()||0,level=c.muted?0:c.mic();
  if(level>5) c.spoke=now;
  const speaking=out>1;
  if(speaking && c.spoke && now-c.spoke>120) {
    shell.metric(c.token,'reply latency',Math.round(now-c.spoke));
    c.spoke=0;
  }
  if(bar.dataset.state!=='connecting') {
    if(c.muted)show('muted','Muted');
    else if(speaking)show('speaking','Speaking');
    else if(now-c.spoke<300&&c.spoke)show('user','Hearing you');
    else if(c.spoke&&now-c.spoke<12000)show('thinking','Thinking…');
    else show('idle','Listening');
  }
  bar.style.setProperty('--level',Math.min(1,Math.max(out,level)/10));
  c.frame=requestAnimationFrame(()=>animate(c));
}
async function start(){
  stop();
  const n=generation;
  shell.layout(0,true);
  show('connecting','Connecting…');
  $('pause').textContent='Pause';
  $('mute').textContent='Mute';
  const device=await shell.beginSession();
  if(n!==generation){if(device)shell.endSession(device.token);return;}
  if(!device)return show('error','Unavailable');
  const c=call={...device,words:'',end:-Infinity,used:-Infinity,seen:new Set(),jobs:new Set()};
  c.timer=setTimeout(()=>fail(c,'Timed out'),20000);
  try {
    const stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
    if(c!==call){stream.getTracks().forEach(t=>t.stop());return;}
    c.input=stream;
    c.context=new AudioContext();
    c.mic=levels(c,stream);
    const pc=c.pc=new RTCPeerConnection();
    pc.addTrack(stream.getAudioTracks()[0],stream);
    pc.ontrack=({track})=>{
      if(c!==call)return;
      const audio=c.audio=new Audio();
      audio.srcObject=new MediaStream([track]);
      c.output=levels(c,audio.srcObject);
      audio.play().catch(()=>fail(c,'Audio blocked'));
    };
    const channel=c.channel=pc.createDataChannel('oai-events');
    channel.onmessage=e=>{try{onData(c,JSON.parse(e.data));}catch{fail(c,'Voice error');}};
    pc.onconnectionstatechange=()=>{if(pc.connectionState==='failed')fail(c,'Disconnected');};
    animate(c);
    await pc.setLocalDescription(await pc.createOffer());
    if(pc.iceGatheringState!=='complete')await new Promise(resolve=>{
      pc.onicegatheringstatechange=()=>{if(pc.iceGatheringState==='complete')resolve();};
      setTimeout(resolve,1500);
    });
    if(c!==call)return;
    const answer=await shell.liveAnswer(c.token,pc.localDescription.sdp);
    if(c!==call)return;
    if(!answer?.sdp)return fail(c,answer?.error||'Sign in first');
    await pc.setRemoteDescription({type:'answer',sdp:answer.sdp});
  }catch{fail(c,c.input?'Connection failed':'Check microphone');}
}
shell.onShow(start);
shell.onHide(stop);
shell.onCodexTask((token,id,mode,outcome)=>{
  if(call?.token!==token)return;
  if(outcome)call.jobs.delete(id);
  else call.jobs.add(id);
  call.active=call.jobs.values().next().value;
  $('cancel').hidden=!call.active;
  $('work').textContent=call.jobs.size>1?call.jobs.size+' tasks':call.active?'Working…':outcome;
});
shell.onProgress((token,id,phase)=>{if(call?.token===token)$('work').textContent=phase;});
$('cancel').onclick=()=>{if(call?.active)shell.cancelTask(call.token,call.active);};
$('settings').onclick=()=>shell.openSettings();
$('close').onclick=()=>shell.hide();
$('pause').onclick=()=>{
  if(!call)return start();
  stop();show('paused','Paused');$('pause').textContent='Resume';
};
$('mute').onclick=()=>{
  if(!call?.input)return;
  call.muted=!call.muted;
  call.input.getAudioTracks()[0].enabled=!call.muted;
  call.words='';
  shell.codexMute(call.token,call.muted);
  $('mute').textContent=call.muted?'Unmute':'Mute';
};
