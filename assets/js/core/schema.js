import { NDEF_CAPACITIES } from './ndef.js';

export const SCHEMA_VERSION = 5;

export const ASSET_STATUSES = ['AVAILABLE', 'SIGNED_OUT', 'MAINTENANCE', 'RETIRED'];

export const STATUS_LABELS = {
  AVAILABLE: 'Available',
  SIGNED_OUT: 'Signed Out',
  MAINTENANCE: 'Maintenance',
  RETIRED: 'Retired'
};

export const STATUS_BADGES = {
  AVAILABLE: 'badge-success',
  SIGNED_OUT: 'badge-warning',
  MAINTENANCE: 'badge-info',
  RETIRED: 'badge-muted'
};

export const ACTION_LABELS = {
  CHECK_OUT: 'Check Out',
  CHECK_IN: 'Check In',
  VERIFY: 'Verify Presence',
  VERIFIED_PRESENT: 'Physical Scan Verified',
  VERIFIED_MISMATCH: 'Mismatch',
  UNAUTHORIZED_ATTEMPT: 'Unauthorized Attempt',
  ASSET_CREATED: 'Asset Created',
  ASSET_UPDATED: 'Asset Updated',
  ASSET_DELETED: 'Asset Deleted',
  PROVISIONED: 'Batch Provisioned',
  TAG_WRITTEN: 'NFC Tag Written',
  TAG_LOCKED: 'NFC Tag Locked',
  LOG_CLEARED: 'Old Logs Cleared',
  LOG_PURGED: 'Old Logs Cleared',
  IMPORTED: 'Data Imported'
};

export const SCAN_METHOD_LABELS = {
  NFC: 'NFC',
  BARCODE: 'Barcode/QR',
  WEDGE: 'Keyboard Wedge',
  MANUAL: 'Manual'
};

