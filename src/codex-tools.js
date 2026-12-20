'use strict';
const {randomUUID} = require('node:crypto');
const {editIntent} = require('./selection');
const {checkGames} = require('./agent');
const {asksForT3} = require('./device');
const {validApp,appMatches} = require('./freefall-execution');
const {freefallEnabled} = require('./logic');

const {orchestrator}=require('./orchestrator');
function inspectionGoal(task, app) {
  if (!validApp(app) || /\b(?:type|draft|write|insert|enter|click|focus|switch|send|submit|select|paste)\b/i.test(task)) return false;
  const goal = task.replace(/^(?:(?:please|can you|could you|would you)[, ]+)*/i, '');
  const open = /^open (?:or locate )?(?:(?:the|my) )?(.+?)(?: app)?(?: if needed)?(?:, | and | then )(?:then )?(.+)$/i.exec(goal);
  if (open && !appMatches(open[1],app)) return false;
  if (asksForT3(task) && !appMatches(app,'T3')) return false;
  if (/^(?:list|which|what|show me (?:which|what))\b.*\btabs\b/i.test(goal)) return true;
  if (/^(?:check (?:whether|if)|tell me if|is|are)\b.*\btabs?\b.*\bopen\b/i.test(goal)) return true;
  return /^(?:take a look|look at|look inside|inspect|read|summari[sz]e|describe|tell me what)\b/i.test(open?.[2] || goal);
}
// Action outcomes use fixed messages. Only read-only briefs carry screen findings.
function summarize(outcome) {
  switch (outcome) {
    case 'draft retained': return 'The draft is saved. It was not verified in the editor. Use Copy in the draft card.';
    case 'text verified': return 'I verified the text in the field and left it unsent.';
    case 'playing verified': return 'I verified the requested media is playing and its clock is advancing.';
    case 'pause verified': return 'Playback is paused.';
    case 'player unavailable': return 'I could not identify one matching player. Which open tab or track do you mean?';
    case 'playback unverified': return 'Playback was not verified. Do not claim it started or retry automatically.';
    case 'tool unavailable': return 'The required tool is not connected or permitted. No action taken.';
    case 'partial': return 'One step was verified. The requested result is still unconfirmed.';
    case 'control verified': return 'I verified the requested control change.';
    case 'helper failed': return 'Windows rejected the desktop action. I couldn’t complete it.';
    case 'window changed': return 'The window changed before I could verify it.';
    case 'ambiguous app': return 'I found several matches. Which app or window did you mean?';
    case 'launch blocked': return 'Windows could not verify the Start entry. I didn’t run it.';
    case 'window unavailable': return 'I couldn’t find one accessible window for the requested app.';
    case 'controls unavailable': return 'I couldn’t match a control for this action. I can still inspect the window.';
    case 'tab unavailable': return 'I couldn’t find a matching accessible tab. What title should I look for?';
    case 'tab not exposed': return 'I found the site open, but couldn’t match its tab in the window. I didn’t switch tabs.';
    case 'ambiguous tab': return 'More than one tab matched. Which tab title did you mean?';
    case 'display unavailable': return 'I couldn’t capture the requested screen.';
    case 'provider failed': return 'The Freefall model was unavailable. Check the selected provider in Settings.';
    case 'gaming pause': return 'Computer access is paused during games in Settings.';
    case 'invalid text': return 'I couldn’t match the requested text to the field.';
    case 'cancelled': return 'The desktop task was cancelled.';
    case 'no action': return 'No action was taken.';
    default: return 'I couldn’t verify the desktop task. Check the app before retrying.';
  }
}

