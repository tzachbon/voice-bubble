'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {localAgent}=require('../src/device');
const {codexTools}=require('../src/codex-tools');
const win={skip:process.platform!=='win32'};
const t3={app_name:'T3 Code (Nightly).exe',id:'w-42',pid:25,process_instance:'instance-A',visible:true,accessible:true,minimized:false,title:'Project'};
const other={...t3,id:'w-99',app_name:'Other.exe',title:'T3 Code (Nightly)'};
const task='Look at T3 and summarize the conversation';
const answer='They agreed to test the editor before release.';

async function inspect({app='T3 Code (Nightly)',mode='brief',goal,first=[other,t3],second=first,reply=answer,broken=false}={}){
  const calls=[],spoken=[],done=Promise.withResolvers();
  const settings={voice:'codex',computer:true,freefallProvider:'9router',handsFree:true,routineActions:true,allowDuringGames:true};
  let lookups=0;
  const agent=localAgent({app:{isPackaged:false},screen:{getDisplayMatching:()=>({id:1})},
    nativeImage:{createFromBuffer:png=>({isEmpty:()=>!png.length,getSize:()=>({width:640,height:360}),toJPEG:()=>Buffer.from('target pixels')})},
    desktopCapturer:{getSources:async()=>{calls.push('unscoped capture');return [];}}},
    {getBounds:()=>({})},settings,()=>true,{
    command:async args=>{
      calls.push(args.join(' '));
      if(args[0]==='list-windows')return lookups++?second:first;
      if(args.join(' ')==='screenshot --window-id w-42')return {format:'png',data:broken?'':Buffer.from('png').toString('base64')};
      throw Error('Unexpected desktop action');
    },
    screenContext:{capture(){calls.push('foreground');throw Error('No display');}},
    freefall:{canRunFreefall:()=>true,runFreefall:async({ask,brief})=>{
      assert.equal(brief,true);
      return {findings:await ask([{role:'user'}])};
    },askFreefall:async({messages})=>{
      const content=messages.at(-1).content;
      assert.equal(content[0].text,task);
      assert.equal(Buffer.from(content[1].image_url.url.split(',')[1],'base64').toString(),'target pixels');
      calls.push('provider');
      return reply;
    }}});
  const voice=codexTools(agent,settings,()=>true,(_,type,outcome,detail)=>{if(outcome)done.resolve({outcome,detail});});
  voice.setAppendText(text=>spoken.push(text));
  const ticket=await voice.run(mode,task,app,{goal});
  assert.ok(ticket.ok);
  const result=await done.promise;
  voice.cancel();agent.end();
  return {...result,calls,spoken};
}

test('named conversation uses one bound window and delivers findings through voice and the card',win,async()=>{
  for(const opts of [{},{app:'T3 Code Nightly'},{app:'Titri'},{app:'Current window'},{app:'T3',mode:'act',goal:'app'},{app:'T3 Code Nightly',mode:'act',goal:'other'}]){
    const result=await inspect(opts);
    assert.equal(result.outcome,'task complete',JSON.stringify({opts,result}));
    assert.deepEqual(result.calls,['list-windows','screenshot --window-id w-42','list-windows','provider']);
    assert.equal(result.detail.text,answer);
    assert.equal(result.spoken.length,1);
    assert.ok(result.spoken[0].includes(answer));
  }
});

test('uncertain app identity never falls through to a display or another app',win,async()=>{
  for(const options of [{first:[other]},{first:[t3,{...t3,id:'w-43'}]},{first:[{...t3,process_instance:undefined}]},
    {first:[{...t3,minimized:true}]},{second:[{...t3,pid:77}]},{second:[{...t3,process_instance:'instance-B'}]},
    {second:[{...t3,accessible:false}]},{second:[{...t3,title:'Other thread'}]},{broken:true}]){
    const {outcome,calls}=await inspect(options);
    assert.notEqual(outcome,'task complete');
    assert.ok(calls.every(c=>['list-windows','screenshot --window-id w-42'].includes(c)),JSON.stringify(calls));
  }
});

test('a repeated question or unreadable conversation never becomes a summary',win,async()=>{
  for(const reply of ['You asked me to '+task,'[unreadable] Bring the conversation into view.']){
    const result=await inspect({reply});
    assert.ok(result.calls.includes('provider'));
    assert.equal(result.outcome,'unverified');
    assert.equal(result.detail.text,undefined);
  }
});
