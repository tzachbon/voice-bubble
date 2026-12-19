'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createFreefallExecution} = require('../src/freefall-execution');
const {runFreefall} = require('../src/freefall-bridge');

const request = 'Can you go to Chrome and open the Plex tab?';
const installed = {name:'chrome.exe',product:'Google Chrome',path:'C:\\Program Files\\Example\\chrome.exe'};
function fixture({task=request,app='Google Chrome',opened=true,names=['Mail','Plex','Calendar'],
  role='tab',group='Tab strip',registered=installed,ignore=false,alter}={}) {
  const window={id:'w-1',pid:7,process_instance:'original',app_name:registered.name,title:'Mail',visible:true,accessible:true,is_focused:true};
  let selected=0, generation=0;
  const effects=[];
  const command=async args=>{
    if(args[0]==='list-windows')return opened?[{...window}]:[];
    if(args[0]==='snapshot'){
      generation++;
      const children=names.map((name,i)=>({ref_id:'@s'+generation+':e'+i,role,name,value:'secret field contents',
        available_actions:['Select','SetFocus'],states:i===selected?['selected']:[]}));
      children.push({ref_id:'@s'+generation+':e99',role:'button',name:'Send',available_actions:['Click']});
      alter?.(children,generation);
      return {complete:true,tree:{role:'window',children:[{role:'tablist',name:group,children}]}};
    }
    effects.push(args);
    if(args[0]==='focus-window'){
      assert.deepEqual(args,['focus-window','--headed','--window-id',window.id]);
      if(!ignore)window.is_focused=true;
      return {focused:{...window,is_focused:true}};
    }
    if(args[0]==='launch'){
      assert.deepEqual(args,['launch',registered.path]);
      opened=true;
      return {window:{...window}};
    }
    assert.equal(args[0],'select');
    assert.ok(args[1].startsWith('@s'+generation+':e'));
    const id=Number(args[1].split(':e')[1]);
    assert.equal(args[2],names[id]);
    if(!ignore){selected=id;window.title=names[id];}
    return {done:true};
  };
  const execution=createFreefallExecution({app,task,command,resolveApp:async()=>registered,signal:new AbortController().signal});
  return {execution,effects,window,command,get selected(){return names[selected]}};
}

test('Freefall gets a choice of real tabs, independent of vendor, group and wording',async()=>{
  for(const opts of [{},{app:'Editor',registered:{name:'Editor.exe',product:'Editor'},group:'Workspace',
    task:'Could you bring the draft budget into view?',names:['Archive','Budget draft','Other']}]){
    const f=fixture(opts);
    const {controls}=await f.execution.observe();
    assert.equal(controls.length,3);
    assert.ok(!JSON.stringify(controls).includes('secret field contents'));
    const item=controls.find(c=>c.name===(opts.names||['','Plex'])[1]);
    assert.deepEqual(await f.execution.execute({action:'click',id:item.id}),{done:true});
    assert.equal(f.execution.result.outcome,'control verified');
    assert.equal(f.effects.length,1);
    assert.equal(f.selected,item.name);
  }
});

test('stale, forged, duplicate and unrelated selections cannot be reported as success',async()=>{
  for(const kind of ['stale','duplicate','wrong','refused','forged']){
    const f=fixture({app:'Chrome',ignore:kind==='refused',alter:(items,n)=>{
      if(kind==='stale'&&n===2)items[1].name='Private';
      if(kind==='duplicate')items[2].name='Plex';
    }});
    await assert.rejects(async()=>{
      const {controls}=await f.execution.observe();
      const choice=controls.find(c=>c.name===(kind==='wrong'?'Mail':'Plex'));
      await f.execution.execute({action:'click',id:kind==='forged'?99:choice?.id});
    });
    assert.equal(f.execution.result,undefined);
    assert.equal(f.effects.length,kind==='refused'?1:0);
  }
});

