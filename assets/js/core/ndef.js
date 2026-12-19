const encoder = new TextEncoder();

export const NDEF_CAPACITIES = [
  { id: 'NTAG213', label: 'NTAG213', bytes: 137 },
  { id: 'NTAG210', label: 'NTAG210 (micro)', bytes: 48 },
  { id: 'NTAG212', label: 'NTAG212', bytes: 128 },
  { id: 'NTAG203', label: 'NTAG203', bytes: 137 },
  { id: 'NTAG215', label: 'NTAG215', bytes: 492 },
  { id: 'NTAG216', label: 'NTAG216', bytes: 872 },
  { id: 'NTAG424', label: 'NTAG424 DNA', bytes: 256 },
  { id: 'ULTRALIGHT_EV1_48', label: 'MIFARE Ultralight EV1 48B', bytes: 48 },
  { id: 'ULTRALIGHT_EV1_128', label: 'MIFARE Ultralight EV1 128B', bytes: 128 },
  { id: 'MIFARE_CLASSIC_1K', label: 'MIFARE Classic 1K', bytes: 716 },
  { id: 'MIFARE_CLASSIC_4K', label: 'MIFARE Classic 4K', bytes: 3072 },
  { id: 'DESFIRE2K', label: 'DESFire 2K', bytes: 2048 },
  { id: 'DESFIRE4K', label: 'DESFire 4K', bytes: 4096 },
  { id: 'DESFIRE8K', label: 'DESFire 8K', bytes: 8192 }
];

function payloadLengthFieldSize(payloadBytes) {
  return payloadBytes < 256 ? 1 : 4;
}

export function computeNdefBytes(payload, format = 'json') {
  const text = String(payload ?? '');
  const textBytes = encoder.encode(text).length;
  let recordPayloadBytes;
  let typeBytes = 1;

  if (format === 'url') {
    let prefix = 0;
    let remainder = text;
    if (/^https:\/\//i.test(text)) {
      prefix = 4;
      remainder = text.slice(8);
    } else if (/^http:\/\//i.test(text)) {
      prefix = 2;
      remainder = text.slice(7);
    }
    recordPayloadBytes = 1 + encoder.encode(remainder).length;
    if (prefix === 0) recordPayloadBytes = 1 + textBytes;
  } else {
    // Well-known Text record: status byte + language code "en" + UTF-8 text
    recordPayloadBytes = 1 + 2 + textBytes;
  }

  // Record header (1) + type length (1) + payload length (1 or 4) + type (1) + payload
  const recordBytes = 1 + 1 + payloadLengthFieldSize(recordPayloadBytes) + typeBytes + recordPayloadBytes;
  // NDEF TLV wrapper: tag (1) + length (1 or 3) + terminator (1)
  const tlvBytes = 1 + (recordBytes < 255 ? 1 : 3) + 1;
  return {
    textBytes,
    recordPayloadBytes,
    recordBytes,
    tlvBytes,
    totalBytes: recordBytes + tlvBytes
  };
}

export function evaluateCapacity(payload, format, capacityBytes) {
  const usage = computeNdefBytes(payload, format);
  const capacity = Math.max(0, Number(capacityBytes) || 0);
  const remaining = capacity - usage.totalBytes;
  const percent = capacity > 0 ? Math.min(100, Math.round((usage.totalBytes / capacity) * 100)) : 100;
  return {
    ...usage,
    capacity,
    remaining,
    percent,
    overflow: usage.totalBytes > capacity
  };
}

export function capacityById(id) {
  return NDEF_CAPACITIES.find((c) => c.id === id) || NDEF_CAPACITIES[0];
}
