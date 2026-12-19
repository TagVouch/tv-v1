import { normalizeNfcUid } from './schema.js';

export const SCAN_STATUS_TRANSITIONS = {
  PENDING: ['COMPLETED', 'UNFINISHED', 'UNAUTHORIZED_ATTEMPT', 'MISMATCH'],
  MISMATCH: ['COMPLETED', 'UNFINISHED', 'UNAUTHORIZED_ATTEMPT'],
  COMPLETED: [],
  UNFINISHED: [],
  UNAUTHORIZED_ATTEMPT: []
};

export function transitionScanStatus(current, next) {
  const from = current || 'PENDING';
  if (from === next) return next;
  if (!(SCAN_STATUS_TRANSITIONS[from] || []).includes(next)) {
    throw new Error(`Invalid scan transition: ${from} -> ${next}`);
  }
  return next;
}

export function isScanExpired(scan, nowMs = Date.now()) {
  if (!scan || scan.status !== 'PENDING') return false;
  const expires = Date.parse(scan.expires_at || '');
  return Number.isFinite(expires) && expires <= nowMs;
}

export function normalizeScanValue(raw) {
  return String(raw ?? '').trim();
}

export function hexFromBytes(bytes) {
  if (!bytes) return '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function identifierVariants(value) {
  const trimmed = normalizeScanValue(value);
  const variants = new Set();
  if (!trimmed) return [];
  variants.add(trimmed.toLowerCase());
  const uid = normalizeNfcUid(trimmed);
  if (uid && uid.length >= 4) variants.add(uid);
  return Array.from(variants);
}

export function assetMatchesIdentifier(asset, identifier) {
  if (!asset || !identifier) return false;
  const variants = identifierVariants(identifier);
  const serial = String(asset.serial_number || '').trim().toLowerCase();
  if (serial && variants.includes(serial)) return true;
  const uid = normalizeNfcUid(asset.nfc_uid);
  if (uid && variants.includes(uid)) return true;
  return false;
}

export function presenceMatch(expectedAsset, scannedIdentifier) {
  if (!expectedAsset || !scannedIdentifier) return false;
  return assetMatchesIdentifier(expectedAsset, scannedIdentifier);
}

export function isDirectVerifyScan(action) {
  return action === 'VERIFY' || action === 'LOOKUP';
}

export function scanTiming(settings = {}) {
  const timeout = Number(settings.scanTimeoutMs);
  return Number.isFinite(timeout) && timeout >= 5000 ? timeout : 120000;
}
