'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

function suggestion(text) {
  if (typeof text !== 'string' || text.length > 200 || /[\r\n]|password|secret|token|api key|סיסמ|\d{5}/i.test(text)) return '';
  return /^(?:I prefer |I like my |My name is |Call me |Please remember (?:that )?I |Remember that I |אני מעדיפ[ה]? |קוראים לי )\S/i.test(text.trim()) ? text.trim() : '';
}

const t3App = /^t3(?:[ -]?code)?(?: \(nightly\))?(?:\.exe)?$/i;

function focusRequest(task) {
  const words = task.trim().replace(/^(?:(?:okay|ok|hey|please|can you|could you|would you|just)[, ]+)+/i, '')
    .replace(/[.!?]+$/, '').replace(/\b(?:the|a|an|my|current|this)\s+/gi, '')
    .replace(/\bt[ -]?(?:3|three)(?: code)?(?: app| application)?\b/i, 'T3')
    .replace(/\b(?:chat |message |prompt |text )?(?:input(?: box| field)?|text ?box|text field|composer|prompt box|message box)\b/i, 'input');
  return /^(?:click|focus|select|put (?:cursor|caret))(?: on| in| into)? (?:input (?:in|on|of) T3|T3 input)$/i.test(words);
}

// The words after the destination are data. Never feed them into the general action planner.
function draftRequest(task) {
  if (focusRequest(task)) return { target:'focus' };
  const s = task.trim().replace(/^(?:(?:okay|ok|hey|please|can you|could you|would you|just)[, ]+)+/i,'');
  const chat = /\b(?:t\s*(?:3|three)(?: code)?|(?:the |my )?agent(?:'s)? (?:chat|conversation|thread))\b/i;
  const note = /\bnote\s*(?:pad|book)\b/i;
  const destination = [chat.exec(s), note.exec(s)].filter(Boolean).sort((a,b) => a.index-b.index)[0];
  if (!destination) return null;
  if (!/^(?:put|paste|write|type|draft|insert|ask|tell|give|open|send|save|copy|message|enter|talk|interact)\b/i.test(s)) return { target:'blocked' };
  const target = chat.test(destination[0]) ? 'chat' : 'note';
  // A spoken delimiter starts literal dictation, including verbs such as “write”.
  const suffix = s.slice(destination.index + destination[0].length);
  const literal = suffix.match(/^\s*(?:chat|conversation|thread)?\s*[:,.\u2013-]\s*(\S[\s\S]*)$/i);
  if (target === 'chat' && literal && /^(?:put|paste|draft|insert|write|type) (?:this|the following)(?: (?:message|prompt|text))? (?:in|into|to)(?: the)? $/i.test(s.slice(0,destination.index))) {
    return {target, text:literal[1]};
  }
  const before = s.slice(0, destination.index).replace(/^\w+\s*/,'').replace(/\b(?:in|into|on|to|for)(?: the)?\s*$/i,'').trim();
  const after = suffix
    .replace(/^(?:\s+(?:chat|conversation|thread|app|application))?\s*[,.:–-]?\s*/i,'')
    .replace(/^(?:and (?:just )?(?:put|paste|type|write|insert|tell (?:it|them)|ask (?:it|them)) |to )/i,'')
    .replace(/^(?:this|the following)(?: (?:prompt|message))?[:,] +/i,'').trim();
  if (target === 'note' && /^open\b/i.test(s) && !/\b(?:type|write|put|paste|save|copy|insert)\b/i.test(s)) return { target:'blocked' };
  if (/\b(?:in|into|to|on) (?:slack|discord|teams|outlook|gmail)\b/i.test(before)) return { target:'blocked' };
  const payload = after || before;
  if (/^(?:another|a new|a different|the other) (?:chat|thread|conversation)/i.test(payload)) return { target:'blocked' };
  const reference = /^(?:(?:the|my|this|that|last|previous|same|original) )*(?:prompt|message|text|draft|thing|it|this|that|what I (?:just )?said)?(?: (?:there|here|in it|in there|instead))?[.!?,]*$/i;
  return { target, text:reference.test(payload) || /^(?:the |that |my )?(?:prompt|message|draft) (?:there|here|in there)\b/i.test(payload) ? '' : payload };
}

function composer(node, found = []) {
  if (!node || node.protected || /password|secure.?text/i.test(node.role + ' ' + node.name)) return found;
  if (/^@s\w+:e\d+$/i.test(node.ref_id) && /^(?:edit|text ?(?:area|field|box)|document)$/i.test(node.role) &&
      !node.readonly && !node.disabled && !node.read_only && !/search|filter|rename|title|url|find/i.test(node.name)) found.push(node);
  for (const child of node.children || []) composer(child, found);
  return found;
}

async function insertDraft(text, { command, signal, progress, approve, focusOnly = false }) {
  progress('finding window');
  const locate = async () => {
    const windows = (await command(['list-windows'])).filter(w => w.visible && w.accessible &&
      /^w-[\w-]+$/.test(w.id) && t3App.test(w.app_name));
    if (windows.length !== 1) throw Error('Draft unavailable');
    return windows[0];
  };
  const target = await locate();
  const inspect = async () => {
    signal.throwIfAborted();
    const active = await locate();
    if (['id','pid','process_instance','title'].some(key => active[key] !== target[key])) throw Error('Window changed');
    const snap = await command(['snapshot','--window-id',target.id,'-i','--compact']);
    const editors = composer(snap.tree);
    const candidates = editors.filter(e => /prompt|message|ask|composer|chat|follow.up/i.test(e.name));
    const matches = candidates.length ? candidates : editors.filter(e => !e.name &&
      (e.focused || (focusOnly && !/^document$/i.test(e.role))));
    if (matches.length !== 1) throw Error('Draft unavailable');
    return matches[0];
  };
  progress('reading controls');
  const editor = await inspect();
  if (focusOnly) {
    if (!await approve(target, editor, {action:'focus'})) throw Error('Cancelled');
    const fresh = await inspect();
    if (fresh.name !== editor.name || fresh.role !== editor.role) throw Error('Window changed');
    signal.throwIfAborted();
    if (!fresh.focused && !fresh.states?.focused) {
      progress('using control');
      await command(['focus', fresh.ref_id]);
    }
    progress('checking result');
    const result = await inspect();
    if (result.name !== editor.name || result.role !== editor.role || !(result.focused || result.states?.focused)) {
      throw Error('Unverified');
    }
    return {outcome:'control verified', reply:'The T3 message box is focused.'};
  }
  if (editor.value !== '') throw Error('Draft unavailable');
  if (!await approve(target,editor,{action:'type',text})) throw Error('Cancelled');
  const fresh = await inspect();
  if (fresh.name !== editor.name || fresh.role !== editor.role || fresh.value !== '') throw Error('Draft unavailable');
  signal.throwIfAborted();
  progress('entering text');
  await command(['type',fresh.ref_id,'--stdin'],text);
  progress('checking result');
  for (let i = 0; i < 3; i++) {
    if (i) await wait(180, undefined, { signal });
    const result = await inspect();
    if (result.name === editor.name && result.role === editor.role && result.value === text) {
      return 'I verified the draft in T3. It’s unsent.';
    }
  }
  throw Error('Unverified');
}

async function openNote(directory, text, signal) {
  if (process.platform !== 'win32') throw Error('Draft unavailable');
  signal.throwIfAborted();
  fs.mkdirSync(directory, {recursive:true});
  const file = path.join(directory, 'Prompt-' + randomUUID() + '.txt');
  fs.writeFileSync(file, text, { flag:'wx', mode:0o600 });
  await new Promise((resolve, reject) => {
    const child = spawn(path.join(process.env.SystemRoot,'System32','notepad.exe'), [file], {stdio:'ignore'});
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
  return 'I saved a new text file in Voice Bubble’s Drafts folder and launched Notepad.';
}

module.exports = { t3App, draftRequest, insertDraft, openNote, suggestion };
