'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {localAgent}=require('../src/device');
const {codexTools}=require('../src/codex-tools');
const {orchestrator}=require('../src/orchestrator');
const win={skip:process.platform!=='win32'};
const answer='The team moved the launch to Thursday for keyboard testing.';
async function trial({app='Editor',route='Back to conversation',role='button',changed,stale,duplicate,uncertain,lateCancel,stop,hidden,task,screenOnly}={}){
  const settings={computer:true,voice:'codex',freefallProvider:'ollama',handsFree:true,routineActions:!screenOnly,allowDuringGames:true};
  const actions=[],cards=[],voice=[];
  let page='settings',reads=0,shots=0,inferences=0;
  const window={id:'w-45',pid:120,process_instance:'one',app_name:app+'.exe',title:'Settings',visible:true,accessible:true,minimized:false};
  const lane=()=>localAgent({app:{isPackaged:false},screen:{getDisplayMatching:()=>({id:1})},nativeImage:{
    createFromBuffer:data=>({isEmpty:()=>false,getSize:()=>({width:600,height:300}),toJPEG:()=>Buffer.from(data)})}},
    {getBounds:()=>({})},settings,()=>true,{
      withRestore:(signal,fn)=>runtime.withRestore(signal,fn),
      command:async (args,_,beforeDispatch)=>{
        if(args[0]==='click' && lateCancel)runtime.cancel(runtime.status().active.id);
        await beforeDispatch?.();
        if(args[0]==='list-windows')return [{...window}];
        actions.push(args[0]);
        if(args[0]==='screenshot'){shots++;return {format:'png',data:Buffer.from(page).toString('base64')};}
        if(args[0]==='snapshot'){
          reads++;
          const button={name:stale&&reads>1?'Submit':route,role,available_actions:['Click'],ref_id:'@s'+reads+':e1'};
          if(changed)window.process_instance='two';
          if(stop)runtime.cancel(runtime.status().active.id);
          const panel={role:'window',name:'Settings',children:[button,...(duplicate?[{...button,ref_id:'@s2:e3'}]:[])]};
          return {complete:true,tree:{role:'window',name:app,children:[
            {ref_id:'@s7:e5',role:'button',name:'Close',available_actions:['Click']},
            {role:'document',children:[panel]}]}};
        }
        if(args[0]==='click'){
          assert.equal(args[1],'@s2:e1');
          if(uncertain)throw Error('Unverified');
          if(!hidden){page='conversation';window.title='Current conversation';}
          return {};
        }
        throw Error('unexpected operation');
      },
      freefall:{canRunFreefall:()=>true,runFreefall:require('../src/freefall-bridge').runFreefall,askFreefall:async({messages})=>{
        inferences++;
        const content=messages.at(-1).content;
        assert.ok(content[0].text.includes('conversation'));
        const frame=Buffer.from(content[1].image_url.url.split(',')[1],'base64').toString();
        return frame==='conversation'?answer:'[unreadable] Settings is covering the conversation.';
      }},
    });
  const worker=lane(),runtime=orchestrator({worker,read:lane()});
  const tools=codexTools(worker,settings,()=>true,(_,mode,outcome,detail)=>{if(outcome)cards.push(detail?.text);},null,runtime);
  tools.setAppendText(text=>voice.push(text));
  const result=await tools.run('brief',task||'Look at '+app+' and summarize the conversation',app,{awaitFindings:true});
  tools.cancel();runtime.close();
  return {result,actions,cards,shots,inferences};
}
test('bundled Freefall recovers a hidden conversation and verifies a fresh frame in two apps',win,async()=>{
  for(const options of [{app:'T3 Code (Nightly)',route:'Close'},{app:'Editor',route:'Close settings'}]){
    const r=await trial(options);
    assert.deepEqual(r.actions,['snapshot','screenshot','snapshot','click','screenshot']);
    assert.ok(r.result.ok && r.result.text.includes(answer));
    assert.deepEqual(r.cards,[answer]);
    if(options.route==='Close')assert.equal(r.inferences,1);
  }
});
test('a read never accepts an unsafe, ambiguous, stale, cancelled or unapproved route',win,async()=>{
  for(const options of [{route:'Send'},{route:'Delete conversation'},{role:'edit'},{stale:true},{duplicate:true},{changed:true},{stop:true},{lateCancel:true},{screenOnly:true}]){
    const r=await trial(options);
    assert.equal(r.result.ok,false);
    assert.ok(!r.actions.includes('click'),JSON.stringify(options));
  }
});
test('uncertain navigation and unchanged screenshots are not replayed or reported as success',win,async()=>{
  for(const options of [{uncertain:true},{hidden:true}]){
    const r=await trial(options);
    assert.equal(r.result.ok,false);
    assert.equal(r.actions.filter(a=>a==='click').length,1);
    assert.ok(r.shots<=2);
  }
});
