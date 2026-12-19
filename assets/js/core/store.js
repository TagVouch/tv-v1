import { ASSET_STATUSES, newId, normalizeNfcUid, nowIso } from './schema.js';
import { identifierVariants } from './scan-engine.js';

export class StoreError extends Error {
  constructor(message, code = 'STORE_ERROR', status = 400) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.status = status;
  }
}

export function incrementSerial(serial) {
  const value = String(serial ?? '').trim();
  if (!value) return 'ITEM-0002';
  const match = value.match(/^(.*?)(\d+)(\D*)$/);
  if (!match) return `${value}-2`;
  const [, prefix, digits, suffix] = match;
  const next = String(BigInt(digits) + 1n).padStart(digits.length, '0');
  return `${prefix}${next}${suffix}`;
}

export function duplicateAssetDraft(asset, usedSerials = new Set(), { keepPhoto = false } = {}) {
  const used = new Set(Array.from(usedSerials, (s) => String(s).toLowerCase()));
  let candidate = incrementSerial(asset.serial_number);
  let safety = 0;
  while (used.has(candidate.toLowerCase()) && safety < 10000) {
    candidate = incrementSerial(candidate);
    safety += 1;
  }
  return {
    serial_number: candidate,
    nfc_uid: null,
    brand: asset.brand || '',
    model: asset.model || '',
    category: asset.category || '',
    location: asset.location || '',
    status: 'AVAILABLE',
    checked_out_by: null,
    checked_out_at: null,
    purchase_date: asset.purchase_date || '',
    description: asset.description || '',
    custom_fields: { ...(asset.custom_fields || {}) },
    photo_blob: keepPhoto ? (asset.photo_blob || null) : null,
    photo_mime: keepPhoto ? (asset.photo_mime || null) : null,
    last_verified_at: null,
    last_verified_by: null,
    last_verified_method: null
  };
}

export function normalizeAssetInput(input = {}, existing = null) {
  const serial = String(input.serial_number ?? existing?.serial_number ?? '').trim();
  if (!serial) throw new StoreError('Serial number is required.', 'VALIDATION', 422);
  const brand = String(input.brand ?? existing?.brand ?? '').trim();
  const model = String(input.model ?? existing?.model ?? '').trim();
  const category = String(input.category ?? existing?.category ?? '').trim();
  const location = String(input.location ?? existing?.location ?? '').trim();
  const description = String(input.description ?? existing?.description ?? '').trim();
  if (!existing) {
    const missing = [];
    if (!brand) missing.push('Brand');
    if (!model) missing.push('Model');
    if (!category) missing.push('Category');
    if (!location) missing.push('Location');
    if (!description) missing.push('Description');
    if (missing.length) {
      throw new StoreError(`Required searchable fields missing: ${missing.join(', ')}.`, 'VALIDATION', 422);
    }
  }
  const statusRaw = String(input.status ?? existing?.status ?? 'AVAILABLE').trim().toUpperCase();
  const status = ASSET_STATUSES.includes(statusRaw) ? statusRaw : 'AVAILABLE';
  const custom = input.custom_fields ?? existing?.custom_fields ?? {};
  const customFields = {};
  if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
    for (const [key, value] of Object.entries(custom)) {
      const cleanKey = String(key).trim();
      if (cleanKey) customFields[cleanKey] = value == null ? '' : String(value).trim();
    }
  }
  const now = nowIso();
  return {
    id: existing?.id || input.id || newId('asset'),
    serial_number: serial,
    nfc_uid: normalizeNfcUid(input.nfc_uid ?? existing?.nfc_uid ?? null),
    brand,
    model,
    category,
    location,
    status,
    checked_out_by: status === 'SIGNED_OUT' ? (input.checked_out_by !== undefined ? input.checked_out_by : (existing?.checked_out_by ?? null)) : null,
    checked_out_at: status === 'SIGNED_OUT' ? (input.checked_out_at !== undefined ? input.checked_out_at : (existing?.checked_out_at ?? null)) : null,
    purchase_date: String(input.purchase_date ?? existing?.purchase_date ?? '').trim(),
    description,
    custom_fields: customFields,
    photo_blob: input.photo_blob !== undefined ? input.photo_blob : (existing?.photo_blob ?? null),
    photo_mime: input.photo_mime !== undefined ? input.photo_mime : (existing?.photo_mime ?? null),
    last_verified_at: input.last_verified_at !== undefined ? input.last_verified_at : (existing?.last_verified_at ?? null),
    last_verified_by: input.last_verified_by !== undefined ? input.last_verified_by : (existing?.last_verified_by ?? null),
    last_verified_method: input.last_verified_method !== undefined ? input.last_verified_method : (existing?.last_verified_method ?? null),
    created_at: existing?.created_at || input.created_at || now,
    updated_at: now
  };
}

