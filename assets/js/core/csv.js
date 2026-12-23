import { ASSET_STATUSES, nowIso } from './schema.js';

export const CORE_IMPORT_FIELDS = [
  'serial_number', 'nfc_uid', 'brand', 'model', 'category', 'location',
  'status', 'checked_out_by', 'checked_out_at', 'due_date', 'parent_asset_id', 'purchase_date', 'description',
  'last_verified_at', 'last_verified_by', 'last_verified_method'
];

const NULLABLE_FIELDS = [
  'nfc_uid', 'checked_out_by', 'checked_out_at', 'due_date', 'parent_asset_id',
  'last_verified_at', 'last_verified_by', 'last_verified_method'
];

const REQUIRED_SEARCHABLE_FIELDS = [
  ['brand', 'Brand'],
  ['model', 'Model'],
  ['category', 'Category'],
  ['location', 'Location'],
  ['description', 'Description']
];

function missingSearchableFields(asset) {
  return REQUIRED_SEARCHABLE_FIELDS
    .filter(([key]) => !String(asset[key] ?? '').trim())
    .map(([, label]) => label);
}

function formulaSafe(value) {
  const text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) return `'${text}`;
  return text;
}

function unprotectFormula(value) {
  if (/^'[=+\-@\t\r]/.test(value)) return value.slice(1);
  return value;
}

export function csvEscape(value) {
  const text = formulaSafe(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function parseCsv(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    if (row.some((cell) => cell !== '')) rows.push(row);
  }
  return rows;
}

export function flattenAsset(asset) {
  const row = {};
  for (const key of CORE_IMPORT_FIELDS) row[key] = asset[key] ?? '';
  const custom = asset.custom_fields && typeof asset.custom_fields === 'object' ? asset.custom_fields : {};
  for (const [key, value] of Object.entries(custom)) row[`custom.${key}`] = value ?? '';
  return row;
}

export function assetsToCsv(assets) {
  const flattened = assets.map(flattenAsset);
  const customKeys = new Set();
  for (const row of flattened) {
    for (const key of Object.keys(row)) if (key.startsWith('custom.')) customKeys.add(key);
  }
  const headers = [...CORE_IMPORT_FIELDS, ...Array.from(customKeys).sort()];
  const lines = [headers.map(csvEscape).join(',')];
  for (const row of flattened) {
    lines.push(headers.map((header) => csvEscape(row[header] ?? '')).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function rowToAsset(row) {
  const asset = {
    serial_number: '',
    nfc_uid: null,
    brand: '',
    model: '',
    category: '',
    location: '',
    status: 'AVAILABLE',
    checked_out_by: null,
    checked_out_at: null,
    due_date: null,
    parent_asset_id: null,
    purchase_date: '',
    description: '',
    last_verified_at: null,
    last_verified_by: null,
    last_verified_method: null,
    custom_fields: {}
  };
  for (const [rawKey, rawValue] of Object.entries(row)) {
    const key = String(rawKey).trim().toLowerCase();
    const value = rawValue == null ? '' : String(rawValue).trim();
    if (key.startsWith('custom.')) {
      const customKey = String(rawKey).trim().slice(7).trim();
      if (customKey) asset.custom_fields[customKey] = unprotectFormula(value);
    } else if (CORE_IMPORT_FIELDS.includes(key)) {
      asset[key] = unprotectFormula(value);
    }
  }
  asset.serial_number = String(asset.serial_number || '').trim();
  for (const key of NULLABLE_FIELDS) {
    const value = asset[key] == null ? '' : String(asset[key]).trim();
    asset[key] = value || null;
  }
  const status = String(asset.status || 'AVAILABLE').trim().toUpperCase().replace(/\s+/g, '_');
  asset.status = ASSET_STATUSES.includes(status) ? status : 'AVAILABLE';
  return asset;
}

export function csvToAssets(text) {
  const rows = parseCsv(text);
  if (!rows.length) return { assets: [], errors: ['CSV file is empty.'] };
  const headers = rows[0].map((h) => String(h || '').trim());
  const errors = [];
  const assets = [];
  const seen = new Set();
  for (let i = 1; i < rows.length; i += 1) {
    const row = {};
    headers.forEach((header, index) => { if (header) row[header] = rows[i][index] ?? ''; });
    const asset = rowToAsset(row);
    if (!asset.serial_number) {
      errors.push(`Row ${i + 1}: serial_number is required.`);
      continue;
    }
    const missing = missingSearchableFields(asset);
    if (missing.length) {
      errors.push(`Row ${i + 1}: required searchable fields missing: ${missing.join(', ')}.`);
      continue;
    }
    const key = asset.serial_number.toLowerCase();
    if (seen.has(key)) {
      errors.push(`Row ${i + 1}: duplicate serial_number "${asset.serial_number}" in file.`);
      continue;
    }
    seen.add(key);
    assets.push(asset);
  }
  return { assets, errors };
}

export function assetsToJson(assets) {
  return JSON.stringify({
    app: 'TagVouch',
    kind: 'asset-export',
    exportedAt: nowIso(),
    assets: assets.map((asset) => {
      const copy = { ...asset };
      delete copy.photo_blob;
      delete copy.has_photo;
      return copy;
    })
  }, null, 2);
}

export function jsonToAssets(text) {
  try {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : parsed.assets;
    if (!Array.isArray(list)) return { assets: [], errors: ['JSON must be an array of assets or an object with an "assets" array.'] };
    const assets = [];
    const errors = [];
    const seen = new Set();
    list.forEach((item, index) => {
      if (!item || typeof item !== 'object') {
        errors.push(`Item ${index + 1}: not an object.`);
        return;
      }
      const normalizedInput = {};
      for (const [key, value] of Object.entries(item)) {
        normalizedInput[key] = value;
      }
      if (normalizedInput.custom_fields && typeof normalizedInput.custom_fields === 'object') {
        for (const [k, v] of Object.entries(normalizedInput.custom_fields)) {
          normalizedInput[`custom.${k}`] = v;
        }
      }
      const asset = rowToAsset(normalizedInput);
      if (!asset.serial_number) {
        errors.push(`Item ${index + 1}: serial_number is required.`);
        return;
      }
      const missing = missingSearchableFields(asset);
      if (missing.length) {
        errors.push(`Item ${index + 1}: required searchable fields missing: ${missing.join(', ')}.`);
        return;
      }
      const key = asset.serial_number.toLowerCase();
      if (seen.has(key)) {
        errors.push(`Item ${index + 1}: duplicate serial_number "${asset.serial_number}" in file.`);
        return;
      }
      seen.add(key);
      assets.push(asset);
    });
    return { assets, errors };
  } catch (error) {
    return { assets: [], errors: [`Invalid JSON: ${error.message}`] };
  }
}