test('real Freefall can launch a registered app then choose a fresh tab in a simulated window', {skip:process.platform!=='win32'},async()=>{
  const f=fixture({opened:false});
  const inputs=[];
  await runFreefall({id:'generic-nav',task:request,observe:f.execution.observe,execute:f.execution.execute,
    ask:async messages=>{
      const input=messages.at(-1).content;
      inputs.push(input);
      if(inputs.length===1){assert.match(input,/launch|open/i);return 'press #1';}
      assert.match(input,/Plex/);assert.match(input,/Mail/);
      assert.doesNotMatch(input,/secret field contents/);
      return 'press #'+input.match(/#(\d+) tab "Plex"/)[1];
    }});
  assert.equal(inputs.length,2);
  assert.deepEqual(f.effects.map(a=>a[0]),['launch','select']);
  assert.equal(f.selected,'Plex');
});

test('a missing app never launches from quoted text or an unrelated goal',async()=>{
  for(const task of ['Type "open Chrome" into Composer','Switch to the Plex tab','Open another app']){
    const f=fixture({task,opened:false});
    await assert.rejects(f.execution.observe());
    assert.deepEqual(f.effects,[]);
  }
});

test('asking only to open an already-running app never chooses an unrelated control',async()=>{
  const f=fixture({app:'Chrome',task:'Open Chrome'});
  const {controls}=await f.execution.observe();
  assert.equal(controls.length,1);
  assert.ok((await f.execution.execute({action:'click',id:controls[0].id})).done);
  assert.deepEqual(f.effects,[]);
});

test('opening a background app or its selected tab verifies foreground independently',async()=>{
  for (const task of ['Open Chrome',request,'Open the Mail tab','Open the Mail tab in the background']) {
    const f=fixture({app:'Chrome',task});
    f.window.is_focused=false;
    const {controls}=await f.execution.observe();
    const choice=task===request ? controls[1] : controls[0];
    assert.ok((await f.execution.execute({action:'click',id:choice.id})).done);
    assert.deepEqual(f.effects.map(a=>a[0]),task===request ? ['select','focus-window'] :
      task.endsWith('background') ? [] : ['focus-window']);
  }
  const f=fixture({app:'Chrome',task:'Open the Mail tab',ignore:true});
  f.window.is_focused=false;
  const {controls}=await f.execution.observe();
  await assert.rejects(f.execution.execute({action:'click',id:controls[0].id}),/Unverified/);
  assert.equal(f.execution.result,undefined);
});

test('tabs in multiple windows stay bound to one window and ambiguous titles stop',async()=>{
  for (const duplicate of [false,true]) {
    const primary=fixture({app:'Chrome',names:['Inbox',duplicate?'Plex':'Music']});
    const second=fixture({app:'Chrome'});
    second.window.id='w-2';
    const executor=createFreefallExecution({app:'Chrome',task:request,command:async args=>{
      if(args[0]==='list-windows')return [{...primary.window},{...second.window}];
      if(args[0]==='snapshot')return (args.includes('w-2')?second:primary).command(args);
      return second.command(args);
    }});
    const {controls}=await executor.observe();
    const choice=controls.find(c=>c.name==='Plex');
    const select=()=>executor.execute({action:'click',id:choice?.id});
    if(duplicate)await assert.rejects(select);
    else assert.ok((await select()).done);
    assert.equal(second.effects.length,duplicate?0:1);
    assert.equal(primary.effects.length,0);
  }
});

test('only bounded navigation metadata crosses the planner boundary, with close matches retained',async()=>{
  const names=[...Array.from({length:65},(_,i)=>'Document '+i),'Plex Web','--activate','x'.repeat(201),'Send'];
  const f=fixture({app:'Chrome',names});
  const {controls}=await f.execution.observe();
  assert.equal(controls.length,50);
  assert.ok(controls.some(c=>c.name==='Plex Web'));
  assert.ok(!controls.some(c=>c.name==='--activate'||c.name==='Send'||c.name.length>200));
});

test('even an explicit launch is abandoned on a changed installed identity',async()=>{
  let queries=0;
  const effects=[];
  const execution=createFreefallExecution({app:'Chrome',task:request,command:async args=>{
    if(args[0]!=='list-windows')effects.push(args);
    return [];
  },resolveApp:async()=>++queries===1?installed:{...installed,path:'other.exe'}});
  const {controls}=await execution.observe();
  await assert.rejects(execution.execute({action:'click',id:controls[0].id}),/Window changed/);
  assert.deepEqual(effects,[]);
});
