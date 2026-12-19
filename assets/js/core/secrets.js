const PREFIX = 'enc:v1:';
const SALT = new TextEncoder().encode('tagvouch-secrets-v1');
const ITERATIONS = 100000;
const KEY_STORAGE = 'tagvouch.secretsKey';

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
  return typeof value === 'string' && value.startsWith(PREFIX);
}

export function getLocalSecretsKey() {
  try { return String(localStorage.getItem(KEY_STORAGE) || ''); } catch { return ''; }
}

export function setLocalSecretsKey(value) {
  try {
    const text = String(value || '').trim();
    if (text) localStorage.setItem(KEY_STORAGE, text);
    else localStorage.removeItem(KEY_STORAGE);
  } catch { /* localStorage may be unavailable */ }
}

async function deriveKey(secret) {
  const cacheKey = String(secret);
  if (keyCache.has(cacheKey)) return keyCache.get(cacheKey);
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto is not available in this browser, so credential encryption cannot be enabled.');
  const material = await subtle.importKey('raw', new TextEncoder().encode(cacheKey), 'PBKDF2', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    { name: 'PBKDF2', salt: SALT, iterations: ITERATIONS, hash: 'SHA-256' },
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
  const key = await deriveKey(secret);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const cipher = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)));
  return `${PREFIX}${bytesToBase64(iv)}:${bytesToBase64(cipher)}`;
}

export async function decryptSecretValue(value, secret) {
  const text = value == null ? '' : String(value);
  if (!isEncryptedValue(text)) return text;
  if (!secret) throw new Error('A secrets key is required to decrypt this database.');
  const rest = text.slice(PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep < 0) throw new Error('Encrypted value is malformed.');
  const iv = base64ToBytes(rest.slice(0, sep));
  const cipher = base64ToBytes(rest.slice(sep + 1));
  const key = await deriveKey(secret);
  try {
    const plain = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error('The secrets key is incorrect or the encrypted value was tampered with.');
  }
}
