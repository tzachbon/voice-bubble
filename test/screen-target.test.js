'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { localAgent } = require('../src/device');

test('one intended source reaches vision, never another display when T3 is missing', async () => {
  const source = (id, display_id) => ({id,display_id,thumbnail:{isEmpty:()=>false,toJPEG:()=>Buffer.from(id)}});
  const screen = {getDisplayMatching:()=>({id:1}),getCursorScreenPoint:()=>({x:2100,y:200}),
    getDisplayNearestPoint:p=>({id:p.x>2000?2:1})};
  const desktopCapturer = {getSources:async({types})=>types[0]==='window'
    ? [source('window:23:0'),source('window:42:0')] : [source('wrong','1'),source('right','2')]};
  const received = [];
  const plan = {infer:async(_, {input})=>{
    received.push(Buffer.from(input[1].content[1].image_url.split(',')[1],'base64').toString());
    return 'Mock reply';
  }};
  const ask = (task, hwnd) => {
    const session = localAgent({app:{isPackaged:false},screen,desktopCapturer},{getBounds:()=>({})},
      {computer:true,planComputer:true,planModel:'test',handsFree:true,serverUrl:'https://voice.example/'},
      ()=>true,{plan,checkAccess:async()=>{},t3Window:async()=>hwnd});
    return session.request(session.token,{id:'a'.repeat(32),mode:'view',task,detailed:true});
  };
  await ask('Can you see my screen?');
  await ask('I want you to look at my T3 Code application', '42');
  for (const id of [null,'999']) assert.equal((await ask('Look at T3',id)).outcome,'window unavailable');
  assert.deepEqual(received,['right','window:42:0']);
});
