'use strict';
const {ipcRenderer}=require('electron');
ipcRenderer.once('result:body',(_,body)=>{
  document.querySelector('textarea').value=body;
  const copy=document.querySelector('#copy');
  copy.onclick=async e=>{
    if(e.isTrusted)copy.textContent=await ipcRenderer.invoke('result:action','copy')?'Copied':'Select text to copy';
  };
  document.querySelector('#close').onclick=()=>ipcRenderer.invoke('result:action','close');
  window.addEventListener('keydown',e=>{if(e.key==='Escape')ipcRenderer.invoke('result:action','close');});
});
