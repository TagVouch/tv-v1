const SHA_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

function sha256Compress(state, block, w) {
  for (let i = 0; i < 16; i += 1) {
    const j = i * 4;
    w[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0;
  }
  for (let i = 16; i < 64; i += 1) {
    const x = w[i - 15];
    const y = w[i - 2];
    const s0 = (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)) >>> 0;
    const s1 = (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)) >>> 0;
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
  }
  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];
  for (let i = 0; i < 64; i += 1) {
    const s1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
    const ch = ((e & f) ^ ((~e) & g)) >>> 0;
    const t1 = (h + s1 + ch + SHA_K[i] + w[i]) >>> 0;
    const s0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
    const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
    const t2 = (s0 + maj) >>> 0;
    h = g; g = f; f = e; e = (d + t1) >>> 0;
    d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

function sha256CompressWords(state, w) {
  for (let i = 16; i < 64; i += 1) {
    const x = w[i - 15];
    const y = w[i - 2];
    const s0 = (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)) >>> 0;
    const s1 = (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)) >>> 0;
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
  }
  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];
  for (let i = 0; i < 64; i += 1) {
    const s1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
    const ch = ((e & f) ^ ((~e) & g)) >>> 0;
    const t1 = (h + s1 + ch + SHA_K[i] + w[i]) >>> 0;
    const s0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
    const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
    const t2 = (s0 + maj) >>> 0;
    h = g; g = f; f = e; e = (d + t1) >>> 0;
    d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

function initShaState(out) {
  out[0] = 0x6a09e667; out[1] = 0xbb67ae85; out[2] = 0x3c6ef372; out[3] = 0xa54ff53a;
  out[4] = 0x510e527f; out[5] = 0x9b05688c; out[6] = 0x1f83d9ab; out[7] = 0x5be0cd19;
  return out;
}

function stateToBytes(state, out) {
  for (let i = 0; i < 8; i += 1) {
    const v = state[i];
    const j = i * 4;
    out[j] = v >>> 24;
    out[j + 1] = (v >>> 16) & 0xff;
    out[j + 2] = (v >>> 8) & 0xff;
    out[j + 3] = v & 0xff;
  }
}

export function sha256Bytes(bytes) {
  const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const state = initShaState(new Uint32Array(8));
  const w = new Uint32Array(64);
  const paddedLen = ((src.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(src);
  padded[src.length] = 0x80;
  const bitLen = src.length * 8;
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  padded[paddedLen - 8] = hi >>> 24;
  padded[paddedLen - 7] = (hi >>> 16) & 0xff;
  padded[paddedLen - 6] = (hi >>> 8) & 0xff;
  padded[paddedLen - 5] = hi & 0xff;
  padded[paddedLen - 4] = lo >>> 24;
  padded[paddedLen - 3] = (lo >>> 16) & 0xff;
  padded[paddedLen - 2] = (lo >>> 8) & 0xff;
  padded[paddedLen - 1] = lo & 0xff;
  for (let offset = 0; offset < paddedLen; offset += 64) {
    sha256Compress(state, padded.subarray(offset, offset + 64), w);
  }
  const out = new Uint8Array(32);
  stateToBytes(state, out);
  return out;
}

export function pbkdf2Sha256(passwordBytes, saltBytes, iterations, length = 32) {
  const pw = passwordBytes instanceof Uint8Array ? passwordBytes : new Uint8Array(passwordBytes);
  const salt = saltBytes instanceof Uint8Array ? saltBytes : new Uint8Array(saltBytes);
  const iters = Math.max(1, Number(iterations) || 1);
  const outLen = Math.max(1, Number(length) || 32);

  let key = pw;
  if (key.length > 64) key = sha256Bytes(key);
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    const k = i < key.length ? key[i] : 0;
    ipad[i] = k ^ 0x36;
    opad[i] = k ^ 0x5c;
  }

  const w = new Uint32Array(64);
  const innerMid = initShaState(new Uint32Array(8));
  sha256Compress(innerMid, ipad, w);
  const outerMid = initShaState(new Uint32Array(8));
  sha256Compress(outerMid, opad, w);

  const state = new Uint32Array(8);
  const uWords = new Uint32Array(8);
  const tWords = new Uint32Array(8);
  const blockBuf = new Uint8Array(salt.length + 4);
  blockBuf.set(salt);
  const digestBuf = new Uint8Array(32);
  const result = new Uint8Array(outLen);

  // Pre-filled padding for hashing exactly 32-byte messages after a 64-byte HMAC midstate (total 96 bytes = 768 bits).
  const fixedTail = new Uint32Array(8);
  fixedTail[0] = 0x80000000;
  fixedTail[7] = 768;

  let offset = 0;
  for (let block = 1; offset < outLen; block += 1) {
    blockBuf[salt.length] = block >>> 24;
    blockBuf[salt.length + 1] = (block >>> 16) & 0xff;
    blockBuf[salt.length + 2] = (block >>> 8) & 0xff;
    blockBuf[salt.length + 3] = block & 0xff;

    // First iteration: HMAC(key, salt || INT_32_BE(block)) using midstates
    const innerPadLen = ((blockBuf.length + 9 + 63) >> 6) << 6;
    const innerPad = new Uint8Array(innerPadLen);
    innerPad.set(blockBuf);
    innerPad[blockBuf.length] = 0x80;
    const innerBitLen = (64 + blockBuf.length) * 8;
    const hi = Math.floor(innerBitLen / 0x100000000);
    const lo = innerBitLen >>> 0;
    innerPad[innerPadLen - 8] = hi >>> 24;
    innerPad[innerPadLen - 7] = (hi >>> 16) & 0xff;
    innerPad[innerPadLen - 6] = (hi >>> 8) & 0xff;
    innerPad[innerPadLen - 5] = hi & 0xff;
    innerPad[innerPadLen - 4] = lo >>> 24;
    innerPad[innerPadLen - 3] = (lo >>> 16) & 0xff;
    innerPad[innerPadLen - 2] = (lo >>> 8) & 0xff;
    innerPad[innerPadLen - 1] = lo & 0xff;

    state[0] = innerMid[0]; state[1] = innerMid[1]; state[2] = innerMid[2]; state[3] = innerMid[3];
    state[4] = innerMid[4]; state[5] = innerMid[5]; state[6] = innerMid[6]; state[7] = innerMid[7];
    for (let pos = 0; pos < innerPadLen; pos += 64) {
      sha256Compress(state, innerPad.subarray(pos, pos + 64), w);
    }

    // Outer hash of inner 32-byte digest
    w[0] = state[0]; w[1] = state[1]; w[2] = state[2]; w[3] = state[3];
    w[4] = state[4]; w[5] = state[5]; w[6] = state[6]; w[7] = state[7];
    w[8] = fixedTail[0]; w[9] = 0; w[10] = 0; w[11] = 0;
    w[12] = 0; w[13] = 0; w[14] = 0; w[15] = fixedTail[7];

    state[0] = outerMid[0]; state[1] = outerMid[1]; state[2] = outerMid[2]; state[3] = outerMid[3];
    state[4] = outerMid[4]; state[5] = outerMid[5]; state[6] = outerMid[6]; state[7] = outerMid[7];
    sha256CompressWords(state, w);

    for (let k = 0; k < 8; k += 1) {
      uWords[k] = state[k];
      tWords[k] = state[k];
    }

    // Subsequent iterations: zero heap allocations
    for (let i = 1; i < iters; i += 1) {
      w[0] = uWords[0]; w[1] = uWords[1]; w[2] = uWords[2]; w[3] = uWords[3];
      w[4] = uWords[4]; w[5] = uWords[5]; w[6] = uWords[6]; w[7] = uWords[7];
      w[8] = 0x80000000; w[9] = 0; w[10] = 0; w[11] = 0;
      w[12] = 0; w[13] = 0; w[14] = 0; w[15] = 768;

      state[0] = innerMid[0]; state[1] = innerMid[1]; state[2] = innerMid[2]; state[3] = innerMid[3];
      state[4] = innerMid[4]; state[5] = innerMid[5]; state[6] = innerMid[6]; state[7] = innerMid[7];
      sha256CompressWords(state, w);

      w[0] = state[0]; w[1] = state[1]; w[2] = state[2]; w[3] = state[3];
      w[4] = state[4]; w[5] = state[5]; w[6] = state[6]; w[7] = state[7];
      w[8] = 0x80000000; w[9] = 0; w[10] = 0; w[11] = 0;
      w[12] = 0; w[13] = 0; w[14] = 0; w[15] = 768;

      state[0] = outerMid[0]; state[1] = outerMid[1]; state[2] = outerMid[2]; state[3] = outerMid[3];
      state[4] = outerMid[4]; state[5] = outerMid[5]; state[6] = outerMid[6]; state[7] = outerMid[7];
      sha256CompressWords(state, w);

      uWords[0] = state[0]; uWords[1] = state[1]; uWords[2] = state[2]; uWords[3] = state[3];
      uWords[4] = state[4]; uWords[5] = state[5]; uWords[6] = state[6]; uWords[7] = state[7];

      tWords[0] ^= state[0]; tWords[1] ^= state[1]; tWords[2] ^= state[2]; tWords[3] ^= state[3];
      tWords[4] ^= state[4]; tWords[5] ^= state[5]; tWords[6] ^= state[6]; tWords[7] ^= state[7];
    }

    stateToBytes(tWords, digestBuf);
    const take = Math.min(outLen - offset, 32);
    result.set(digestBuf.subarray(0, take), offset);
    offset += take;
  }

  return result;
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = (event) => {
    const { id, passwordBytes, saltBytes, iterations, length } = event.data || {};
    try {
      const bits = pbkdf2Sha256(
        new Uint8Array(passwordBytes),
        new Uint8Array(saltBytes),
        iterations,
        length
      );
      self.postMessage({ id, bits: bits.buffer }, [bits.buffer]);
    } catch (error) {
      self.postMessage({ id, error: error?.message || String(error) });
    }
  };
}
