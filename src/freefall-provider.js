'use strict';

const { complete, endpoint } = require('./agent');
const { planInput } = require('./chatgpt');
const { freefallEnabled } = require('./logic');
const { readKey } = require('./device');

const OLLAMA = Object.freeze({ apiBase: 'http://127.0.0.1:11434/v1', model: 'qwen3-vl:4b-instruct' });

function canRunFreefall({ settings, chatAccount, safeStorage } = {}) {
  if (!freefallEnabled(settings, process.platform)) return false;
  switch (settings.freefallProvider) {
    case 'ollama':
      return true;
    case 'chatgpt': {
      if (typeof settings.planModel !== 'string' || !settings.planModel.trim() || settings.planModel.length > 200 || !chatAccount?.status) return false;
      try {
        const account = chatAccount.status();
        return account.connected === true &&
          (!account.models?.length || account.models.some(model => model.slug === settings.planModel));
      } catch { return false; }
    }
    case '9router':
      try {
        if (!settings.apiBase || !settings.model?.trim()) return false;
        endpoint(settings.apiBase);
        return !!settings.encryptedKey;
      } catch { return false; }
    default:
      return false;
  }
}

async function askFreefall({ settings, chatAccount, safeStorage, signal, messages } = {}) {
  if (!canRunFreefall({ settings, chatAccount, safeStorage })) throw Error('Provider unavailable');
  signal.throwIfAborted();
  let answer;
  try {
    switch (settings.freefallProvider) {
      case 'ollama':
        answer = await complete({ ...OLLAMA }, messages, signal);
        break;
      case 'chatgpt':
        answer = await chatAccount.infer(settings.planModel, planInput({ messages }, true), signal);
        break;
      case '9router': {
        const key = readKey(settings, safeStorage);
        if (!key) throw Error('Provider unavailable');
        const image = messages.some(m => Array.isArray(m.content) && m.content.some(part => part.type === 'image_url'));
        const model = (image && settings.visionModel?.trim()) || settings.model;
        answer = await complete({ apiBase: settings.apiBase, model, key }, messages, signal);
        break;
      }
      default:
        throw Error('Provider unavailable');
    }
  } catch (error) {
    if (signal.aborted) throw error;
    throw Error('Provider unavailable');
  }
  if (typeof answer !== 'string' || !answer.trim() || answer.length > 8000) throw Error('Provider unavailable');
  return answer.trim();
}

module.exports = { askFreefall, canRunFreefall };
