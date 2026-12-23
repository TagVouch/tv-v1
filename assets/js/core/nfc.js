import { normalizeNfcUid } from './schema.js';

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
  if (event && typeof event.uid === 'string' && Object.prototype.hasOwnProperty.call(event, 'payloadText')) {
    return {
      uid: normalizeNfcUid(event.uid),
      payloadText: String(event.payloadText || '').trim(),
      records: Number(event.records || 0)
    };
  }
  const uid = normalizeNfcUid(event?.serialNumber);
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

export function inspectNfcEvent(event, parsed = null) {
  const serialNumberRaw = String(event?.serialNumber ?? '').trim();
  const serialNumber = normalizeNfcUid(serialNumberRaw);
  const records = event?.message?.records || [];
  const recordData = records.map((record, index) => {
    const data = record?.data;
    let bytes = null;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (Array.isArray(data)) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const hex = bytes ? Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('') : '';
    let base64 = '';
    if (bytes && typeof btoa === 'function') {
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      base64 = btoa(binary);
    }
    return {
      index,
      recordType: String(record?.recordType ?? ''),
      mediaType: String(record?.mediaType ?? ''),
      id: typeof record?.id === 'string' ? record.id : '',
      encoding: String(record?.encoding ?? ''),
      lang: String(record?.lang ?? ''),
      byteLength: bytes?.length || 0,
      dataText: decodeDataView(data, record?.encoding || 'utf-8'),
      dataHex: hex,
      dataBase64: base64
    };
  });
  return {
    scannedAt: new Date().toISOString(),
    browserApi: {
      api: 'Web NFC API',
      uidRaw: serialNumberRaw,
      uidNormalized: serialNumber,
      ndefRecordCount: records.length,
      payloadText: String(parsed?.payloadText ?? '')
    },
    hardwareMetadata: {
      atqa: null,
      sak: null,
      tagType: null,
      technology: 'NFC / NDEF (type exposed by browser only if available)',
      dataFormat: records.length ? 'NDEF' : 'No NDEF records',
      sizeBytes: recordData.reduce((total, record) => total + record.byteLength, 0),
      writable: null,
      canBeLocked: null,
      tagEmpty: records.length === 0
    },
    raw: {
      serialNumber: serialNumberRaw,
      message: { recordCount: records.length, records: recordData }
    }
  };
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

export async function writeNfcTag({ payload, format = 'json', readOnly = false, captureUid = false, captureTimeoutMs = 3500 }) {
  if (!isNfcSupported()) throw new Error('Web NFC is not supported in this browser.');
  const writer = new window.NDEFReader();
  const record = format === 'url'
    ? { recordType: 'url', data: payload }
    : { recordType: 'text', lang: 'en', data: payload };
  await writer.write({ records: [record] });
  if (readOnly) {
    await writer.makeReadOnly();
  }
  let uid = null;
  if (captureUid && typeof writer.scan === 'function') {
    const controller = new AbortController();
    let timer = null;
    try {
      uid = await new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          try { writer.onreading = null; writer.onreadingerror = null; } catch { /* ignore */ }
          try { controller.abort(); } catch { /* ignore */ }
          resolve(value || null);
        };
        timer = setTimeout(() => finish(null), Math.max(500, Number(captureTimeoutMs) || 3500));
        writer.onreading = (event) => finish(normalizeNfcUid(event?.serialNumber));
        writer.onreadingerror = () => finish(null);
        Promise.resolve(writer.scan({ signal: controller.signal })).catch(() => finish(null));
      });
    } catch {
      uid = null;
    } finally {
      if (timer) clearTimeout(timer);
      try { controller.abort(); } catch { /* ignore */ }
    }
  }
  return { written: true, readOnly: Boolean(readOnly), uid };
}
