'use strict';

const byId = (id) => document.getElementById(id);
const main = document.querySelector('main');
const form = document.querySelector('form');
const heading = document.querySelector('h1');
const server = byId('serverUrl');
const next = byId('next');
const back = byId('back');
const record = byId('record');
const accelerator = byId('accelerator');
const manual = byId('manual');
const error = byId('error');
const steps = {
  welcome: ['Meet Voice Bubble', 'One shortcut opens your voice assistant over any app. Press it again to hide the bubble and turn off your mic.', 'Get started'],
  server: ['Choose a voice', 'Use a direct voice connection or connect your own server.', 'Continue'],
  shortcut: ['Choose your shortcut', 'Use it anywhere to start and stop a conversation.', 'Save shortcut'],
  ready: ['Say hello', 'Press your shortcut or open the bubble below. Allow microphone access when prompted.', 'Open bubble'],
  settings: ['Settings', '', 'Save changes'],
};
let step;
let isMac;
let isWindows;
let hotkey;
let recording = false;
let busy = false;
const opacity = byId('opacity');
let reviewed = '';
function personal({ pendingMemory, latestDraft }) {
  byId('candidate').textContent = pendingMemory;
  byId('suggestion').hidden = !pendingMemory || reviewed === pendingMemory;
  byId('memoryTab').textContent = byId('suggestion').hidden ? 'Memory' : 'Memory •';
  byId('draft').value = latestDraft;
  byId('clearDraft').hidden = !latestDraft;
}
window.settings.onPersonal(personal);
byId('dismiss').onclick = () => window.settings.dismiss('memory', byId('candidate').textContent);
byId('clearDraft').onclick = () => window.settings.dismiss('draft', byId('draft').value);
byId('add').onclick = () => {
  const notes = byId('notes');
  const candidate = byId('candidate').textContent;
  const next = [notes.value.trim(), candidate].filter(Boolean).join('\n');
  if (next.length > notes.maxLength) {
    error.textContent = 'Remove a preference to make room first.';
    return;
  }
  reviewed = candidate;
  notes.value = next;
  byId('suggestion').hidden = true;
  notes.focus();
};
let hasLiveKey = false;
function renderVoice() {
  const codex = byId('codexVoice').checked;
  byId('codexOptions').hidden = !codex;
  const showUsage = byId('liveVoice').checked && !byId('voice').hidden;
  byId('usageSummary').hidden = !showUsage;
  clearInterval(usageTimer);
  if (showUsage) {
    void refreshUsage();
    usageTimer = setInterval(refreshUsage, 5000);
  }
  byId('liveOptions').hidden = codex || (!byId('liveVoice').checked && !hasLiveKey);
  byId('voiceNote').hidden = codex;
  byId('removeLive').hidden = !hasLiveKey;
  byId('openAIKey').placeholder = hasLiveKey ? 'Saved on this device · Leave blank to keep' : 'sk-proj-…';
  renderFreefall();
}
function renderFreefall() {
  const options = byId('freefallOptions');
  options.hidden = false;
  const enabled = byId('computer').checked;
  const select = byId('freefallProvider');
  select.disabled = !enabled;
  if (!enabled) {
    byId('freefallHint').textContent = 'Enable computer access to choose a planner.';
    return;
  }
  let routeHost = 'configured endpoint';
  try { routeHost = new URL(byId('apiBase').value.trim()).hostname || routeHost; } catch {}
  const chatModel = byId('planModel').value;
  const apiModel = byId('model').value.trim();
  byId('freefallHint').textContent = {
    '': 'Off by default. Freefall cannot send or submit. Failed tasks stay with the selected provider.',
    ollama: 'Qwen (qwen3-vl:4b-instruct) checks app controls and status screenshots locally. Short findings go to your voice provider.',
    chatgpt: chatModel
      ? `ChatGPT (${chatModel}) receives the goal, relevant controls and status screenshots. Findings go to your voice provider.`
      : 'Connect ChatGPT and choose a model under Reasoning before saving this route.',
    '9router': routeHost !== 'configured endpoint' && apiModel
      ? `${routeHost} uses ${apiModel} for controls and ${byId('visionModel').value.trim() || apiModel} for status screenshots. Findings go to your voice provider.`
      : 'Set the OpenAI-compatible endpoint and model under Reasoning before saving this route.',
  }[select.value] || 'Choose one provider. Failed routes do not switch providers.';
}
byId('voice').onchange = event => {
  if (step==='server') byId('server').hidden=!byId('selfVoice').checked;
  if (event.target === byId('liveVoice') || event.target === byId('codexVoice')) byId('forgetLive').checked = false;
  if (byId('forgetLive').checked) {
    byId('selfVoice').checked = true;
    byId('openAIKey').value = '';
  }
  renderVoice();
};
let usageTimer;
async function refreshUsage() {
  const usage = await window.settings.liveUsage();
  if (!usage) return;
  for (const period of ['today', 'month']) {
    const seconds = usage[period];
    const minutes = Math.floor(seconds / 60);
    const time = minutes >= 60 ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm'
      : minutes + 'm ' + String(seconds % 60).padStart(2, '0') + 's';
    byId(period + 'Time').textContent = time;
    byId(period + 'Cost').textContent = '$' + (Math.round(seconds / 12) / 100).toFixed(2);
  }
  byId('usageSummary').textContent = usage.month
    ? 'GPT-Live · ~' + byId('monthCost').textContent + ' this month ›' : 'GPT-Live usage ›';
  byId('usageNote').textContent = !usage.saved ? 'Local history unavailable. Totals may be incomplete.'
    : usage.month ? 'Uses OpenAI’s audio time when available and estimates missing time. Calls count toward their start date.'
    : 'No GPT-Live usage recorded here this month.';
}
byId('usageSummary').onclick = () => {
  void refreshUsage();
  byId('liveUsage').showModal();
};
byId('closeUsage').onclick = () => byId('liveUsage').close();
let accountLoaded = false;
async function showAccount(action) {
  const button = byId('signIn');
  button.textContent = action === 'login' ? 'Cancel sign-in' : 'Continue with ChatGPT';
  button.disabled = action !== 'login';
  byId('signOut').disabled = true;
  byId('accountStatus').textContent = action === 'login' ? 'Finish signing in in your browser.' : 'Checking account…';
  const result = await window.settings.plan(action).catch(()=>null);
  if (!result) return;
  button.disabled = byId('signOut').disabled = false;
  button.textContent = 'Continue with ChatGPT';
  byId('accountStatus').textContent = result.error || (result.revoked === false
    ? 'Signed out locally. Disconnect Voice Bubble in ChatGPT settings to confirm revocation.' : '');
  if (result.connected === undefined) return;
  accountLoaded = !result.error;
  byId('chatIntro').hidden = button.hidden = !!result.connected;
  byId('signOut').hidden = byId('accountName').hidden = byId('choices').hidden = !result.connected;
  byId('accountName').textContent = result.email || 'Signed in';
  if (!result.connected) {
    if (byId('planComputer').checked || byId('freefallProvider').value === 'chatgpt') resetAccess();
    byId('apiComputer').checked = true;
    byId('planVoice').checked = false;
    byId('planModel').replaceChildren();
    return;
  }
  const select = byId('planModel'), prior = select.value;
  if (result.models.length) {
    select.replaceChildren(...result.models.map(m=>new Option(m.name,m.slug)));
    if (prior && result.models.some(m=>m.slug===prior)) select.value = prior;
    else if (prior) {
      select.prepend(new Option('Choose a replacement model',''));
      select.value = '';
    }
  } else if (!result.error) byId('accountStatus').textContent = 'No eligible models found. Check your ChatGPT plan.';
  if (result.welcome) byId('welcomePlan').showModal();
}
function resetAccess() {
  for (const id of ['handsFree','routineActions','allowDuringGames','editSelection']) byId(id).checked = false;
}
byId('signIn').onclick = () => byId('signIn').textContent === 'Cancel sign-in'
  ? window.settings.plan('cancel') : showAccount('login');
