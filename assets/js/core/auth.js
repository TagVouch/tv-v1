import { pbkdf2Sha256, sha256Bytes } from './pbkdf2-worker.js';

const ITERATIONS = 100000;
const encoder = new TextEncoder();

export { pbkdf2Sha256 };

let pbkdf2Worker = null;
let pbkdf2WorkerSeq = 0;
const pbkdf2Pending = new Map();

function getPbkdf2Worker() {
  if (pbkdf2Worker) return pbkdf2Worker;
  if (typeof Worker !== 'function') return null;
  try {
    const worker = new Worker(new URL('./pbkdf2-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (event) => {
      const { id, bits, error } = event.data || {};
      const entry = pbkdf2Pending.get(id);
      if (!entry) return;
      pbkdf2Pending.delete(id);
      if (error) entry.reject(new Error(error));
      else entry.resolve(new Uint8Array(bits));
    };
    worker.onerror = (event) => {
      const message = event?.message || 'PBKDF2 worker error.';
      for (const [, entry] of pbkdf2Pending) entry.reject(new Error(message));
      pbkdf2Pending.clear();
      try { worker.terminate(); } catch { /* ignore */ }
      pbkdf2Worker = null;
    };
    pbkdf2Worker = worker;
    return worker;
  } catch {
    return null;
  }
}

async function derivePbkdf2Bits(passwordBytes, saltBytes, iterations = ITERATIONS, length = 32) {
  if (globalThis.crypto?.subtle) {
    const keyMaterial = await crypto.subtle.importKey('raw', passwordBytes, 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
      keyMaterial,
      length * 8
    );
    return new Uint8Array(bits);
  }
  const worker = getPbkdf2Worker();
  if (worker) {
    const id = ++pbkdf2WorkerSeq;
    const pwCopy = passwordBytes.slice();
    const saltCopy = saltBytes.slice();
    return new Promise((resolve, reject) => {
      pbkdf2Pending.set(id, { resolve, reject });
      worker.postMessage(
        { id, passwordBytes: pwCopy.buffer, saltBytes: saltCopy.buffer, iterations, length },
        [pwCopy.buffer, saltCopy.buffer]
      );
    });
  }
  return pbkdf2Sha256(passwordBytes, saltBytes, iterations, length);
}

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

function constantTimeEqual(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

export function randomSalt() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes);
}

export async function hashSecret(secret, salt) {
  const password = encoder.encode(String(secret));
  const saltBytes = base64ToBytes(salt);
  const bits = await derivePbkdf2Bits(password, saltBytes, ITERATIONS, 32);
  return bytesToBase64(bits);
}

export async function makePinRecord(pin) {
  const salt = randomSalt();
  const hash = await hashSecret(pin, salt);
  return { hash, salt };
}

export async function verifyPin(pin, hash, salt) {
  if (!hash || !salt) return true;
  const candidate = await hashSecret(pin, salt);
  return constantTimeEqual(candidate, hash);
}

export const PIN_MAX_ATTEMPTS = 5;
export const PIN_BASE_LOCKOUT_MS = 60_000;
export const PIN_MAX_LOCKOUT_MS = 15 * 60_000;

export function isValidPin(pin) {
  return /^\d{4,8}$/.test(String(pin ?? ''));
}

export const USER_CODE_HASH_PREFIX = 'hash:v1:';
export const USER_CODE_HASH_V2_PREFIX = 'hash:v2:';

export function isHashedUserCode(value) {
  return typeof value === 'string' && (value.startsWith(USER_CODE_HASH_V2_PREFIX) || value.startsWith(USER_CODE_HASH_PREFIX));
}

