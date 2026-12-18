'use strict';
const {randomUUID} = require('node:crypto');
const {editIntent} = require('./selection');
const {checkGames} = require('./agent');

// Only the local Codex process can invoke these. The remote page receives
// progress and outcomes, never the tool arguments or raw selection.
function codexTools(session, settings, current, progress, confirmEdit) {
  const modes = settings.computer ? ['view','act','capture'] : [];
  if (session.selection) {
    modes.push('selection');
    if (settings.computer && settings.handsFree && settings.editSelection) modes.push('replace');
  }
  let muted = false, busy = false, edit, active;
  function cancel() {
    active?.abort();
    session.cancel();
    if (edit) void session.selection.replace(edit,'');
    edit = null;
  }
  async function run(mode,task) {
    if (busy || muted || !current() || !modes.includes(mode)) return;
    const id = randomUUID().replaceAll('-','');
    active = new AbortController();
    const {signal} = active;
    const valid = () => !signal.aborted && !muted && current();
    busy = true;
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
      const result = await session.request(session.token,{id,mode,task,detailed:true});
      if (!valid() || !result?.reply) return;
      outcome = result.outcome;
      return {ok:['task complete','text verified','control verified','note saved'].includes(outcome),text:result.reply};
    } finally {
      busy = false;
      active = null;
      if (current()) progress(id,mode,valid() ? outcome : 'cancelled');
    }
  }
  return {modes, run, cancel, setMuted(value) { muted=value; if (muted) cancel(); }};
}

module.exports = {codexTools};
