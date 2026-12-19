import { nowIso } from './schema.js';

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10240 ? 1 : 0)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function safeFilename(value, fallback = 'tagvouch') {
  const cleaned = String(value || '').trim().replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

export function timestampSlug(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

export function buildBackupFilename(appName = 'tagvouch') {
  return `${safeFilename(appName, 'tagvouch').toLowerCase()}-backup-${timestampSlug()}.sqlite`;
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function validateSqliteBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || []);
  if (bytes.length < 100) return { valid: false, error: 'File is too small to be a SQLite database.' };
  const header = new TextDecoder('ascii').decode(bytes.slice(0, 16));
  if (header !== 'SQLite format 3\u0000') return { valid: false, error: 'File is not a valid SQLite database.' };
  return { valid: true };
}

export function buildLogArchive({ scans = [], audits = [], appName = 'TagVouch', retentionBefore = null }) {
  const archive = {
    app: appName,
    kind: 'tagvouch-log-archive',
    archivedAt: nowIso(),
    retentionBefore,
    counts: { scans: scans.length, audit_logs: audits.length },
    scan_events: scans,
    audit_logs: audits
  };
  return new Blob([JSON.stringify(archive, null, 2)], { type: 'application/json' });
}
