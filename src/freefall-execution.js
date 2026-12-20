'use strict';
const { t3App, stateOf } = require('./draft');
const { controls: nativeControls } = require('./agent');
const {execFile} = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const run = require('node:util').promisify(execFile);

const blocked = /voice bubble|terminal|powershell|cmd(?:\.exe)?|console|devtools|1password/i;

const editorRole = /^(?:edit|text ?(?:area|field|box)|textbox)$/i;
const forbiddenAction = /\b(?:send|submit|publish|post|approve|authori[sz]e|grant|allow|accept permission)\b/i;
const words = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const appName = value => String(value || '').normalize('NFKC').trim().replace(/\.exe$/i, '').toLowerCase();
const editable = item => editorRole.test(item.role) && !item.readonly && !item.disabled && !item.protected;
const empty = value => ['', '\n', '\r\n'].includes(value);
const cleanValue = value => String(value ?? '').replace(/\r?\n$/, '');
function validApp(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 120 &&
    !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value) && !blocked.test(value);
}

function appMatches(actual, requested) {
  const canonical=name=>appName(name).replace(/^t3 code \(nightly\)$/,'t3 code nightly').replace(/^google chrome$/,'chrome').replace(/^microsoft edge$|^msedge$/,'edge');
  return canonical(actual) === canonical(requested) || (t3App.test(appName(actual)) && t3App.test(appName(requested)) && !/nightly/i.test(requested));
}

function validDraft(value) {
  if (typeof value !== 'string') return false;
  if (!value.length || value.length > 12000) return false;
  const normalized = value.replace(/\r\n/g, '\n');
  for (const character of normalized) {
    const code = character.codePointAt(0);
    if ((code >= 0xd800 && code <= 0xdfff) ||
        ((code < 0x20 || (code >= 0x7f && code <= 0x9f)) && code !== 0x09 && code !== 0x0a) ||
        code === 0x061c || code === 0x200e || code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x206f)) return false;
  }
  return true;
}

function normalizeDraft(value) { return value.replace(/\r\n/g, '\n'); }

