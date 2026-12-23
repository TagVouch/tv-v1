import { LocalStore } from './local-store.js';
import { RemoteStore } from './remote-store.js';

const CONFIG_KEY = 'tagvouch.storage';
const SESSION_API_KEY_STORAGE = 'tagvouch.remoteApiKey.session';

export function isInsecureRemoteUrl(url) {
  try {
    const parsed = new URL(String(url || '').trim());
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]';
  } catch {
    return false;
  }
}

export function loadConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.mode === 'remote' && parsed.sessionOnlyApiKey) {
      let sessionKey = '';
      try { sessionKey = String(sessionStorage.getItem(SESSION_API_KEY_STORAGE) || ''); } catch { sessionKey = ''; }
      return { ...parsed, apiKey: sessionKey || parsed.apiKey || '' };
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveConfig(config) {
  try {
    if (config?.mode === 'remote' && config.sessionOnlyApiKey) {
      try {
        const key = String(config.apiKey || '').trim();
        if (key) sessionStorage.setItem(SESSION_API_KEY_STORAGE, key);
        else sessionStorage.removeItem(SESSION_API_KEY_STORAGE);
      } catch { /* sessionStorage may be unavailable */ }
      localStorage.setItem(CONFIG_KEY, JSON.stringify({ ...config, apiKey: '' }));
      return;
    }
    localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  } catch { /* localStorage may be unavailable in private mode */ }
}

export function clearConfig() {
  try { localStorage.removeItem(CONFIG_KEY); } catch { /* ignore */ }
  try { sessionStorage.removeItem(SESSION_API_KEY_STORAGE); } catch { /* ignore */ }
}

export async function openStore(config = loadConfig()) {
  const mode = config?.mode === 'remote' ? 'remote' : 'local';
  if (mode === 'remote') {
    if (!config.baseUrl) throw new Error('Remote server URL is not configured.');
    const store = new RemoteStore({ baseUrl: config.baseUrl, apiKey: config.apiKey });
    await store.init();
    return store;
  }
  const store = new LocalStore();
  await store.init();
  return store;
}

export function remoteConfig(baseUrl, apiKey, { sessionOnly = false } = {}) {
  const cleanUrl = String(baseUrl || '').trim();
  const cleanKey = String(apiKey || '').trim();
  if (sessionOnly) {
    try {
      if (cleanKey) sessionStorage.setItem(SESSION_API_KEY_STORAGE, cleanKey);
      else sessionStorage.removeItem(SESSION_API_KEY_STORAGE);
    } catch { /* sessionStorage may be unavailable */ }
    return { mode: 'remote', onboarded: true, baseUrl: cleanUrl, apiKey: cleanKey, sessionOnlyApiKey: true };
  }
  try { sessionStorage.removeItem(SESSION_API_KEY_STORAGE); } catch { /* ignore */ }
  return { mode: 'remote', onboarded: true, baseUrl: cleanUrl, apiKey: cleanKey, sessionOnlyApiKey: false };
}

export function localConfig(extra = {}) {
  return { mode: 'local', onboarded: true, ...extra };
}
