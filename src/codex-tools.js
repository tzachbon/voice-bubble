'use strict';
const {randomUUID} = require('node:crypto');
const {editIntent} = require('./selection');
const {checkGames} = require('./agent');
const {asksForT3} = require('./device');

// Only the local Codex process can invoke these. The remote page receives
// progress and outcomes, never the tool arguments or raw selection.
function codexTools(session, settings, current, progress, confirmEdit) {
  const modes = settings.computer ? ['view','act','capture','context','t3_option','t3_draft','t3_focus'] : [];
  if (settings.computer && process.platform === 'win32') modes.push('notepad');
  if (session.selection) {
    modes.push('selection');
    if (settings.computer && settings.handsFree && settings.editSelection) modes.push('replace');
  }
  let muted = false, busy = null, edit, active;
  let screen = null, last = null, t3Until = 0;
  function cancel() {
    active?.abort();
    session.cancel();
    if (edit) void session.selection.replace(edit,'');
    edit = null;
  }
  async function run(mode,task) {
    if (muted || !current() || !modes.includes(mode)) return;
    if (mode === 'context') return {ok:true,text:JSON.stringify({active:busy,last,screen})};
    if (busy) return {ok:false,text:'A '+busy+' task is running. This request did not start. Use context for status.'};
    // Keep general requests intact. Only dedicated draft tools use the draft parser.
    const delegated = mode === 'act';
    if (mode==='t3_option') {
      if (!task.trim() || task.length>200 || /["“”\r\n]/.test(task)) return {ok:false,text:'I need the exact option name.'};
      task='Select the option "' + task + '" in T3';
      mode='act';
    } else if (mode==='t3_focus') {
      task='Focus the input in T3';
      mode='act';
    } else if (mode==='t3_draft' || mode==='notepad') {
      const prefix=mode==='t3_draft'?'Put this in T3: ':'Put this in Notepad: ';
      task=prefix+task;
      mode='act';
    }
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
      return {ok,text:ok ? result.reply : JSON.stringify({outcome,detail:result.reply,available:modes})};
    } finally {
      busy = null;
      last = {mode,outcome:valid() ? outcome : 'cancelled'};
      active = null;
      if (current()) progress(id,mode,valid() ? outcome : 'cancelled');
    }
  }
  return {modes, run, cancel, setMuted(value) { muted=value; if (muted) cancel(); }};
}

module.exports = {codexTools};
