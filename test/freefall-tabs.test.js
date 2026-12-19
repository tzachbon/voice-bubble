'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {localAgent}=require('../src/device');
const {runFreefall}=require('../src/freefall-bridge');
const {createFreefallExecution}=require('../src/freefall-execution');
const {siteTab}=require('../src/site-tab');

const request='Can you open Chrome with the Plex tab';
function fixture(names=['Mail','Plex'],task=request) {
  const window={id:'w-5',app_name:'chrome.exe',title:'Mail',is_focused:false,visible:true,accessible:true,pid:3,process_instance:'windows-proc-v1:1234:5'};
  const actions=[], calls=[];
  const rows=names.map((name,i)=>({name,window:window.id,key:'42.'+i,selected:i===0}));
  const command=async args=>{
    calls.push(args[0]);
    if(args[0]==='list-windows')return [{...window}];
    if(args[0]==='snapshot')return {tree:{role:'window',children:Array.from({length:500},(_,i)=>({
      role:'tab',name:'Other '+i,ref_id:'@s1:e'+i,available_actions:['Select']}))}};
    if(args[0]==='focus-window'){window.is_focused=true;actions.push('focus');return {};}
    throw Error('Unexpected desktop command');
  };
  const tabs=async (targets,choice)=>{
    assert.equal(targets[0].id,window.id);
    if(choice){
      actions.push('select');
      const item=rows.find(r=>r.key===choice.key);
      if(!item||item.name!==choice.name)throw Error('Window changed');
      item.selected=true;window.title=item.name;
      return {...item};
    }
    return rows.map(row=>({...row}));
  };
  const execution=createFreefallExecution({app:'Chrome',task,command,tabs});
  return {window,actions,calls,command,tabs,rows,execution};
}

test('a named tab beyond 500 controls uses the bundled worker without a full tree or model round trip',
  {skip:process.platform!=='win32'},async()=>{
    const f=fixture();
    const settings={voice:'codex',computer:true,freefallProvider:'9router',handsFree:true,routineActions:true,allowDuringGames:true};
    let plans=0,workers=0;
    const session=localAgent({app:{isPackaged:false},screen:{getDisplayMatching:()=>({})}},{getBounds:()=>({})},settings,()=>true,{
      command:f.command,tabs:f.tabs,freefall:{canRunFreefall:async()=>true,
        runFreefall:args=>{workers++;return runFreefall(args);},askFreefall:async()=>{plans++;return 'done "blocked"';}}
    });
    const result=await session.request(session.token,{id:'a'.repeat(32),mode:'act',task:request,app:'Chrome',delegated:true,detailed:true});
    session.end();
    assert.equal(result.outcome,'control verified');
    assert.equal(workers,1);
    assert.equal(plans,0);
    assert.deepEqual(f.actions,['select','focus']);
    assert.ok(!f.calls.includes('snapshot'));
  });

test('a site can be identified with a completely unrelated page title outside the planner limit',async()=>{
  const title='Movie night • 2026';
  const page={url:'https://app.plex.tv/view?private=never-send',title,targetId:'abc',type:'page'};
  const names=[...Array.from({length:60},(_,i)=>'Document '+i),title];
  const f=fixture(names);
  const tab=siteTab([page],request);
  assert.deepEqual(tab,{targetId:'abc',title,host:'app.plex.tv'});
  const execution=createFreefallExecution({app:'Chrome',task:request,command:f.command,tabs:f.tabs,site:async()=>tab});
  const {controls,press}=await execution.observe();
  assert.equal(controls.find(c=>c.id===press).name,title);
  assert.doesNotMatch(JSON.stringify(controls),/plex\.tv|never-send/);
  assert.ok((await execution.execute({action:'click',id:press})).done);
  assert.deepEqual(f.actions,['select','focus']);
  assert.equal(f.window.title,title);
  assert.equal(siteTab([{...page,url:'https://plex.example.org/path'}],request),null);
  assert.equal(siteTab([{...page,url:'https://example.org/?site=plex.tv'}],request),null);
  assert.equal(siteTab([{...page,url:'https://www.amazon.co.uk/'}],'Open the Amazon tab').title,title);
  assert.equal(siteTab([{...page,url:'https://plex.example.co.uk/'}],request),null);
  assert.throws(()=>siteTab([page,{...page,title:'Other'}],request),/Ambiguous/);
  assert.throws(()=>siteTab([page,{...page,url:'https://other.test/'}],request),/Ambiguous/);
});

test('asking whether a tab is open never activates it',async()=>{
  for(const task of ['Check whether the Plex tab is open without switching tabs','Is the Plex tab open?',
    'Do not switch to the Plex tab','Tell me if the Plex tab is open','Read the Plex tab in the background']){
    const f=fixture(undefined,task);
    await assert.rejects(f.execution.observe(),/No action/);
    assert.deepEqual(f.actions,[]);
  }
});

test('an authorized site that changed identity, vanished or became ambiguous cannot target a different tab',async()=>{
  for(const kind of ['stale','gone','duplicate','refused','no match']){
    const f=fixture(kind==='duplicate'?['A','A']:['A','B']);
    let reads=0;
    const site=async()=>{
      reads++;
      if(reads>1&&kind==='gone')return null;
      return {targetId:reads>1&&kind==='stale'||reads===3&&kind==='refused'?'new':'old',
        title:kind==='no match'?'C':'A',host:'app.plex.tv'};
    };
    const execution=createFreefallExecution({app:'Chrome',task:request,command:f.command,tabs:f.tabs,site});
    await assert.rejects(async()=>{
      const {press}=await execution.observe();
      await execution.execute({action:'click',id:press});
    });
    assert.equal(execution.result,undefined);
    assert.equal(f.actions.length,kind==='refused'?2:0);
  }
});

test('duplicate titles, changed process and failed readback cannot produce success or replay',async()=>{
  for (const kind of ['duplicate','stale','refused','changed']){
    const f=fixture(kind==='duplicate'?['Plex','Plex']:undefined);
    const execution=createFreefallExecution({app:'Chrome',task:request,command:f.command,tabs:async(...args)=>{
      const data=await f.tabs(...args);
      return args[1]&&kind==='refused'?{...data,selected:false}:data;
    }});
    const {controls}=await execution.observe();
    if(kind==='stale')f.window.process_instance='different';
    if(kind==='changed')f.rows[1].name='Other';
    const action={action:'click',id:controls[1].id};
    await assert.rejects(execution.execute(action));
    await assert.rejects(execution.execute(action));
    assert.equal(execution.result,undefined);
    assert.deepEqual(f.actions,['duplicate','stale'].includes(kind)?[]:['select']);
  }
});

test('a semantic tab request still goes to the selected planner', {skip:process.platform!=='win32'},async()=>{
  const task='Show me the tab with this month’s accounts';
  const f=fixture(['Mail','June budget'],task);
  let asked=0;
  await runFreefall({id:'semantic-tab',task,observe:f.execution.observe,execute:f.execution.execute,
    ask:async messages=>{
      asked++;
      assert.match(messages.at(-1).content,/June budget/);
      return 'press #2';
    }});
  assert.equal(asked,1);
  assert.deepEqual(f.actions,['select','focus']);
});

test('a cancelled tab lookup never selects or focuses anything',async()=>{
  const f=fixture();
  const controller=new AbortController();
  const execution=createFreefallExecution({app:'Chrome',task:request,command:f.command,signal:controller.signal,
    tabs:async(...args)=>{controller.abort();return f.tabs(...args);}});
  await assert.rejects(execution.observe(),{name:'AbortError'});
  assert.deepEqual(f.actions,[]);
});
