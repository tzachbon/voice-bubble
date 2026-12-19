'use strict';
const path=require('node:path');
const {pathToFileURL}=require('node:url');
module.exports=function resultCard({BrowserWindow,screen,ipcMain,clipboard}) {
const file=path.join(__dirname,'direct','result.html');
const url=pathToFileURL(file).href;
let card, readBody;
function close() {
  if(card && !card.isDestroyed())card.destroy();
  card=readBody=null;
}
function open(parent,getBody) {
  if(!getBody())return;
  close();
  const bounds=parent.getBounds(), area=screen.getDisplayMatching(bounds).workArea;
  const width=Math.min(area.width,420),height=Math.min(area.height,292);
  const view=new BrowserWindow({
    parent,show:false,skipTaskbar:true,frame:false,alwaysOnTop:true,backgroundColor:'#171719',
    width,height,x:Math.max(area.x,Math.min(area.x+area.width,bounds.x+bounds.width)-width),
    y:Math.max(area.y,Math.min(area.y+area.height-height,bounds.y+bounds.height-height-95)),
    webPreferences:{preload:path.join(__dirname,'result-preload.js'),sandbox:true,contextIsolation:true,nodeIntegration:false},
  });
  card=view;readBody=getBody;
  view.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  view.webContents.on('will-navigate',e=>e.preventDefault());
  view.once('closed',()=>{if(card===view)card=readBody=null;});
  view.loadFile(file).then(()=>{
    if(view!==card)return;
    if(!getBody())return close();
    view.webContents.send('result:body',getBody());
    view.showInactive();
  }).catch(()=>{if(card===view)close();});
}
ipcMain.handle('result:action',(event,action)=>{
  if (!card || event.sender!==card.webContents || event.senderFrame!==card.webContents.mainFrame ||
      event.senderFrame.url!==url)return false;
  if(action==='close')return close();
  const body=readBody();
  if(action!=='copy'||!body)return false;
  try { clipboard.writeText(body);return clipboard.readText().replace(/\r\n/g,'\n')===body; } catch {return false;}
});
return {open,close};
};