byId('signOut').onclick = () => showAccount('logout');
byId('manageUsage').onclick = () => window.settings.plan('usage');
byId('gotIt').onclick = () => byId('welcomePlan').close();
byId('apiComputer').onchange = byId('planComputer').onchange = resetAccess;
function showSource(chat) {
  byId('chatSource').setAttribute('aria-pressed', String(chat));
  byId('apiSource').setAttribute('aria-pressed', String(!chat));
  byId('chatOptions').hidden = !chat;
  byId('apiOptions').hidden = chat;
  if (chat && !accountLoaded) void showAccount('status');
}
byId('chatSource').onclick = () => showSource(true);
byId('apiSource').onclick = () => showSource(false);
byId('configureModels').onclick = () => {
  choosePanel('reasoning');
  byId(byId('planComputer').checked ? 'chatSource' : 'apiSource').focus();
};
byId('planModel').onchange = () => {
  if (byId('planComputer').checked || byId('freefallProvider').value === 'chatgpt') resetAccess();
};
byId('freefallProvider').onchange = () => { resetAccess(); renderFreefall(); };
const panels = ['general', 'voice', 'reasoning', 'assistant', 'memory', 'provider'];
function choosePanel(name) {
  for (const tab of panels) byId(tab + 'Tab').setAttribute('aria-pressed', String(tab === name));
  for (const id of ['server', 'shortcut', 'appearance']) byId(id).hidden = name !== 'general';
  byId('reasoning').hidden = name !== 'reasoning';
  if (name === 'reasoning') showSource(byId('planComputer').checked);
  byId('voice').hidden = name !== 'voice';
  renderVoice();
  byId('memory').hidden = name !== 'memory';
  byId('assistant').hidden = name !== 'assistant';
  byId('provider').hidden = name !== 'provider';
}
for (const tab of panels) byId(tab + 'Tab').onclick = () => choosePanel(tab);
opacity.oninput = () => {
  byId('percent').value = opacity.value + '%';
  window.settings.previewOpacity(opacity.valueAsNumber);
};

