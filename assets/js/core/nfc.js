export function isNfcSupported() {
  return typeof window !== 'undefined' && 'NDEFReader' in window;
}

function decodeDataView(data, encoding = 'utf-8') {
  if (typeof data === 'string') return data;
  if (data instanceof DataView) return new TextDecoder(encoding).decode(data);
  if (data instanceof ArrayBuffer || data instanceof Uint8Array) return new TextDecoder(encoding).decode(data);
  if (Array.isArray(data)) return new TextDecoder(encoding).decode(new Uint8Array(data));
  return '';
}

export function parseNfcEvent(event) {
  const uid = String(event?.serialNumber || '').trim();
  const records = event?.message?.records || [];
  const texts = [];
  for (const record of records) {
    const type = String(record.recordType || '').toLowerCase();
    if (type === 'text') {
      texts.push(decodeDataView(record.data, record.encoding || 'utf-8'));
    } else if (type === 'url' || type === 'absolute-url') {
      texts.push(typeof record.data === 'string' ? record.data : decodeDataView(record.data));
    } else if (type === 'mime' || type === 'unknown' || type === 'external') {
      const mime = String(record.mediaType || '').toLowerCase();
      if (!mime || mime.includes('json') || mime.includes('text')) {
        texts.push(decodeDataView(record.data));
      }
    }
  }
  const payloadText = texts.filter(Boolean).join('\n').trim();
  return { uid, payloadText, records: records.length };
}

export class NfcScanner {
  constructor() {
    this.reader = null;
    this.controller = null;
    this.active = false;
    this.runId = 0;
  }

  async start(onReading, onError) {
    if (!isNfcSupported()) throw new Error('Web NFC is not supported in this browser. Use Camera or Keyboard Wedge instead.');
    if (this.active || this.reader) await this.stop();
    const reader = new window.NDEFReader();
    const controller = new AbortController();
    const runId = ++this.runId;
    this.reader = reader;
    this.controller = controller;
    reader.onreading = (event) => {
      try {
        onReading(parseNfcEvent(event), event);
      } catch (error) {
        onError?.(error);
      }
    };
    reader.onreadingerror = () => {
      onError?.(new Error('This NFC tag could not be read. Hold it still and try again.'));
    };
    try {
      await reader.scan({ signal: controller.signal });
      if (controller.signal.aborted || runId !== this.runId) return;
      this.active = true;
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') return;
      if (this.controller === controller) {
        try { reader.onreading = null; reader.onreadingerror = null; } catch { /* ignore */ }
        this.reader = null;
        this.controller = null;
      }
      throw error;
    }
  }

  async stop() {
    this.active = false;
    this.runId += 1;
    const controller = this.controller;
    this.controller = null;
    if (controller) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    if (this.reader) {
      try { this.reader.onreading = null; this.reader.onreadingerror = null; } catch { /* ignore */ }
      this.reader = null;
    }
  }
}

export function friendlyNfcError(error) {
  const name = error?.name || '';
  if (name === 'NotAllowedError') return 'NFC permission was denied. Allow NFC access in your browser settings.';
  if (name === 'NotSupportedError') return 'Web NFC is not supported on this device or browser.';
  if (name === 'NotReadableError') return 'NFC hardware is unavailable or already in use.';
  if (name === 'AbortError') return 'NFC operation was cancelled.';
  return error?.message || 'NFC operation failed.';
}

export async function writeNfcTag({ payload, format = 'json', readOnly = false }) {
  if (!isNfcSupported()) throw new Error('Web NFC is not supported in this browser.');
  const writer = new window.NDEFReader();
  const record = format === 'url'
    ? { recordType: 'url', data: payload }
    : { recordType: 'text', lang: 'en', data: payload };
  await writer.write({ records: [record] });
  if (readOnly) {
    await writer.makeReadOnly();
  }
  return { written: true, readOnly: Boolean(readOnly) };
}
