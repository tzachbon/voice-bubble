'use strict';
const {randomUUID}=require('node:crypto');
const {parse}=require('tldts');
const {validDraft}=require('./freefall-execution');

// A browser field is a Freefall control. The planner sees a placeholder, never the draft.
function searchDraft({app,task,goal},body) {
  if (goal!=='draft') return;
  if (body!==undefined) {
    if (!/^Draft in (?:the )?search (?:field|box|bar)$/i.test(task)) return;
  } else {
    // Older callers supply one quoted literal and name the site in the destination.
    const match=/^(?:type|enter|put|insert) (?:"([^"]+)"|“([^”]+)”) (?:in|into) (?:the )?(.+?) search (?:field|box|bar)$/i.exec(task);
    if (!match || match[3].toLowerCase()!==app.toLowerCase()) return;
    body=match[1]??match[2];
  }
  if (!validDraft(body) || !body.trim() || body.length>2000 || /[\r\n\t]/.test(body)) throw Error('Invalid text');
  return body;
}

function matchingTab(pages,app) {
  const name=app.toLowerCase();
  const host=name.includes('.')?name:name+'.com';
  const domain=parse(host,{allowPrivateDomains:true});
  if (!/^[a-z0-9.-]+$/.test(host) || !domain.domain || !(domain.isIcann || domain.isPrivate)) throw Error('No tabs');
  const tabs=pages.filter(tab=>{
    if (tab.type!=='page'||!tab.targetId||!/^t\d+$/.test(tab.tabId)) return false;
    const url=URL.parse(tab.url);
    return url?.protocol==='https:' && !url.username && !url.password && !url.port &&
      (url.hostname===host || (host===domain.domain && url.hostname==='www.'+host));
  });
  if (!tabs.length) throw Error('No tabs');
  if (tabs.length!==1) throw Error('Ambiguous tab');
  return tabs[0];
}

// Evaluated only in the pinned tab. No keyboard, focus, button, form or navigation operations.
async function field({url,title,token,text}) {
  const same=()=>location.href===url && document.title===title;
  if (!same()) return 'changed';
  const fields=[...document.querySelectorAll('input')].filter(el=>{
    const label=el.getAttribute('aria-label') || el.placeholder || '';
    return ['text','search'].includes(el.type) && (el.type==='search' || el.getAttribute('role')==='searchbox' ||
      /^search(?:[_-]?query)?$/i.test(el.name) || /^search$/i.test(label.trim()) || el.closest('[role="search"],search')) &&
      el.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
      el.getBoundingClientRect().width>0 && el.getBoundingClientRect().height>0;
  });
  const [input]=fields;
  if (fields.length!==1 || input.value!=='' || input.readOnly || input.matches(':disabled,[aria-disabled="true"],[aria-readonly="true"]') ||
      input.closest('[inert],[aria-hidden="true"]')) return 'unavailable';
  const key=Symbol.for(token);
  if (text===undefined) {
    input[key]=true;
    return 'ready';
  }
  if (!input[key] || !same()) return 'changed';
  delete input[key];
  // Don't dispatch input or change. Some sites submit immediately on those events.
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,text);
  await new Promise(resolve=>setTimeout(resolve,100));
  return same() && input.isConnected && input.value===text ? 'verified' : 'uncertain';
}

function webSearch(reader,app,body,signal,guard,progress) {
  const token=randomUUID();
  let tab,attempted=false,result;
  async function check() {
    signal.throwIfAborted();
    await guard(signal);
    signal.throwIfAborted();
  }
  async function evaluate(text) {
    await check();
    const bound=await reader.bind(tab.tabId);
    if (!bound || bound.targetId!==tab.targetId || bound.url!==tab.url || bound.title!==tab.title) throw Error('Window changed');
    await check();
    const data=JSON.stringify({url:tab.url,title:tab.title,token,text});
    const state=await reader.evaluate('('+field.toString()+')('+data+')').catch(()=>{throw Error(text?'Unverified':'Tool unavailable');});
    if (state==='changed') throw Error('Window changed');
    if (state==='unavailable') throw Error('Field unavailable');
    return state;
  }
  return {
    get result(){return result;},
    async observe(){
      if (!reader?.bind || !reader.evaluate) throw Error('Tool unavailable');
      await check();
      progress('reading tabs');
      const pages=await reader.list(signal);
      if (!pages) throw Error('Tool unavailable');
      tab=matchingTab(pages,app);
      if (await evaluate()!=='ready') throw Error('Field unavailable');
      return {controls:[{id:1,operation:'type',literal:'draft',role:'textbox',name:'Search',group:'',value:''}]};
    },
    async execute(action){
      if (attempted || !tab || action?.id!==1 || action.action!=='type' || action.text!=='draft') throw Error('Invalid text');
      attempted=true;
      if (await evaluate(body)!=='verified') throw Error('Unverified');
      progress('checking result');
      const pages=await reader.list(signal);
      await check();
      if (!pages?.some(p=>p.targetId===tab.targetId && p.url===tab.url)) throw Error('Unverified');
      result={outcome:'text verified',reply:'The text is in the search field. I left it unsent.'};
      return {done:true};
    },
  };
}
module.exports={searchDraft,webSearch};