function renderKeys(container, accelerator) {
  const names = {
    CommandOrControl: isMac ? '⌘' : 'Ctrl', CmdOrCtrl: isMac ? '⌘' : 'Ctrl',
    Control: 'Ctrl', Command: '⌘', Alt: isMac ? 'Option' : 'Alt',
  };
  container.replaceChildren();
  for (const key of accelerator.split('+')) {
    const cap = document.createElement('kbd');
    cap.textContent = names[key] || key;
    container.append(cap);
  }
}

function setRecording(active) {
  recording = active;
  record.setAttribute('aria-pressed', String(active));
  byId('edit').textContent = active ? 'Cancel' : 'Change';
  byId('keyHelp').textContent = active ? 'Press a new shortcut. Esc cancels.' : 'Select Change to record new keys.';
  if (record.hidden) byId('keyHelp').textContent = 'Enter a shortcut like Alt+F9 or Control+Shift+Space.';
  renderKeys(byId('keys'), hotkey);
  next.disabled = active;
}

function show(name) {
  step = name;
  main.dataset.step = name;
  const [title, intro, action] = steps[name];
  heading.textContent = title;
  byId('intro').textContent = intro;
  next.textContent = action;
  error.textContent = '';
  byId('server').hidden = name !== 'settings' && (name !== 'server' || !byId('selfVoice').checked);
  byId('voice').hidden = name !== 'server';
  byId('shortcut').hidden = name !== 'shortcut' && name !== 'settings';
  byId('practice').hidden = name !== 'ready';
  byId('progress').hidden = name === 'settings';
  document.querySelector('nav').hidden = name !== 'settings';
  if (name === 'settings') choosePanel('general');
  back.hidden = name === 'welcome' || name === 'settings';
  back.textContent = name === 'ready' ? 'Maybe later' : 'Back';
  setRecording(false);
  if (name === 'ready') renderKeys(byId('chosen'), hotkey);
  main.hidden = false;
  if (name === 'server' || name === 'settings') server.focus();
  else heading.focus();
}

manual.addEventListener('click', () => {
  error.textContent = '';
  record.hidden = !record.hidden;
  accelerator.hidden = !record.hidden;
  manual.textContent = record.hidden ? 'Record instead' : 'Type instead';
  byId('keyLabel').htmlFor = record.hidden ? 'accelerator' : 'record';
  accelerator.value = hotkey;
  setRecording(!record.hidden);
  (record.hidden ? accelerator : record).focus();
  if (record.hidden) accelerator.select();
});