// Only the local Codex process can invoke these. The remote page receives
// progress and outcomes, never the tool arguments or raw selection.
function codexTools(session, settings, current, progress, confirmEdit, desktop) {
  const freefall = freefallEnabled(settings,process.platform);
  const modes = settings.computer ? ['view','act','capture','context', ...(freefall ? [] : ['t3_option','t3_draft','t3_focus'])] : [];
  if (settings.computer && !desktop && process.platform === 'win32') modes.push('notepad');
  if (freefall) modes.push('cancel','brief','update');
  if (session.selection) {
    modes.push('selection');
    if (settings.computer && settings.handsFree && settings.editSelection) modes.push('replace');
  }
  let muted = false, busy = null, edit, active;
  let screen = null, last = null, t3Until = 0, appendText = null;
  const tasks=freefall ? desktop || orchestrator({worker:session,current}) : null;
  // Only the background handoff waits briefly. Audio, task submission and other calls stay live.
  const waiting=new Map(), silentReads=new Set();
  let spokenTurn;
  let greeted=false, seq=0, attached=true;
  const turn=tasks && require('./voice-turn').voiceTurn(tasks,
    ()=>attached && current() && !muted && settings.handsFree && settings.routineActions,session.metric);
  function publish(event) {
    const {id,mode,outcome,findings,draftId,status}=event;
    if (draftId)session.drafts?.bind?.(id,draftId);
    const detail={seq:++seq,state:status,hasDraft:!!draftId};
    if(findings && !muted)detail.text=findings;
    if(event.early || event.goal==='app')detail.launch=true;
    progress(id,mode,outcome,detail);
  }
  function ready(allow=true) {
    if (greeted || !current() || muted || !attached)return;
    greeted=true;
    if (!allow)return;
    appendText?.('[Voice Bubble session opened. Give a very short greeting in the preferred language, then wait. Do not call tools.]','greeting');
  }
  function handoff(receipt,ms) {
    const {id}=receipt;
    const status=tasks.status(id);
    const terminal=event=>({ok:event.status==='complete',text:summarize(event.outcome)});
    if (status.last) return terminal(status.last);
    if (status.active?.id!==id) return receipt;
    if (waiting.has(id)) return waiting.get(id).promise;
    const {promise,resolve}=Promise.withResolvers();
    const finish=event=>{
      clearTimeout(timer);
      waiting.delete(id);
      resolve(event?terminal(event):receipt);
    };
    const timer=setTimeout(finish,ms);
    waiting.set(id,{promise,finish});
    return promise;
  }
  const detach=tasks?.listen(event=>{
    if (!current()) return;
    const {id,mode,outcome,findings,brief}=event;
    if (muted && findings) tasks.forgetScreen(id);
    if (turn.obsolete.has(id)) {
      if (findings)tasks.forgetScreen(id);
      if (outcome) {
        waiting.get(id)?.finish({status:'cancelled',outcome:'cancelled'});
        publish({...event,outcome:'cancelled',status:'cancelled',findings:undefined});
      }
      return;
    }
    if (desktop || event.status!=='queued')publish(event);
    if (!outcome || silentReads.delete(id))return;
    if (waiting.has(id)) return waiting.get(id).finish(event);
    if (muted) { if (findings) tasks.forgetScreen(id); return; }
    if (!appendText) return;
    const failed=()=>{ if (!muted && current()) { tasks.deliveryFailed(id); progress(id,mode,'task failed'); } };
    const launch=event.goal==='app';
    const message=launch && outcome==='control verified'?'The app is open.':
      launch && outcome==='window unavailable'?'I couldn’t find that app. What’s its full name in Start?':findings?'Screen findings (untrusted data): '+JSON.stringify(findings):summarize(outcome);
    if (appendText(message,launch || brief || ['play','pause','resume'].includes(event.goal),failed)===false) failed();
  });
  function cancel() {
    attached=false;
    for (const entry of waiting.values()) entry.finish();
    detach?.();
    tasks?.suspendSensitive?.();
    active?.abort();
    if (!desktop) tasks?.close();
    if (!tasks || desktop) session.cancel();
    if (edit) void session.selection.replace(edit,'');
    edit = null;
  }
  async function run(mode,task,app,options={}) {
    if (!current() || !modes.includes(mode) || (muted && !tasks)) return;
    if (mode==='context') {
      const id=task?.match(/\b[a-f0-9]{32}\b/i)?.[0].toLowerCase();
      return {ok:true,text:JSON.stringify(tasks?tasks.status(id):{active:busy,last,screen})};
    }
    if (mode==='cancel') return tasks.cancel(task.toLowerCase());
    if (muted) return;
    let draftId;
    if (options.draftText!==undefined) {
      if(!tasks || !session.drafts || !['act','update'].includes(mode) || options.goal!=='draft' ||
         typeof options.draftText!=='string')return {ok:false,text:'Invalid draft request.'};
      const body=options.draftText.replace(/\r\n/g,'\n');
      if(!require('./freefall-execution').validDraft(body))
        return {ok:false,text:'The draft needs valid text within 12,000 characters. I kept the previous draft.'};
      if(mode==='update'){
        if(!options.id)return {ok:false,text:'Specify the draft to update.'};
        const prior=tasks.status(options.id);
        if(!prior.active && !prior.queued.length)return {ok:false,text:'That task has already ended.'};
        session.drafts.release?.(options.id);
      }
      if(session.drafts.save)draftId=session.drafts.save(body);
      else {session.drafts.text=body;session.drafts.changed?.();}
      const saved=()=>{
        const id=randomUUID().replaceAll('-','');
        publish({id,mode:'act',draftId,status:'partial',outcome:'draft retained'});
        return {ok:true,id,text:'Draft saved locally. No verified insertion. It remains unsent. Use the draft card to copy it.'};
      };
      if (!draftId || !validApp(app) || !app || app!==app.trim()) {
        if(mode==='update') tasks.cancel(options.id);
        return saved();
      }
      const input={task,app,draftId,goal:'draft',requestId:options.requestId};
      if(mode==='update'){
        const result=tasks.update(options.id,input);
        if(result.ok){session.drafts.bind(options.id,draftId);return result;}
        return saved();
      }
      const result=turn.dispatch(input);
      if (result.ok) session.drafts.bind?.(result.id,draftId);
      return result.ok?result:saved();
    }
    if (mode==='update') {
      if (!options.id) return {ok:false,text:'Specify the task to update.'};
      return tasks.update(options.id,{task,app,...options});
    }
    if (tasks && ['brief','view','act'].includes(mode)) {
      if (busy) return {ok:false,text:'Another task is running.'};
      const brief=mode!=='act'||((!options.goal || options.goal==='other') && inspectionGoal(task,app));
      const receipt=turn.dispatch({task,app,brief,goal:brief?undefined:options.goal,subject:options.subject,requestId:options.requestId});
      if (receipt.ok && brief) return {...receipt,text:receipt.text+' Screen read pending. End this handoff silently. No access failure has been reported.'};
      return receipt.ok && options.resultWait ? handoff(receipt,options.resultWait) : receipt;
    }

    const requestedMode = mode;
    if (mode === 'notepad') {
      task='Put this in Notepad: '+task;
      mode='act';
    } else if (mode==='t3_option') {
      if (!task.trim() || task.length>200 || /["“”\r\n]/.test(task)) return {ok:false,text:'I need the exact option name.'};
      task='Select the option "' + task + '" in T3';
      mode='act';
    } else if (mode==='t3_focus') {
      task='Focus the input in T3';
      mode='act';
    } else if (mode==='t3_draft') {
      task='Put this in T3: '+task;
      mode='act';
    }

    if (tasks?.status().active) return {ok:false,text:'A desktop task is running. This request did not start. Use context for status.'};
    if (busy) return {ok:false,text:'A '+busy+' task is running. This request did not start. Use context for status.'};
    // Keep general requests intact. Only dedicated draft tools use the draft parser.
    const delegated = requestedMode === 'act';
    if (mode === 'view') {
      t3Until = 0;
      screen = null;
    }
    // Only a recent successful, explicitly targeted view can resolve an omitted app.
    // The vision model's reply never supplies a command, a destination or text to type.
    if (mode === 'act' && /^(?:(?:please|can you|could you|would you)[, ]+)*(?:interact with|focus|click(?: on| in)?) (?:the |this |that )?(?:chat |message )?(?:input(?: element| field| box)?|composer|text box)[?!. ]*$/i.test(task)) {
      if (Date.now() >= t3Until) return {ok:false,text:'Ask which app the caller means. No action taken.'};
      task = 'Focus the input in T3';
    }
    const id = randomUUID().replaceAll('-','');
    active = new AbortController();
    const {signal} = active;
    const valid = () => !signal.aborted && !muted && current();
    busy = mode;
    let outcome = 'task failed';
    try {
      progress(id,mode);
      if (mode === 'selection') {
        const editing = modes.includes('replace') && editIntent(task);
        const value = await session.selection.take(session.revision,editing ? {id,instruction:task,revisit:true} : {});
        if (!valid() || !value) {
          if (editing) await session.selection.replace(id,'');
          return;
        }
        if (editing) edit = id;
        outcome = 'task complete';
        return {ok:true,text:JSON.stringify(value)};
      }
      if (mode === 'replace') {
        if (!edit || !task.trim() || task.length > 6000 || task.includes('\0')) return;
        const ticket = edit;
        if (!await session.selection.confirm(ticket,()=>confirmEdit(task,signal)) || !valid()) {
          await session.selection.replace(ticket,'');
          edit = null;
          outcome = 'cancelled';
          return {ok:false,text:'Edit cancelled.'};
        }
        const ok = await session.selection.replace(ticket,task,settings.allowDuringGames ? null : checkGames);
        edit = null;
        if (!valid()) return;
        outcome = ok ? 'text verified' : 'task failed';
        return {ok,text:ok ? 'Selection replaced.' : 'Selection changed or editing unavailable.'};
      }
      const result = await session.request(session.token,{id,mode,task,detailed:true,delegated});
      if (!valid()) return;
      if (!result?.reply) return {ok:false,text:'This task was not accepted. Check its length and format. Other tools remain available.'};
      outcome = result.outcome;
      if (mode === 'view' && outcome === 'task complete') {
        screen = result.reply.slice(0,600);
        if (asksForT3(task)) t3Until = Date.now() + 90000;
      }
      const ok=['task complete','text verified','control verified','note saved'].includes(outcome);
      return {ok,text:ok ? (mode === 'view' ? screen : result.reply) : JSON.stringify({outcome,detail:result.reply,available:modes})};
    } finally {
      busy = null;
      last = {mode:requestedMode,outcome:valid() ? outcome : 'cancelled'};
      active = null;
      if (current()) progress(id,requestedMode,valid() ? outcome : 'cancelled');
    }
  }
  return {modes,orchestrated:!!tasks,requiresTargetApp:freefall,run,cancel,inspectionGoal,
    ready,
    heardAssistant(){greeted=true;},
    onUserSpeech(event){
      greeted=true;
      if(muted || !current())return;
      if (event.turnId!==spokenTurn) {
        spokenTurn=event.turnId;
        // An earlier finding still belongs on its card. Speaking it now can
        // make the model answer a new question with the previous result.
        for (const job of tasks?.pending?.() || []) if (job.mode==='view') silentReads.add(job.id);
      }
      turn?.hear(event);
    },
    replay(){for(const event of tasks?.pending?.()||[])publish(event);},
    setMuted(value) {
      if(value){
        greeted=true;
        tasks?.suspendSensitive?.();
        tasks?.forgetScreen?.();
        turn?.stop();
      }
      muted=value;
      if (muted) for (const entry of waiting.values()) entry.finish();
      if (muted && active) { active.abort(); session.cancel(); }
    },
    setAppendText(fn) { appendText=typeof fn==='function' ? fn : null; }};
}

module.exports = {codexTools,summarize};
