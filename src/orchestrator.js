'use strict';
const {randomUUID}=require('node:crypto');
const {validApp,appMatches}=require('./freefall-execution');

const {asksForT3}=require('./device');
const {spokenApp}=require('./voice-turn');
function inspectionGoal(task, app) {
  if (!validApp(app) || /\b(?:type|draft|write|insert|enter|click|focus|switch|send|submit|select|paste)\b/i.test(task)) return false;
  app=spokenApp(app);
  const goal = task.replace(/^(?:(?:please|can you|could you|would you)[, ]+)*/i, '');
  const open = /^open (?:or locate )?(?:(?:the|my) )?(.+?)(?: app)?(?: if needed)?(?:, | and | then )(?:then )?(.+)$/i.exec(goal);
  if (open && !appMatches(app,spokenApp(open[1]))) return false;
  if (asksForT3(task) && !appMatches(app,'T3') && !/^current window$/i.test(app)) return false;
  if (/^(?:list|which|what|show me (?:which|what))\b.*\btabs\b/i.test(goal)) return true;
  if (/^(?:check (?:whether|if)|tell me if|is|are)\b.*\btabs?\b.*\bopen\b/i.test(goal)) return true;
  return /^(?:take a look|look at|look inside|inspect|read|summari[sz]e|describe|tell me what)\b/i.test(open?.[2] || goal);
}

const phases=new Set(['finding window','searching start','restoring window','launch dispatch',
  'reading controls','reading tabs','reading screen','analyzing screen','planning action','using control',
  'entering text','checking result','saving note','drafting in T3']);

const verifiedOutcomes = new Set(['task complete','text verified','control verified','note saved','playing verified','pause verified']);
const knownOutcomes = new Set([
  ...verifiedOutcomes,'cancelled','partial','unknown','unverified','draft retained','task failed',
  'gaming pause','helper failed','ambiguous app','launch blocked','no action','controls unavailable','invalid text','window unavailable',
  'window changed','step limit','invalid response','provider failed','display unavailable','tab unavailable','ambiguous tab','tab not exposed','player unavailable','playback unverified','tool unavailable',
]);

const goals=['tab','app','selection','focus','draft','play','resume','pause','other'];
const media=new Set(['play','resume','pause']);
function outcomeFor(job,result) {
  const value=result?.outcome;
  if (!knownOutcomes.has(value)) return 'unverified';
  if (!verifiedOutcomes.has(value)) return value;
  if (job.brief) return value==='task complete' && result.reply ? value : 'unverified';
  if (media.has(job.goal)) {
    return value===(job.goal==='pause'?'pause verified':'playing verified') ? value : 'partial';
  }
  if (value==='control verified')
    return job.goal && job.goal!=='other' && result.evidence===job.goal ? value : 'partial';
  return value==='text verified' && (!job.goal || job.goal==='draft') ? value : 'partial';
}

