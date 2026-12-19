'use strict';
const { t3App, stateOf } = require('./draft');
const { controls: nativeControls } = require('./agent');

const blocked = /voice bubble|terminal|powershell|cmd(?:\.exe)?|console|devtools|1password/i;

const editorRole = /^(?:edit|text ?(?:area|field|box)|textbox)$/i;
const forbiddenAction = /\b(?:send|submit|publish|post|approve|authori[sz]e|grant|allow|accept permission)\b/i;
const words = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const appName = value => String(value || '').normalize('NFKC').trim().replace(/\.exe$/i, '').toLowerCase();
const editable = item => editorRole.test(item.role) && !item.readonly && !item.disabled && !item.protected;
const empty = value => ['', '\n', '\r\n'].includes(value);
const cleanValue = value => String(value ?? '').replace(/\r?\n$/, '');
const containsPhrase = (text, phrase) => {
  const task = ' ' + words(text) + ' ';
  const name = words(phrase);
  return !!name && task.includes(' ' + name + ' ');
};
const editorMentioned = (task, name) => containsPhrase(task, name) ||
  (/^message\s+/i.test(name) && containsPhrase(task, name.replace(/^message\s+/i, '')));

function validApp(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 120 &&
    !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value) && !blocked.test(value);
}

function appMatches(actual, requested) {
  return appName(actual) === appName(requested) || (t3App.test(appName(actual)) && t3App.test(appName(requested)));
}

function safeWindow(window, requested) {
  return window?.visible === true && window?.accessible === true &&
    /^w-[\w-]+$/.test(window.id || '') && Number.isSafeInteger(Number(window.pid)) && Number(window.pid) > 0 &&
    appMatches(window.app_name, requested) && !blocked.test(window.app_name);
}

function sameWindow(a, b) {
  return a.id === b.id && Number(a.pid) === Number(b.pid) &&
    a.process_instance === b.process_instance && appName(a.app_name) === appName(b.app_name);
}

function navigation(item, isT3) {
  return /^(?:threads|chats|conversations)$/i.test(item.group) &&
    (/^(?:tab|listitem|treeitem|option)$/i.test(item.role) ||
      (isT3 && item.role.toLowerCase() === 'button' && item.name.includes(', ')));
}

function chatName(item, isT3) {
  return String(isT3 ? item.name.split(', ')[0] : item.name).trim();
}

function collect(root) {
  return nativeControls(root).map(item => ({
    ref: item.ref,
    role: item.role,
    name: item.rawName,
    group: item.group,
    value: typeof item.rawValue === 'string' ? item.rawValue.slice(0, 2200) : null,
    actions: item.actions || [],
    readonly: item.readonly === true,
    disabled: stateOf(item, 'disabled'),
    protected: stateOf(item, 'protected'),
    selected: item.selected === true,
    focused: item.focused === true,
  }));
}

function sameControl(a, b) {
  return a.role === b.role && a.name === b.name && a.group === b.group;
}

function sameState(a, b) {
  return a.value === b.value && a.readonly === b.readonly && a.disabled === b.disabled &&
    a.protected === b.protected && a.selected === b.selected && a.focused === b.focused &&
    JSON.stringify(a.actions) === JSON.stringify(b.actions);
}

function hasComposer(items, name) {
  return items.some(item => editable(item) && words(item.name) === words('Message ' + name));
}

// Keep the source span so dictated text can never nominate a target, even
// when the same words also occur in the actual destination name.
function parseDraft(task) {
  const quotes = /"([^"\r\n]*)"|“([^”\r\n]*)”/gu;
  const masked = task.replace(quotes, text => ' '.repeat(text.length));
  const none = {literal:'',destination:task};
  if (/\bput (?:the )?cursor\b/i.test(masked)) return none;
  const verb = /\b(?:type|draft|write|enter|fill|insert|put)\b/i.exec(masked);
  if (!verb) return none;
  const start = verb.index + verb[0].length;
  const before = masked.slice(0,verb.index).trim();
  const navigate = /\b(?:switch|navigate|go to|open)\b/i.test(before) &&
    (!/^(?:in|into|at)\b/i.test(before) || /(?:\b(?:and|then)|[,;.])$/i.test(before));
  const rest = task.slice(start).trimStart().replace(/^:\s*/, '');
  const quoted = /^(?:"([^"]*)"|“([^”]*)”)/u.exec(rest);
  const prefix = task.slice(0,start);
  const trailing = /\b(?:in|into|at)\b/i.test(masked.slice(0,verb.index));
  if (quoted) {
    const after = rest.slice(quoted[0].length).trimStart();
    if (!/^(?:in|into|at|to)\b/i.test(after) && (after || !trailing)) throw Error('Invalid text');
    const literal = quoted[1] ?? quoted[2];
    if (!literal.trim()) throw Error('Invalid text');
    return {literal, destination:prefix + ' ' + after, field:after || task.slice(0,verb.index), navigate};
  }
  if (trailing && !navigate) return {literal:rest, destination:prefix, field:task.slice(0,verb.index)};
  // Prefer the explicit "into" delimiter. Never authorize just a prefix of
  // an ambiguous unquoted payload.
  const delimiters = [...rest.matchAll(/(?<=\s)(into|in|at)\b/gi)];
  const explicit = delimiters.filter(m => m[1].toLowerCase() === 'into');
  if (explicit.length > 1 || (!explicit.length && delimiters.length > 1)) throw Error('Invalid text');
  const split = explicit[0] || delimiters[0];
  if (!split) return none;
  const field = rest.slice(split.index);
  return {literal:rest.slice(0,split.index).trim(), destination:prefix + ' ' + field, field, navigate};
}

