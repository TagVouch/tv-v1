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

const SHA_K = [
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
];

function sha256Bytes(message) {
  const bytes = typeof message === 'string' ? encoder.encode(message) : message;
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(padded.length - 4, bitLength >>> 0);
  let h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a,h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;
  const w = new Uint32Array(64);
  for (let offset=0; offset<padded.length; offset+=64) {
    for (let i=0;i<16;i++) w[i]=view.getUint32(offset+i*4);
    for (let i=16;i<64;i++) {
      const s0=(Math.imul(w[i-15],0)<<0); void s0;
      const rotate=(x,n)=>(x>>>n)|(x<<(32-n));
      const a=rotate(w[i-15],7)^rotate(w[i-15],18)^(w[i-15]>>>3);
      const b=rotate(w[i-2],17)^rotate(w[i-2],19)^(w[i-2]>>>10);
      w[i]=(w[i-16]+a+w[i-7]+b)>>>0;
    }
    let a=h0,b=h1,c=h2,d=h3,e=h4,f=h5,g=h6,h=h7;
    for (let i=0;i<64;i++) {
      const rotate=(x,n)=>(x>>>n)|(x<<(32-n));
      const s1=rotate(e,6)^rotate(e,11)^rotate(e,25);
      const ch=(e&f)^((~e)&g);
      const t1=(h+s1+ch+SHA_K[i]+w[i])>>>0;
      const s0=rotate(a,2)^rotate(a,13)^rotate(a,22);
      const maj=(a&b)^(a&c)^(b&c);
      const t2=(s0+maj)>>>0;
      h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0;
    }
    h0=(h0+a)>>>0;h1=(h1+b)>>>0;h2=(h2+c)>>>0;h3=(h3+d)>>>0;
    h4=(h4+e)>>>0;h5=(h5+f)>>>0;h6=(h6+g)>>>0;h7=(h7+h)>>>0;
  }
  const out=new Uint8Array(32);
  [h0,h1,h2,h3,h4,h5,h6,h7].forEach((value,i)=>out.set([value>>>24,(value>>>16)&255,(value>>>8)&255,value&255],i*4));
  return out;
}

function hmacSha256(key, message) {
  const blockSize=64;
  let keyBytes=key;
  if (keyBytes.length>blockSize) keyBytes=sha256Bytes(keyBytes);
  const padded=new Uint8Array(blockSize);padded.set(keyBytes);
  const inner=new Uint8Array(blockSize),outer=new Uint8Array(blockSize);
  for(let i=0;i<blockSize;i++){inner[i]=padded[i]^0x36;outer[i]=padded[i]^0x5c;}
  const innerMessage=new Uint8Array(inner.length+message.length);innerMessage.set(inner);innerMessage.set(message,inner.length);
  const outerMessage=new Uint8Array(outer.length+32);outerMessage.set(outer);outerMessage.set(sha256Bytes(innerMessage),outer.length);
  return sha256Bytes(outerMessage);
}

function pbkdf2Sha256(password,salt,iterations,length) {
  const result=new Uint8Array(length);
  let offset=0;
  for(let block=1;offset<length;block++){
    const saltBlock=new Uint8Array(salt.length+4);saltBlock.set(salt);
    new DataView(saltBlock.buffer).setUint32(salt.length,block);
    let u=hmacSha256(password,saltBlock),value=new Uint8Array(u);
    for(let i=1;i<iterations;i++){u=hmacSha256(password,u);for(let j=0;j<u.length;j++)value[j]^=u[j];}
    const take=Math.min(length-offset,value.length);result.set(value.subarray(0,take),offset);offset+=take;
  }
  return result;
}

export function randomSalt() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes);
}

export async function hashSecret(secret, salt) {
  if (!globalThis.crypto?.subtle) {
    const password = encoder.encode(String(secret));
    const bits = pbkdf2Sha256(password, base64ToBytes(salt), ITERATIONS, 32);
    return bytesToBase64(bits);
  }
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
  if (!globalThis.crypto?.subtle?.digest) {
    const digestFallback = sha256Bytes(data);
    return Array.from(digestFallback, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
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
