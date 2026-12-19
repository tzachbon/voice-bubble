'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const day = 86400000;
const maxDuration = 30 * 60000;

// Local desktop consent only. No renderer-selected paths and no recording reads over IPC.
function recordings(directory, changed, now = Date.now, server = '') {
  let active, expiry, armedUntil = 0;
  const marker = path.join(directory,'next-call');
  const ensure = () => fs.mkdirSync(directory,{recursive:true,mode:0o700});
  function clean() {
    clearTimeout(expiry);
    if (!fs.existsSync(directory)) return;
    let next = Infinity;
    let entries;
    try { entries = fs.readdirSync(directory,{withFileTypes:true}); }
    catch { expiry = setTimeout(clean,60000).unref(); return; }
    for (const entry of entries) {
      const match = /^call-(\d{13})-[a-f0-9-]{36}\.webm$/.exec(entry.name);
      if (!match || !entry.isFile()) continue;
      const remaining = Number(match[1]) + day - now();
      if (remaining > 0) next = Math.min(next,remaining);
      else {
        try { fs.unlinkSync(path.join(directory,entry.name)); }
        catch { next = Math.min(next,60000); }
      }
    }
    if (Number.isFinite(next)) expiry = setTimeout(clean,Math.min(day,next)).unref();
  }
  function arm(enabled) {
    if (enabled && active) return;
    if (enabled && armedUntil > now()) return;
    armedUntil = 0;
    if (enabled) {
      ensure();
      const until = now()+day;
      fs.rmSync(marker,{force:true});
      fs.writeFileSync(marker,JSON.stringify({until,server}),{flag:'wx',mode:0o600});
      armedUntil = until;
    } else fs.rmSync(marker,{force:true});
  }
  function stop() {
    if (!active) return;
    const old = active;
    active = null;
    clearTimeout(old.timer);
    if (old.fd != null) try { fs.closeSync(old.fd); } catch { /* revoked */ }
    changed();
  }
  function finish() {
    if (!active || active.closing) return;
    active.closing = true;
    active.limit = active.bytes + 65536;
    clearTimeout(active.timer);
    active.timer = setTimeout(stop,700).unref();
  }
  function owns(token,frame) {
    return !!active && active.token === token && active.frame === frame;
  }
  function begin(token,frame) {
    if (active || armedUntil <= now()) return false;
    try { arm(false); } catch { return false; }
    active = {token,frame,bytes:0,start:now(),timer:setTimeout(stop,maxDuration).unref()};
    changed();
    return true;
  }
  function write(token,frame,bytes) {
    if (!owns(token,frame)) return false;
    try {
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 262144 ||
          active.bytes + bytes.length > Math.min(active.limit ?? Infinity,24*1024*1024) || now()-active.start >= maxDuration) throw Error();
      if (active.fd == null) {
        if (Buffer.from(bytes).readUInt32BE(0) !== 0x1a45dfa3) throw Error();
        const name = 'call-' + active.start + '-' + randomUUID() + '.webm';
        active.fd = fs.openSync(path.join(directory,name),'wx',0o600);
        clean();
      }
      if (fs.writeSync(active.fd,bytes) !== bytes.length) throw Error();
      active.bytes += bytes.length;
      return true;
    } catch { stop(); return false; }
  }
  try {
    clean();
    if (fs.existsSync(marker)) {
      const markerData = JSON.parse(fs.readFileSync(marker,'utf8'));
      const until = markerData.until;
      if (markerData.server === server && Number.isSafeInteger(until) && until > now() && until <= now()+day) armedUntil = until;
      else arm(false);
    }
  } catch { armedUntil=0; }
  return {directory,ensure,arm,begin,write,stop,clean,finish,owns,
    get closing(){return !!active?.closing;},
    get armed(){return armedUntil>now();},get active(){return !!active;}};
}
module.exports = {recordings};