// One writer, with a separate worker for independent observations. No model sits in the scheduler.
function orchestrator({worker,read,current=()=>true,timeout=150000,metric=()=>{},describe,onProgress=()=>{}}) {
  const active=new Map(), waiting=[], finished=new Map(), requests=new Map(), listeners=new Set();
  let last=null,screen=null,closed=false;
  const answers=new Map();
  const info=({id,mode,status,phase,goal})=>({id,mode,status,...(status==='active'&&phase&&{phase,goal})});
  function progress(id,phase) {
    if (closed || !current() || !phases.has(phase)) return;
    const job=[...active.values()].find(j=>j.id===id && j.started && !j.stopped);
    if (!job || job.phase===phase) return;
    job.phase=phase;
    try { onProgress(id,phase); } catch { /* A detached bar cannot interrupt a worker. */ }
  }
  const turn=require('./voice-turn').voiceTurn({submit,status,cancel},metric);
  let connection;
  function connectVoice(allowed,automatic) {
    const key=connection=Symbol();
    turn.reconnect();
    const live=()=>connection===key && !closed && current() && allowed();
    return {
      hear(event){if(live() && automatic)turn.hear(event);},
      dispatch(input){
        if(!live())return {ok:false,text:'Voice connection ended.'};
        const brief=input.brief || ((!input.goal || input.goal==='other' || input.goal==='app') && inspectionGoal(input.task,input.app));
        const receipt=turn.dispatch(brief?{...input,brief:true,goal:undefined}:input);
        return brief && receipt.ok ? {...receipt,brief:true} : receipt;
      },
      obsolete:turn.obsolete,steps:turn.steps,
      stop(){if(connection===key)turn.stop();},
    };
  }
  function emit(event) {
    for (const fn of listeners) { try { fn(event); } catch { /* UI detachment cannot stop work. */ } }
  }
  function finish(job,outcome,findings) {
    job.status=verifiedOutcomes.has(outcome)?'complete':outcome==='cancelled'?'cancelled':
      ['partial','draft retained'].includes(outcome)?'partial':'unknown';
    last={...info(job),outcome};
    finished.set(job.id,last);
    if (finished.size>100) {
      const oldest=finished.keys().next().value;
      finished.delete(oldest);
      answers.delete(oldest);
    }
    if (findings) answers.set(job.id,findings);
    if (findings) screen={id:job.id,text:findings};
    metric('goal finished',Date.now()-job.created);
    const spokenApp=job.goal==='app' && /^[\p{L}\p{N}][\p{L}\p{N} .'’-]{0,62}$/u.test(job.app) ? job.app : undefined;
    emit({...last,brief:job.brief,findings,goal:job.goal,spokenApp,draftId:job.draftId,early:job.early});
  }
  // Only a minimized read needs the writer's lane. Release it before inference.
  let restoring=false, writerDone;
  async function withRestore(signal, capture) {
    if (restoring || closed) throw Error('Desktop unavailable');
    restoring=true;
    try {
      if (active.has(worker) && worker!==read) {
        writerDone=Promise.withResolvers();
        const wake=writerDone.resolve;
        signal.addEventListener('abort',wake,{once:true});
        try { await writerDone.promise; }
        finally { signal.removeEventListener('abort',wake); writerDone=null; }
      }
      signal.throwIfAborted();
      if (closed || !current()) throw Error('Session ended');
      return await capture();
    } finally { restoring=false; pump(); }
  }
  function pump() {
    if (closed || !current()) return;
    for (const lane of new Set([worker,read].filter(Boolean))) {
      if (active.has(lane) || (lane===worker && restoring)) continue;
      const index=waiting.findIndex(job=>job.lane===lane && (!job.after || finished.has(job.after)));
      if (index<0) continue;
      const job=waiting.splice(index,1)[0];
      active.set(lane,job);
      job.status='active';
      emit({...info(job),draftId:job.draftId,early:job.early,goal:job.goal});
      setImmediate(async()=>{
        // A trusted launch can arrive after a named read is accepted but
        // before its first native call. Reorder once, never replay a call.
        if (job.brief && !job.after && !job.stopped && !closed && job.app) {
          const opening=[...active.values(),...waiting].find(other=>other.early && appMatches(other.app,job.app));
          if (opening) {
            active.delete(lane);
            job.after=opening.id;
            job.status='queued';
            waiting.unshift(job);
            emit(info(job));
            pump();
            return;
          }
        }
        let outcome='unverified',findings;
        const timer=setTimeout(()=>stop(job),timeout);
        timer.unref();
        try {
          if (!job.stopped && !closed && current()) {
            const {id,mode,task,brief}=job;
            job.started=true;
            metric('worker started',Date.now()-job.created);
            if (job.raw) {
              job.describe=new AbortController();
              const {app,goal,subject}=await describe(task,job.describe.signal);
              if (!goal || validate({task,brief,goal,subject,app}) || job.stopped || closed || !current()) return;
              Object.assign(job,{app,goal,subject});
            }
            const {app,goal,subject}=job;
            const result=await lane.request(lane.token,{id,mode,task,app,goal,subject,brief,delegated:true,detailed:true,...(job.inspectionGoal && {inspectionGoal:job.inspectionGoal}),...(job.draftId && {draftId:job.draftId,...(job.after && {launchAttempted:true})}),...(job.early && {early:true})});
            if (!job.stopped && current() && !closed) {
              outcome=outcomeFor(job,result);
              if (brief && outcome==='task complete' && typeof result.reply==='string')
                findings=result.reply.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu,' ').trim().slice(0,480);
            }
          }
        } catch { /* Never replay a possibly dispatched operation. */ }
        finally {
          clearTimeout(timer);
          active.delete(lane);
          if (lane===worker) writerDone?.resolve();
          finish(job,job.stopped && !job.started?'cancelled':outcome,findings);
          pump();
        }
      });
    }
  }
  function validate({task,app,goal,subject,brief}) {
    if (typeof task!=='string' || !task.trim() || task.length>(brief?800:12000) || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(task))
      return 'Check the length and format of the task.';
    if ((!brief || app!==undefined) && (!validApp(app)||app.trim()!==app)) return 'Name the target app explicitly. No action taken.';
    if (goal!==undefined && (!goals.includes(goal)||brief)) return 'Invalid goal.';
    if (subject!==undefined && (typeof subject!=='string'||subject.length>180||/[\x00-\x1f\x7f]/.test(subject))) return 'Invalid target.';
    if (media.has(goal) && !subject?.trim()) return 'Name the requested media or specify current.';
  }
  function submit(input) {
    if (closed||!current()) return {ok:false,text:'Desktop access unavailable.'};
    const {requestId,task,app,brief=false,goal,subject}=input;
    if (requestId && requests.has(requestId)) return requests.get(requestId);
    const raw=!!describe && input.raw===true && !brief;
    const problem=validate(raw?{task,app:'Desktop'}:input);
    if (problem) return {ok:false,text:problem};
    if (goal==='app' && !brief && !input.draftId) {
      const ongoing=[...active.values(),...waiting].find(j=>!j.stopped && j.goal==='app' && !j.brief &&
        appMatches(j.app,app) && j.task.trim().toLowerCase()===task.trim().toLowerCase());
      if (ongoing) return {ok:true,id:ongoing.id,text:'That app request is already '+ongoing.status+'. No second launch. Report only verified results.'};
    }
    if (input.after && !finished.has(input.after) && !waiting.some(j=>j.id===input.after) &&
        ![...active.values()].some(j=>j.id===input.after)) return {ok:false,text:'The preceding task is no longer available.'};
    if (waiting.length>=8) return {ok:false,text:'The task queue is full. No action taken.'};
    const id=randomUUID().replaceAll('-','');
    const job={id,task,app,goal,subject,brief,raw,inspectionGoal:brief && input.inspectionGoal,draftId:input.draftId,early:input.early,after:input.after,mode:brief?'view':'act',lane:brief && read || worker,
      status:'queued',created:Date.now()};
    if (brief) screen=null;
    // A spoken correction retains the active request's place ahead of unrelated work.
    const previous=active.get(job.lane);
    if (previous?.stopped && previous.id===input.replaces) waiting.unshift(job);
    else waiting.push(job);
    pump();
    if (job.status==='queued') emit({...info(job),draftId:job.draftId,early:job.early,goal:job.goal});
    const receipt={ok:true,id,text:'Desktop task '+(job.status==='active'?'started':'queued')+'. ID: '+id+'. Return now. Results will arrive automatically.'};
    if (requestId) {
      requests.set(requestId,receipt);
      if (requests.size>512) requests.delete(requests.keys().next().value);
    }
    return receipt;
  }
  function stop(job) {
    if (job.stopped) return;
    job.stopped=true;
    job.describe?.abort();
    if (job.started) job.lane.cancel();
  }
  function cancel(id) {
    const i=waiting.findIndex(job=>job.id===id);
    if (i>=0) {
      finish(waiting.splice(i,1)[0],'cancelled');
      pump();
      return {ok:true,text:'Queued task cancelled.'};
    }
    const job=[...active.values()].find(a=>a.id===id);
    if (!job) return {ok:false,text:finished.has(id)?'That task is already terminal.':'No active or queued task has that ID.'};
    stop(job);
    return {ok:true,text:'Stop requested. Check the result before retrying.'};
  }
  function update(id,input) {
    const job=waiting.find(j=>j.id===id)||[...active.values()].find(j=>j.id===id);
    if (!job||job.stopped) return {ok:false,text:'This task is no longer editable.'};
    const next={task:input.task,app:input.app,goal:input.goal,subject:input.subject,brief:job.brief,draftId:input.draftId,early:false,after:undefined};
    const problem=validate(next);
    if (problem) return {ok:false,text:problem};
    if (job.started) {
      stop(job);
      return {ok:false,text:'Stopped the active task. Recheck what happened before starting the correction.'};
    }
    Object.assign(job,next);
    return {ok:true,text:'Task updated.'};
  }
  function status(id) {
    const matches=job=>!id||job.id===id;
    const running=[...active.values()].filter(matches).map(info);
    return {active:running[0]||null,running,queued:waiting.filter(matches).map(info),
      last:id?finished.get(id)??null:last,screen:id?answers.get(id)??null:screen?.text??null};
  }
  function close() {
    closed=true;
    for (const job of waiting.splice(0)) finish(job,'cancelled');
    for (const job of active.values()) stop(job);
    for (const job of active.values()) emit({...info(job),outcome:'unverified'});
    listeners.clear();
    answers.clear();
    for (const lane of new Set([worker,read])) lane?.end?.();
    screen=null;
  }
  function deliveryFailed(id) {
    const item=finished.get(id);
    if (item) item.delivery='failed';
  }
  return {submit,status,cancel,update,close,deliveryFailed,connectVoice,progress,withRestore,
    suspendSensitive(){
      for (const job of [...waiting,...active.values()]) {
        if (job.brief || job.draftId || job.early) cancel(job.id);
      }
    },
    forgetScreen(id){if(!id) answers.clear(); else answers.delete(id); if(!id||screen?.id===id)screen=null;},
    pending(){return [...active.values(),...waiting].map(j=>({...info(j),draftId:j.draftId,early:j.early,goal:j.goal}));},
    listen(fn){listeners.add(fn);return ()=>listeners.delete(fn);}};
}
module.exports={orchestrator,goals,outcomeFor,inspectionGoal};
