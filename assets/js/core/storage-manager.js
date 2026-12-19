import { LocalStore } from './local-store.js';
import { RemoteStore } from './remote-store.js';

const CONFIG_KEY = 'tagvouch.storage';

export function loadConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveConfig(config) {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  } catch { /* localStorage may be unavailable in private mode */ }
}

export function clearConfig() {
  try { localStorage.removeItem(CONFIG_KEY); } catch { /* ignore */ }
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

export function remoteConfig(baseUrl, apiKey) {
  return { mode: 'remote', onboarded: true, baseUrl: String(baseUrl || '').trim(), apiKey: String(apiKey || '').trim() };
}

export function localConfig(extra = {}) {
  return { mode: 'local', onboarded: true, ...extra };
}