record.addEventListener('click', () => {
  error.textContent = '';
  setRecording(!recording);
});
record.addEventListener('blur', () => {
  if (recording) setRecording(false);
});
record.addEventListener('keydown', (event) => {
  if (!recording || event.key === 'Tab') return;
  event.preventDefault();
  if (event.repeat) return;
  if (event.key === 'Escape') return setRecording(false);
  const modifiers = [];
  if (event.metaKey) modifiers.push(isMac ? 'Command' : 'Super');
  if (event.ctrlKey) modifiers.push('Control');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  if (['Meta', 'Control', 'Alt', 'Shift'].includes(event.key)) {
    if (modifiers.length) renderKeys(byId('keys'), modifiers.join('+'));
    return;
  }
  const key = event.code.replace(/^(Key|Digit|Arrow)/, '');
  const functionKey = /^F([1-9]|1\d|2[0-4])$/.test(key);
  if (!functionKey && (!modifiers.length || !/^([A-Z0-9]|Space|Up|Down|Left|Right|Enter|Home|End|PageUp|PageDown|Backspace|Delete)$/.test(key))) {
    byId('keyHelp').textContent = 'Try a modifier with a letter or Space, or a function key.';
    return;
  }
  hotkey = [...modifiers, key].join('+');
  setRecording(false);
  byId('keyHelp').textContent = 'Shortcut recorded. Save to check availability.';
});

back.addEventListener('click', () => {
  if (step === 'ready') return window.close();
  show(step === 'shortcut' ? 'server' : 'welcome');
});
server.addEventListener('input', () => {
  error.textContent = '';
  byId('planVoice').checked = false;
  byId('apiComputer').checked = true;
  if (step === 'settings' && (hasLiveKey || byId('liveVoice').checked)) {
    byId('selfVoice').checked = true;
    byId('openAIKey').value = '';
    byId('forgetLive').checked = false;
    byId('liveSelection').checked = false;
    hasLiveKey = false;
    renderVoice();
    error.textContent = 'Changing servers removes the saved voice key. Close without saving to undo.';
  }
  if (step === 'settings' && (byId('selection').checked || byId('notes').value || byId('displayName').value || byId('instructions').value || byId('computer').checked)) {
    byId('notes').value = byId('displayName').value = byId('instructions').value = '';
    byId('selection').checked = false;
    byId('editSelection').checked = false;
    byId('computer').checked = false;
    byId('handsFree').checked = false;
    byId('allowDuringGames').checked = false;
    error.textContent = 'Changing servers clears saved preferences, instructions and computer access. Close without saving to undo.';
  }
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy || recording) return;
  if (step === 'welcome') return show('server');
  if (step === 'ready') return window.settings.start();

  busy = true;
  error.textContent = '';
  for (const control of form.elements) control.disabled = true;
  const current = step;
  next.textContent = step === 'server' ? 'Checking…' : 'Saving…';
  try {
    if (step === 'server') {
      if (!byId('selfVoice').checked) {
        if (byId('liveVoice').checked && !byId('openAIKey').value.trim() && !hasLiveKey) {
          error.textContent='Enter your OpenAI project key to use GPT-Live.';
          return;
        }
        server.value='';
        show('shortcut');
        return;
      }
      const result = await window.settings.check(server.value.trim());
      if (result.error) {
        error.textContent = result.error;
      } else {
        server.value = result.serverUrl;
        show('shortcut');
      }
    } else {
      const chosen = record.hidden ? accelerator.value.trim() : hotkey;
      const result = await window.settings.save({
        serverUrl: server.value.trim(), hotkey: chosen, launchAtLogin: byId('login').checked,
        planModel: byId('planModel').value, planVoice: byId('planVoice').checked,
        planComputer: byId('planComputer').checked,
        liveSelection: byId('liveSelection').checked,
        voice: byId('codexVoice').checked ? 'codex' : byId('liveVoice').checked ? 'live' : 'self',
        openAIKey: byId('codexVoice').checked ? '' : byId('openAIKey').value.trim(), forgetLive: byId('forgetLive').checked,
        selection: byId('selection').checked,
        editSelection: byId('editSelection').checked,
        displayName: byId('displayName').value, memory: byId('notes').value, reviewed,
        opacity: opacity.valueAsNumber, instructions: byId('instructions').value, computer: byId('computer').checked,
        handsFree: byId('handsFree').checked,
        routineActions: byId('routineActions').checked,
        allowDuringGames: byId('allowDuringGames').checked,
        freefallProvider: byId('freefallProvider').value,
        apiBase: byId('apiBase').value.trim(), model: byId('model').value.trim(),
        visionModel: byId('visionModel').value.trim(),
        key: byId('key').value.trim(), forget: byId('forget').checked,
      });
      if (!result.ok) error.textContent = result.error;
      else if (step === 'shortcut') {
        hotkey = chosen;
        show('ready');
      }
    }
  } catch {
    error.textContent = 'Setup couldn’t finish. Try again or reopen Settings.';
  } finally {
    for (const control of form.elements) control.disabled = false;
    if (step === current) next.textContent = steps[step][2];
    busy = false;
  }
});

