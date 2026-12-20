'use strict';
const {randomUUID}=require('node:crypto');
const {appMatches,validApp}=require('./freefall-execution');

// Only a complete leading launch clause is actionable. The installed-app
// resolver must still find one verified native target before any side effect.
function launchTarget(text, final) {
  if (text.length>500 || /[\r\n"“”]/.test(text)) return;
  const start=text.trim().match(/^(?:(?:please|can you|could you|בבקשה)\s+)?(?:try to\s+)?(?:open|launch|start|(?:ת?פתח|תפתחי|פתחי)(?:\s+את)?)\s+(.+)$/iu);
  if(!start)return;
  const parts=start[1].split(/(?:[,.\s…]+)(?:actually|instead|i meant|בעצם|התכוונתי)\s*[,.:]?\s*/iu);
  const phrase=parts.at(-1).replace(/^(?:(?:open|launch|start|את)\s+)/i,'');
  const boundary=/\s+(?:and|then)(?:\s|$)|\s+ו(?:ת|א|ב|ה|ש|כ|ל|נ|ס|פ|ג|מ|ק|ר)/iu.exec(phrase);
  if(!boundary && !final)return;
  const name=phrase.slice(0,boundary?.index??phrase.length).trim().replace(/[.,!?…]+$/u,'').replace(/\s+(?:in|on) Windows$/i,'');
  if(!/^[\p{L}\p{N}][\p{L}\p{N} ׳'-]{0,63}$/u.test(name) ||
    /^(?:a |the |my |את |לא )|\b(?:if|unless|not|file|folder|when|maybe|in|to|or)\b|(?:^|\s)(?:אם|או|לא)(?:\s|$)/iu.test(name))return;
  const app=new Map([['כרום','Chrome'],['גוגל כרום','Chrome'],['אדג׳','Edge'],["אדג'",'Edge'],['אדג','Edge']]).get(name)||name;
  if(validApp(app))return {app,corrected:parts.length>1};
}

function voiceTurn(queue,metric=()=>{}) {
  let turn,launch,prior,toolFirst,corrected,reconnectedLaunch;
  const obsolete=new Set();
  function retire(id) {
    if (!id)return;
    obsolete.add(id);
    queue.cancel(id);
  }
  function hear({text,turnId,final}) {
    if(turn!==turnId){
      turn=turnId; prior=launch; launch=null;corrected=false;
      if(toolFirst){launch=toolFirst;toolFirst=null;}
    }
    const correction=/^(?:actually|i meant|בעצם)[, ]+/iu.exec(text.trim());
    const target=correction && prior ? launchTarget('Open '+text.trim().slice(correction[0].length),final) : launchTarget(text,final);
    if (!target)return;
    if(reconnectedLaunch && appMatches(reconnectedLaunch.app,target.app))reconnectedLaunch=null;
    if (launch && appMatches(launch.app,target.app))return;
    if (launch && !target.corrected && !correction)return;
    const old=launch || (correction && prior);
    if(old){retire(old.receipt.id);retire(old.follow);prior=old;corrected=true;}
    const {app}=target;
    metric('launch intent');
    const receipt=queue.submit({app,task:'Open '+app,goal:'app',early:true,replaces:old?.receipt.id,requestId:randomUUID()});
    if(receipt.ok)launch={app,receipt};
  }
  function dispatch(input) {
    if (corrected && launch && prior && appMatches(prior.app,input.app) && !appMatches(launch.app,input.app))
      return {ok:false,text:'The caller corrected the target. Ignore the previous app.'};
    const previous=[launch,reconnectedLaunch].find(item=>item && appMatches(item.app,input.app));
    if(input.goal==='app' && previous){
      const state=queue.status(previous.receipt.id);
      if(state.active || state.queued.length)return previous.receipt;
      return state.last?.status==='complete'?{...previous.receipt,text:'The requested app was verified. No second launch needed.'}
        :{ok:false,text:'The earlier launch was not verified. Do not retry automatically.'};
    }
    if(launch && (appMatches(launch.app,input.app)||input.brief&&/^current window$/i.test(input.app))){
      input.after=launch.receipt.id;
      if (input.brief && /^current window$/i.test(input.app)) input.app=launch.app;
    }
    const receipt=queue.submit(input);
    if(receipt.ok && input.after)launch.follow=receipt.id;
    if(receipt.ok && input.goal==='app'){
      launch={app:input.app,receipt};
      if(!turn)toolFirst=launch;
    }
    return receipt;
  }
  // A replacement voice connection starts its turn numbers over. A late
  // tool can still refer to the desktop launch accepted before reconnect.
  function reconnect(){reconnectedLaunch=launch || reconnectedLaunch;turn=undefined;toolFirst=null;}
  return {hear,dispatch,obsolete,reconnect,stop(){if(launch)retire(launch.receipt.id);launch=prior=toolFirst=null;}};
}
module.exports={voiceTurn,launchTarget};
