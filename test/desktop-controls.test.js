'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {insertDraft,draftRequest} = require('../src/draft');
const {runAgent} = require('../src/agent');
const signal = new AbortController().signal;
const target = {id:'w-42',pid:22,process_instance:'proc',app_name:'T3 Code (Nightly).exe',visible:true,accessible:true};

function fixture(tree) {
  const actions=[];
  let n=0;
  return {actions,signal,progress(){},approve:async()=>true,command:async(args,value)=>{
    if (args[0]==='list-windows') return [target];
    if (args[0]==='snapshot') return {tree:{children:tree(++n,actions).map((node,i)=>({...node,ref_id:'@s'+n+':e'+i}))}};
    actions.push([args,value]);
  }};
}
test('Windows T3 split panes pin the focused composer through confirmation and ignore the UIA final newline',async()=>{
  for (const scenario of ['ok','focus lost','ambiguous','not empty','switched','readonly']) {
    const ctx=fixture((n,actions)=>['main','side'].map((name,i)=>({name:'Message '+name,role:'textfield',
      states:scenario==='readonly'?['readonly']:i || scenario==='ambiguous' || scenario==='focus lost' && n>1 ? []:['focused'],
      value:scenario==='not empty'?' \n':actions.length&&!i?'hello\n':'\n'})));
    if (scenario==='switched') ctx.approve=async()=>{target.title='changed';return true;};
    const result=insertDraft('hello',ctx);
    if (scenario==='ok') assert.match(await result,/unsent/);
    else await assert.rejects(result);
    assert.equal(ctx.actions.length,scenario==='ok'?1:0);
    delete target.title;
  }
});
test('T3 selection resolves a named radio again after approval, verifies the actual state and never submits',async()=>{
  const task='Select the option "Use the local voice" in T3';
  assert.deepEqual(draftRequest(task),{target:'option',label:'Use the local voice'});
  for(const scenario of ['ok','duplicate','cancel','button','stale','unchanged','disabled','single','already']){
    const ctx=fixture((n,actions)=>{
      const first={role:scenario==='button'?'button':'radiobutton',available_actions:['Click'],name:scenario==='stale'&&n>1?'Changed':'Use the local voice',
        states:scenario==='disabled'?['disabled']:scenario==='already'||actions.length&&scenario!=='unchanged'?['checked']:[]};
      return scenario==='single'?[first]:[first,{...first,name:scenario==='duplicate'?first.name:'Other voice',states:[]}];
    });
    ctx.approve=async()=>scenario!=='cancel';
    const result=insertDraft(null,{...ctx,option:'Use the local voice'});
    if (['ok','already'].includes(scenario)) assert.equal((await result).outcome,'control verified');
    else await assert.rejects(result);
    assert.deepEqual(ctx.actions.map(([cmd])=>cmd),['ok','unchanged'].includes(scenario)?[['click','@s2:e0']]:[]);
  }
});
test('generic Windows controls use live states and fresh refs after approval',async()=>{
  for(const scenario of ['focus','check','stale']){
    const ctx=fixture((n,actions)=>[{role:scenario==='focus'?'textfield':'checkbox',name:scenario==='stale'&&n>1?'Changed':'Control',
      states:actions.length?[scenario==='focus'?'focused':'checked']:[]}]);
    const replies=[{window:target.id},{action:scenario==='focus'?'focus':'check',ref:'@s1:e0'},{reply:'Done'}];
    const result=runAgent({mode:'act',task:'Use the control'}, {...ctx,ask:async()=>JSON.stringify(replies.shift()),
      command:async(args,v)=>args[0]==='list-windows'?[{...target,app_name:'Notes'}]:ctx.command(args,v)});
    if(scenario==='stale') await assert.rejects(result);
    else assert.equal((await result).outcome,'control verified');
    assert.deepEqual(ctx.actions.map(([cmd])=>cmd[1]),scenario==='stale'?[]:['@s2:e0']);
  }
});

test('the desktop helper uses SetValue for an empty supported composer and reads back the entire draft',async()=>{
  const text='Long draft. '.repeat(180).trim();
  const ctx=fixture((_,actions)=>[{role:'textfield',name:'Message Fixture',states:['focused'],
    available_actions:['SetValue','TypeText'],value:actions.length?text+'\n':'\n'}]);
  await insertDraft(text,ctx);
  assert.deepEqual(ctx.actions,[[['set-value','@s2:e0','--stdin'],text]]);
});

test('a changing page cannot turn an uncertain click into another attempt',async()=>{
  const ctx=fixture(n=>[{role:'button',name:'Next'},{role:'status',name:'clock',value:String(n)}]);
  const replies=[{window:target.id},{action:'click',ref:'@s1:e0'},{action:'click',ref:'@s3:e0'}];
  const attempt=runAgent({mode:'act',task:'Click Next'}, {...ctx,ask:async()=>JSON.stringify(replies.shift()),
    command:async(args,v)=>args[0]==='list-windows'?[{...target,app_name:'Notes'}]:ctx.command(args,v)});
  await assert.rejects(attempt,/Unverified/);
  assert.equal(ctx.actions.length,1);
});

test('same-name split composers cannot redirect an approved write when focus moves',async()=>{
  const ctx=fixture(n=>[0,1].map(i=>({role:'textfield',name:'Message',value:'\n',
    states:i===(n===1?0:1)?['focused']:[]})));
  await assert.rejects(insertDraft('private',ctx));
  assert.equal(ctx.actions.length,0);
});

test('a draft cannot silently become a send or an approval through the general planner',async()=>{
  for(const name of ['Send message','Submit','Approve once','Allow access','Grant permission']){
    const ctx=fixture(()=>[{role:'button',name}]);
    const replies=[{window:target.id},{action:'click',ref:'@s1:e0'}];
    await assert.rejects(runAgent({mode:'act',task:'Draft a message'}, {...ctx,ask:async()=>JSON.stringify(replies.shift()),
      command:async(args,v)=>args[0]==='list-windows'?[{...target,app_name:'Notes'}]:ctx.command(args,v)}));
    assert.deepEqual(ctx.actions,[]);
  }
});
