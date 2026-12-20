'use strict';
// Loaded by the page and its AudioWorklet. Only the gated track reaches WebRTC.
if (typeof registerProcessor === 'function') {
  class Startup extends AudioWorkletProcessor {
    constructor() {
      super();
      this.samples=new Float32Array(sampleRate*4);
      this.reset();
      this.port.onmessage=({data})=>{
        if (data==='ready' && !this.ready) {
          this.ready=true;
          const replay=this.started && !this.clipped && !this.muted;
          if (!replay) {
            this.size=0;
            this.samples.fill(0);
          }
          this.port.postMessage(this.clipped?'repeat':replay?'replay':'live');
        } else if (data==='mute' || data==='unmute') {
          this.muted=data==='mute';
          this.reset();
        }
      };
    }
    reset() {
      this.head=this.size=this.quiet=this.voiced=0;
      this.clipped=this.started=false;
      this.samples.fill(0);
    }
    process([input],[output]) {
      const src=input[0], dst=output[0];
      if (!src || this.muted) return true;
      if (this.ready && !this.size && !this.clipped) { dst.set(src); return true; }
      let energy=0;
      for (const x of src) energy+=x*x;
      if (energy>src.length*.012**2) {
        this.quiet=0;
        this.voiced+=src.length;
        if (this.voiced>=.035*sampleRate) this.started=true;
      } else {
        this.quiet+=src.length;
        if (this.quiet>sampleRate*.08) this.voiced=0;
      }
      // Never forward a fragment of a command after the buffer fills.
      if (this.clipped) {
        if (this.ready && this.quiet>sampleRate*.3) this.reset();
        return true;
      }
      const buf=this.samples;
      for (let i=0;i<src.length;i++) {
        if (this.ready && this.size) {
          dst[i]=buf[this.head];
          buf[this.head]=0;
          this.head=(this.head+1)%buf.length;
          this.size--;
        }
        // Keep the onset before speech and at most 250 ms of trailing silence.
        if (this.quiet>sampleRate*.25 && (this.ready || this.started)) continue;
        if (this.size===buf.length) {
          this.reset();
          this.clipped=true;
          return true;
        }
        buf[(this.head+this.size)%buf.length]=src[i];
        this.size++;
        if (!this.started && this.size>sampleRate*.18) {
          this.head=(this.head+1)%buf.length;
          this.size--;
        }
      }
      return true;
    }
  }
  registerProcessor('voice-startup',Startup);
} else {
  window.startupAudio=async function(context,input) {
    const track=input.getAudioTracks()[0];
    let node,source,output,closed=false,ready=false,muted=false;
    try {
      await context.audioWorklet.addModule('startup.js');
      node=new AudioWorkletNode(context,'voice-startup',{outputChannelCount:[1],channelCount:1,channelCountMode:'explicit'});
      source=context.createMediaStreamSource(input);
      output=context.createMediaStreamDestination();
      source.connect(node).connect(output);
    } catch {
      source?.disconnect();
      node?.disconnect();
      node=null;
      track.enabled=false;
    }
    const stream=node?output.stream:input;
    const outgoing=stream.getAudioTracks()[0];
    return {
      stream,
      ready(report) {
        if (closed || ready) return;
        ready=true;
        if (!node) { outgoing.enabled=!muted; if (!muted) report('repeat'); return; }
        node.port.onmessage=({data})=>{ if (!closed && !muted) report(data); };
        node.port.postMessage('ready');
      },
      mute(value) {
        muted=value;
        outgoing.enabled=!muted && (!!node || ready);
        node?.port.postMessage(value?'mute':'unmute');
      },
      stop() {
        closed=true;
        outgoing.stop();
        source?.disconnect();
        node?.disconnect();
        node?.port.close();
        track.stop();
      },
    };
  };
}