function createFreefallExecution({ app, task, signal, command, checkAccess = async () => {}, current = () => true }) {
  if (!validApp(app) || typeof command !== 'function') throw Error('No such window');
  const {literal, destination, field, navigate} = parseDraft(task);
  let target;
  let openedChat;
  let postClick;
  let latest = new Map();
  let nextId = 1;
  const used = new Set();
  let result;

  async function native(args, input) {
    signal?.throwIfAborted?.();
    if (!current()) throw Error('Session ended');
    await checkAccess(signal);
    signal?.throwIfAborted?.();
    if (!current()) throw Error('Session ended');
    const value = await command(args, input);
    signal?.throwIfAborted?.();
    if (!current()) throw Error('Session ended');
    return value;
  }

  async function findTarget(change) {
    const windows = await native(['list-windows']);
    if (!Array.isArray(windows)) throw Error('No such window');
    const matches = windows.filter(window => safeWindow(window, app));
    if (matches.length > 1) throw Error('Ambiguous target');
    if (!matches.length) throw Error('No such window');
    if (target && !sameWindow(target, matches[0])) throw Error('Window changed');
    if (target && target.title !== matches[0].title && change !== 'navigation') {
      const dirty = change === 'write' && target.title && matches[0].title === '*' + target.title;
      if (!dirty) throw Error('Window changed');
    }
    target = { ...matches[0] };
    return matches[0];
  }

  async function readControls() {
    // Request the actual tree even when Electron activation guidance is inconclusive.
    // A missing or partial tree still stops the task.
    const snapshot = await native(['snapshot', '--window-id', target.id, '-i', '--compact', '--force-electron-a11y']);
    if (!snapshot?.tree || snapshot.complete === false) throw Error('No controls');
    const items = collect(snapshot.tree);
    if (openedChat && !hasComposer(items, openedChat)) throw Error('Window changed');
    if (!items.length) throw Error('No controls');
    return items;
  }

  async function readFresh(change) {
    await findTarget(change);
    const items = await readControls();
    await findTarget();
    return items;
  }

  // Resolve the user's field before planning. A shorter label occurring in
  // the instruction is not permission to write to that other editor.
  function draftEditor(items) {
    const editors = items.filter(editable);
    if (openedChat) return unique(editors, item => words(item.name) === words('Message ' + openedChat));
    const suffix = ' in ' + words(app);
    let label = words(field).replace(/^(?:in|into|at|to) /, '');
    if (label.endsWith(suffix)) label = label.slice(0, -suffix.length);
    const plain = label.replace(/^the /, '').replace(/ (?:field|input|text box)$/, '');
    for (const name of [label, plain, 'message ' + plain]) {
      const matches = editors.filter(item => words(item.name) === name);
      if (matches.length > 1) throw Error('Destination unclear');
      if (matches.length) return matches[0];
    }
    throw Error('Field unavailable');
  }

  async function observe() {
    // Reuse the verified chat readback for planning only. Each action still
    // resolves a new native reference in freshControl before dispatch.
    const items = postClick ?? await readFresh();
    postClick = undefined;
    const isT3 = t3App.test(appName(app));
    const relevant = literal && (!navigate || openedChat) ? [draftEditor(items)] : items.filter(item => {
      const namedEditor = editable(item) && editorMentioned(destination, item.name);
      const namedChat = navigation(item, isT3) && containsPhrase(destination, chatName(item, isT3));
      if (literal) return namedChat;
      return namedEditor || namedChat;
    });
    latest = new Map();
    const controls = relevant.slice(0, 50).map(item => {
      if (!Number.isSafeInteger(nextId)) throw Error('Step limit');
      const id = nextId++;
      latest.set(id, item);
      const operation = !editable(item) ? 'press' : literal ? 'type' : 'focus';
      const draft = operation === 'type' ? literal : '';
      return { id, operation, literal:draft, role: item.role, name: item.name, value: editable(item) && empty(item.value) ? '' : editable(item) ? '[non-empty]' : '', group: item.group };
    });
    if (!controls.length) throw Error('No controls');
    return { controls };
  }

  async function freshControl(observed) {
    const items = await readFresh();
    const matches = items.filter(item => sameControl(item, observed));
    if (matches.length !== 1 || !sameState(observed, matches[0])) throw Error('Window changed');
    return { items, item: matches[0] };
  }

  function unique(items, predicate) {
    const matches = items.filter(predicate);
    if (matches.length !== 1) throw Error('Unknown control');
    return matches[0];
  }

  async function executeClick(observed) {
    if (forbiddenAction.test(observed.name)) throw Error('Manual action');
    const isT3 = t3App.test(appName(app));
    if (!navigation(observed, isT3) || !observed.actions.includes('Click')) throw Error('Unknown control');
    const title = chatName(observed, isT3);
    if (!containsPhrase(destination, title) || forbiddenAction.test(title)) throw Error('Unknown control');
    const { items, item } = await freshControl(observed);
    unique(items, candidate => navigation(candidate, isT3) && words(chatName(candidate, isT3)) === words(title));
    const open = hasComposer(items, title) || item.selected;
    if (!open) await native(['click', item.ref]);
    const after = await readFresh(open ? undefined : 'navigation');
    const opened = hasComposer(after, title) || after.some(candidate => navigation(candidate, isT3) &&
      words(chatName(candidate, isT3)) === words(title) && candidate.selected);
    if (!opened) throw Error('Unverified');
    if (literal) {
      openedChat = title;
      postClick = after;
      return { done: false };
    }
    result = { outcome: 'control verified', reply: 'The requested conversation is open.' };
    return { done: true };
  }

  async function executeText(observed, text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 2000 || literal !== text ||
        /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(text)) throw Error('Invalid text');
    if (!editable(observed) || !observed.actions.includes('SetValue') || !editorMentioned(destination, observed.name)) throw Error('Field unavailable');
    const { items, item } = await freshControl(observed);
    if (draftEditor(items) !== item || !empty(item.value)) throw Error('Field unavailable');
    // Recheck the field after window validation and use the newest reference.
    const final = draftEditor(await readControls());
    if (!sameControl(item, final) || !sameState(item, final)) throw Error('Window changed');
    await findTarget();
    await native(['set-value', final.ref, '--stdin'], text);
    const after = await readFresh('write');
    const fields = after.filter(candidate => editable(candidate) && words(candidate.name) === words(item.name));
    if (fields.length !== 1 || cleanValue(fields[0].value) !== text) throw Error('Unverified');
    result = { outcome: 'text verified', reply: 'I verified the text in the field. It is unsent.' };
    return { done: true };
  }

  async function executeFocus(observed) {
    const unquoted = String(task).replace(/"[^"\r\n]*"|“[^”\r\n]*”/gu, ' ');
    if (!/\b(?:focus|put the cursor|place the cursor|move the caret)\b/i.test(unquoted) || literal ||
        !editable(observed) || !editorMentioned(destination, observed.name) || !observed.actions.includes('SetFocus')) throw Error('Unknown control');
    const { items, item } = await freshControl(observed);
    unique(items, candidate => editable(candidate) && words(candidate.name) === words(item.name));
    if (!item.focused) await native(['focus', item.ref]);
    const after = await readFresh();
    const fields = after.filter(candidate => editable(candidate) && words(candidate.name) === words(item.name));
    if (fields.length !== 1 || !fields[0].focused) throw Error('Unverified');

    result = { outcome: 'control verified', reply: 'The requested field is focused.' };
    return { done: true };
  }

  async function execute(action) {
    if (!action || typeof action !== 'object' || Array.isArray(action) ||
        Object.keys(action).some(key => !['action', 'id', 'text'].includes(key)) ||
        !Number.isSafeInteger(action.id) || action.id < 1 || used.has(action.id)) throw Error('Unknown control');
    const observed = latest.get(action.id);
    if (!observed) throw Error('Unknown control');
    used.add(action.id);
    if (action.action === 'click') return executeClick(observed);
    if (action.action === 'type') return executeText(observed, action.text);
    if (action.action === 'focus') return executeFocus(observed);
    throw Error('Unknown control');
  }

  return { observe, execute, get result() { return result; } };
}

module.exports = { createFreefallExecution, validApp, containsPhrase };
