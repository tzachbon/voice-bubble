'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {runInNewContext}=require('node:vm');
const {localAgent}=require('../src/device');
const {codexTools}=require('../src/codex-tools');
const {workingDrafts}=require('../src/working-drafts');
const supported={skip:!['win32','darwin'].includes(process.platform)};

const body='שלום "blue comet" & + \\ $1';
function fixture(options={}) {
  const page={type:'page',tabId:'t1',targetId:'first',title:'YouTube',url:'https://www.youtube.com/watch?v=1'};
  const settings={voice:'codex',computer:true,freefallProvider:'9router',handsFree:true,routineActions:true,allowDuringGames:true};
  const calls=[],events=[],writes=[],drafts=workingDrafts(()=>{});
  class Input {
    constructor(){this.isConnected=true;this.type='text';this.value='';}
    get value(){return this.text;}
    set value(x){
      if(x)writes.push(x);
      this.text=options.revert?'':x;
    }
    getAttribute(k){return k==='role'?'combobox':k==='aria-label'?'Search':null;}
    matches(){return !!this.disabled;}
    closest(){return null;}
    checkVisibility(){return true;}
    getBoundingClientRect(){return {width:120,height:25};}
    dispatchEvent(e){events.push(e.type);if(e.type==='input')events.push('auto-submit');}
  }
  const fields=[new Input()];
  const context={location:{href:page.url},document:{title:page.title,querySelectorAll:()=>fields},
    HTMLInputElement:Input,Event,InputEvent:Event,setTimeout};
  let bindings=0;
  const reader={list:async()=>options.pages||[page],close(){calls.push('close');},
    bind:async()=>{calls.push('bind');return options.changed && ++bindings>1?{...page,targetId:'other'}:page;},
    evaluate:async script=>{
      calls.push('eval');
      const result=await runInNewContext(script,context);
      if (options.timeout && writes.length)throw Error('Playback uncertain');
      return result;
    }};
  const session=localAgent({app:{isPackaged:false},screen:{getDisplayMatching:()=>({})}},{getBounds:()=>({})},settings,()=>true,{
    drafts,command:async()=>{calls.push('native');return [{visible:true,accessible:true,id:'w-1',pid:7,title:'YouTube',app_name:'chrome'}];},
    siteReader:()=>options.offline?undefined:reader,
    freefall:{canRunFreefall:async()=>true,runFreefall:async({observe,execute,task})=>{
      calls.push('Freefall');
      const obs=await observe();
      const action={action:'type',id:obs.controls[0].id,text:obs.controls[0].literal};
      if(JSON.stringify({task,obs}).includes('comet'))calls.push('leaked query');
      options.before?.({fields,context,page,settings,drafts,action});
      writes.length=0;
      const done=await execute(action);
      if(options.repeat)await assert.rejects(execute(action));
      return done;
    }},
  });
  session.drafts=drafts;
  const tools=codexTools(session,settings,()=>true,()=>{});
  async function run(app='YouTube',raw=false){
    const spoken=new Promise(resolve=>tools.setAppendText(resolve));
    const receipt=raw?await tools.run('act','Type "blue comet" into the YouTube search bar',app,{goal:'draft'}):
      await tools.run('act','Draft in search field',app,{goal:'draft',draftText:body});
    assert.ok(receipt.ok);
    assert.deepEqual(calls,[],'voice handoff must not perform work');
    await spoken;
    const result=JSON.parse((await tools.run('context',receipt.id)).text).last;
    session.end();
    return result.outcome;
  }
  return {run,events,writes,fields,calls,page};
}

test('desktop delegates both a named search draft and literal request to Freefall, never submitting',supported,async()=>{
  for(const [app,raw] of [['youtube.com',false],['YouTube',true]]){
    const f=fixture({repeat:true});
    assert.equal(await f.run(app,raw),'text verified');
    assert.equal(f.fields[0].value,raw?'blue comet':body);
    assert.deepEqual(f.events,[],'input handlers can auto-submit');
    assert.equal(f.writes.length,1);
    assert.ok(f.calls.includes('Freefall'));
    assert.ok(!f.calls.includes('native') && !f.calls.includes('leaked query'));
    assert.equal(f.calls.at(-1),'close');
  }
});

test('a localized search field is identified by name, never by position',supported,async()=>{
  for(const count of [1,2]){
    const f=fixture();
    if(count===2)f.fields.push(new f.fields[0].constructor());
    for(const field of f.fields){
      field.name='search_query';
      field.getAttribute=k=>k==='aria-label'?'חיפוש':null;
    }
    assert.equal(await f.run('youtube.com'),count===1?'text verified':'controls unavailable');
    assert.equal(f.writes.length,count===1?1:0);
  }
});

test('browser drafts fail closed on missing tools, lookalikes, duplicate tabs or changed fields',supported,async()=>{
  for(const options of [{offline:true},{changed:true},
    ...[({fields})=>fields[0].value='mine',({fields})=>fields.push(new fields[0].constructor()),
      ({fields})=>fields[0]=new fields[0].constructor(),({fields})=>fields[0].readOnly=true,
      ({fields})=>fields[0].disabled=true,({fields})=>fields[0].type='password',
      ({context})=>context.location.href+='2',({drafts})=>drafts.clear(),({settings})=>settings.computer=false,
      ({action})=>action.text='something else',({action})=>action.action='click'].map(before=>({before}))]){
    const f=fixture(options);
    assert.notEqual(await f.run(),'text verified');
    assert.deepEqual(f.writes,[]);
    assert.deepEqual(f.events,[]);
    assert.ok(!f.calls.includes('native'));
  }
  for(const url of ['https://youtube.com.evil.test','https://youtube.net','https://music.youtube.com','http://youtube.com','https://x@youtube.com']){
    const f=fixture();f.page.url=url;
    assert.equal(await f.run(),'tab unavailable');
    assert.ok(!f.calls.includes('bind'));
  }
  const opts={},f=fixture(opts);
  opts.pages=[f.page,{...f.page,tabId:'t2',targetId:'second'}];
  assert.equal(await f.run(),'ambiguous tab');
  assert.deepEqual(f.events,[]);
});

test('browser search never retries after uncertain delivery or failed readback',supported,async()=>{
  for(const opts of [{timeout:true},{revert:true}]){
    const f=fixture(opts);
    assert.equal(await f.run(),'unverified');
    assert.deepEqual(f.events,[],'input handlers can auto-submit');
    assert.equal(f.writes.length,1);
    assert.ok(!f.calls.includes('native'));
  }
});
