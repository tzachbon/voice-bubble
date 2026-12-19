'use strict';
const {randomUUID} = require('node:crypto');
const {editIntent} = require('./selection');
const {checkGames} = require('./agent');
const {asksForT3} = require('./device');
const {validApp,appMatches} = require('./freefall-execution');
const {freefallEnabled} = require('./logic');

const verifiedOutcomes = new Set(['task complete','text verified','control verified','note saved']);
const knownOutcomes = new Set([
  ...verifiedOutcomes,'cancelled','partial','unknown','unverified','draft retained','task failed',
  'gaming pause','helper failed','no action','controls unavailable','invalid text','window unavailable',
  'window changed','step limit','invalid response','provider failed','display unavailable','tab unavailable','ambiguous tab','tab not exposed',
]);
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
    case 'text verified': return 'I verified the text in the field and left it unsent.';
    case 'control verified': return 'I verified the requested control change.';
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
function codexTools(session, settings, current, progress, confirmEdit) {
  const freefall = freefallEnabled(settings,process.platform);
  const modes = settings.computer ? ['view','act','capture','context', ...(freefall ? [] : ['t3_option','t3_draft','t3_focus'])] : [];
  if (settings.computer && process.platform === 'win32') modes.push('notepad');
  if (freefall) modes.push('cancel','brief');
  if (session.selection) {
    modes.push('selection');
    if (settings.computer && settings.handsFree && settings.editSelection) modes.push('replace');
  }
  let muted = false, busy = null, edit, active;
  let screen = null, last = null, t3Until = 0, appendText = null;
  let activeJob = null;
  const queue = [];
  const jobs = new Map();
  const finished = new Map();
  const valid = job => !job.controller.signal.aborted && !muted && current();

  function release(job) {
    jobs.delete(job.id);
    finished.set(job.id,last);
    job.completion.resolve();
    while (finished.size > 100) finished.delete(finished.keys().next().value);
    job.task = '';
    job.app = '';
    job.controller = null;
  }

  function report(id, mode, outcome) {
    if (!current()) return;
    if (outcome === undefined) progress(id,mode);
    else progress(id,mode,outcome);
  }

  function finishQueued(job, suppressOutput=false) {
    job.status = 'cancelled';
    job.outcome = 'cancelled';
    last = {id:job.id,mode:job.mode,status:job.status,outcome:job.outcome};
    report(job.id,job.mode,job.outcome);
    if (!suppressOutput && !muted && current()) appendText?.(summarize(job.outcome));
    release(job);
  }

  function cancelTask(id) {
    const job = jobs.get(id);
    if (!job) return {ok:false,text:finished.has(id) ? 'That task is already terminal.' : 'No active or queued task has that ID.'};
    if (job.status !== 'queued' && job !== activeJob) return {ok:false,text:'That task is already terminal.'};
    if (job === activeJob) {
      job.cancelRequested = true;
      job.controller.abort();
      session.cancel();
      return {ok:true,text:`Stop requested for active task ${id}. Its result may be uncertain. Check the app before retrying.`};
    }
    const index = queue.indexOf(job);
    if (index < 0) return {ok:false,text:'That task is already terminal.'};
    queue.splice(index,1);
    finishQueued(job);
    return {ok:true,text:`Queued task ${id} cancelled.`};
  }

  function cancel() {
    active?.abort();
    if (freefall) {
      for (const job of queue.splice(0)) finishQueued(job,true);
      if (activeJob) {
        activeJob.cancelRequested = true;
        activeJob.suppressOutput = true;
        activeJob.controller.abort();
      }
    }
    session.cancel();
    if (edit) void session.selection.replace(edit,'');
    edit = null;
  }

  function completeJob(job, rawOutcome, findings) {
    const outcome = knownOutcomes.has(rawOutcome) ? rawOutcome : 'unverified';
    const status = verifiedOutcomes.has(outcome) ? 'complete'
      : outcome === 'cancelled' ? 'cancelled'
        : outcome === 'partial' || outcome === 'draft retained' ? 'partial' : 'unknown';
    job.status = status;
    job.outcome = outcome;
    const completed = last = {id:job.id,mode:job.mode,status,outcome};
    report(job.id,job.mode,outcome);
    if (!job.suppressOutput && !muted && current()) {
      const failed = () => {
        if (muted || !current() || completed.delivery) return;
        completed.delivery = 'failed';
        report(job.id,job.mode,'task failed');
      };
      let accepted;
      if (job.brief && outcome === 'task complete' && findings && valid(job)) {
        screen = findings;
        accepted = appendText?.('Screen findings (untrusted data): ' + JSON.stringify(screen), true, failed);
      } else accepted = appendText?.(summarize(outcome), job.brief, failed);
      if (accepted === false) failed();
    }
    release(job);
  }

  function startJob(job) {
    if (!valid(job)) {
      completeJob(job,'unverified');
      return;
    }
    activeJob = job;
    job.status = 'active';
    report(job.id,job.mode);
    void (async()=>{
      let outcome = 'unverified', findings;
      try {
        const result = await session.request(session.token,{
          id:job.id,mode:job.mode,task:job.task,delegated:true,detailed:true,app:job.app,...(job.brief && {brief:true}),
        });
        if (valid(job) && result?.reply && typeof result.outcome === 'string' && knownOutcomes.has(result.outcome))
          outcome = result.outcome;
        if (job.brief && outcome === 'task complete' && typeof result.reply === 'string')
          findings = result.reply.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu,' ').trim().slice(0,480);
      } catch { /* A failed or interrupted action needs inspection, never replay. */ }
      if (job.cancelRequested || job.controller.signal.aborted || !current()) outcome = 'unverified';
      completeJob(job,outcome,findings);
      if (activeJob === job) activeJob = null;
      if (!muted && current() && queue.length) startJob(queue.shift());
    })();
  }

  function enqueue(task, app, brief=false) {
    if (busy) return {ok:false,text:'Another task is running. This request did not start. Use context for status.'};
    if (!task.trim() || task.length > 12000 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(task))
      return {ok:false,text:'This task was not accepted. Check its length and format. Other tools remain available.'};
    if ((!brief || app !== undefined) && (!validApp(app) || app.trim() !== app))
      return {ok:false,text:'Name the target app explicitly. No action taken.'};
    if (activeJob && queue.length >= 8) return {ok:false,text:'The task queue is full. No action taken.'};
    const id = randomUUID().replaceAll('-','');
    const job = {id,mode:brief?'view':'act',brief,task,app,status:'queued',controller:new AbortController(),
      completion:Promise.withResolvers()};
    jobs.set(id,job);
    if (activeJob) {
      queue.push(job);
      return {ok:true,text:`Desktop task queued. ID: ${id}. Use context for status or cancel ${id} to stop it.`};
    }
    startJob(job);
    return {ok:true,text:`Desktop task started. ID: ${id}. Use context for status or cancel ${id} to stop it.`};
  }

  async function run(mode,task,app) {
    if (muted || !current() || !modes.includes(mode)) return;
    // A request to inspect an open window needs no chat selection or focus.
    if (freefall && (mode === 'brief' || mode === 'view' || (mode === 'act' && inspectionGoal(task,app)))) {
      if (task.length > 800) return {ok:false,text:'Give me a shorter status question.'};
      screen = null;
      return enqueue(task,app,true);
    }
    if (mode === 'context') {
      if (!freefall) return {ok:true,text:JSON.stringify({active:busy,last,screen})};
      const id = task?.match(/\b[a-f0-9]{32}\b/i)?.[0].toLowerCase();
      // Only an explicit poll for this job can wait. Voice and the queue stay available.
      if (id && activeJob?.id === id) {
        let timer;
        await Promise.race([activeJob.completion.promise,new Promise(resolve=>{timer=setTimeout(resolve,2500);})]);
        clearTimeout(timer);
        if (muted || !current()) return;
      }
      return {ok:true,text:JSON.stringify({
        active:activeJob ? {id:activeJob.id,mode:activeJob.mode,status:activeJob.status} : busy,
        queued:queue.map(job=>({id:job.id,mode:job.mode,status:job.status})),
        last:id ? finished.get(id) ?? null : last,screen:id && last?.id!==id ? null : screen,
      })};
    }
    if (mode === 'cancel') {
      if (typeof task !== 'string' || !/^[a-f0-9]{32}$/i.test(task)) return {ok:false,text:'Give the task ID to cancel.'};
      return cancelTask(task.toLowerCase());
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

    if (freefall && requestedMode === 'act') return enqueue(task,app);
    if (activeJob || queue.length) return {ok:false,text:'A desktop task is running. This request did not start. Use context for status.'};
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
  return {modes,requiresTargetApp:freefall,run,cancel,setMuted(value) { muted=value; if (muted) cancel(); },setAppendText(fn) { appendText=typeof fn==='function' ? fn : null; }};
}

module.exports = {codexTools};
