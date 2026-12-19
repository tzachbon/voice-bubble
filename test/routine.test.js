'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {localAgent}=require('../src/device');
const {codexTools}=require('../src/codex-tools');
const {preferences}=require('../src/logic');
const config={planComputer:true,computer:true,voice:'codex',handsFree:true,routineActions:true,allowDuringGames:true};
function setup({settings=config,app='Editor',tree,action,approve=true}={}) {
  const actions=[],prompts=[],requests=[];
  let reads=0;
  const command=async([op,ref,stdin],value)=>{
    if(op==='list-windows') return [{id:'w-1',pid:45,process_instance:'p',app_name:app+'.exe',title:'Window',accessible:true,visible:true}];
    if(op==='snapshot'){
      const children=tree(++reads,actions).map((n,i)=>({...n,ref_id:'@s'+reads+':e'+i}));
      return {tree:{children}};
    }
    actions.push([op,ref,stdin,value]);
  };
  const electron={app:{},screen:{getDisplayMatching:()=>({})},dialog:{showMessageBox:async(_,q)=>{
    prompts.push(q.message);return {response:approve?1:0};
  }}};
  const session=localAgent(electron,{getBounds:()=>({})},settings,()=>true,{command,
    plan:{infer:async(_,input)=>{
      const data=JSON.parse(input.input.at(-1).content);
      if(data.windows){requests.push(data.task);return JSON.stringify({window:'w-1'});}
      return JSON.stringify(await action(data.controls,actions));
    }},
    writeNote:async()=>{actions.push(['writeNote']);return 'saved';}});
  const tools=codexTools(session,settings,()=>true,()=>{});
  return {actions,prompts,requests,run:tools.run,cancel:tools.cancel};
}
const field={role:'textfield',name:'Control computer',available_actions:['SetValue','SetFocus'],value:''};
test('the voice tool delegates the complete instruction and never interprets literal words as a note',async()=>{
  for(const task of ['In the Control computer input type open notebook','Type "open notebook" in the "Control computer" field',
    'Click Control computer and type open notebook']){
    const f=setup({tree:(_,actions)=>[{...field,value:actions[0]?.[3]??'\n'}],
      action:items=>({action:'type',ref:items[0].ref,text:'open notebook'})});
    const r=await f.run('act',task);
    assert.equal(r.ok,true,r.text);
    assert.deepEqual(f.requests,[task]);
    assert.deepEqual(f.actions,[['set-value','@s2:e0','--stdin','open notebook']]);
    assert.deepEqual(f.prompts,[]);
  }
});
test('routine Codex actions require explicit local opt-in, existing screen consent is insufficient',async()=>{
  assert.equal(preferences({...config,routineActions:undefined}).routineActions,false);
  for(const key of ['computer','handsFree'])assert.equal(preferences({...config,[key]:false}).routineActions,false);
  for(const voice of ['live','self'])assert.equal(preferences({...config,voice}).routineActions,false);
  for(const routineActions of [false,true]){
    const f=setup({settings:{...config,routineActions},app:'T3 Code',approve:false,
      tree:(_,a)=>[{...field,name:'Message Main',value:a[0]?.[3]??''}]});
    assert.equal((await f.run('t3_draft','Hello')).ok,routineActions);
    assert.equal(f.prompts.length,routineActions?0:1);
    assert.equal(f.actions.length,routineActions?1:0);
  }
});
test('unrelated clicks, approvals and submissions cannot bypass consent',async()=>{
  for(const name of ['Send','Approve','Run']){
    const f=setup({approve:false,tree:()=>[{role:'button',name}],action:items=>({action:'click',ref:items[0].ref,routine:true})});
    const reply=await f.run('act','Type a draft');
    assert.equal(reply.ok,false);
    assert.equal(f.prompts.length,name==='Run'?1:0);
    assert.equal(f.actions.length,0);
  }
});
test('T3 requires a unique thread row, rechecks it and verifies the destination composer, never the clicked button',async()=>{
  for(const scenario of ['ok','stale','duplicate','outside','no effect','denied']){
    const f=setup({app:'T3 Code (Nightly)',settings:{...config,routineActions:scenario!=='denied'},approve:false,
      action:(items,a)=>a.length?{reply:'done'}:{action:'click',ref:items.find(i=>i.role==='button').ref},tree:(n,a)=>{
        const row={role:'button',name:'Chief-of-Staff Orchestrator, No project',available_actions:['Click'],ref_id:'@s'+n+':e7'};
        const group={role:'group',name:scenario==='outside'?'Messages':'Threads',children:[row]};
        if(scenario==='duplicate')group.children.push({...row,ref_id:'@s1:e8'});
        if(scenario==='stale'&&n>1)row.name='Unrelated, No project';
        return [group,{...field,name:a.length&&scenario!=='no effect'?'Message Chief-of-Staff Orchestrator':'Message Other'}];
      }});
    const result=await f.run('act','Switch to chief of staff orchestrator in T3');
    assert.equal(result.ok,scenario==='ok',scenario);
    assert.deepEqual(f.actions.map(a=>a.slice(0,2)),['ok','no effect'].includes(scenario)?[['click','@s2:e7']]:[]);
    assert.equal(f.prompts.length,scenario==='denied'?1:scenario==='outside'?1:0);
  }
});
test('exact field operations fail closed on stale, duplicate, protected or populated targets',async()=>{
  for(const scenario of ['busy','changed','protected','disabled','duplicate','readonly','no effect','unknown','partial','focus','ok']){
    const f=setup({app:'Editor',approve:false,action:(items,a)=>a.length?{reply:'done'}:{action:scenario==='focus'?'focus':'type',text:'open notebook',ref:items[0].ref},tree:(n,a)=>{
      const item={...field,name:'Title'};
      if(scenario==='unknown')delete item.value;
      if(scenario==='partial'&&a.length)item.value='open notebook extended';
      if(['protected','disabled','readonly'].includes(scenario))item.states=[scenario];
      if(scenario==='busy'||scenario==='changed'&&n>1)item.value='existing';
      if(scenario==='duplicate')return [item,item];
      if(a.length&&scenario==='focus')item.states=['focused'];
      if(a.length&&scenario==='ok')item.value=a[0][3];
      return [item];
    }});
    const r=await f.run('act',scenario==='focus'?'Focus Title in Editor':'Type open notebook into Title in Editor');
    assert.equal(r.ok,['focus','ok'].includes(scenario),scenario);
    assert.equal(f.actions.length,['focus','ok','no effect','partial'].includes(scenario)?1:0);
    assert.ok(f.actions.every(a=>a[0]===(scenario==='focus'?'focus':'set-value')));
  }
});
test('other apps switch only selected-state chat rows inside their chat list',async()=>{
  const f=setup({app:'Chat',action:(items,a)=>a.length?{reply:'done'}:{action:'click',ref:items.find(i=>i.name==='Design').ref},tree:(n,a)=>[{role:'list',name:'Conversations',children:[
    {ref_id:'@s'+n+':e7',role:'listitem',name:'Design',available_actions:['Click'],states:a.length?['selected']:[]}
  ]}]});
  assert.ok((await f.run('act','Switch to Design in Chat')).ok);
  assert.deepEqual(f.actions.map(a=>a[0]),['click']);
});
test('a cancelled goal never executes a late model decision',async()=>{
  const f=setup({tree:()=>[field],action:items=>{
    f.cancel();
    return {action:'type',ref:items[0].ref,text:'open notebook'};
  }});
  assert.equal(await f.run('act','Type open notebook in Control computer'),undefined);
  assert.deepEqual(f.actions,[]);
});
test('an option with the same label as a chat cannot inherit navigation permission',async()=>{
  const f=setup({app:'T3 Code',approve:false,tree:()=>[
    {role:'group',name:'Threads',children:[{role:'button',name:'Design, No project',ref_id:'@s1:e7',available_actions:['Click']}]},
    {role:'radio',name:'Design',available_actions:['Click']}
  ],action:items=>({action:'click',ref:items.find(i=>i.role==='radio').ref})});
  assert.equal((await f.run('act','Switch to Design in T3')).ok,false);
  assert.equal(f.prompts.length,1);
  assert.deepEqual(f.actions,[]);
});
test('one delegated goal can switch conversations and draft in the new composer',async()=>{
  const f=setup({app:'T3 Code',approve:false,tree:(n,a)=>[
    {role:'group',name:'Threads',children:[{role:'button',name:'Design, No project',ref_id:'@s'+n+':e7',available_actions:['Click']}]},
    {...field,name:a.length?'Message Design':'Message Main',value:a[1]?.[3]??''}
  ],action:(items,a)=>a.length ? {action:'type',ref:items.find(i=>i.name==='Message Design').ref,text:'hello'}
    : {action:'click',ref:items.find(i=>i.role==='button').ref}});
  const result=await f.run('act','Switch to Design and type hello in Message Design');
  assert.equal(result.ok,true,result.text);
  assert.deepEqual(f.actions.map(a=>a[0]),['click','set-value']);
  assert.equal(f.actions[1][3],'hello');
  assert.deepEqual(f.prompts,[]);
});