window.settings.get().then((settings) => {
  isMac = settings.isMac;
  isWindows = settings.isWindows;
  hotkey = settings.hotkey;
  server.value = settings.serverUrl;
  byId('login').checked = settings.launchAtLogin;
  opacity.value = settings.opacity;
  byId('percent').value = opacity.value + '%';
  byId('planVoice').checked = !!settings.planVoice;
  byId(settings.planComputer ? 'planComputer' : 'apiComputer').checked = true;
  if (settings.planModel) byId('planModel').add(new Option(settings.planModel,settings.planModel));
  byId('liveSelection').checked = settings.liveSelection === true;
  hasLiveKey = !!settings.hasLiveKey;
  byId('liveVoice').checked = settings.voice === 'live';
  byId('codexVoice').checked = settings.voice === 'codex';
  byId('selfVoice').checked = !byId('liveVoice').checked && !byId('codexVoice').checked;
  byId('codexStatus').textContent = settings.codexInstalled
    ? 'Codex CLI found. Calls use its ChatGPT sign-in and plan limits.'
    : 'No local Codex sign-in found. GPT-Live works with an OpenAI project key.';
  if (settings.onboarding && !settings.serverUrl) {
    byId(settings.codexInstalled?'codexVoice':'liveVoice').checked=true;
  }
  renderVoice();
  byId('selection').checked = settings.selection === true;
  byId('editSelection').checked = settings.editSelection === true;
  byId('displayName').value = settings.displayName;
  byId('notes').value = settings.memory;
  personal(settings);
  byId('instructions').value = settings.instructions;
  byId('computer').checked = settings.computer;
  byId('freefallProvider').value = settings.freefallProvider || '';
  byId('handsFree').checked = settings.handsFree === true;
  byId('routineActions').checked = settings.routineActions === true;
  byId('gamesLabel').hidden = !settings.isWindows;
  byId('allowDuringGames').checked = settings.allowDuringGames === true;
  for (const name of ['computer', 'model', 'visionModel', 'apiBase']) {
    byId(name).addEventListener('input', () => {
      byId('handsFree').checked = false;
      byId('allowDuringGames').checked = false;
    });
  }
  function updateEditing() {
    byId('routineLabel').hidden = !byId('codexVoice').checked;
    const routine = byId('routineActions');
    routine.disabled = !byId('codexVoice').checked || !byId('computer').checked || !byId('handsFree').checked;
    if (routine.disabled) routine.checked = false;
    const edit = byId('editSelection');
    edit.disabled = !byId('selection').checked || !byId('computer').checked || !byId('handsFree').checked;
    if (edit.disabled) edit.checked = false;
    renderFreefall();
  }
  form.addEventListener('input', updateEditing);
  updateEditing();
  byId('apiBase').value = settings.apiBase;
  byId('model').value = settings.model;
  byId('visionModel').value = settings.visionModel;
  byId('forgetLabel').hidden = !settings.hasKey;
  if (settings.hasKey) byId('key').placeholder = 'Saved securely · Leave blank to keep';
  byId('apiBase').oninput = () => {
    if (settings.hasKey) byId('key').placeholder = byId('apiBase').value.trim() === settings.apiBase
      ? 'Saved securely · Leave blank to keep' : 'New provider · Enter a new key if needed';
  };
  byId('tray').textContent = isMac ? 'Find Settings in the menu bar.' : 'Find Settings in the system tray.';
  show(settings.onboarding ? 'welcome' : 'settings');
  error.textContent = settings.error;
});
