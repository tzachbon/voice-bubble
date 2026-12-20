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
  const noteText = /^Put this in Notepad: (.+)$/i.exec(s);
  if (noteText) return {target:'note',text:noteText[1]};
  const option = /^(?:choose|select|pick) (?:the )?(?:option )?["“]([^"”\r\n]{1,200})["”] in T3(?: Code)?[.!?]?$/i.exec(s);
  if (option) return {target:'option',label:option[1]};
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

function stateOf(node, key) {
  return node[key] ?? (Array.isArray(node.states) ? node.states.includes(key) : node.states?.[key]);
}
function t3Controls(node, option, found = []) {
  if (!node || stateOf(node,'protected') || stateOf(node,'disabled') || /password|secure.?text/i.test(node.role + ' ' + node.name)) return found;
  if (/^@s\w+:e\d+$/i.test(node.ref_id) && !stateOf(node,'readonly') && !node.read_only &&
      (option ? /^radio(?: ?button)?$/i.test(node.role) : /^(?:edit|text ?(?:area|field|box)|document)$/i.test(node.role) &&
       !/search|filter|rename|title|url|find/i.test(node.name))) found.push(node);
  for (const child of node.children || []) t3Controls(child, option, found);
  return found;
}

async function insertDraft(text, { command, signal, progress, approve, focusOnly = false, option, backgroundOnly = false }) {
  progress('finding window');
  const locate = async () => {
    const windows = (await command(['list-windows'])).filter(w => w.visible && w.accessible &&
      /^w-[\w-]+$/.test(w.id) && t3App.test(w.app_name));
    if (windows.length !== 1) throw Error('Draft unavailable');
    return windows[0];
  };
  const target = {...await locate()};
  let choices;
  const inspect = async () => {
    signal.throwIfAborted();
    const active = await locate();
    if (['id','pid','process_instance','title'].some(key => active[key] !== target[key])) throw Error('Window changed');
    const snap = await command(['snapshot','--window-id',target.id,'-i','--compact']);
    const editors = t3Controls(snap.tree, option);
    if (option) {
      const names = editors.map(e=>String(e.name || '').trim());
      const index = names.findIndex(name=>name.toLowerCase() === option.trim().toLowerCase());
      if (editors.length < 2 || index < 0 || !editors[index].available_actions?.includes('Click') ||
          new Set(names.map(n=>n.toLowerCase())).size !== names.length ||
          names.some(n=>!n || /\b(?:submit|authorize|approve|grant access|allow once|always allow|deny permission)\b/i.test(n))) throw Error('Option unavailable');
      if (choices && choices !== JSON.stringify(names)) throw Error('Window changed');
      choices = JSON.stringify(names);
      return editors[index];
    }
    const candidates = editors.filter(e => /prompt|message|ask|composer|chat|follow.up/i.test(e.name));
    const matches = candidates.length ? candidates : editors.filter(e => !e.name &&
      (stateOf(e,'focused') || (focusOnly && !/^document$/i.test(e.role))));
    const selected = matches.length > 1 ? matches.filter(e=>stateOf(e,'focused')) : matches;
    if (selected.length !== 1) throw Error('Draft unavailable');
    const field = selected[0];
    if (editors.filter(e=>e.role===field.role && e.name===field.name).length!==1) throw Error('Draft unavailable');
    // UI Automation exposes a final paragraph delimiter on Chromium editors.
    return {...field, value:field.value?.replace(/\r?\n$/,'')};
  };
  progress('reading controls');
  const editor = await inspect();
  if (option) {
    const chosen = item => stateOf(item,'checked') || stateOf(item,'selected');
    if (!chosen(editor)) {
      if (!await approve(target,editor,{action:'select'})) throw Error('Cancelled');
      const fresh = await inspect();
      signal.throwIfAborted();
      if (!chosen(fresh)) {
        progress('using control');
        await command(['click',fresh.ref_id]);
      }
      progress('checking result');
      if (!chosen(await inspect())) throw Error('Unverified');
    }
    return {outcome:'control verified',reply:'The option is selected. I did not submit the form.'};
  }
  if (focusOnly) {
    if (!await approve(target, editor, {action:'focus'})) throw Error('Cancelled');
    const fresh = await inspect();
    if (fresh.name !== editor.name || fresh.role !== editor.role) throw Error('Window changed');
    signal.throwIfAborted();
    if (!stateOf(fresh,'focused')) {
      progress('using control');
      await command(['focus', fresh.ref_id]);
    }
    progress('checking result');
    const result = await inspect();
    if (result.name !== editor.name || result.role !== editor.role || !stateOf(result,'focused')) {
      throw Error('Unverified');
    }
    return {outcome:'control verified', reply:'The T3 message box is focused.'};
  }
  if (editor.value !== '' || (backgroundOnly && !editor.available_actions?.includes('SetValue'))) throw Error('Draft unavailable');
  if (!await approve(target,editor,{action:'type',text})) throw Error('Cancelled');
  const fresh = await inspect();
  if (fresh.name !== editor.name || fresh.role !== editor.role || fresh.value !== '') throw Error('Draft unavailable');
  signal.throwIfAborted();
  progress('entering text');
  const method = fresh.available_actions?.includes('SetValue') ? 'set-value' : 'type';
  if (backgroundOnly && method !== 'set-value') throw Error('Draft unavailable');
  await command([method,fresh.ref_id,'--stdin'],text);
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

async function openNote(directory, text, signal, listWindows) {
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
  if (listWindows) {
    // Never type over a tab. The file is exclusively created, and Windows
    // must show this exact new document before we report it as visible.
    const name=path.basename(file,'.txt');
    const deadline=Date.now()+4500;
    do {
      const windows=await listWindows();
      signal.throwIfAborted();
      if (windows.some(w=>w.visible && !w.minimized && /^notepad(?:\.exe)?$/i.test(w.app_name) &&
          [name,name+'.txt'].includes(w.title?.split(' - ')[0]))) {
        if (fs.readFileSync(file,'utf8')!==text)throw Error('Unverified');
        return {outcome:'text verified',reply:'The unsent draft is open in a new Notepad document.'};
      }
      await wait(125,undefined,{signal});
    } while(Date.now()<deadline);
    return {outcome:'draft retained',reply:'I saved a new file but couldn’t verify the Notepad window.'};
  }
  return 'I saved a new text file in Voice Bubble’s Drafts folder and launched Notepad.';
}

module.exports = { t3App, draftRequest, insertDraft, openNote, suggestion, stateOf };
