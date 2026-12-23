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

export function normalizeDueDate(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  if (!text) return null;
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new StoreError('Due date must be a valid YYYY-MM-DD date.', 'VALIDATION', 422);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() + 1 !== month || dt.getUTCDate() !== day) {
    throw new StoreError('Due date must be a valid calendar date.', 'VALIDATION', 422);
  }
  return text;
}

export function localTodayYmd(now = new Date()) {
  const y = String(now.getFullYear()).padStart(4, '0');
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isAssetOverdue(asset, now = new Date()) {
  if (!asset || asset.status !== 'SIGNED_OUT' || !asset.due_date) return false;
  const due = String(asset.due_date).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return false;
  return due < localTodayYmd(now);
}

export const MAX_CUSTOM_FIELDS = 100;
export const MAX_CUSTOM_KEY_LENGTH = 120;
export const MAX_CUSTOM_VALUE_LENGTH = 4000;

export function normalizeSeriesSettings(settings = {}) {
  const rawPrefix = settings?.defaultSeriesPrefix;
  const prefix = rawPrefix === undefined || rawPrefix === null ? 'TV-' : String(rawPrefix).trim();
  if (prefix.length > 24) {
    throw new StoreError('Series prefix must be 24 characters or fewer.', 'VALIDATION', 422);
  }
  if (!/^[A-Za-z0-9._/-]*$/.test(prefix)) {
    throw new StoreError('Series prefix may only contain letters, digits, dots, underscores, slashes, and hyphens.', 'VALIDATION', 422);
  }
  const rawDigits = settings?.defaultSeriesDigits;
  const digits = rawDigits === undefined || rawDigits === null || rawDigits === '' ? 4 : Number(rawDigits);
  if (!Number.isInteger(digits) || digits < 1 || digits > 10) {
    throw new StoreError('Series digits must be an integer between 1 and 10.', 'VALIDATION', 422);
  }
  const rawNext = settings?.defaultSeriesNext;
  const nextNumber = rawNext === undefined || rawNext === null || rawNext === '' ? 1 : Number(rawNext);
  if (!Number.isInteger(nextNumber) || nextNumber < 1 || nextNumber > 9999999999) {
    throw new StoreError('Series next number must be an integer between 1 and 9999999999.', 'VALIDATION', 422);
  }
  return { prefix, digits, nextNumber };
}

export function formatSeriesSerial(prefix, digits, num) {
  return `${prefix}${String(Math.max(1, Number(num) || 1)).padStart(Math.max(1, Math.min(10, Number(digits) || 4)), '0')}`;
}

export function allocateSeriesSerials(settings = {}, count = 1, usedSerials = new Set()) {
  const { prefix, digits, nextNumber } = normalizeSeriesSettings(settings);
  const used = new Set(Array.from(usedSerials, (s) => String(s ?? '').trim().toLowerCase()).filter(Boolean));
  const target = Math.max(0, Number(count) || 0);
  const serials = [];
  let cursor = nextNumber;
  let safety = 0;
  while (serials.length < target && safety < target + 100000) {
    safety += 1;
    const candidate = formatSeriesSerial(prefix, digits, cursor);
    cursor += 1;
    if (!used.has(candidate.toLowerCase())) {
      used.add(candidate.toLowerCase());
      serials.push(candidate);
    }
  }
  if (serials.length < target) {
    throw new StoreError('Could not allocate a unique serial number from the default series.', 'SERIES_EXHAUSTED', 409);
  }
  return { serials, nextNumber: Math.min(9999999999, cursor) };
}

export function nextCursorAfterManualSerial(serial, settings = {}) {
  const value = String(serial ?? '').trim();
  if (!value) return null;
  let cfg;
  try { cfg = normalizeSeriesSettings(settings); } catch { return null; }
  const { prefix, digits, nextNumber } = cfg;
  if (prefix && !value.toLowerCase().startsWith(prefix.toLowerCase())) return null;
  const tail = value.slice(prefix.length);
  if (!/^\d+$/.test(tail)) return null;
  if (tail.length < digits && prefix === '') return null;
  const num = Number(tail);
  if (!Number.isSafeInteger(num) || num < nextNumber || num >= 9999999999) return null;
  return num + 1;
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
    due_date: null,
    parent_asset_id: asset.parent_asset_id || null,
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
    const entries = Object.entries(custom);
    if (entries.length > MAX_CUSTOM_FIELDS) {
      throw new StoreError(`Custom fields cannot exceed ${MAX_CUSTOM_FIELDS} entries.`, 'VALIDATION', 422);
    }
    for (const [key, value] of entries) {
      const cleanKey = String(key).trim();
      if (!cleanKey) continue;
      if (cleanKey.length > MAX_CUSTOM_KEY_LENGTH) {
        throw new StoreError(`Custom field key "${cleanKey.slice(0, 24)}..." exceeds ${MAX_CUSTOM_KEY_LENGTH} characters.`, 'VALIDATION', 422);
      }
      const cleanValue = value == null ? '' : String(value).trim();
      if (cleanValue.length > MAX_CUSTOM_VALUE_LENGTH) {
        throw new StoreError(`Custom field "${cleanKey}" exceeds ${MAX_CUSTOM_VALUE_LENGTH} characters.`, 'VALIDATION', 422);
      }
      customFields[cleanKey] = cleanValue;
    }
  }
  const rawDue = input.due_date !== undefined ? input.due_date : (existing?.due_date ?? null);
  const dueDate = status === 'SIGNED_OUT' ? normalizeDueDate(rawDue) : null;
  const rawParent = input.parent_asset_id !== undefined ? input.parent_asset_id : (existing?.parent_asset_id ?? null);
  const parentAssetId = rawParent == null ? null : (String(rawParent).trim() || null);
  const id = existing?.id || input.id || newId('asset');
  if (parentAssetId && parentAssetId === id) {
    throw new StoreError('Asset cannot be its own parent kit.', 'VALIDATION', 422);
  }
  const now = nowIso();
  return {
    id,
    serial_number: serial,
    nfc_uid: normalizeNfcUid(input.nfc_uid ?? existing?.nfc_uid ?? null),
    brand,
    model,
    category,
    location,
    status,
    checked_out_by: status === 'SIGNED_OUT' ? (input.checked_out_by !== undefined ? input.checked_out_by : (existing?.checked_out_by ?? null)) : null,
    checked_out_at: status === 'SIGNED_OUT' ? (input.checked_out_at !== undefined ? input.checked_out_at : (existing?.checked_out_at ?? null)) : null,
    due_date: dueDate,
    parent_asset_id: parentAssetId,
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

export function assertNoKitCycle(assetId, parentId, lookupParentFn) {
  if (!parentId) return;
  const cleanParent = String(parentId).trim();
  if (!cleanParent) return;
  if (assetId && cleanParent === assetId) {
    throw new StoreError('Asset cannot be its own parent kit.', 'VALIDATION', 422);
  }
  const seen = new Set();
  if (assetId) seen.add(assetId);
  let cursor = cleanParent;
  for (let hop = 0; hop < 16 && cursor; hop += 1) {
    if (seen.has(cursor)) {
      throw new StoreError('Kit assignment would create a circular reference.', 'VALIDATION', 422);
    }
    seen.add(cursor);
    const parentRow = lookupParentFn(cursor);
    if (hop === 0 && !parentRow) {
      throw new StoreError('Parent kit asset not found.', 'VALIDATION', 422);
    }
    cursor = parentRow?.parent_asset_id ? String(parentRow.parent_asset_id).trim() : null;
  }
}

export function normalizeCustomLabelSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const unit = src.unit === 'mm' ? 'mm' : 'in';
  const minDim = unit === 'mm' ? 15 : 0.5;
  const maxDim = unit === 'mm' ? 300 : 12;
  const defaultW = unit === 'mm' ? 57 : 2.25;
  const defaultH = unit === 'mm' ? 32 : 1.25;
  const num = (val, fallback) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(minDim, Math.min(maxDim, Math.round(n * 100) / 100));
  };
  return {
    width: num(src.width, defaultW),
    height: num(src.height, defaultH),
    unit,
    showAppName: src.showAppName !== false,
    showCategory: src.showCategory !== false,
    showLocation: src.showLocation !== false
  };
}

export function computeActionUpdate(asset, action, { method = 'MANUAL', user = null, now = nowIso(), dueDate = null } = {}) {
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
    return {
      patch: {
        ...baseVerification,
        status: 'SIGNED_OUT',
        checked_out_by: actor,
        checked_out_at: now,
        due_date: normalizeDueDate(dueDate)
      },
      auditAction: 'CHECK_OUT'
    };
  }
  if (action === 'CHECK_IN') {
    if (asset.status !== 'SIGNED_OUT') throw new StoreError('Asset is not currently signed out.', 'NOT_SIGNED_OUT', 409);
    return {
      patch: { ...baseVerification, status: 'AVAILABLE', checked_out_by: null, checked_out_at: null, due_date: null },
      auditAction: 'CHECK_IN'
    };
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