export function computeActionUpdate(asset, action, { method = 'MANUAL', user = null, now = nowIso() } = {}) {
  if (!asset) throw new StoreError('Asset not found.', 'NOT_FOUND', 404);
  const actor = user?.name || (action === 'VERIFY' ? 'Direct scan' : 'Unknown');
  const baseVerification = {
    last_verified_at: now,
    last_verified_by: actor,
    last_verified_method: method
  };
  if (action === 'CHECK_OUT') {
    if (asset.status === 'SIGNED_OUT') throw new StoreError('Asset is already signed out.', 'ALREADY_SIGNED_OUT', 409);
    if (asset.status === 'RETIRED') throw new StoreError('Retired assets cannot be checked out.', 'RETIRED', 409);
    return { patch: { ...baseVerification, status: 'SIGNED_OUT', checked_out_by: actor, checked_out_at: now }, auditAction: 'CHECK_OUT' };
  }
  if (action === 'CHECK_IN') {
    if (asset.status !== 'SIGNED_OUT') throw new StoreError('Asset is not currently signed out.', 'NOT_SIGNED_OUT', 409);
    return { patch: { ...baseVerification, status: 'AVAILABLE', checked_out_by: null, checked_out_at: null }, auditAction: 'CHECK_IN' };
  }
  if (action === 'VERIFY') {
    return { patch: baseVerification, auditAction: 'VERIFIED_PRESENT' };
  }
  throw new StoreError(`Unsupported action: ${action}`, 'VALIDATION', 422);
}

export function matchesIdentifier(asset, identifier) {
  if (!asset || !identifier) return false;
  const variants = identifierVariants(identifier);
  const serial = String(asset.serial_number || '').trim().toLowerCase();
  if (serial && variants.includes(serial)) return true;
  const uid = normalizeNfcUid(asset.nfc_uid);
  return Boolean(uid && variants.includes(uid));
}

export function assetMatchesSearch(asset, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const custom = asset.custom_fields && typeof asset.custom_fields === 'object'
    ? Object.entries(asset.custom_fields).map(([k, v]) => `${k} ${v}`).join(' ')
    : '';
  const haystack = [
    asset.serial_number, asset.nfc_uid, asset.brand, asset.model, asset.category,
    asset.location, asset.status, asset.description, asset.checked_out_by, custom
  ].join(' ').toLowerCase();
  return q.split(/\s+/).every((part) => haystack.includes(part));
}

export function findScannableDuplicates(assets = []) {
  const counts = new Map();
  const records = assets.map((asset) => {
    const tokens = new Map();
    const add = (value, field) => {
      const token = String(value ?? '').trim().toLowerCase();
      if (!token || tokens.has(token)) return;
      tokens.set(token, field);
      counts.set(token, (counts.get(token) || 0) + 1);
    };
    const serial = String(asset.serial_number ?? '').trim();
    if (serial) {
      add(serial, 'serial');
      const serialUid = normalizeNfcUid(serial);
      if (serialUid && serialUid.length >= 4) add(serialUid, 'serial');
    }
    const uid = normalizeNfcUid(asset.nfc_uid);
    if (uid) add(uid, 'uid');
    return { id: asset.id, tokens };
  });
  const duplicates = new Map();
  for (const record of records) {
    const fields = new Set();
    for (const [token, field] of record.tokens) {
      if ((counts.get(token) || 0) > 1) fields.add(field);
    }
    if (fields.size) duplicates.set(record.id, { fields: Array.from(fields) });
  }
  return duplicates;
}

export function isVerifiedToday(asset, now = new Date()) {
  if (!asset?.last_verified_at) return false;
  const verified = new Date(asset.last_verified_at);
  return verified.getFullYear() === now.getFullYear()
    && verified.getMonth() === now.getMonth()
    && verified.getDate() === now.getDate();
}

export function assetDisplayName(asset) {
  const brandModel = [asset?.brand, asset?.model].filter(Boolean).join(' ');
  return brandModel || asset?.serial_number || 'Untitled asset';
}
