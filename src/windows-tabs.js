'use strict';
const {spawn}=require('node:child_process');
const {readFileSync}=require('node:fs');
const {createInterface}=require('node:readline');
const path=require('node:path');

const script=readFileSync(path.join(__dirname,'windows-tabs.ps1'),'utf8');
const encoded=Buffer.from(script,'utf16le').toString('base64');
const exe=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');

// Each job gets one private helper. Reuse the process, never the tab snapshot.
module.exports=function tabReader(signal) {
  let child,lines;
  function close() { child?.kill(); }
  async function read(targets,choice) {
    signal.throwIfAborted();
    if (!child) {
      child=spawn(exe,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded],
        {signal,windowsHide:true,stdio:['pipe','pipe','ignore']});
      child.on('error',close);
      child.stdin.on('error',close);
      lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
    }
    const windows=targets.map(({id,pid,process_instance})=>({id,pid,instance:process_instance}));
    const timer=setTimeout(close,3500);
    try {
      child.stdin.write(JSON.stringify({windows,choice})+'\n');
      const {value}=await lines.next();
      if (!value || value.length>500000) throw Error();
      return JSON.parse(value);
    } catch {
      throw Error(choice?'Unverified':'No tabs');
    } finally { clearTimeout(timer); }
  }
  read.close=close;
  return read;
};