export async function hashUserCode(code) {
  const normalized = String(code ?? '').trim().toLowerCase();
  if (!normalized) return '';
  const data = encoder.encode(`tagvouch-user-code-v1:${normalized}`);
  if (!globalThis.crypto?.subtle?.digest) {
    const digestFallback = sha256Bytes(data);
    return Array.from(digestFallback, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function hashUserCodeV2(code, saltB64 = null) {
  const normalized = String(code ?? '').trim().toLowerCase();
  if (!normalized) return '';
  const salt = saltB64 || randomSalt();
  const password = encoder.encode(`tagvouch-user-code-v2:${normalized}`);
  const bits = await derivePbkdf2Bits(password, base64ToBytes(salt), ITERATIONS, 32);
  return `${USER_CODE_HASH_V2_PREFIX}${salt}:${bytesToBase64(bits)}`;
}

export async function userCodeMatches(stored, candidate) {
  const rawStored = String(stored ?? '');
  const rawCandidate = String(candidate ?? '').trim();
  if (!rawCandidate) return false;
  if (isHashedUserCode(rawStored) && isHashedUserCode(rawCandidate)) {
    return constantTimeEqual(rawStored, rawCandidate);
  }
  const normalized = rawCandidate.toLowerCase();
  if (rawStored.startsWith(USER_CODE_HASH_V2_PREFIX)) {
    const rest = rawStored.slice(USER_CODE_HASH_V2_PREFIX.length);
    const sep = rest.indexOf(':');
    if (sep < 0) return false;
    const saltB64 = rest.slice(0, sep);
    const expectedHash = rest.slice(sep + 1);
    try {
      const password = encoder.encode(`tagvouch-user-code-v2:${normalized}`);
      const bits = await derivePbkdf2Bits(password, base64ToBytes(saltB64), ITERATIONS, 32);
      return constantTimeEqual(bytesToBase64(bits), expectedHash);
    } catch {
      return false;
    }
  }
  if (rawStored.startsWith(USER_CODE_HASH_PREFIX)) {
    const expected = `${USER_CODE_HASH_PREFIX}${await hashUserCode(normalized)}`;
    return constantTimeEqual(rawStored, expected);
  }
  return rawStored.trim().toLowerCase() === normalized;
}

export function lockoutDurationMs(lockouts) {
  const count = Math.max(1, Number(lockouts) || 1);
  return Math.min(PIN_MAX_LOCKOUT_MS, PIN_BASE_LOCKOUT_MS * (2 ** (count - 1)));
}

export function pinGuardCheck(guard, now = Date.now()) {
  const current = guard || {};
  const lockouts = Math.max(0, Number(current.lockouts) || 0);
  const lockedUntil = Number(current.lockedUntil) || 0;
  if (lockedUntil > now) {
    return {
      locked: true,
      retryAfter: Math.ceil((lockedUntil - now) / 1000),
      failed: Number(current.failed) || 0,
      lockouts,
      lockedUntil
    };
  }
  const expired = lockedUntil > 0;
  return {
    locked: false,
    retryAfter: 0,
    failed: expired ? 0 : (Number(current.failed) || 0),
    lockouts,
    lockedUntil: 0
  };
}

export function pinGuardRecordFailure(guard, now = Date.now(), maxAttempts = PIN_MAX_ATTEMPTS) {
  const status = pinGuardCheck(guard, now);
  if (status.locked) return { ...status, attemptsRemaining: 0 };
  const failed = status.failed + 1;
  if (failed >= maxAttempts) {
    const lockouts = status.lockouts + 1;
    const duration = lockoutDurationMs(lockouts);
    return {
      locked: true,
      retryAfter: Math.ceil(duration / 1000),
      attemptsRemaining: 0,
      failed: 0,
      lockouts,
      lockedUntil: now + duration,
      guard: { failed: 0, lockouts, lockedUntil: now + duration }
    };
  }
  return {
    locked: false,
    retryAfter: 0,
    attemptsRemaining: maxAttempts - failed,
    failed,
    lockouts: status.lockouts,
    lockedUntil: 0,
    guard: { failed, lockouts: status.lockouts, lockedUntil: 0 }
  };
}

export function pinLockedResult(retryAfter) {
  const seconds = Math.max(1, Math.ceil(Number(retryAfter) || 1));
  return {
    ok: false,
    locked: true,
    retryAfter: seconds,
    message: `Too many incorrect PIN attempts. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`
  };
}
