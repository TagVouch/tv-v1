export const FEEDBACK_PATTERNS = {
  verified: { vibrate: [40], tones: [{ freq: 880, dur: 0.09, gain: 0.12, type: 'sine' }] },
  action: {
    vibrate: [35, 35, 55],
    tones: [
      { freq: 660, dur: 0.08, gain: 0.11, type: 'sine', delay: 0 },
      { freq: 990, dur: 0.12, gain: 0.12, type: 'sine', delay: 0.09 }
    ]
  },
  mismatch: {
    vibrate: [90, 50, 90],
    tones: [
      { freq: 310, dur: 0.12, gain: 0.14, type: 'square', delay: 0 },
      { freq: 230, dur: 0.16, gain: 0.14, type: 'square', delay: 0.13 }
    ]
  },
  unauthorized: {
    vibrate: [120, 60, 120, 60, 120],
    tones: [
      { freq: 220, dur: 0.14, gain: 0.15, type: 'sawtooth', delay: 0 },
      { freq: 185, dur: 0.2, gain: 0.15, type: 'sawtooth', delay: 0.16 }
    ]
  }
};

let audioCtx = null;

function getAudioContext() {
  if (typeof globalThis === 'undefined') return null;
  const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Ctor) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

export function playFeedback(kind = 'verified', { enabled = true } = {}) {
  if (!enabled) return false;
  const spec = FEEDBACK_PATTERNS[kind];
  if (!spec) return false;

  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(spec.vibrate);
    }
  } catch { /* ignore unsupported or blocked vibration */ }

  const ctx = getAudioContext();
  if (!ctx || typeof ctx.createOscillator !== 'function') return true;
  try {
    const startAt = ctx.currentTime || 0;
    for (const tone of spec.tones) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t0 = startAt + (tone.delay || 0);
      const t1 = t0 + (tone.dur || 0.08);
      osc.type = tone.type || 'sine';
      osc.frequency.setValueAtTime(tone.freq || 800, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(tone.gain || 0.1, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t1);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t1 + 0.01);
    }
  } catch { /* ignore Web Audio errors */ }
  return true;
}
