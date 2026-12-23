const PREFIX_V1 = 'enc:v1:';
const SALT_V1 = new TextEncoder().encode('tagvouch-secrets-v1');
const ITERATIONS_V1 = 100000;

const PREFIX_V2 = 'enc:v2:';
const SALT_V2 = new TextEncoder().encode('tagvouch-secrets-v2');
const ITERATIONS_V2 = 600000;

const KEY_STORAGE = 'tagvouch.secretsKey';
const SESSION_KEY_STORAGE = 'tagvouch.secretsKey.session';
const SESSION_MODE_STORAGE = 'tagvouch.secretsKey.sessionOnly';

const keyCache = new Map();

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function isEncryptedValue(value) {
  return typeof value === 'string' && (value.startsWith(PREFIX_V2) || value.startsWith(PREFIX_V1));
}

export function isCurrentEncryption(value) {
  return typeof value === 'string' && value.startsWith(PREFIX_V2);
}

export function isSessionOnlySecretsKey() {
  try {
    const flag = localStorage.getItem(SESSION_MODE_STORAGE);
    if (flag === '1') return true;
    if (flag === '0') return false;
  } catch { /* ignore */ }
  try {
    return Boolean(sessionStorage.getItem(SESSION_KEY_STORAGE)) && !localStorage.getItem(KEY_STORAGE);
  } catch {
    return false;
  }
}

export function getLocalSecretsKey() {
  try {
    const sessionValue = String(sessionStorage.getItem(SESSION_KEY_STORAGE) || '');
    if (sessionValue) return sessionValue;
  } catch { /* sessionStorage may be unavailable */ }
  try {
    return String(localStorage.getItem(KEY_STORAGE) || '');
  } catch {
    return '';
  }
}

export function setLocalSecretsKey(value, { sessionOnly = isSessionOnlySecretsKey() } = {}) {
  const text = String(value || '').trim();
  const useSession = Boolean(sessionOnly);
  try {
    localStorage.setItem(SESSION_MODE_STORAGE, useSession ? '1' : '0');
  } catch { /* localStorage may be unavailable */ }
  if (useSession) {
    try {
      if (text) sessionStorage.setItem(SESSION_KEY_STORAGE, text);
      else sessionStorage.removeItem(SESSION_KEY_STORAGE);
    } catch { /* sessionStorage may be unavailable */ }
    try { localStorage.removeItem(KEY_STORAGE); } catch { /* ignore */ }
  } else {
    try {
      if (text) localStorage.setItem(KEY_STORAGE, text);
      else localStorage.removeItem(KEY_STORAGE);
    } catch { /* localStorage may be unavailable */ }
    try { sessionStorage.removeItem(SESSION_KEY_STORAGE); } catch { /* ignore */ }
  }
}

async function deriveKey(secret, iterations = ITERATIONS_V2) {
  const salt = iterations === ITERATIONS_V1 ? SALT_V1 : SALT_V2;
  const cacheKey = `${iterations}:${String(secret)}`;
  if (keyCache.has(cacheKey)) return keyCache.get(cacheKey);
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto is not available in this browser, so credential encryption cannot be enabled.');
  const material = await subtle.importKey('raw', new TextEncoder().encode(String(secret)), 'PBKDF2', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  keyCache.set(cacheKey, key);
  return key;
}

export async function encryptSecretValue(value, secret) {
  const text = value == null ? '' : String(value);
  if (!text || isEncryptedValue(text) || !secret) return text;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto is not available in this browser, so credential encryption cannot be enabled.');
  const key = await deriveKey(secret, ITERATIONS_V2);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const cipher = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)));
  return `${PREFIX_V2}${bytesToBase64(iv)}:${bytesToBase64(cipher)}`;
}

export async function decryptSecretValue(value, secret) {
  const text = value == null ? '' : String(value);
  if (!isEncryptedValue(text)) return text;
  if (!secret) throw new Error('A secrets key is required to decrypt this database.');
  const isV2 = text.startsWith(PREFIX_V2);
  const prefix = isV2 ? PREFIX_V2 : PREFIX_V1;
  const iterations = isV2 ? ITERATIONS_V2 : ITERATIONS_V1;
  const rest = text.slice(prefix.length);
  const sep = rest.indexOf(':');
  if (sep < 0) throw new Error('Encrypted value is malformed.');
  const iv = base64ToBytes(rest.slice(0, sep));
  const cipher = base64ToBytes(rest.slice(sep + 1));
  const key = await deriveKey(secret, iterations);
  try {
    const plain = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error('The secrets key is incorrect or the encrypted value was tampered with.');
  }
}
