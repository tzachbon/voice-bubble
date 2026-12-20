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
    inputClock:()=>({stamp:async()=>null,stop(){}}),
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

async function minimizedRead({takeover,changed,failed,abort,screenOnly,implicit,focusLost,uncertain,noClock,workerFails,foreignFocus,reused,request=task,inspectionGoal}={}){
  const actions=[],settings={voice:'codex',computer:true,freefallProvider:'9router',handsFree:true,routineActions:!screenOnly,allowDuringGames:true};
  const row={...t3,minimized:true,is_focused:false};
  let input=12, verified=false;
  const agent=localAgent({app:{isPackaged:false},screen:{getDisplayMatching:()=>({id:1})},
    nativeImage:{createFromBuffer:()=>({isEmpty:()=>false,getSize:()=>({width:640,height:360}),toJPEG:()=>Buffer.from('image')})}},
    {getBounds:()=>({})},settings,()=>true,{
      inputClock:()=>({stamp:async()=>noClock?null:({input,foreground:row.is_focused?42:foreignFocus&&!row.minimized?77:99}),stop(){}}),
      command:async (args,_,beforeDispatch)=>{
        await beforeDispatch?.();
        if(args[0]==='list-windows'){
          if(reused && verified)row.process_instance='new owner';
          if(actions.includes('screenshot --window-id w-42'))verified=true;
          return [{...row},other];
        }
        actions.push(args.join(' '));
        if(args[0]==='restore'){row.minimized=false;row.is_focused=!foreignFocus;if(uncertain)throw Error('Unverified');return {};}
        if(args[0]==='minimize'){row.minimized=true;return {};}
        if(args[0]==='screenshot'){
          if(takeover)input++;
          if(focusLost)row.is_focused=false;
          if(changed)row.process_instance='replacement';
          if(abort)agent.cancel();
          if(failed)throw Error('No display');
          return {format:'png',data:'UE5H'};
        }
        throw Error('unexpected');
      },
      freefall:{canRunFreefall:()=>true,runFreefall:async({ask})=>{
          if(workerFails)throw Error('Freefall unavailable');
          return {findings:await ask([{role:'user'}])};
        },
        askFreefall:async()=>{actions.push('provider');return answer;}},
    });
  const result=await agent.request(agent.token,{id:'b'.repeat(32),mode:'view',delegated:true,brief:true,detailed:true,
    task:implicit?'Give a status update':request,app:implicit?'Current window':'T3 Code (Nightly)',inspectionGoal});
  // A failed worker leaves the voice session open. No detached capture may change focus.
  if(workerFails)await new Promise(resolve=>setImmediate(resolve));
  agent.end();
  return {actions,result};
}
const restore='restore --headed --window-id w-42',shot='screenshot --window-id w-42',hide='minimize --headed --window-id w-42';
test('named minimized app is restored only for capture and minimized before inference',win,async()=>{
  const {actions,result}=await minimizedRead({});
  assert.deepEqual(actions,[restore,shot,hide,'provider']);
  assert.equal(result.outcome,'task complete');
});
test('takeover preserves the window and replacement prevents capture delivery',win,async()=>{
  assert.deepEqual((await minimizedRead({takeover:true})).actions,[restore,shot,'provider']);
  assert.deepEqual((await minimizedRead({changed:true})).actions,[restore,shot]);
});
test('cancellation and failed capture clean up without retrying or sending',win,async()=>{
  for(const opts of [{failed:true},{abort:true}])assert.deepEqual((await minimizedRead(opts)).actions,[restore,shot,hide]);
});
test('screen access alone and unnamed reads never change window state',win,async()=>{
  for(const opts of [{screenOnly:true},{implicit:true}])assert.deepEqual((await minimizedRead(opts)).actions,[]);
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

test('temporary restore needs explicit scope, an input clock and a functioning worker',win,async()=>{
  for(const opts of [{inspectionGoal:async()=>null},{inspectionGoal:async()=>task+' in background only'},
      {noClock:true},{workerFails:true},{request:'Summarize the conversation'},
      {request:'Look at T3 without restoring it'},{request:'Read T3 without bringing it forward'}]){
    const {actions}=await minimizedRead(opts);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(actions,[]);
  }
  assert.deepEqual((await minimizedRead({focusLost:true})).actions,[restore,shot,'provider']);
  assert.deepEqual((await minimizedRead({reused:true})).actions,[restore,shot,'provider']);
  assert.deepEqual((await minimizedRead({foreignFocus:true})).actions,[restore]);
  assert.deepEqual((await minimizedRead({uncertain:true})).actions,[restore,hide]);
});
