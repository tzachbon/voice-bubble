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
      ()=>true,{plan,checkAccess:async()=>{},appWindow:async()=>hwnd});
    return session.request(session.token,{id:'a'.repeat(32),mode:'view',task,detailed:true});
  };
  await ask('Can you see my screen?');
  await ask('I want you to look at my T3 Code application', '42');
  await ask('Open T3 and take a look inside','42');
  assert.equal((await ask('Open T3 and summarize what is happening',null)).outcome,'window unavailable');
  for (const id of [null,'999']) assert.equal((await ask('Look at T3',id)).outcome,'window unavailable');
  assert.deepEqual(received,['right','window:42:0','window:42:0']);
});

test('Freefall never sends the display or a stale window for an explicitly named app', {skip:process.platform!=='win32'},async()=>{
  const sent=[],captures=[];
  const settings={voice:'codex',computer:true,freefallProvider:'ollama',handsFree:true,allowDuringGames:true};
  const agent=localAgent({app:{isPackaged:false},screen:{getDisplayMatching:()=>({id:1})},
    desktopCapturer:{getSources:async({types})=>{
      captures.push(...types);
      return [{display_id:'1',id:'window:42:0',thumbnail:{isEmpty:()=>false,toJPEG:()=>Buffer.from('private')}}];
    }}},{getBounds:()=>({})},settings,()=>true,{
      appWindow:async()=>ids.shift(),
      freefall:{canRunFreefall:()=>true,runFreefall:async({ask})=>({findings:await ask([{role:'user'}])}),
        askFreefall:async()=>{sent.push(true);return 'Summary';}},
    });
  let ids=[null,'42:3:100','42:3:101'];
  for(const id of ['a','b']){
    const result=await agent.request(agent.token,{id:id.repeat(32),mode:'view',brief:true,app:'T3',delegated:true,detailed:true,task:'What is happening here?'});
    assert.equal(result.outcome,'window unavailable');
  }
  assert.deepEqual(captures,['window']);
  assert.deepEqual(sent,[]);
});

test('window capture overlaps Freefall startup and remains bound to the approved app', {skip:process.platform!=='win32'},async()=>{
  const settings={voice:'codex',computer:true,freefallProvider:'ollama',handsFree:true,allowDuringGames:true};
  const events=[];
  const {promise,resolve}=Promise.withResolvers();
  const agent=localAgent({app:{isPackaged:false},screen:{getDisplayMatching:()=>({id:1})},
    desktopCapturer:{getSources:async({types})=>{
      events.push(...types);
      await promise;
      return [{id:'window:42:0',thumbnail:{isEmpty:()=>false,toJPEG:()=>Buffer.from('test')}}];
    }}},{getBounds:()=>({})},settings,()=>true,{
      appWindow:async(_,name)=>{events.push(name);return '42:11:99';},
      freefall:{canRunFreefall:()=>true,runFreefall:async({ask})=>{
        events.push('worker');
        return {findings:await ask([{role:'user'}])};
      },askFreefall:async()=>{events.push('provider');return 'Summary';}},
    });
  const request=agent.request(agent.token,{id:'d'.repeat(32),mode:'view',brief:true,app:'Editor',delegated:true,detailed:true,task:'What is visible?'});
  await new Promise(done=>setImmediate(done));
  resolve();
  assert.ok(events.includes('worker')&&events.includes('window')&&!events.includes('provider'));
  assert.equal((await request).outcome,'task complete');
  assert.deepEqual(events.filter(e=>e!=='worker'),['Editor','window','Editor','provider']);
});
