'use strict';
const {controls}=require('./agent');
const {safeWindow,sameWindow,appMatches}=require('./freefall-execution');

// An application close button and a panel close button can have the same label.
// Only accept Close inside a named settings dialog within the app's document.
function panelDismissals(tree) {
  const refs=new Set();
  function walk(node,document,panel) {
    if(node.role==='document'){document=true;panel=false;}
    if(/^(window|dialog)$/i.test(node.role))panel=document && /^(settings|preferences)$/i.test(node.name);
    if(panel && node.role==='button' && /^close$/i.test(node.name))refs.add(node.ref_id);
    for(const child of node.children||[])walk(child,document,panel);
  }
  walk(tree,false,false);
  return refs;
}

// A read may leave an obstructing panel, never edit it. Expose no general click,
// coordinate, typed text or app-provided command to the inspection worker.
function inspection({name,task,original,scope,run,allowed,signal,exclusive,progress}) {
  let offered=[],probe;
  const used=new Set();
  const check=()=>{
    signal.throwIfAborted();
    if(!allowed())throw Error('Session ended');
  };
  async function permitted(){
    check();
    let timer;
    try {
      // Start observing immediately. Wait for the caller's own words only
      // before changing a view, never for an ordinary screen answer.
      const goal=original ? await Promise.race([original(),new Promise(resolve=>{
        timer=setTimeout(()=>resolve(null),4000);
      })]) : task;
      check();
      return !!goal && !/\b(?:read[- ]only|no clicks?|do not|don['’]t|without|never|stay on|keep .*open|(?:keep|stay|leave)\b.*minimi[sz]ed|background only)\b/i.test(goal);
    } finally {clearTimeout(timer);}
  }
  async function bound(title) {
    check();
    const windows=(await run(['list-windows'])).filter(w=>safeWindow(w,name));
    check();
    const w=windows[0];
    if(windows.length!==1 || !sameWindow(scope.window,w) || w.minimized ||
        (title!==undefined && w.title!==title))throw Error('Window changed');
    return w;
  }
  async function routes(w){
    w??=await bound(scope.window.title);
    const snapshot=await run(['snapshot','--window-id',w.id,'-i','--compact','--force-electron-a11y']);
    check();
    if(!snapshot?.tree || snapshot.complete===false)return [];
    const items=controls(snapshot.tree);
    const dismiss=panelDismissals(snapshot.tree);
    const inSettings=/\b(?:settings|preferences)\b/i.test(w.title) ||
      items.some(c=>/^(?:heading|document|navigation)$/i.test(c.role) && /^(settings|preferences)\b/i.test(c.rawName));
    const options=[];
    for(const c of items){
      const label=c.rawName.trim();
      if(!c.actions?.includes('Click') || c.selected || !label || label.length>120)continue;
      const exit=dismiss.has(c.ref) || /^button$/i.test(c.role) && (/^(?:close|exit) (?:settings|preferences)$|^(?:go )?back to (?:the )?(?:app|chats?|conversations?|threads?|messages|inbox|editor|workspace)$/i.test(label) ||
        (/^(?:go )?back$/i.test(label) && (inSettings || /^(settings|preferences)$/i.test(c.group))));
      const tab=/^tab$/i.test(c.role) && /^(?:chats?|conversations?|threads?|messages|inbox)$/i.test(label) &&
        /\b(?:chats?|conversations?|threads?|messages|inbox)\b/i.test(task);
      if(!exit && !tab)continue;
      const key=JSON.stringify([c.role,label,c.group]);
      if(!used.has(key))options.push({key,ref:c.ref,kind:exit?'return':'tab',panel:dismiss.has(c.ref)});
    }
    return options;
  }
  return {
    permitted,
    prepare(w){
      if(probe || w.minimized || !/\b(chat|thread|conversation|messages)\b/i.test(task) ||
         /\b(settings|preferences)\b/i.test(task) ||
         !(appMatches(w.app_name,w.title) || /^(settings|preferences)$/i.test(w.title)))return;
      // Speculate only on a generic or settings title. Never delay a readable frame.
      probe=routes(w).catch(()=>[]);
    },
    async obstructed(){
      if(!probe || used.size)return false;
      const list=await Promise.race([probe,Promise.resolve([])]);
      return list.some(c=>c.panel);
    },
    async observe(){
      if(!scope.window || scope.window.minimized || !await permitted())return [];
      progress('reading controls');
      offered=await (probe || routes());
      probe=null;
      check();
      return offered.map(({kind},index)=>({kind,id:index+1}));
    },
    async navigate(id){
      const choice=offered[id-1];
      if(!choice || used.has(choice.key))throw Error('Unverified');
      offered=[];
      await exclusive(signal,async()=>{
        const current=await routes();
        const match=current.filter(c=>c.key===choice.key && c.panel===choice.panel);
        if(match.length!==1 || current.filter(c=>c.kind===choice.kind).length!==1)throw Error('Ambiguous target');
        used.add(choice.key);
        progress('using control');
        await run(['click',match[0].ref],undefined,async()=>{
          await bound(scope.window.title);
          if(!await permitted())throw Error('Window changed');
        });
        check();
        progress('checking result');
        scope.window=await bound();
      });
    },
  };
}
module.exports={inspection};
