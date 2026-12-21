const ITERATIONS = 100000;
const encoder = new TextEncoder();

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

export function randomSalt() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes);
}

export async function hashSecret(secret, salt) {
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(String(secret)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: base64ToBytes(salt), iterations: ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return bytesToBase64(new Uint8Array(bits));
}

export async function makePinRecord(pin) {
  const salt = randomSalt();
  const hash = await hashSecret(pin, salt);
  return { hash, salt };
}

export async function verifyPin(pin, hash, salt) {
  if (!hash || !salt) return true;
  const candidate = await hashSecret(pin, salt);
  if (candidate.length !== hash.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i += 1) diff |= candidate.charCodeAt(i) ^ hash.charCodeAt(i);
  return diff === 0;
}

export const PIN_MAX_ATTEMPTS = 5;
export const PIN_BASE_LOCKOUT_MS = 60_000;
export const PIN_MAX_LOCKOUT_MS = 15 * 60_000;

export function isValidPin(pin) {
  return /^\d{4,8}$/.test(String(pin ?? ''));
}

export const USER_CODE_HASH_PREFIX = 'hash:v1:';

export function isHashedUserCode(value) {
  return typeof value === 'string' && value.startsWith(USER_CODE_HASH_PREFIX);
}

export async function hashUserCode(code) {
  const normalized = String(code ?? '').trim().toLowerCase();
  if (!normalized) return '';
  const data = new TextEncoder().encode(`tagvouch-user-code-v1:${normalized}`);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function userCodeMatches(stored, candidate) {
  const normalized = String(candidate ?? '').trim().toLowerCase();
  if (!normalized) return false;
  if (isHashedUserCode(stored)) {
    return stored === `${USER_CODE_HASH_PREFIX}${await hashUserCode(normalized)}`;
  }
  return String(stored ?? '').trim().toLowerCase() === normalized;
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