async function registeredMacApp(app, signal, { execute = run, realpath = fs.realpath } = {}) {
  if (!validApp(app)) return null;
  const canonical = appName(app).replace(/^google chrome$/,'chrome').replace(/^microsoft edge$|^msedge$/,'edge');
  const names = canonical === 'chrome' ? ['Chrome', 'Google Chrome'] :
    canonical === 'edge' ? ['Edge', 'Microsoft Edge'] : [app.trim()];
  const quote = value => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const predicate = `kMDItemContentType == "com.apple.application-bundle" && (${names.map(name => `kMDItemDisplayName == "${quote(name)}"c`).join(' || ')})`;
  const roots = ['/Applications', '/System/Applications'];
  const invoke = (exe, args) => execute(exe, args, { signal, timeout: 5000, windowsHide: true });
  let paths;
  try {
    const listings = await Promise.all(roots.map(root => invoke('/usr/bin/mdfind', ['-0', '-onlyin', root, predicate])));
    paths = [...new Set(listings.flatMap(result => String(result.stdout || '').split('\0').filter(Boolean)))];
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
  const matches = [];
  for (const candidate of paths) {
    let bundlePath;
    try { bundlePath = await realpath(path.posix.resolve(candidate)); }
    catch (error) { if (signal?.aborted) throw error; continue; }
    if (!/\.app$/i.test(bundlePath) || !roots.some(root => bundlePath.startsWith(root + '/'))) continue;
    let display, bundleId;
    try {
      const [displayResult, bundleResult] = await Promise.all([
        invoke('/usr/bin/mdls', ['-raw', '-name', 'kMDItemDisplayName', bundlePath]),
        invoke('/usr/bin/mdls', ['-raw', '-name', 'kMDItemCFBundleIdentifier', bundlePath]),
      ]);
      display = String(displayResult.stdout || '').trim();
      bundleId = String(bundleResult.stdout || '').trim();
    } catch (error) { if (signal?.aborted) throw error; continue; }
    if (!display || !/^[\w.-]+$/u.test(bundleId) || !appMatches(display, app)) continue;
    let workspacePath;
    try {
      const script = `ObjC.import('AppKit'); var url = $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier(${JSON.stringify(bundleId)}); url ? ObjC.unwrap(url.path) : ''`;
      workspacePath = String((await invoke('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script])).stdout || '').trim();
      if (!workspacePath || await realpath(path.posix.resolve(workspacePath)) !== bundlePath) continue;
    } catch (error) { if (signal?.aborted) throw error; continue; }
    try { await invoke('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=2', bundlePath]); }
    catch (error) { if (signal?.aborted) throw error; continue; }
    matches.push({ name: display, product: display, bundleId, path: bundlePath });
  }
  return matches.length === 1 ? matches[0] : null;
}

// Match the OS product name or executable, never a window title or a path
// supplied by the model. Only machine-registered, installed programs qualify.
async function registeredApp(app, signal) {
  if (!validApp(app)) return null;
  if (process.platform === 'darwin') return registeredMacApp(app, signal);
  if (process.platform !== 'win32') return null;
  const script = [
    "$roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}) | Where-Object { $_ }",
    "function Normalize-AppName([string]$name) {",
    "  $value = [IO.Path]::GetFileNameWithoutExtension($name).ToLowerInvariant()",
    "  if ($value -in @('google chrome')) { return 'chrome' }",
    "  if ($value -in @('microsoft edge','msedge')) { return 'edge' }",
    "  return $value",
    "}",
    "Get-ChildItem 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths' | ForEach-Object {",
    "  $file = [string]$_.GetValue('')",
    "  $file = $file.Trim('\"')",
    "  if ($file -notmatch '^[a-z]:\\\\[^:]+\\.exe$') { return }",
    "  try { $file = [IO.Path]::GetFullPath($file) } catch { return }",
    "  if (!($roots | Where-Object { $file.StartsWith($_+'\\',[StringComparison]::OrdinalIgnoreCase) })) { return }",
    "  $item = Get-Item -LiteralPath $file -ErrorAction SilentlyContinue",
    "  if ($item -and ((Normalize-AppName $item.Name) -eq (Normalize-AppName $env:VB_APP) -or (Normalize-AppName $item.VersionInfo.ProductName) -eq (Normalize-AppName $env:VB_APP))) {",
    "    [pscustomobject]@{name=$item.Name;product=$item.VersionInfo.ProductName;path=$item.FullName}",
    "  }",
    "} | ConvertTo-Json -Compress",
  ].join('\n');
  const exe=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const {stdout}=await run(exe,['-NoProfile','-NonInteractive','-Command',script],
    {windowsHide:true,signal,timeout:5000,env:{...process.env,VB_APP:appName(app)}});
  const entry=JSON.parse(stdout.trim()||'null');
  if (Array.isArray(entry)) throw Error('Ambiguous target');
  return entry && validApp(entry.name) && validApp(entry.product) && [entry.name,entry.product].some(name=>appMatches(name,app))
    ? entry : null;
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
  if (!item.name?.trim() || item.name.startsWith('-') || item.name.length > 200 || forbiddenAction.test(item.name) ||
      /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(item.name)) return false;
  if (/^tab$/i.test(item.role)) return item.actions.includes('Click') || item.actions.includes('Select');
  if (/^(?:listitem|treeitem)$/i.test(item.role) && item.actions.includes('Select')) return true;
  return /^(?:threads|chats|conversations)$/i.test(item.group) && item.actions.includes('Click') &&
    (/^(?:listitem|treeitem|option)$/i.test(item.role) ||
      (isT3 && item.role.toLowerCase() === 'button' && item.name.includes(', ')));
}

function chatName(item, isT3) {
  return String(isT3 && /^button$/i.test(item.role) ? item.name.split(', ')[0] : item.name).trim();
}

function collect(root, valueLimit = 2200) {
  return nativeControls(root).map(item => ({
    ref: item.ref,
    role: item.role,
    name: item.rawName,
    group: item.group,
    value: typeof item.rawValue === 'string' ? item.rawValue.slice(0, valueLimit) : null,
    valueTruncated: typeof item.rawValue === 'string' && item.rawValue.length > valueLimit,
    actions: item.actions || [],
    readonly: item.readonly === true,
    disabled: stateOf(item, 'disabled'),
    protected: stateOf(item, 'protected'),
    selected: item.selected === true,
    focused: item.focused === true,
  }));
}

function sameControl(a, b) {
  return a.window === b.window && a.role === b.role && a.name === b.name && a.group === b.group;
}

function sameState(a, b) {
  return a.value === b.value && a.valueTruncated === b.valueTruncated && a.readonly === b.readonly && a.disabled === b.disabled &&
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
  const none = {literal:'', destination:task};
  if (/\bput (?:the )?cursor\b/i.test(masked)) return none;
  const verb = /\b(?:type|draft|write|enter|fill|insert|put)\b/i.exec(masked);
  if (!verb) return none;
  const start = verb.index + verb[0].length;
  const before = masked.slice(0,verb.index).trim();
  const navigate = /\b(?:switch|navigate|go to|open)\b/i.test(before) &&
    (!/^(?:in|into|at)\b/i.test(before) || /(?:\b(?:and|then)|[,;.])$/i.test(before));
  const rest = task.slice(start).trimStart().replace(/^:\s*/, '');
  const quoted = /^(?:"([^"]*)"|“([^”]*)”)/u.exec(rest);
  const prefix = task.slice(0,verb.index).trim();
  const destination = navigate ? prefix.replace(/(?:\b(?:and|then)|[,;.\s])+$/i, '').trim() : '';
  const trailing = /\b(?:in|into|at)\b/i.test(masked.slice(0,verb.index));
  if (!quoted && before && !navigate && !trailing && !/^(?:please|can you|could you|would you)$/i.test(before)) return none;
  if (quoted) {
    const after = rest.slice(quoted[0].length).trimStart();
    if (!/^(?:in|into|at|to)\b/i.test(after) && (after || !trailing)) throw Error('Invalid text');
    const literal = quoted[1] ?? quoted[2];
    if (!literal.trim()) throw Error('Invalid text');
    return {literal, destination, field:after || prefix, navigate};
  }
  if (trailing && !navigate) return {literal:rest, destination, field:prefix};
  // Prefer the explicit "into" delimiter. Never authorize just a prefix of
  // an ambiguous unquoted payload.
  const delimiters = [...rest.matchAll(/(?<=\s)(into|in|at)\b/gi)];
  const explicit = delimiters.filter(m => m[1].toLowerCase() === 'into');
  if (explicit.length > 1 || (!explicit.length && delimiters.length > 1)) throw Error('Invalid text');
  const split = explicit[0] || delimiters[0];
  if (!split) return none;
  const field = rest.slice(split.index);
  return {literal:rest.slice(0,split.index).trim(), destination, field, navigate};
}

function structuredDraftTask(task) {
  const value = String(task || '').trim();
  if (/^draft in (?:the )?empty editor$/i.test(value)) return 'Type "draft" into the empty editor';
  const chat = /^draft in message in (.+)$/i.exec(value);
  if (!chat || chat[1].length > 120 || /[\x00-\x1f\x7f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/u.test(chat[1]) ||
      forbiddenAction.test(chat[1])) return null;
  const name = chat[1].trim();
  return name ? `Switch to ${name} and type "draft" into Message ${name}` : null;
}

function createFreefallExecution({ app, task, draftBody, launchAttempted = false, signal, command, tabs, site, progress = () => {}, resolveApp = registeredApp, checkAccess = async () => {}, current = () => true }) {
  if (!validApp(app) || typeof command !== 'function') throw Error('No such window');
  const structuredDraft = draftBody !== undefined;
  if (structuredDraft && !validDraft(draftBody)) throw Error('Invalid text');
  const executionTask = structuredDraft ? structuredDraftTask(task) : task;
  if (structuredDraft && !executionTask) throw Error('Invalid draft task');
  const parsed = parseDraft(executionTask);
  if (structuredDraft && parsed.literal && parsed.literal !== 'draft') throw Error('Invalid draft task');
  const literal = structuredDraft ? 'draft' : parsed.literal;
  const {destination, field, navigate} = parsed;
  let targets;
  let installed;
  let launched = false;
  let openedChat;
  let postClick;
  let latest = new Map();
  let nextId = 1;
  const used = new Set();
  let result;
  let inventory;
  let page,siteItem;

  async function guarded(operation) {
    signal?.throwIfAborted?.();
    if (!current()) throw Error('Session ended');
    await checkAccess(signal);
    signal?.throwIfAborted?.();
    if (!current()) throw Error('Session ended');
    const value = await operation();
    signal?.throwIfAborted?.();
    if (!current()) throw Error('Session ended');
    return value;
  }

  const native = (args,input) => guarded(()=>command(args,input));

  async function resolveLaunch() {
    const entry=await resolveApp(app,signal);
    if (entry || resolveApp!==registeredApp || process.platform!=='win32') return entry;
    if (opening()!=='only' && (!structuredDraft || launchAttempted)) return entry;
    progress('searching start');
    return require('./windows-start').startApp(app,signal);
  }

  async function findTarget(change) {
    const windows = await native(['list-windows']);
    if (!Array.isArray(windows)) throw Error('No such window');
    if (!targets && installed === undefined && !windows.some(w=>safeWindow(w,app))) {
      installed = await resolveLaunch();
      signal?.throwIfAborted();
      if (!current()) throw Error('Session ended');
    }
    const matches = installed?.matchWindows
      ? await guarded(()=>installed.matchWindows(windows.filter(w=>safeWindow(w,w.app_name))))
      : windows.filter(w=>safeWindow(w,app) || (installed && (safeWindow(w,installed.name) || safeWindow(w,installed.product))));
    if (matches.length > 1 && (literal || focus || launched)) throw Error('Ambiguous target');
    if (!matches.length) {
      if (!targets && !launched && installed?.path && opening() &&
          !windows.some(w=>appMatches(w.app_name,installed.name))) return null;
      throw Error('No such window');
    }
    if (targets && matches.length !== targets.length) throw Error('Window changed');
    for (const previous of targets || []) {
      const current = matches.find(w=>sameWindow(previous,w));
      if (!current) throw Error('Window changed');
      const dirty = change === 'write' && previous.title && current.title === '*' + previous.title;
      if (current.title !== previous.title && !dirty && change !== previous.id) throw Error('Window changed');
    }
    targets = matches.map(w=>({...w}));
    return matches[0];
  }

  async function readControls() {
    // Request the actual tree even when Electron activation guidance is inconclusive.
    // A missing or partial tree still stops the task.
    const items = [];
    for (const target of targets) {
      const snapshot = await native(['snapshot', '--window-id', target.id, '-i', '--compact', '--force-electron-a11y']);
      if (!snapshot?.tree || snapshot.complete === false) throw Error('No controls');
      for (const item of collect(snapshot.tree, structuredDraft ? 12002 : 2200)) items.push({...item,window:target.id});
    }
    if (openedChat && !hasComposer(items, openedChat)) throw Error('Window changed');
    if (!items.length) throw Error('No controls');
    return items;
  }

  async function readFresh(change) {
    if (tabTask && tabs) {
      const [scan,lookup]=await Promise.allSettled([
        findTarget(change).then(window=>window ? guarded(()=>tabs(targets,null,signal)) : null),
        site && guarded(site),
      ]);
      if (scan.status==='rejected') throw scan.reason;
      if (lookup.status==='rejected') throw lookup.reason;
      const rows=scan.value,match=lookup.value;
      if (rows===null) return null;
      if (!Array.isArray(rows) || !rows.length) throw Error('No tabs');
      inventory=rows.map(({name,key,window,selected})=>({name,key,window,selected,role:'tab',group:'Tabs',actions:['Select']}));
      if (match) {
        const bound=inventory.filter(t=>t.name===match.title || t.name.startsWith(match.title+' - Part of group '));
        if (!bound.length) throw Error('Tab not exposed');
        if (bound.length!==1 || !navigation(bound[0],false)) throw Error('Ambiguous tab');
        page=match;
        siteItem=bound[0];
      }
      return inventory;
    }
    if (!await findTarget(change)) return null;
    if (opening() === 'only') return [];
    const items = await readControls();
    await findTarget();
    return items;
  }

  // Bind the complete target label before planning and on each fresh read.
  // Quoted names are literal. Never let the planner choose a substring.
  const isT3 = t3App.test(appName(app)) || /^t3 code nightly$/i.test(app);
  const focus = /^(?:please\s+)?(?:focus(?: on)?|put the cursor in|place the cursor in|move the caret to)\s+(.+)$/i.exec(destination);
  const chatRequest = destination.replace(/^(?:please\s+)?(?:switch(?: to)?|navigate to|go to|open|select|click(?: on)?)\s+/i, '')
    .replace(/[.!?]\s+do not click send[.!?]?$/i, '');
  const fieldRequest = field ? field.replace(/^(?:in|into|at|to)\s+/i, '') : focus?.[1];
  const tabTask = !literal && !focus && /\btabs?\b/i.test(task);
  const tabGoal=words(task);
  const explicitSwitch=/^(?:(?:can you|please|could you|would you) )*(?:open|show|bring|select|switch|go to|activate|navigate to|move to)\b/.test(tabGoal);

  function opening() {
    if (structuredDraft && !launchAttempted) return 'continue';
    if (literal || focus) return false;
    const goal = words(task).replace(/^(?:(?:can you|please|could you|would you) )*(?:open|start|launch|go to) (?:the )?/, '');
    if (goal === words(task)) return false;
    const names = [app,installed?.name,installed?.product].filter(Boolean).map(n=>words(appName(n)));
    if (names.includes(goal)) return 'only';
    return names.some(name=>goal.startsWith(name+' and ') || goal.startsWith(name+' then ') || goal.startsWith(name+' with ') ||
      goal.endsWith(' in '+name)) && 'continue';
  }

  function resolveTarget(items, chat) {
    const request = chat ? chatRequest : fieldRequest;
    if (!request) throw Error('Destination unclear');
    const candidates = items.filter(item => chat ? navigation(item, isT3) : editable(item));
    const labelOf = item => words(chat ? chatName(item, isT3) : item.name);
    const quoted = /^(?:the\s+)?(?:"([^"]+)"|“([^”]+)”)/i.exec(request);
    if (quoted) return unique(candidates, item => labelOf(item) === words(quoted[1] || quoted[2]));
    const suffix = ' in ' + words(app);
    let label = words(request);
    if (label.endsWith(suffix)) {
      if (candidates.some(item => labelOf(item) === label)) throw Error('Destination unclear');
      label = label.slice(0, -suffix.length);
    }
    const plain = label.replace(/^the /, '').replace(chat ? / (?:chat|thread|conversation)$/ : / (?:field|input|text box)$/, '');
    const names = chat ? [label, plain] : [label, plain, 'message ' + plain];
    for (const name of names) {
      const matches = candidates.filter(item => labelOf(item) === name);
      if (matches.length > 1) throw Error('Destination unclear');
      if (matches.length) return matches[0];
    }
    throw Error(chat ? 'No controls' : 'Field unavailable');
  }

  function requestedEditor(items) {
    if (structuredDraft && /^(?:the )?empty editor$/i.test(String(fieldRequest || '').trim())) {
      const candidates = items.filter(item => editable(item) && item.actions.includes('SetValue') && empty(item.value) &&
        !/\b(search|filter|rename|password|address bar)\b/i.test(item.name));
      if (candidates.length !== 1) throw Error(candidates.length ? 'Destination unclear' : 'Field unavailable');
      return candidates[0];
    }
    const selected = resolveTarget(items, false);
    if (openedChat && words(selected.name) !== words('Message ' + openedChat)) throw Error('Destination unclear');
    return selected;
  }

  async function observe() {
    if (tabTask && (/\b(?:without (?:switching|selecting|activating)|do not switch|don t switch)\b/.test(tabGoal) ||
        /^(?:(?:can you|please|could you|would you) )*(?:read|check whether|check if|tell me|is|are|inspect|describe|summarize|don t|do not|never)\b/.test(tabGoal)))
      throw Error('No action');
    // Execution always refreshes the selected reference before dispatch.
    const items = postClick ?? await readFresh();
    postClick = undefined;
    if (!items || opening() === 'only') {
      const id=nextId++;
      latest=new Map([[id,{application:true}]]);
      return {press:opening()==='only'||structuredDraft?id:undefined,controls:[{id,operation:'press',role:'button',name:'Open '+(installed?.product || app),
        value:items ? '[already open]' : '',group:'Applications'}]};
    }
    const chat = literal ? navigate && !openedChat : !focus;
    const choices = !chat ? [requestedEditor(items)] : literal ? [resolveTarget(items,true)] : destinations(items);
    const operation = chat ? 'press' : literal ? 'type' : 'focus';
    latest = new Map(choices.map(item=>[nextId++,item]));
    const controls=Array.from(latest,([id,item])=>({id, operation, literal:operation === 'type' ? literal : '',
      role:item.role, name:item.name, value:chat ? (item.selected ? '[selected]' : '') : empty(item.value) ? '' : '[non-empty]', group:item.group}));
    if (!inventory) return {controls};
    // A single explicitly named tab needs no second language-model decision.
    const goal=' '+words(task)+' ';
    const matches=inventory.filter(t=>words(t.name) && goal.includes(' '+words(t.name)+' '));
    const [item]=matches;
    const named=matches.length===1 && (goal.includes(' '+words(item.name)+' tab ') || goal.includes(' tab '+words(item.name)+' '));
    const direct=explicitSwitch && !/\b(?:not|except|instead|never|don t|avoid|close|delete|before|after|unless|or|without)\b/.test(goal) &&
      controls.find(c=>latest.get(c.id)===(siteItem || (named && item)));
    return {controls,press:direct?.id};
  }

  async function verifySite(error) {
    const fresh=await guarded(site);
    if (!fresh || fresh.targetId!==page.targetId || fresh.host!==page.host || fresh.title!==page.title) throw Error(error);
  }

  function destinations(items) {
    if (siteItem) return [siteItem];
    const options=items.filter(item=>navigation(item,isT3));
    if (!options.length) throw Error('No controls');
    if (options.length<=50) return options;
    const tokens=new Set(words(task).split(' '));
    const score=item=>words(item.name).split(' ').filter(token=>tokens.has(token)).length;
    return options.sort((a,b)=>score(b)-score(a)).slice(0,50);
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

  async function present(id) {
    if (literal || /\b(?:background|without (?:changing|taking|stealing|switching) focus)\b/i.test(task)) return;
    const target=targets.find(w=>w.id===id);
    if (!target) throw Error('Window changed');
    if (target.minimized) {
      progress('restoring window');
      await native(['restore','--headed','--window-id',target.id]);
      await findTarget();
    }
    if (targets.some(w=>w.id===id && w.is_focused && !w.minimized)) return;
    progress('checking result');
    await native(['focus-window','--headed','--window-id',target.id]);
    const deadline=Date.now()+1200;
    do {
      await findTarget();
      if (targets.some(w=>w.id===id && !w.minimized && w.is_focused===true)) return;
      await require('node:timers/promises').setTimeout(90,undefined,{signal});
    } while (Date.now()<deadline);
    throw Error('Unverified');
  }

  async function executeClick(observed) {
    if (observed.application) {
      if (launched || !opening()) throw Error('Window changed');
      if (targets && opening()==='only') {
        await findTarget();
        const first=targets[0];
        // Opening the app never chooses a document for a later edit.
        const visible=targets.filter(w=>!w.minimized);
        const sameProcess=first.process_instance && targets.every(w=>w.pid===first.pid && w.process_instance===first.process_instance);
        if (targets.length!==1 && !(sameProcess && visible.length<=1)) throw Error('Ambiguous target');
        await present((visible[0]||first).id);
        result={evidence:'app',outcome:'control verified',reply:'The requested app is already open.'};
        return {done:true};
      }
      if (await findTarget()) throw Error('Window changed');
      // Start revalidates its pinned identity at dispatch, including the shortcut digest.
      let entry=installed.open ? installed : await guarded(resolveLaunch);
      if (!entry || entry.path!==installed.path || entry.name!==installed.name ||
          entry.link!==installed.link || entry.digest!==installed.digest) throw Error('Window changed');
      launched=true;
      progress('launch dispatch');
      let started;
      const flags=opening()==='only' && process.platform==='win32' ? ['--activate','--headed'] : [];
      try { started=entry.open ? await guarded(entry.open) : await native(['launch',entry.path,...flags]); }
      catch (err) {
        // The native adapter only reports this code for a confirmed non-delivery.
        if (err.message==='Desktop action failed' && !entry.matchWindows && resolveApp===registeredApp &&
            process.platform==='win32' && opening()==='only') {
          progress('searching start');
          const fallback=await guarded(()=>require('./windows-start').startApp(app,signal));
          if (!fallback || fallback.path.toLowerCase()!==entry.path.toLowerCase()) throw err;
          installed=entry=fallback;
          progress('launch dispatch');
          await guarded(entry.open);
        } else if (err.message!=='Unverified' && !(entry.matchWindows && err.message==='Desktop action failed')) throw err;
      }
      progress('checking result');
      // A launcher may exit while a separate UI is starting. Observe, never relaunch.
      const deadline=Date.now()+5000;
      let window;
      for (;;) {
        try { window=await findTarget(); break; }
        catch (err) {
          if (err.message!=='No such window') throw err;
          if (Date.now()>=deadline) throw Error('Unverified');
          await require('node:timers/promises').setTimeout(140,undefined,{signal});
        }
      }
      if (!entry.matchWindows && (!started?.window || !sameWindow(started.window,window))) throw Error('Unverified');
      if (opening() !== 'only') return {done:false};
      await present(window.id);
      result={evidence:'app',outcome:'control verified',reply:'The requested app is open.'};
      return {done:true};
    }
    if (forbiddenAction.test(observed.name)) throw Error('Manual action');
    if (!navigation(observed, isT3)) throw Error('Unknown control');
    const title = chatName(observed, isT3);
    if (forbiddenAction.test(title)) throw Error('Unknown control');
    const { items, item } = inventory ? {items:inventory,item:observed} : await freshControl(observed);
    if (literal && resolveTarget(items, true) !== item) throw Error('Window changed');
    const candidates=items.filter(c=>navigation(c,isT3));
    const label=c=>words(chatName(c,isT3));
    if (inventory && items.filter(c=>label(c)===label(item)).length!==1) throw Error('Ambiguous tab');
    if (!inventory) unique(candidates,c=>label(c)===label(item));
    const goal=' '+words(destination)+' ';
    const named=candidates.filter(c=>goal.includes(' '+label(c)+' '));
    if (named.length && (!named.includes(item) || named.some(c=>label(c).length>label(item).length))) throw Error('Destination unclear');
    if (inventory) {
      await Promise.all([findTarget(),page && verifySite('Window changed')]);
      const verified=await guarded(()=>tabs(targets,item,signal));
      if (!verified?.selected || verified.key!==item.key || verified.window!==item.window || verified.name!==item.name)
        throw Error('Unverified');
      await findTarget(item.window);
      await present(item.window);
      if (page) await verifySite('Unverified');
      result={evidence:'tab',outcome:'control verified',reply:'I verified the selected tab.'};
      return {done:true};
    }
    const open = (isT3 && hasComposer(items, title)) || item.selected;
    if (!open) await native(item.actions.includes('Select') ? ['select',item.ref,item.name] : ['click',item.ref]);
    const after = await readFresh(open ? undefined : item.window);
    const matching=after.filter(c=>navigation(c,isT3) && label(c)===label(item));
    const opened = matching.length===1 && sameControl(item,matching[0]) &&
      (matching[0].selected || (isT3 && hasComposer(after,title)));
    if (!opened) throw Error('Unverified');
    if (/^tab$/i.test(item.role)) await present(item.window);
    if (literal) {
      openedChat = title;
      postClick = after;
      return { done: false };
    }
    result = {evidence:'selection', outcome: 'control verified', reply: 'The requested item is selected.' };
    return { done: true };
  }

  async function executeText(observed, text) {
    const validText = structuredDraft ? text === 'draft' && validDraft(draftBody) :
      typeof text === 'string' && !!text.trim() && text.length <= 2000 && literal === text &&
        !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(text);
    if (!validText) throw Error('Invalid text');
    const value = structuredDraft ? normalizeDraft(draftBody) : text;
    if (!editable(observed) || !observed.actions.includes('SetValue')) throw Error('Field unavailable');
    const { items, item } = await freshControl(observed);
    if (requestedEditor(items) !== item || !empty(item.value)) throw Error('Field unavailable');
    // Recheck the field after window validation and use the newest reference.
    const final = requestedEditor(await readControls());
    if (!sameControl(item, final) || !sameState(item, final)) throw Error('Window changed');
    await findTarget();
    await native(['set-value', final.ref, '--stdin'], value);
    const after = await readFresh('write');
    const fields = after.filter(candidate => editable(candidate) && words(candidate.name) === words(item.name));
    const rawReadback = fields.length === 1 ? fields[0].value : null;
    const normalizedReadback = structuredDraft ? normalizeDraft(String(rawReadback ?? '')) : null;
    const readback = structuredDraft ? (normalizedReadback === value + '\n' ? value : normalizedReadback) : cleanValue(rawReadback);
    if (fields.length !== 1 || (structuredDraft && fields[0].valueTruncated) || readback !== value) throw Error('Unverified');
    result = { outcome: 'text verified', reply: 'I verified the text in the field. It is unsent.' };
    return { done: true };
  }

  async function executeFocus(observed) {
    const unquoted = String(task).replace(/"[^"\r\n]*"|“[^”\r\n]*”/gu, ' ');
    if (!/\b(?:focus|put the cursor|place the cursor|move the caret)\b/i.test(unquoted) || literal ||
        !editable(observed) || !observed.actions.includes('SetFocus')) throw Error('Unknown control');
    const { items, item } = await freshControl(observed);
    if (requestedEditor(items) !== item) throw Error('Window changed');
    if (!item.focused) await native(['focus', item.ref]);
    const after = await readFresh();
    const fields = after.filter(candidate => editable(candidate) && words(candidate.name) === words(item.name));
    if (fields.length !== 1 || !fields[0].focused) throw Error('Unverified');

    result = {evidence:'focus', outcome: 'control verified', reply: 'The requested field is focused.' };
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

async function launchOnly(options) {
  const execution = createFreefallExecution({ ...options, task: `Open ${options.app}` });
  options.progress?.('finding window');
  const observation = await execution.observe();
  const [control] = observation.controls || [];
  if (observation.controls?.length !== 1 || control.operation !== 'press' || control.group !== 'Applications') throw Error('Unverified');
  const completed = options.runFreefall ? await options.runFreefall({
    id:options.id,task:'Open '+options.app,signal:options.signal,observe:async()=>observation,
    execute:execution.execute,onProgress:options.progress,ask:async()=>{throw Error('No action');},
  }) : await execution.execute({ action: 'click', id: control.id });
  if (completed?.done !== true || execution.result?.outcome !== 'control verified' || execution.result?.evidence !== 'app') throw Error('Unverified');
  return execution.result;
}

module.exports = { safeWindow, sameWindow, createFreefallExecution, launchOnly, validDraft, validApp, appMatches, registeredApp, registeredMacApp };
