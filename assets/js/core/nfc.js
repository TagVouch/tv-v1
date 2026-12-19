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
    this.active = false;
  }

  async start(onReading, onError) {
    if (!isNfcSupported()) throw new Error('Web NFC is not supported in this browser. Use Camera or Keyboard Wedge instead.');
    if (this.active) await this.stop();
    this.reader = new window.NDEFReader();
    this.reader.onreading = (event) => {
      try {
        onReading(parseNfcEvent(event), event);
      } catch (error) {
        onError?.(error);
      }
    };
    this.reader.onreadingerror = () => {
      onError?.(new Error('This NFC tag could not be read. Hold it still and try again.'));
    };
    await this.reader.scan({ signal: undefined });
    this.active = true;
  }

  async stop() {
    this.active = false;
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