export const SCAN_STATUS_LABELS = {
  PENDING: 'Pending',
  COMPLETED: 'Completed',
  UNFINISHED: 'Unfinished',
  UNAUTHORIZED_ATTEMPT: 'Unauthorized Attempt',
  MISMATCH: 'Mismatch'
};

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS authorized_users (
  id TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  serial_number TEXT NOT NULL COLLATE NOCASE,
  nfc_uid TEXT,
  brand TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'AVAILABLE',
  checked_out_by TEXT,
  checked_out_at TEXT,
  due_date TEXT,
  parent_asset_id TEXT,
  purchase_date TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  custom_fields TEXT NOT NULL DEFAULT '{}',
  photo_blob BLOB,
  photo_mime TEXT,
  last_verified_at TEXT,
  last_verified_by TEXT,
  last_verified_method TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  fields_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scan_events (
  id TEXT PRIMARY KEY,
  asset_id TEXT,
  identifier TEXT NOT NULL DEFAULT '',
  expected_identifier TEXT,
  method TEXT NOT NULL DEFAULT 'MANUAL',
  action TEXT NOT NULL DEFAULT 'LOOKUP',
  status TEXT NOT NULL DEFAULT 'PENDING',
  user_code TEXT,
  user_name TEXT,
  failure_reason TEXT,
  details TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  action TEXT NOT NULL,
  asset_id TEXT,
  asset_snapshot TEXT,
  user_id TEXT,
  user_code TEXT,
  user_name TEXT,
  method TEXT,
  details TEXT NOT NULL DEFAULT '{}',
  scan_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_assets_serial ON assets(serial_number COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_assets_nfc_uid ON assets(nfc_uid);
CREATE INDEX IF NOT EXISTS idx_assets_status ON assets(status);
CREATE INDEX IF NOT EXISTS idx_assets_category ON assets(category);
CREATE INDEX IF NOT EXISTS idx_assets_verified ON assets(last_verified_at);
CREATE INDEX IF NOT EXISTS idx_assets_updated ON assets(updated_at);
CREATE INDEX IF NOT EXISTS idx_scans_status ON scan_events(status);
CREATE INDEX IF NOT EXISTS idx_scans_created ON scan_events(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action);
`;

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix = 'id') {
  const uuid = (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${uuid}`;
}

export function parseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

export function redactLogDetails(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return details;
  const clean = { ...details };
  if ('attempted_user_code' in clean) {
    const value = clean.attempted_user_code;
    clean.attempted_user_code = value == null || value === '' ? '' : '[redacted]';
  }
  for (const key of ['user_code', 'userCode']) {
    if (key in clean) {
      const value = clean[key];
      clean[key] = value == null || value === '' ? '' : '[redacted]';
    }
  }
  return clean;
}

export function normalizeNfcUid(value) {
  if (!value) return null;
  const cleaned = String(value).trim().replace(/[^a-fA-F0-9]/g, '').toLowerCase();
  return cleaned || null;
}

export function normalizeSerial(value) {
  return String(value ?? '').trim();
}

export function hydrateAsset(row) {
  if (!row) return null;
  return {
    ...row,
    active: row.active === 1 || row.active === true,
    custom_fields: parseJson(row.custom_fields, {}),
    has_photo: Boolean(row.has_photo ?? row.photo_blob),
    photo_blob: row.photo_blob || null,
    last_verified_at: row.last_verified_at || null
  };
}

export function hydrateUser(row) {
  if (!row) return null;
  return { ...row, active: row.active === 1 || row.active === true };
}

export function sampleAssets() {
  const now = nowIso();
  const verified = now;
  return [
    {
      id: newId('asset'), serial_number: 'TV-0001', nfc_uid: '04a1b2c3d4e580', brand: 'Sony', model: 'Alpha A7 IV',
      category: 'Cameras', location: 'Studio Cabinet A', status: 'AVAILABLE', purchase_date: '2024-03-12',
      description: 'Full-frame mirrorless camera body with 28-70mm kit lens.',
      custom_fields: { warranty_until: '2027-03-12', kit: 'Body + 28-70mm' },
      last_verified_at: verified, last_verified_by: 'Sample Data', last_verified_method: 'NFC', created_at: now, updated_at: now
    },
    {
      id: newId('asset'), serial_number: 'TV-0002', nfc_uid: '04c9d8e7f6a510', brand: 'DJI', model: 'Mic Mini',
      category: 'Audio', location: 'Studio Cabinet A', status: 'SIGNED_OUT', purchase_date: '2025-01-20',
      checked_out_by: 'Jordan Lee', checked_out_at: now,
      description: 'Dual-channel wireless microphone kit. Signed out to production team.',
      custom_fields: { case: 'Charging case + 2 TX', channel: 'A' },
      last_verified_at: null, last_verified_by: null, last_verified_method: null, created_at: now, updated_at: now
    },
    {
      id: newId('asset'), serial_number: 'TV-0003', nfc_uid: '04e5f4a3b2c190', brand: 'Apple', model: 'MacBook Pro 14"',
      category: 'Computers', location: 'IT Cage', status: 'AVAILABLE', purchase_date: '2024-11-04',
      description: 'M3 Pro, 18GB RAM, 512GB SSD. Field editing laptop.',
      custom_fields: { asset_tag: 'IT-4412', charger: '96W USB-C' },
      last_verified_at: null, last_verified_by: null, last_verified_method: null, created_at: now, updated_at: now
    },
    {
      id: newId('asset'), serial_number: 'TV-0004', nfc_uid: '04112233445566', brand: 'Shure', model: 'SM7B',
      category: 'Audio', location: 'Podcast Booth', status: 'AVAILABLE', purchase_date: '2023-08-17',
      description: 'Cardioid dynamic vocal microphone.',
      custom_fields: { mount: 'Boom arm', cable: 'XLR-12ft' },
      last_verified_at: null, last_verified_by: null, last_verified_method: null, created_at: now, updated_at: now
    },
    {
      id: newId('asset'), serial_number: 'TV-0005', nfc_uid: null, brand: 'Manfrotto', model: 'Befree Live',
      category: 'Grip', location: 'Studio Cabinet B', status: 'MAINTENANCE', purchase_date: '2022-06-01',
      description: 'Carbon travel tripod – leg lock being replaced.',
      custom_fields: { service_note: 'Replace leg lock clip' },
      last_verified_at: null, last_verified_by: null, last_verified_method: null, created_at: now, updated_at: now
    },
    {
      id: newId('asset'), serial_number: 'TV-0006', nfc_uid: '04aabbccddeeff', brand: 'Aputure', model: 'Amaran 300c',
      category: 'Lighting', location: 'Lighting Rack', status: 'AVAILABLE', purchase_date: '2024-09-10',
      description: '300W bi-color point-source LED light.',
      custom_fields: { ballast: 'Included', modifier: 'Light Dome mini' },
      last_verified_at: null, last_verified_by: null, last_verified_method: null, created_at: now, updated_at: now
    }
  ];
}

export function sampleUsers() {
  const now = nowIso();
  return [
    { id: newId('user'), user_code: '1001', name: 'Alex Rivera', active: 1, created_at: now, updated_at: now },
    { id: newId('user'), user_code: '1002', name: 'Jordan Lee', active: 1, created_at: now, updated_at: now }
  ];
}

export function defaultSettings() {
  return {
    appName: 'TagVouch Inventory',
    adminPinHash: null,
    adminPinSalt: null,
    scanTimeoutMs: 120000,
    catalogView: 'grid',
    adminIdleLockMs: 300000,
    seededSampleData: false,
    defaultSeriesPrefix: 'TV-',
    defaultSeriesDigits: 4,
    defaultSeriesNext: 1,
    soundFeedback: true,
    appPublicUrl: '',
    customLabelSettings: {
      width: 2.25,
      height: 1.25,
      unit: 'in',
      showAppName: true,
      showCategory: true,
      showLocation: true
    },
    secretsEnabled: false,
    secretsLocked: false
  };
}

export function capacityOptions() {
  return NDEF_CAPACITIES;
}
