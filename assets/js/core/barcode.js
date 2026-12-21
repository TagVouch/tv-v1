export function isCameraScanSupported() {
  return typeof window !== 'undefined'
    && typeof window.Html5Qrcode === 'function'
    && Boolean(navigator.mediaDevices?.getUserMedia);
}

export class BarcodeScanner {
  constructor() {
    this.instance = null;
    this.running = false;
    this.torchOn = false;
    this.torchSupported = false;
  }

  async start(elementId, onDecoded, onError) {
    if (!isCameraScanSupported()) throw new Error('Camera scanning is not supported in this browser.');
    if (this.running) await this.stop();
    this.instance = new window.Html5Qrcode(elementId, { verbose: false, useBarCodeDetectorIfSupported: true });
    const config = {
      fps: 10,
      qrbox: (width, height) => {
        const edge = Math.floor(Math.min(width, height) * 0.78);
        return { width: edge, height: edge };
      },
      aspectRatio: 1.3,
      videoConstraints: { facingMode: { ideal: 'environment' } }
    };
    await this.instance.start({ facingMode: { ideal: 'environment' } }, config, async (decodedText) => {
      if (!this.running) return;
      const text = String(decodedText || '').trim();
      try { await this.stop(); } catch { /* ignore */ }
      onDecoded(text);
    }, (errorMessage) => {
      if (onError && this.running) onError(errorMessage);
    });
    this.running = true;
    this.torchOn = false;
    try {
      const capabilities = this.instance.getRunningTrackCapabilities?.() || {};
      this.torchSupported = Boolean(capabilities.torch);
    } catch {
      this.torchSupported = false;
    }
    return { torchSupported: this.torchSupported };
  }

  async setTorch(enabled) {
    if (!this.instance || !this.running) return false;
    try {
      await this.instance.applyVideoConstraints({ advanced: [{ torch: Boolean(enabled) }] });
      this.torchOn = Boolean(enabled);
      return true;
    } catch {
      this.torchSupported = false;
      return false;
    }
  }

  async stop() {
    this.running = false;
    this.torchOn = false;
    if (this.instance) {
      try { await this.instance.stop(); } catch { /* ignore */ }
      try { await this.instance.clear(); } catch { /* ignore */ }
      this.instance = null;
    }
  }
}

export function friendlyCameraError(error) {
  const text = typeof error === 'string' ? error : (error?.message || '');
  const lower = text.toLowerCase();
  if (lower.includes('permission') || lower.includes('denied')) return 'Camera permission was denied. Allow camera access and try again.';
  if (lower.includes('notfound') || lower.includes('not found') || lower.includes('no camera')) return 'No rear camera was found on this device.';
  if (lower.includes('https')) return 'Camera scanning requires HTTPS or localhost.';
  return text || 'Could not start the camera scanner.';
}
