import { SqlDatabase, initSqlEngine } from './db.js';
import {
  SCHEMA_VERSION, ACTION_LABELS, ASSET_STATUSES, defaultSettings, hydrateAsset, hydrateUser,
  newId, normalizeNfcUid, nowIso, parseJson, redactLogDetails
} from './schema.js';
import {
  StoreError, normalizeAssetInput, computeActionUpdate, duplicateAssetDraft,
  matchesIdentifier, isVerifiedToday as verifiedTodayFn, isAssetOverdue,
  normalizeSeriesSettings, allocateSeriesSerials, nextCursorAfterManualSerial,
  assertNoKitCycle, normalizeCustomLabelSettings
} from './store.js';
import {
  isValidPin, makePinRecord, verifyPin, pinGuardCheck, pinGuardRecordFailure, pinLockedResult,
  isHashedUserCode, userCodeMatches
} from './auth.js';
import { assetsToCsv, assetsToJson } from './csv.js';
import { validateSqliteBytes } from './backup.js';
import { transitionScanStatus } from './scan-engine.js';
import {
  decryptSecretValue, encryptSecretValue, getLocalSecretsKey, isEncryptedValue,
  setLocalSecretsKey
} from './secrets.js';

const IDB_NAME = 'tagvouch-local';
const IDB_STORE = 'kv';

function openIdb(dbName = IDB_NAME) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available in this browser.'));
      return;
    }
    const request = indexedDB.open(dbName, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(IDB_STORE)) request.result.createObjectStore(IDB_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open IndexedDB.'));
  });
}

async function idbGet(dbName, key) {
  const db = await openIdb(dbName);
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function idbSet(dbName, key, value) {
  const db = await openIdb(dbName);
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function idbDelete(dbName, key) {
  const db = await openIdb(dbName);
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const ASSET_META_COLUMNS = `
  id, serial_number, nfc_uid, brand, model, category, location, status,
  checked_out_by, checked_out_at, due_date, parent_asset_id,
  purchase_date, description, custom_fields, photo_mime,
  last_verified_at, last_verified_by, last_verified_method, created_at, updated_at,
  CASE WHEN photo_blob IS NOT NULL OR (photo_mime IS NOT NULL AND photo_mime <> '') THEN 1 ELSE 0 END AS has_photo
`;

function mapAssetRow(row) {
  if (!row) return null;
  return {
    ...row,
    has_photo: Boolean(row.has_photo),
    custom_fields: parseJson(row.custom_fields, {})
  };
}

function mapScanRow(row) {
  if (!row) return null;
  return { ...row, user_code: null, details: redactLogDetails(parseJson(row.details, {})) };
}

function mapAuditRow(row) {
  if (!row) return null;
  return {
    ...row,
    user_code: null,
    details: redactLogDetails(parseJson(row.details, {})),
    asset_snapshot: parseJson(row.asset_snapshot, null)
  };
}

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class LocalStore {
  constructor({ idbName = IDB_NAME, mode = 'local' } = {}) {
    this.mode = mode;
    this.idbName = idbName;
    this.existed = false;
    this.db = null;
    this.settings = { ...defaultSettings() };
    this.fileHandle = null;
    this.syncState = 'saved';
    this.needsFilePermission = false;
    this.lastFileWriteAt = 0;
    this._pinGuard = null;
    this.adminActor = null;
    this.persistTimer = null;
    this.persistChain = Promise.resolve();
    this.onSyncChange = null;
  }

  async init() {
    const SQL = await initSqlEngine();
    let bytes = null;
    let stored = null;
    try { stored = await idbGet(this.idbName, 'db'); } catch { stored = null; }
    if (stored instanceof Uint8Array && stored.length > 100) bytes = stored;
    else if (stored instanceof ArrayBuffer && stored.byteLength > 100) bytes = new Uint8Array(stored);

    if (this.mode === 'local') {
      try { this.fileHandle = await idbGet(this.idbName, 'fileHandle'); } catch { this.fileHandle = null; }
      try { this.lastFileWriteAt = Number(await idbGet(this.idbName, 'lastFileWriteAt')) || 0; } catch { this.lastFileWriteAt = 0; }
      if (this.fileHandle) {
        try {
          const permission = await this.fileHandle.queryPermission({ mode: 'readwrite' });
          if (permission === 'granted') {
            const file = await this.fileHandle.getFile();
            const fileBytes = new Uint8Array(await file.arrayBuffer());
            const check = validateSqliteBytes(fileBytes);
            if (check.valid) bytes = fileBytes;
          } else {
            this.needsFilePermission = true;
          }
        } catch {
          this.needsFilePermission = true;
        }
      }
    }

    this.existed = Boolean(bytes);
    this.db = new SqlDatabase(SQL, bytes);
    this.reloadSettings();
    await this.expireStaleScans();
    if (!bytes) await this.persistNow();
    return this;
  }

  getState() {
    return {
      mode: 'local',
      label: 'Local SQLite',
      sync: this.syncState,
      linked: Boolean(this.fileHandle),
      fileName: this.fileHandle?.name || null,
      needsFilePermission: this.needsFilePermission
    };
  }

  emitSync(state = this.syncState) {
    this.syncState = state;
    if (typeof this.onSyncChange === 'function') this.onSyncChange(this.getState());
  }

  reloadSettings() {
    const defaults = defaultSettings();
    const rows = this.db.all('SELECT key, value FROM settings');
    const loaded = {};
    for (const row of rows) loaded[row.key] = parseJson(row.value, null);
    this.settings = { ...defaults, ...loaded };
  }

  getSettings() {
    const copy = {};
    for (const [k, v] of Object.entries(this.settings)) {
      if (!k.startsWith('_')) copy[k] = v;
    }
    const key = getLocalSecretsKey();
    const encryptedPin = isEncryptedValue(this.settings.adminPinHash) || isEncryptedValue(this.settings.adminPinSalt);
    const encryptedUsers = Boolean(this.db?.get("SELECT 1 AS found FROM authorized_users WHERE user_code LIKE 'enc:v1:%' OR user_code LIKE 'enc:v2:%' LIMIT 1"));
    copy.adminPinSet = Boolean(this.settings.adminPinHash && this.settings.adminPinSalt);
    copy.hasActiveUsers = Boolean(this.db?.get('SELECT 1 AS found FROM authorized_users WHERE active = 1 LIMIT 1'));
    copy.adminActor = this.adminActor ? { id: this.adminActor.id || null, name: this.adminActor.name || '' } : null;
    copy.secretsEnabled = Boolean(key);
    copy.secretsLocked = Boolean((encryptedPin || encryptedUsers) && !key);
    delete copy.adminPinHash;
    delete copy.adminPinSalt;
    return copy;
  }

  activeSecretsKey() {
    return this.mode === 'local' ? getLocalSecretsKey() : '';
  }

  async encryptStored(value) {
    if (value == null || value === '') return value;
    const key = this.activeSecretsKey();
    if (!key) return value;
    return encryptSecretValue(String(value), key);
  }

  async decryptStored(value) {
    if (!isEncryptedValue(value)) return value;
    const key = this.activeSecretsKey();
    if (!key) {
      throw new StoreError('This database has encrypted credentials. Enter the secrets key in Admin → Activity & DB Manager.', 'SECRETS_KEY_REQUIRED', 423);
    }
    try {
      return await decryptSecretValue(String(value), key);
    } catch {
      throw new StoreError('The secrets key is incorrect for the encrypted credentials in this database.', 'SECRETS_KEY_INVALID', 423);
    }
  }

  setAdminActor(actor) {
    if (actor && actor.name) {
      this.adminActor = { id: actor.id || null, name: String(actor.name).trim() };
    } else {
      this.adminActor = null;
    }
    return this.adminActor;
  }

  getAdminActor() {
    return this.adminActor ? { ...this.adminActor } : null;
  }

  clearAdminActor() {
    this.adminActor = null;
  }

  async identifyAdminActor(userCode) {
    const clean = String(userCode ?? '').trim();
    if (!clean) throw new StoreError('Authorized user code is required.', 'VALIDATION', 422);
    const user = await this.verifyUserCode(clean);
    if (!user) throw new StoreError('User code is not authorized or is inactive.', 'UNAUTHORIZED', 401);
    const actor = this.setAdminActor({ id: user.id, name: user.name });
    return { ok: true, actor };
  }

  async updateSettings(patch) {
    const allowed = [
      'appName', 'scanTimeoutMs', 'catalogView', 'adminIdleLockMs', 'seededSampleData',
      'defaultSeriesPrefix', 'defaultSeriesDigits', 'defaultSeriesNext',
      'soundFeedback', 'appPublicUrl', 'customLabelSettings'
    ];
    const nextPatch = { ...(patch || {}) };
    if (nextPatch.soundFeedback !== undefined) {
      nextPatch.soundFeedback = Boolean(nextPatch.soundFeedback);
    }
    if (nextPatch.appPublicUrl !== undefined) {
      const urlText = String(nextPatch.appPublicUrl ?? '').trim();
      if (urlText.length > 256) {
        throw new StoreError('Public app URL must be 256 characters or fewer.', 'VALIDATION', 422);
      }
      if (urlText && !/^https?:\/\//i.test(urlText)) {
        throw new StoreError('Public app URL must start with http:// or https://.', 'VALIDATION', 422);
      }
      nextPatch.appPublicUrl = urlText.replace(/\/+$/, '');
    }
    if (nextPatch.customLabelSettings !== undefined) {
      nextPatch.customLabelSettings = normalizeCustomLabelSettings(nextPatch.customLabelSettings);
    }
    if (
      nextPatch.defaultSeriesPrefix !== undefined
      || nextPatch.defaultSeriesDigits !== undefined
      || nextPatch.defaultSeriesNext !== undefined
    ) {
      const normalized = normalizeSeriesSettings({
        defaultSeriesPrefix: nextPatch.defaultSeriesPrefix ?? this.settings.defaultSeriesPrefix,
        defaultSeriesDigits: nextPatch.defaultSeriesDigits ?? this.settings.defaultSeriesDigits,
        defaultSeriesNext: nextPatch.defaultSeriesNext ?? this.settings.defaultSeriesNext
      });
      if (nextPatch.defaultSeriesPrefix !== undefined) nextPatch.defaultSeriesPrefix = normalized.prefix;
      if (nextPatch.defaultSeriesDigits !== undefined) nextPatch.defaultSeriesDigits = normalized.digits;
      if (nextPatch.defaultSeriesNext !== undefined) nextPatch.defaultSeriesNext = normalized.nextNumber;
    }
    this.db.transaction(() => {
      for (const key of allowed) {
        if (nextPatch[key] !== undefined) {
          this.settings[key] = nextPatch[key];
          this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, JSON.stringify(nextPatch[key])]);
        }
      }
    });
    this.schedulePersist();
    return this.getSettings();
  }

  pinGuardKey() {
    return `tagvouch.pinGuard.local.${String(this.settings.adminPinHash || '').slice(0, 16)}`;
  }

  _mergeGuard(a, b) {
    const ga = a && typeof a === 'object' ? a : null;
    const gb = b && typeof b === 'object' ? b : null;
    if (!ga) return gb;
    if (!gb) return ga;
    if ((Number(ga.lockedUntil) || 0) !== (Number(gb.lockedUntil) || 0)) {
      return (Number(ga.lockedUntil) || 0) > (Number(gb.lockedUntil) || 0) ? ga : gb;
    }
    if ((Number(ga.lockouts) || 0) !== (Number(gb.lockouts) || 0)) {
      return (Number(ga.lockouts) || 0) > (Number(gb.lockouts) || 0) ? ga : gb;
    }
    return (Number(ga.failed) || 0) >= (Number(gb.failed) || 0) ? ga : gb;
  }

  _readPersistedGuard(dbKey, lsKey, fallback = null) {
    let fromDb = null;
    try { fromDb = this.db ? this.readSettingRaw(dbKey) : null; } catch { fromDb = null; }
    let fromLs = null;
    try {
      const raw = localStorage.getItem(lsKey);
      fromLs = raw ? JSON.parse(raw) : null;
    } catch {
      fromLs = fallback;
    }
    return this._mergeGuard(fromDb, fromLs);
  }

  _writePersistedGuard(dbKey, lsKey, guard) {
    const clean = guard || null;
    try {
      if (this.db) {
        if (clean) this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [dbKey, JSON.stringify(clean)]);
        else this.db.run('DELETE FROM settings WHERE key = ?', [dbKey]);
        this.schedulePersist();
      }
    } catch { /* ignore */ }
    try {
      if (clean) localStorage.setItem(lsKey, JSON.stringify(clean));
      else localStorage.removeItem(lsKey);
    } catch { /* localStorage may be unavailable; SQLite guard remains active */ }
  }

  readPinGuard() {
    return this._readPersistedGuard('_localPinGuard', this.pinGuardKey(), this._pinGuard);
  }

  writePinGuard(guard) {
    this._pinGuard = guard || null;
    this._writePersistedGuard('_localPinGuard', this.pinGuardKey(), guard);
  }

  verifyGuardKey() {
    return `tagvouch.verifyGuard.${this.idbName || 'local'}`;
  }

  readVerifyGuard() {
    return this._readPersistedGuard('_localVerifyGuard', this.verifyGuardKey(), this._verifyGuard);
  }

  writeVerifyGuard(guard) {
    this._verifyGuard = guard || null;
    this._writePersistedGuard('_localVerifyGuard', this.verifyGuardKey(), guard);
  }

  async setAdminPin(pin) {
    if (pin == null || pin === '') {
      this.settings.adminPinHash = null;
      this.settings.adminPinSalt = null;
      this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['adminPinHash', 'null']);
      this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['adminPinSalt', 'null']);
    } else {
      if (!isValidPin(pin)) throw new StoreError('Admin PIN must be 4 to 8 digits.', 'VALIDATION', 422);
      const record = await makePinRecord(pin);
      const storedHash = await this.encryptStored(record.hash);
      const storedSalt = await this.encryptStored(record.salt);
      this.settings.adminPinHash = storedHash;
      this.settings.adminPinSalt = storedSalt;
      this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['adminPinHash', JSON.stringify(storedHash)]);
      this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['adminPinSalt', JSON.stringify(storedSalt)]);
    }
    this.writePinGuard(null);
    this.schedulePersist();
    return this.getSettings();
  }

  async verifyAdminPin(pin, { userCode = '' } = {}) {
    const hasPin = Boolean(this.settings.adminPinHash && this.settings.adminPinSalt);
    if (hasPin) {
      const guard = this.readPinGuard();
      const status = pinGuardCheck(guard);
      if (status.locked) return pinLockedResult(status.retryAfter);
      let storedHash;
      let storedSalt;
      try {
        storedHash = await this.decryptStored(this.settings.adminPinHash);
        storedSalt = await this.decryptStored(this.settings.adminPinSalt);
      } catch (error) {
        return { ok: false, locked: false, message: error.message || 'Could not decrypt the stored Admin PIN.' };
      }
      const valid = await verifyPin(String(pin ?? ''), storedHash, storedSalt);
      if (!valid) {
        const result = pinGuardRecordFailure(guard);
        this.writePinGuard(result.guard);
        if (result.locked) return pinLockedResult(result.retryAfter);
        const remaining = result.attemptsRemaining;
        return {
          ok: false,
          locked: false,
          attemptsRemaining: remaining,
          message: `Incorrect Admin PIN. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
        };
      }
      this.writePinGuard(null);
    }
    const cleanCode = String(userCode ?? '').trim();
    if (cleanCode) {
      try {
        const user = await this.verifyUserCode(cleanCode);
        if (!user) {
          return { ok: false, locked: false, actorError: true, message: 'Authorized user code is invalid or inactive.' };
        }
        this.setAdminActor({ id: user.id, name: user.name });
      } catch (error) {
        return {
          ok: false,
          locked: error.code === 'VERIFY_LOCKED' || error.status === 429,
          retryAfter: error.retryAfter,
          actorError: true,
          message: error.message || 'Authorized user code is invalid or inactive.'
        };
      }
    }
    return { ok: true, actor: this.getAdminActor() };
  }

  schedulePersist() {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.emitSync('saving');
    this.persistTimer = setTimeout(() => { this.persistTimer = null; this.persistNow().catch(() => this.emitSync('error')); }, 220);
  }

  persistNow() {
    this.persistChain = this.persistChain.then(async () => {
      if (!this.db) return;
      const bytes = this.db.exportBytes();
      try {
        await idbSet(this.idbName, 'db', bytes);
        if (this.mode === 'local' && this.fileHandle && !this.needsFilePermission) {
          const permission = await this.fileHandle.queryPermission({ mode: 'readwrite' });
          if (permission === 'granted') await this.writeHandle(bytes);
        }
        this.emitSync('saved');
      } catch (error) {
        this.emitSync('error');
        throw error;
      }
    });
    return this.persistChain;
  }

  async writeHandle(bytes) {
    const writable = await this.fileHandle.createWritable();
    await writable.write(bytes);
    await writable.close();
    this.lastFileWriteAt = Date.now();
    try { await idbSet(this.idbName, 'lastFileWriteAt', this.lastFileWriteAt); } catch { /* best-effort */ }
  }

  supportsFileLink() {
    return typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function' && typeof window.showOpenFilePicker === 'function';
  }

  async requestFilePermission() {
    if (!this.fileHandle) return { granted: false, action: 'unlinked' };
    const permission = await this.fileHandle.requestPermission({ mode: 'readwrite' });
    if (permission !== 'granted') {
      this.needsFilePermission = true;
      return { granted: false, action: 'denied' };
    }
    this.needsFilePermission = false;
    let externalNewer = false;
    let fileBytes = null;
    try {
      const file = await this.fileHandle.getFile();
      fileBytes = new Uint8Array(await file.arrayBuffer());
      const valid = validateSqliteBytes(fileBytes).valid;
      const localBytes = this.db.exportBytes();
      const same = valid && bytesEqual(fileBytes, localBytes);
      externalNewer = Boolean(!same && valid && fileBytes.length > 100 && file.lastModified > (this.lastFileWriteAt || 0) + 1500);
    } catch {
      externalNewer = false;
    }
    if (externalNewer) {
      try {
        // A synced copy of the .sqlite file changed outside the browser while permission was lapsed.
        await this.restoreDatabase(fileBytes);
        this.emitSync('saved');
        return { granted: true, action: 'loaded-file' };
      } catch (error) {
        this.needsFilePermission = true;
        return { granted: true, action: 'invalid-file', message: error.message };
      }
    }
    await this.persistNow();
    this.emitSync('saved');
    return { granted: true, action: 'synced-local' };
  }

  async linkNewFile(suggestedName = 'inventory.sqlite') {
    if (typeof window.showSaveFilePicker !== 'function') throw new StoreError('File System Access API is not supported in this browser. Use Backup instead.', 'UNSUPPORTED', 400);
    const handle = await window.showSaveFilePicker({
      suggestedName,
      types: [{ description: 'SQLite database', accept: { 'application/vnd.sqlite3': ['.sqlite', '.db'] } }]
    });
    this.fileHandle = handle;
    this.needsFilePermission = false;
    try { await idbSet(this.idbName, 'fileHandle', handle); } catch { /* handle persistence is best-effort */ }
    await this.persistNow();
    return handle.name;
  }

  async openLinkedFile() {
    if (typeof window.showOpenFilePicker !== 'function') throw new StoreError('File System Access API is not supported in this browser.', 'UNSUPPORTED', 400);
    const [handle] = await window.showOpenFilePicker({
      multiple: false,
      types: [{ description: 'SQLite database', accept: { 'application/vnd.sqlite3': ['.sqlite', '.db'] } }]
    });
    const file = await handle.getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    await this.restoreDatabase(bytes);
    this.fileHandle = handle;
    this.needsFilePermission = false;
    try { await idbSet(this.idbName, 'fileHandle', handle); } catch { /* ignore */ }
    await this.persistNow();
    return handle.name;
  }

  async unlinkFile() {
    this.fileHandle = null;
    this.needsFilePermission = false;
    try { await idbDelete(this.idbName, 'fileHandle'); } catch { /* ignore */ }
  }

  async testConnection() {
    return { ok: true, message: 'Local SQLite is ready.' };
  }

  async listUsers() {
    const rows = this.db.all('SELECT * FROM authorized_users ORDER BY name COLLATE NOCASE');
    const users = [];
    for (const row of rows) {
      users.push(hydrateUser({ ...row, user_code: await this.decryptStored(row.user_code) }));
    }
    return users;
  }

  async assertUniqueUserCode(code, excludeId = null) {
    const rows = this.db.all('SELECT id, user_code FROM authorized_users');
    for (const row of rows) {
      if (excludeId && row.id === excludeId) continue;
      const existing = await this.decryptStored(row.user_code);
      if (await userCodeMatches(existing, code)) {
        throw new StoreError('That user code already exists.', 'CONFLICT', 409);
      }
    }
  }

  async loadActiveUsers() {
    const rows = this.db.all('SELECT * FROM authorized_users WHERE active = 1');
    const users = [];
    for (const row of rows) {
      const stored = await this.decryptStored(row.user_code);
      users.push(hydrateUser({ ...row, user_code: stored }));
    }
    return users;
  }

  async createUser(input) {
    const code = String(input.user_code ?? '').trim();
    const name = String(input.name ?? '').trim();
    if (!code) throw new StoreError('User code is required.', 'VALIDATION', 422);
    if (!name) throw new StoreError('User name is required.', 'VALIDATION', 422);
    await this.assertUniqueUserCode(code);
    const id = newId('user');
    const now = nowIso();
    const storedCode = await this.encryptStored(code);
    try {
      this.db.run('INSERT INTO authorized_users (id, user_code, name, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [
        id, storedCode, name, input.active === false ? 0 : 1, now, now
      ]);
    } catch (error) {
      if (String(error.message).includes('UNIQUE')) throw new StoreError('That user code already exists.', 'CONFLICT', 409);
      throw error;
    }
    this.schedulePersist();
    return hydrateUser({ id, user_code: code, name, active: input.active === false ? false : true, created_at: now, updated_at: now });
  }

  async updateUser(id, patch) {
    const existing = this.db.get('SELECT * FROM authorized_users WHERE id = ?', [id]);
    if (!existing) throw new StoreError('Authorized user not found.', 'NOT_FOUND', 404);
    const existingCode = await this.decryptStored(existing.user_code);
    const code = patch.user_code !== undefined ? String(patch.user_code).trim() : existingCode;
    const name = patch.name !== undefined ? String(patch.name).trim() : existing.name;
    const active = patch.active !== undefined ? (patch.active ? 1 : 0) : existing.active;
    if (!code || !name) throw new StoreError('User code and name are required.', 'VALIDATION', 422);
    await this.assertUniqueUserCode(code, id);
    const storedCode = await this.encryptStored(code);
    try {
      this.db.run('UPDATE authorized_users SET user_code = ?, name = ?, active = ?, updated_at = ? WHERE id = ?', [storedCode, name, active, nowIso(), id]);
    } catch (error) {
      if (String(error.message).includes('UNIQUE')) throw new StoreError('That user code already exists.', 'CONFLICT', 409);
      throw error;
    }
    this.schedulePersist();
    const updated = this.db.get('SELECT * FROM authorized_users WHERE id = ?', [id]);
    return hydrateUser({ ...updated, user_code: code });
  }

  async deleteUser(id) {
    this.db.run('DELETE FROM authorized_users WHERE id = ?', [id]);
    this.schedulePersist();
    return true;
  }

  async verifyUserCode(code) {
    const guard = this.readVerifyGuard();
    const status = pinGuardCheck(guard);
    if (status.locked) {
      const err = new StoreError(
        `Too many failed user code attempts. Try again in ${status.retryAfter} second${status.retryAfter === 1 ? '' : 's'}.`,
        'VERIFY_LOCKED',
        429
      );
      err.retryAfter = status.retryAfter;
      throw err;
    }
    const value = String(code ?? '').trim();
    if (!value) return null;
    const rows = this.db.all('SELECT * FROM authorized_users WHERE active = 1');
    for (const row of rows) {
      const stored = await this.decryptStored(row.user_code);
      if (await userCodeMatches(stored, value)) {
        this.writeVerifyGuard(null);
        return hydrateUser({ ...row, user_code: value });
      }
    }
    const failure = pinGuardRecordFailure(guard);
    this.writeVerifyGuard(failure.guard);
    if (failure.locked) {
      const err = new StoreError(
        `Too many failed user code attempts. Try again in ${failure.retryAfter} second${failure.retryAfter === 1 ? '' : 's'}.`,
        'VERIFY_LOCKED',
        429
      );
      err.retryAfter = failure.retryAfter;
      throw err;
    }
    return null;
  }

  readSettingRaw(key) {
    const row = this.db.get('SELECT value FROM settings WHERE key = ?', [key]);
    return row ? parseJson(row.value, null) : null;
  }

  async applySecretsKey(newKey, { sessionOnly = undefined } = {}) {
    const nextKey = String(newKey ?? '').trim();
    const oldKey = getLocalSecretsKey();
    const rawPinHash = this.readSettingRaw('adminPinHash');
    const rawPinSalt = this.readSettingRaw('adminPinSalt');
    const users = this.db.all('SELECT id, user_code FROM authorized_users');
    const hasEncrypted = isEncryptedValue(rawPinHash) || isEncryptedValue(rawPinSalt)
      || users.some((row) => isEncryptedValue(row.user_code));
    if (hasEncrypted && !oldKey && !nextKey) {
      throw new StoreError('Enter the secrets key to decrypt this database.', 'SECRETS_KEY_REQUIRED', 423);
    }
    const candidateKeys = Array.from(new Set([oldKey, nextKey].filter(Boolean)));
    const decryptExisting = async (value) => {
      if (!isEncryptedValue(value)) return value;
      for (const candidate of candidateKeys) {
        try {
          return await decryptSecretValue(String(value), candidate);
        } catch { /* try the next supplied key */ }
      }
      throw new StoreError('The secrets key is incorrect for the encrypted credentials in this database.', 'SECRETS_KEY_INVALID', 423);
    };
    const applyTarget = async (value) => {
      if (value == null || value === '' || !nextKey) return value;
      return encryptSecretValue(String(value), nextKey);
    };
    const pinHashPlain = await decryptExisting(rawPinHash);
    const pinSaltPlain = await decryptExisting(rawPinSalt);
    const nextPinHash = await applyTarget(pinHashPlain);
    const nextPinSalt = await applyTarget(pinSaltPlain);
    const userUpdates = [];
    for (const row of users) {
      const plain = await decryptExisting(row.user_code);
      userUpdates.push({ id: row.id, code: await applyTarget(plain) });
    }
    this.db.transaction(() => {
      if (nextPinHash !== rawPinHash) {
        this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['adminPinHash', JSON.stringify(nextPinHash)]);
      }
      if (nextPinSalt !== rawPinSalt) {
        this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['adminPinSalt', JSON.stringify(nextPinSalt)]);
      }
      for (const item of userUpdates) {
        this.db.run('UPDATE authorized_users SET user_code = ? WHERE id = ?', [item.code, item.id]);
      }
    });
    if (sessionOnly !== undefined) setLocalSecretsKey(nextKey, { sessionOnly: Boolean(sessionOnly) });
    else setLocalSecretsKey(nextKey);
    this.reloadSettings();
    this.schedulePersist();
    return { ok: true, secretsEnabled: Boolean(nextKey) };
  }

  listTemplates() {
    return this.db.all('SELECT * FROM templates ORDER BY name COLLATE NOCASE').map((row) => ({
      ...row,
      fields: parseJson(row.fields_json, [])
    }));
  }

  async createTemplate(input) {
    const name = String(input.name ?? '').trim();
    if (!name) throw new StoreError('Template name is required.', 'VALIDATION', 422);
    const fields = Array.isArray(input.fields) ? input.fields : [];
    const id = newId('tpl');
    const now = nowIso();
    this.db.run('INSERT INTO templates (id, name, category, fields_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [
      id, name, String(input.category ?? '').trim(), JSON.stringify(fields), now, now
    ]);
    this.schedulePersist();
    return this.listTemplates().find((tpl) => tpl.id === id);
  }

  async deleteTemplate(id) {
    this.db.run('DELETE FROM templates WHERE id = ?', [id]);
    this.schedulePersist();
    return true;
  }

  listAssets() {
    return this.db.all(`SELECT ${ASSET_META_COLUMNS} FROM assets ORDER BY updated_at DESC`).map(mapAssetRow);
  }

  getAsset(id) {
    return mapAssetRow(this.db.get(`SELECT ${ASSET_META_COLUMNS} FROM assets WHERE id = ?`, [id]));
  }

  getAssetInternal(id) {
    return mapAssetRow(this.db.get(`SELECT ${ASSET_META_COLUMNS}, photo_blob FROM assets WHERE id = ?`, [id]));
  }

  findAssetByIdentifier(identifier) {
    const raw = String(identifier ?? '').trim();
    if (!raw) return null;
    const uid = normalizeNfcUid(raw);
    const row = this.db.get(
      `SELECT ${ASSET_META_COLUMNS} FROM assets WHERE serial_number = ? COLLATE NOCASE OR nfc_uid = ? LIMIT 1`,
      [raw, uid]
    );
    if (row) return mapAssetRow(row);
    const assets = this.listAssets();
    return assets.find((asset) => matchesIdentifier(asset, raw)) || null;
  }

  _persistSeriesCursor(nextNumber) {
    const clean = Math.max(1, Math.min(9999999999, Number(nextNumber) || 1));
    this.settings.defaultSeriesNext = clean;
    this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['defaultSeriesNext', JSON.stringify(clean)]);
  }

  _usedSerialsSet() {
    return new Set(this.db.all('SELECT serial_number FROM assets').map((row) => String(row.serial_number || '').trim().toLowerCase()));
  }

  async createAsset(input, { audit = true } = {}) {
    const now = nowIso();
    let createdId = null;
    this.db.transaction(() => {
      const draft = { ...(input || {}) };
      const rawSerial = String(draft.serial_number ?? '').trim();
      if (!rawSerial) {
        const allocated = allocateSeriesSerials(this.settings, 1, this._usedSerialsSet());
        draft.serial_number = allocated.serials[0];
        this._persistSeriesCursor(allocated.nextNumber);
      } else {
        const bumped = nextCursorAfterManualSerial(rawSerial, this.settings);
        if (bumped !== null) this._persistSeriesCursor(bumped);
      }
      const asset = normalizeAssetInput(draft);
      if (asset.parent_asset_id) {
        assertNoKitCycle(asset.id, asset.parent_asset_id, (lookupId) => this.db.get('SELECT id, parent_asset_id FROM assets WHERE id = ?', [lookupId]));
      }
      createdId = asset.id;
      this.db.run(`
        INSERT INTO assets (
          id, serial_number, nfc_uid, brand, model, category, location, status,
          checked_out_by, checked_out_at, due_date, parent_asset_id,
          purchase_date, description, custom_fields, photo_blob, photo_mime,
          last_verified_at, last_verified_by, last_verified_method, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        asset.id, asset.serial_number, asset.nfc_uid, asset.brand, asset.model, asset.category,
        asset.location, asset.status, asset.checked_out_by, asset.checked_out_at, asset.due_date, asset.parent_asset_id,
        asset.purchase_date, asset.description, JSON.stringify(asset.custom_fields),
        asset.photo_blob || null, asset.photo_mime || null, asset.last_verified_at, asset.last_verified_by,
        asset.last_verified_method, asset.created_at || now, asset.updated_at || now
      ]);
      if (audit) this.insertAudit({ action: 'ASSET_CREATED', asset, user: this.adminActor || null, method: 'MANUAL', details: { serial: asset.serial_number } });
    });
    this.schedulePersist();
    return this.getAsset(createdId);
  }

  async updateAsset(id, patch) {
    const existing = this.getAssetInternal(id);
    if (!existing) throw new StoreError('Asset not found.', 'NOT_FOUND', 404);
    const merged = normalizeAssetInput(patch, existing);
    this.db.transaction(() => {
      if (merged.parent_asset_id) {
        assertNoKitCycle(id, merged.parent_asset_id, (lookupId) => this.db.get('SELECT id, parent_asset_id FROM assets WHERE id = ?', [lookupId]));
      }
      this.db.run(`
        UPDATE assets SET
          serial_number = ?, nfc_uid = ?, brand = ?, model = ?, category = ?, location = ?,
          status = ?, checked_out_by = ?, checked_out_at = ?, due_date = ?, parent_asset_id = ?, purchase_date = ?, description = ?,
          custom_fields = ?, photo_blob = ?,
          photo_mime = ?, last_verified_at = ?, last_verified_by = ?, last_verified_method = ?, updated_at = ?
        WHERE id = ?
      `, [
        merged.serial_number, merged.nfc_uid, merged.brand, merged.model, merged.category, merged.location,
        merged.status, merged.checked_out_by, merged.checked_out_at, merged.due_date, merged.parent_asset_id, merged.purchase_date, merged.description,
        JSON.stringify(merged.custom_fields),
        merged.photo_blob || null, merged.photo_mime || null, merged.last_verified_at, merged.last_verified_by,
        merged.last_verified_method, merged.updated_at, id
      ]);
      this.insertAudit({ action: 'ASSET_UPDATED', asset: merged, user: this.adminActor || null, method: 'MANUAL', details: { serial: merged.serial_number } });
    });
    this.schedulePersist();
    return this.getAsset(id);
  }

  async deleteAsset(id) {
    const asset = this.getAsset(id);
    if (!asset) return false;
    const now = nowIso();
    this.db.transaction(() => {
      this.db.run('UPDATE assets SET parent_asset_id = NULL, updated_at = ? WHERE parent_asset_id = ?', [now, id]);
      this.db.run('DELETE FROM assets WHERE id = ?', [id]);
      this.insertAudit({ action: 'ASSET_DELETED', asset, user: this.adminActor || null, method: 'MANUAL', details: { serial: asset.serial_number } });
    });
    this.schedulePersist();
    return true;
  }

  async bulkUpdateAssets(ids, patch = {}) {
    const uniqueIds = Array.from(new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean)));
    if (!uniqueIds.length) throw new StoreError('Select at least one asset to update.', 'VALIDATION', 422);
    if (uniqueIds.length > 500) throw new StoreError('Bulk update is limited to 500 assets at a time.', 'VALIDATION', 422);
    const allowedFields = ['location', 'category', 'status', 'parent_asset_id'];
    const cleanPatch = {};
    for (const key of allowedFields) {
      if (patch && patch[key] !== undefined) cleanPatch[key] = patch[key];
    }
    const fields = Object.keys(cleanPatch);
    if (!fields.length) throw new StoreError('Provide at least one field to update.', 'VALIDATION', 422);
    if (cleanPatch.status !== undefined) {
      const normalizedStatus = String(cleanPatch.status || '').trim().toUpperCase();
      if (!ASSET_STATUSES.includes(normalizedStatus)) {
        throw new StoreError(`Invalid status "${cleanPatch.status}".`, 'VALIDATION', 422);
      }
      cleanPatch.status = normalizedStatus;
    }
    if (cleanPatch.parent_asset_id !== undefined) {
      cleanPatch.parent_asset_id = cleanPatch.parent_asset_id == null ? null : (String(cleanPatch.parent_asset_id).trim() || null);
    }
    if (cleanPatch.location !== undefined) cleanPatch.location = String(cleanPatch.location ?? '').trim();
    if (cleanPatch.category !== undefined) cleanPatch.category = String(cleanPatch.category ?? '').trim();

    const updatedIds = [];
    this.db.transaction(() => {
      for (const id of uniqueIds) {
        const existing = this.getAssetInternal(id);
        if (!existing) continue;
        const merged = normalizeAssetInput(cleanPatch, existing);
        if (merged.parent_asset_id) {
          assertNoKitCycle(id, merged.parent_asset_id, (lookupId) => this.db.get('SELECT id, parent_asset_id FROM assets WHERE id = ?', [lookupId]));
        }
        this.db.run(`
          UPDATE assets SET
            location = ?, category = ?, status = ?, checked_out_by = ?, checked_out_at = ?,
            due_date = ?, parent_asset_id = ?, updated_at = ?
          WHERE id = ?
        `, [
          merged.location, merged.category, merged.status, merged.checked_out_by, merged.checked_out_at,
          merged.due_date, merged.parent_asset_id, merged.updated_at, id
        ]);
        this.insertAudit({
          action: 'ASSET_UPDATED',
          asset: merged,
          user: this.adminActor || null,
          method: 'MANUAL',
          details: { serial: merged.serial_number, bulk: true, fields }
        });
        updatedIds.push(id);
      }
    });
    this.schedulePersist();
    return { assets: updatedIds.map((id) => this.getAsset(id)).filter(Boolean), count: updatedIds.length };
  }

  async bulkDeleteAssets(ids) {
    const uniqueIds = Array.from(new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean)));
    if (!uniqueIds.length) throw new StoreError('Select at least one asset to delete.', 'VALIDATION', 422);
    if (uniqueIds.length > 500) throw new StoreError('Bulk delete is limited to 500 assets at a time.', 'VALIDATION', 422);
    const deleted = [];
    const now = nowIso();
    this.db.transaction(() => {
      for (const id of uniqueIds) {
        const asset = this.getAsset(id);
        if (!asset) continue;
        this.db.run('UPDATE assets SET parent_asset_id = NULL, updated_at = ? WHERE parent_asset_id = ?', [now, id]);
        this.db.run('DELETE FROM assets WHERE id = ?', [id]);
        this.insertAudit({
          action: 'ASSET_DELETED',
          asset,
          user: this.adminActor || null,
          method: 'MANUAL',
          details: { serial: asset.serial_number, bulk: true }
        });
        deleted.push(id);
      }
    });
    this.schedulePersist();
    return { deleted, count: deleted.length };
  }

  async duplicateAsset(id, opts = {}) {
    const asset = this.getAssetInternal(id);
    if (!asset) throw new StoreError('Asset not found.', 'NOT_FOUND', 404);
    const used = new Set(this.db.all('SELECT serial_number FROM assets').map((row) => row.serial_number));
    const draft = duplicateAssetDraft(asset, used, opts);
    return this.createAsset(draft);
  }

  async batchCreateAssets(inputs) {
    const created = [];
    this.db.transaction(() => {
      const used = this._usedSerialsSet();
      for (const rawInput of inputs) {
        const draft = { ...(rawInput || {}) };
        const rawSerial = String(draft.serial_number ?? '').trim();
        if (!rawSerial) {
          const allocated = allocateSeriesSerials(this.settings, 1, used);
          draft.serial_number = allocated.serials[0];
          this._persistSeriesCursor(allocated.nextNumber);
        } else {
          used.add(rawSerial.toLowerCase());
          const bumped = nextCursorAfterManualSerial(rawSerial, this.settings);
          if (bumped !== null) this._persistSeriesCursor(bumped);
        }
        const asset = normalizeAssetInput(draft);
        if (asset.parent_asset_id) {
          assertNoKitCycle(asset.id, asset.parent_asset_id, (lookupId) => this.db.get('SELECT id, parent_asset_id FROM assets WHERE id = ?', [lookupId]));
        }
        const now = nowIso();
        this.db.run(`
          INSERT INTO assets (
            id, serial_number, nfc_uid, brand, model, category, location, status,
            checked_out_by, checked_out_at, due_date, parent_asset_id,
            purchase_date, description, custom_fields, photo_blob, photo_mime,
            last_verified_at, last_verified_by, last_verified_method, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          asset.id, asset.serial_number, asset.nfc_uid, asset.brand, asset.model, asset.category,
          asset.location, asset.status, asset.checked_out_by, asset.checked_out_at, asset.due_date, asset.parent_asset_id,
          asset.purchase_date, asset.description, JSON.stringify(asset.custom_fields),
          null, null, null, null, null, asset.created_at || now, asset.updated_at || now
        ]);
        created.push({ id: asset.id, serial_number: asset.serial_number });
      }
      this.insertAudit({
        action: 'PROVISIONED', asset: null, user: this.adminActor || null, method: 'MANUAL',
        details: { count: created.length, serials: created.map((a) => a.serial_number) }
      });
    });
    this.schedulePersist();
    return created.map((item) => this.getAsset(item.id));
  }

  async setAssetPhoto(id, blobOrBytes, mime = 'image/jpeg') {
    const bytes = blobOrBytes instanceof Uint8Array
      ? blobOrBytes
      : new Uint8Array(await blobOrBytes.arrayBuffer());
    this.db.run('UPDATE assets SET photo_blob = ?, photo_mime = ?, updated_at = ? WHERE id = ?', [bytes, mime, nowIso(), id]);
    this.schedulePersist();
    return this.getAsset(id);
  }

  getAssetPhoto(id) {
    const row = this.db.get('SELECT photo_blob, photo_mime FROM assets WHERE id = ?', [id]);
    if (!row || !row.photo_blob) return null;
    const bytes = row.photo_blob instanceof Uint8Array ? row.photo_blob : new Uint8Array(row.photo_blob);
    return { blob: new Blob([bytes], { type: row.photo_mime || 'image/jpeg' }), mime: row.photo_mime || 'image/jpeg' };
  }

  async removeAssetPhoto(id) {
    this.db.run('UPDATE assets SET photo_blob = NULL, photo_mime = NULL, updated_at = ? WHERE id = ?', [nowIso(), id]);
    this.schedulePersist();
    return this.getAsset(id);
  }

  createScan({ identifier, expected_identifier = null, method = 'MANUAL', action = 'LOOKUP', asset_id = null, details = {}, user_code = null } = {}) {
    const now = nowIso();
    const timeout = Number(this.settings.scanTimeoutMs) || 120000;
    const scan = {
      id: newId('scan'),
      asset_id,
      identifier: String(identifier ?? '').trim(),
      expected_identifier: expected_identifier ? String(expected_identifier).trim() : null,
      method,
      action,
      status: 'PENDING',
      user_code: null,
      user_name: null,
      failure_reason: null,
      details: redactLogDetails(details || {}),
      created_at: now,
      updated_at: now,
      expires_at: new Date(Date.now() + timeout).toISOString(),
      completed_at: null
    };
    this.db.run(`
      INSERT INTO scan_events (
        id, asset_id, identifier, expected_identifier, method, action, status,
        user_code, user_name, failure_reason, details, created_at, updated_at, expires_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      scan.id, scan.asset_id, scan.identifier, scan.expected_identifier, scan.method, scan.action,
      scan.status, scan.user_code, scan.user_name, scan.failure_reason, JSON.stringify(scan.details),
      scan.created_at, scan.updated_at, scan.expires_at, scan.completed_at
    ]);
    this.schedulePersist();
    return { ...scan };
  }

  getScan(id) {
    return mapScanRow(this.db.get('SELECT * FROM scan_events WHERE id = ?', [id]));
  }

  async updateScan(id, patch) {
    const existing = this.getScan(id);
    if (!existing) throw new StoreError('Scan event not found.', 'NOT_FOUND', 404);
    let status = patch.status !== undefined ? patch.status : existing.status;
    if (status !== existing.status) status = transitionScanStatus(existing.status, status);
    const now = nowIso();
    const terminal = ['COMPLETED', 'UNFINISHED', 'UNAUTHORIZED_ATTEMPT', 'MISMATCH'].includes(status);
    const results = {
      status,
      asset_id: patch.asset_id !== undefined ? patch.asset_id : existing.asset_id,
      user_code: null,
      user_name: patch.user_name !== undefined ? patch.user_name : existing.user_name,
      failure_reason: patch.failure_reason !== undefined ? patch.failure_reason : existing.failure_reason,
      details: redactLogDetails(patch.details !== undefined ? patch.details : existing.details),
      completed_at: patch.completed_at !== undefined ? patch.completed_at : (terminal ? (existing.completed_at || now) : null)
    };
    this.db.run(`
      UPDATE scan_events SET status = ?, asset_id = ?, user_code = ?, user_name = ?, failure_reason = ?,
        details = ?, updated_at = ?, completed_at = ? WHERE id = ?
    `, [results.status, results.asset_id, results.user_code, results.user_name, results.failure_reason,
      JSON.stringify(results.details || {}), now, results.completed_at, id]);
    this.schedulePersist();
    return this.getScan(id);
  }

  listScans({ limit = 300, status = '', search = '', action = '' } = {}) {
    const rows = this.db.all('SELECT * FROM scan_events ORDER BY created_at DESC LIMIT ?', [Math.max(1, Math.min(2000, Number(limit) || 300))]);
    const q = String(search || '').trim().toLowerCase();
    return rows.map(mapScanRow).filter((scan) => {
      if (status && scan.status !== status) return false;
      if (action && scan.action !== action) return false;
      if (q) {
        const hay = [scan.identifier, scan.expected_identifier, scan.user_name, scan.status, scan.method, scan.action].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  async expireStaleScans(now = nowIso()) {
    const result = this.db.run(
      "UPDATE scan_events SET status = 'UNFINISHED', failure_reason = COALESCE(failure_reason, 'Auto-timeout'), completed_at = ?, updated_at = ? WHERE status = 'PENDING' AND expires_at <= ?",
      [now, now, now]
    );
    if (result.changes > 0) this.schedulePersist();
    return result.changes || 0;
  }

  insertAudit({ action, asset = null, user = null, method = 'MANUAL', details = {}, scanId = null }) {
    const now = nowIso();
    const snapshot = asset ? {
      id: asset.id,
      serial_number: asset.serial_number,
      brand: asset.brand,
      model: asset.model,
      category: asset.category,
      location: asset.location,
      status: asset.status,
      checked_out_by: asset.checked_out_by
    } : null;
    const row = {
      id: newId('audit'),
      created_at: now,
      action,
      asset_id: asset?.id || null,
      asset_snapshot: snapshot ? JSON.stringify(snapshot) : null,
      user_id: user?.id || null,
      user_code: null,
      user_name: user?.name || (action === 'VERIFIED_PRESENT' ? 'Direct scan' : null),
      method: method || null,
      details: JSON.stringify(redactLogDetails(details || {})),
      scan_id: scanId || null
    };
    this.db.run(`
      INSERT INTO audit_logs (id, created_at, action, asset_id, asset_snapshot, user_id, user_code, user_name, method, details, scan_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [row.id, row.created_at, row.action, row.asset_id, row.asset_snapshot, row.user_id, row.user_code, row.user_name, row.method, row.details, row.scan_id]);
    return mapAuditRow(row);
  }

  async addAudit(entry) {
    const audit = this.insertAudit(entry);
    this.schedulePersist();
    return audit;
  }

  listAudit({ limit = 300, action = '', search = '', from = '', to = '' } = {}) {
    const clauses = [];
    const params = [];
    if (action) { clauses.push('action = ?'); params.push(action); }
    if (from) { clauses.push('created_at >= ?'); params.push(from); }
    if (to) { clauses.push('created_at <= ?'); params.push(to); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.max(1, Math.min(3000, Number(limit) || 300)));
    const rows = this.db.all(`SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT ?`, params).map(mapAuditRow);
    const q = String(search || '').trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) => {
      const hay = [
        row.action, row.user_name, row.method,
        row.asset_snapshot?.serial_number, row.asset_snapshot?.brand,
        row.asset_snapshot?.model, JSON.stringify(row.details)
      ].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  listAssetHistory(assetId, { limit = 30 } = {}) {
    if (!assetId) return [];
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    return this.db.all('SELECT * FROM audit_logs WHERE asset_id = ? ORDER BY created_at DESC LIMIT ?', [assetId, safeLimit]).map(mapAuditRow);
  }

  async batchCompleteActions({ action, userCode = '', dueDate = null, due_date = null, items = [] } = {}) {
    const cleanAction = String(action || '').trim().toUpperCase();
    if (cleanAction !== 'CHECK_OUT' && cleanAction !== 'CHECK_IN') {
      throw new StoreError('Batch cart action must be CHECK_OUT or CHECK_IN.', 'VALIDATION', 422);
    }
    const list = Array.isArray(items) ? items : [];
    if (!list.length) throw new StoreError('Add at least one asset to the batch cart.', 'VALIDATION', 422);
    if (list.length > 200) throw new StoreError('Batch cart is limited to 200 items per submission.', 'VALIDATION', 422);
    const verifyGuard = this.readVerifyGuard();
    const guardStatus = pinGuardCheck(verifyGuard);
    if (guardStatus.locked) {
      const err = new StoreError(
        `Too many failed user code attempts. Try again in ${guardStatus.retryAfter} second${guardStatus.retryAfter === 1 ? '' : 's'}.`,
        'VERIFY_LOCKED',
        429
      );
      err.retryAfter = guardStatus.retryAfter;
      throw err;
    }
    const candidateCode = String(userCode ?? '').trim();
    let resolvedUser = null;
    if (candidateCode) {
      const activeUsers = await this.loadActiveUsers();
      for (const user of activeUsers) {
        if (await userCodeMatches(user.user_code, candidateCode)) {
          resolvedUser = { ...user, user_code: candidateCode };
          break;
        }
      }
    }
    if (!resolvedUser) {
      const failure = pinGuardRecordFailure(verifyGuard);
      this.writeVerifyGuard(failure.guard);
      this.insertAudit({
        action: 'UNAUTHORIZED_ATTEMPT', asset: null, user: null, method: 'MANUAL',
        details: { attempted_user_code: candidateCode ? '[redacted]' : '', requested_action: cleanAction, batch_cart: true, batch_size: list.length }
      });
      this.schedulePersist();
      if (failure.locked) {
        const err = new StoreError(
          `Too many failed user code attempts. Try again in ${failure.retryAfter} second${failure.retryAfter === 1 ? '' : 's'}.`,
          'VERIFY_LOCKED',
          429
        );
        err.retryAfter = failure.retryAfter;
        throw err;
      }
      const err = new StoreError('User code is not authorized or is inactive.', 'UNAUTHORIZED', 401);
      err.attemptsRemaining = failure.attemptsRemaining;
      throw err;
    }
    this.writeVerifyGuard(null);
    const requestedDueDate = dueDate !== null && dueDate !== undefined ? dueDate : due_date;
    const succeeded = [];
    const failed = [];
    const now = nowIso();
    this.db.transaction(() => {
      for (const item of list) {
        const assetId = item?.assetId || item?.asset_id || '';
        const method = item?.method || 'MANUAL';
        const identifier = String(item?.identifier ?? '').trim();
        const asset = assetId ? this.getAsset(assetId) : null;
        if (!asset) {
          failed.push({ assetId, serial_number: '', error: 'Asset not found.', code: 'NOT_FOUND' });
          continue;
        }
        if (identifier && !matchesIdentifier(asset, identifier)) {
          failed.push({ assetId, serial_number: asset.serial_number, error: 'Scanned tag does not match this item.', code: 'MISMATCH' });
          continue;
        }
        let update;
        try {
          update = computeActionUpdate(asset, cleanAction, { method, user: resolvedUser, now, dueDate: requestedDueDate });
        } catch (error) {
          failed.push({ assetId, serial_number: asset.serial_number, error: error.message, code: error.code || 'CONFLICT' });
          continue;
        }
        const scan = this.createScan({
          identifier: identifier || asset.serial_number,
          expected_identifier: asset.serial_number,
          method,
          action: cleanAction,
          asset_id: asset.id,
          details: { batch_cart: true, batch_size: list.length }
        });
        this.db.run(`
          UPDATE assets SET status = ?, checked_out_by = ?, checked_out_at = ?, due_date = ?,
            last_verified_at = ?, last_verified_by = ?, last_verified_method = ?, updated_at = ?
          WHERE id = ?
        `, [
          update.patch.status ?? asset.status,
          update.patch.checked_out_by !== undefined ? update.patch.checked_out_by : (asset.checked_out_by ?? null),
          update.patch.checked_out_at !== undefined ? update.patch.checked_out_at : (asset.checked_out_at ?? null),
          update.patch.due_date !== undefined ? update.patch.due_date : (asset.due_date ?? null),
          update.patch.last_verified_at,
          update.patch.last_verified_by,
          update.patch.last_verified_method,
          now,
          asset.id
        ]);
        this.db.run(`
          UPDATE scan_events SET status = 'COMPLETED', asset_id = ?, user_code = NULL, user_name = ?,
            failure_reason = NULL, details = ?, updated_at = ?, completed_at = ? WHERE id = ?
        `, [
          asset.id, resolvedUser.name || null,
          JSON.stringify(redactLogDetails({ batch_cart: true, batch_size: list.length, status_before: asset.status, status_after: update.patch.status ?? asset.status })),
          now, now, scan.id
        ]);
        const updatedAsset = this.getAsset(asset.id);
        const audit = this.insertAudit({
          action: update.auditAction,
          asset: updatedAsset,
          user: resolvedUser,
          method,
          details: {
            status_before: asset.status,
            status_after: updatedAsset.status,
            scanned_identifier: identifier || null,
            batch_cart: true,
            batch_size: list.length,
            due_date: updatedAsset.due_date || null
          },
          scanId: scan.id
        });
        succeeded.push({ asset: updatedAsset, scan: this.getScan(scan.id), audit });
      }
    });
    this.schedulePersist();
    if (!succeeded.length) {
      const err = new StoreError(failed[0]?.error || 'No items in the batch cart could be processed.', 'BATCH_FAILED', 409);
      err.failed = failed;
      throw err;
    }
    return {
      action: cleanAction,
      user: { id: resolvedUser.id, name: resolvedUser.name, user_code: null },
      succeeded,
      failed,
      total: list.length
    };
  }

  async completeAction({
    assetId, action, method = 'MANUAL', identifier = '', expectedIdentifier = null,
    userCode = '', scanId = null, autoVerify = false, details = {}, dueDate = null, due_date = null
  }) {
    const candidateCode = String(userCode ?? '').trim();
    const verifyGuard = !autoVerify ? this.readVerifyGuard() : null;
    if (!autoVerify) {
      const guardStatus = pinGuardCheck(verifyGuard);
      if (guardStatus.locked) {
        const err = new StoreError(
          `Too many failed user code attempts. Try again in ${guardStatus.retryAfter} second${guardStatus.retryAfter === 1 ? '' : 's'}.`,
          'VERIFY_LOCKED',
          429
        );
        err.retryAfter = guardStatus.retryAfter;
        throw err;
      }
    }
    const needsUserLookup = !autoVerify || Boolean(candidateCode);
    let resolvedUser = null;
    if (needsUserLookup && candidateCode) {
      const activeUsers = await this.loadActiveUsers();
      for (const user of activeUsers) {
        if (await userCodeMatches(user.user_code, candidateCode)) {
          resolvedUser = { ...user, user_code: candidateCode };
          break;
        }
      }
    }
    const findUser = (code) => (String(code ?? '').trim() === candidateCode ? resolvedUser : null);
    const requestedDueDate = dueDate !== null && dueDate !== undefined ? dueDate : due_date;
    let authOutcome = null;
    const result = this.db.transaction(() => {
      const asset = this.getAsset(assetId);
      if (!asset) throw new StoreError('Asset not found.', 'NOT_FOUND', 404);
      let scan = scanId ? this.getScan(scanId) : null;
      if (!scan) {
        scan = this.createScan({ identifier, expected_identifier: expectedIdentifier, method, action, asset_id: assetId, details, user_code: userCode || null });
      }
      const now = nowIso();

      if (identifier && !matchesIdentifier(asset, identifier)) {
        this.db.run(
          "UPDATE scan_events SET status = 'MISMATCH', asset_id = ?, failure_reason = ?, updated_at = ?, completed_at = ? WHERE id = ?",
          [assetId, 'Scanned identifier does not match target asset.', now, now, scan.id]
        );
        this.insertAudit({
          action: 'VERIFIED_MISMATCH', asset, user: null, method,
          details: { scanned: identifier, expected_serial: asset.serial_number, expected_uid: asset.nfc_uid, requested_action: action },
          scanId: scan.id
        });
        return { error: new StoreError('Scanned tag does not match this item.', 'MISMATCH', 409) };
      }

      let user = null;
      if (!autoVerify) {
        user = findUser(userCode);
        if (!user) {
          authOutcome = 'fail';
          this.db.run(
            "UPDATE scan_events SET status = 'UNAUTHORIZED_ATTEMPT', asset_id = ?, user_code = NULL, failure_reason = ?, updated_at = ?, completed_at = ? WHERE id = ?",
            [assetId, 'Invalid or inactive user code.', now, now, scan.id]
          );
          this.insertAudit({
            action: 'UNAUTHORIZED_ATTEMPT', asset, user: null, method,
            details: { attempted_user_code: userCode ? '[redacted]' : '', requested_action: action, scan_status: 'UNAUTHORIZED_ATTEMPT' },
            scanId: scan.id
          });
          return { error: new StoreError('User code is not authorized or is inactive.', 'UNAUTHORIZED', 401) };
        }
        authOutcome = 'ok';
      } else {
        const scanUser = userCode ? findUser(userCode) : null;
        user = scanUser || { id: null, user_code: null, name: 'Direct scan' };
      }

      let update;
      try {
        update = computeActionUpdate(asset, action, { method, user, now, dueDate: requestedDueDate });
      } catch (error) {
        this.db.run(
          "UPDATE scan_events SET status = 'UNFINISHED', asset_id = ?, user_code = NULL, user_name = ?, failure_reason = ?, updated_at = ?, completed_at = ? WHERE id = ?",
          [assetId, user.name || null, error.message, now, now, scan.id]
        );
        return { error };
      }

      this.db.run(`
        UPDATE assets SET status = ?, checked_out_by = ?, checked_out_at = ?, due_date = ?,
          last_verified_at = ?, last_verified_by = ?, last_verified_method = ?, updated_at = ?
        WHERE id = ?
      `, [
        update.patch.status ?? asset.status,
        update.patch.checked_out_by !== undefined ? update.patch.checked_out_by : (asset.checked_out_by ?? null),
        update.patch.checked_out_at !== undefined ? update.patch.checked_out_at : (asset.checked_out_at ?? null),
        update.patch.due_date !== undefined ? update.patch.due_date : (asset.due_date ?? null),
        update.patch.last_verified_at,
        update.patch.last_verified_by,
        update.patch.last_verified_method,
        now,
        assetId
      ]);

      this.db.run(`
        UPDATE scan_events SET status = 'COMPLETED', asset_id = ?, user_code = NULL, user_name = ?,
          failure_reason = NULL, details = ?, updated_at = ?, completed_at = ? WHERE id = ?
      `, [
        assetId, user.name || null,
        JSON.stringify(redactLogDetails({ ...(scan.details || {}), ...details, status_before: asset.status, status_after: update.patch.status ?? asset.status })),
        now, now, scan.id
      ]);

      const updatedAsset = this.getAsset(assetId);
      const audit = this.insertAudit({
        action: update.auditAction,
        asset: updatedAsset,
        user,
        method,
        details: {
          status_before: asset.status,
          status_after: updatedAsset.status,
          scanned_identifier: identifier || null,
          auto_verified: Boolean(autoVerify),
          due_date: updatedAsset.due_date || null,
          ...details
        },
        scanId: scan.id
      });

      return {
        asset: updatedAsset,
        user: user.id ? { ...user, user_code: null } : null,
        scan: this.getScan(scan.id),
        audit
      };
    });

    if (authOutcome === 'ok') {
      this.writeVerifyGuard(null);
    } else if (authOutcome === 'fail') {
      const failure = pinGuardRecordFailure(verifyGuard);
      this.writeVerifyGuard(failure.guard);
      if (failure.locked) {
        this.schedulePersist();
        const err = new StoreError(
          `Too many failed user code attempts. Try again in ${failure.retryAfter} second${failure.retryAfter === 1 ? '' : 's'}.`,
          'VERIFY_LOCKED',
          429
        );
        err.retryAfter = failure.retryAfter;
        throw err;
      }
      if (result?.error) result.error.attemptsRemaining = failure.attemptsRemaining;
    }

    this.schedulePersist();
    if (result?.error) throw result.error;
    return result;
  }

  getDashboardStats() {
    const assets = this.listAssets();
    const now = new Date();
    const scanRows = this.db.all('SELECT status, COUNT(*) AS count FROM scan_events GROUP BY status');
    const scans = Object.fromEntries(scanRows.map((row) => [row.status, row.count]));
    const users = this.db.get('SELECT COUNT(*) AS count FROM authorized_users WHERE active = 1')?.count || 0;
    return {
      total: assets.length,
      available: assets.filter((a) => a.status === 'AVAILABLE').length,
      signedOut: assets.filter((a) => a.status === 'SIGNED_OUT').length,
      maintenance: assets.filter((a) => a.status === 'MAINTENANCE').length,
      retired: assets.filter((a) => a.status === 'RETIRED').length,
      overdue: assets.filter((a) => isAssetOverdue(a, now)).length,
      verifiedToday: assets.filter((a) => verifiedTodayFn(a, now)).length,
      pendingScans: scans.PENDING || 0,
      unfinishedScans: scans.UNFINISHED || 0,
      unauthorizedAttempts: scans.UNAUTHORIZED_ATTEMPT || 0,
      mismatches: scans.MISMATCH || 0,
      completedScans: scans.COMPLETED || 0,
      activeUsers: users
    };
  }

  getStorageStats() {
    const pageCount = Number(this.db.get('PRAGMA page_count')?.page_count ?? this.db.get('PRAGMA page_count')?.pageCount ?? 0);
    const pageSize = Number(this.db.get('PRAGMA page_size')?.page_size ?? this.db.get('PRAGMA page_size')?.pageSize ?? 0);
    const freePages = Number(this.db.get('PRAGMA freelist_count')?.freelist_count ?? this.db.get('PRAGMA freelist_count')?.freelistCount ?? 0);
    const totalBytes = Number(this.db.get('PRAGMA page_count')?.page_count ?? 0) * pageSize || this.db.exportBytes().length;
    const photoBytes = Number(this.db.get('SELECT COALESCE(SUM(LENGTH(photo_blob)), 0) AS bytes FROM assets')?.bytes || 0);
    const scanRows = Number(this.db.get('SELECT COUNT(*) AS count FROM scan_events')?.count || 0);
    const auditRows = Number(this.db.get('SELECT COUNT(*) AS count FROM audit_logs')?.count || 0);
    const logBytes = Number(this.db.get("SELECT COALESCE(SUM(LENGTH(COALESCE(details,'')) + LENGTH(COALESCE(identifier,'')) + LENGTH(COALESCE(failure_reason,''))), 0) AS bytes FROM scan_events")?.bytes || 0)
      + Number(this.db.get("SELECT COALESCE(SUM(LENGTH(COALESCE(details,'')) + LENGTH(COALESCE(asset_snapshot,''))), 0) AS bytes FROM audit_logs")?.bytes || 0);
    const assetCount = Number(this.db.get('SELECT COUNT(*) AS count FROM assets')?.count || 0);
    return {
      totalBytes,
      usedBytes: Math.max(0, totalBytes - freePages * pageSize),
      freeBytes: Math.max(0, freePages * pageSize),
      photoBytes,
      logBytes,
      photoCount: Number(this.db.get('SELECT COUNT(*) AS count FROM assets WHERE photo_blob IS NOT NULL')?.count || 0),
      scanCount: scanRows,
      auditCount: auditRows,
      assetCount,
      pageCount,
      pageSize
    };
  }

  async exportDatabase() {
    await this.persistNow();
    return this.db.exportBytes();
  }

  async restoreDatabase(bytes) {
    const check = validateSqliteBytes(bytes);
    if (!check.valid) throw new StoreError(check.error, 'INVALID_DATABASE', 422);
    const SQL = await initSqlEngine();
    let candidate;
    let probe;
    try {
      probe = new SQL.Database(bytes);
      const result = probe.exec("SELECT name FROM sqlite_master WHERE type = 'table'");
      const names = new Set((result[0]?.values || []).map((row) => row[0]));
      const required = ['assets', 'authorized_users', 'settings', 'scan_events', 'audit_logs'];
      for (const table of required) {
        if (!names.has(table)) throw new Error(`Missing required table "${table}".`);
      }
      const integrity = probe.exec('PRAGMA quick_check');
      const status = String(integrity[0]?.values?.[0]?.[0] || '').toLowerCase();
      if (status !== 'ok') throw new Error(`SQLite integrity check failed (${status || 'unknown'}).`);
      probe.close();
      candidate = new SqlDatabase(SQL, bytes);
    } catch (error) {
      try { probe?.close(); } catch { /* ignore */ }
      throw new StoreError(`This SQLite file is not a compatible TagVouch database: ${error.message}`, 'INVALID_DATABASE', 422);
    }
    this.db.close();
    this.db = candidate;
    this.reloadSettings();
    await this.expireStaleScans();
    await this.persistNow();
    return { ok: true, version: SCHEMA_VERSION };
  }

  async restoreFromFile(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return this.restoreDatabase(bytes);
  }

  async createLogArchive(beforeIso) {
    const scans = this.db.all('SELECT * FROM scan_events WHERE created_at < ? ORDER BY created_at ASC', [beforeIso]).map(mapScanRow);
    const audits = this.db.all('SELECT * FROM audit_logs WHERE created_at < ? ORDER BY created_at ASC', [beforeIso]).map(mapAuditRow);
    return { scans, audits, beforeIso };
  }

  async clearLogsBefore(beforeIso) {
    const result = this.db.transaction(() => {
      const scans = this.db.run('DELETE FROM scan_events WHERE created_at < ?', [beforeIso]);
      const audits = this.db.run('DELETE FROM audit_logs WHERE created_at < ?', [beforeIso]);
      this.insertAudit({
        action: 'LOG_CLEARED', asset: null, user: this.adminActor || null, method: 'MANUAL',
        details: { retention_before: beforeIso, deleted_scans: scans.changes, deleted_audit_logs: audits.changes }
      });
      return { deletedScans: scans.changes || 0, deletedAudits: audits.changes || 0 };
    });
    this.schedulePersist();
    return result;
  }

  async vacuum() {
    this.db.exec('VACUUM;');
    await this.persistNow();
    return true;
  }

  exportAssets(format = 'csv') {
    const assets = this.listAssets();
    if (format === 'json') return assetsToJson(assets);
    return assetsToCsv(assets);
  }

  async importAssets(assetsInput, { mode = 'skip' } = {}) {
    const list = Array.isArray(assetsInput) ? assetsInput : [];
    const result = this.db.transaction(() => {
      let imported = 0;
      let updated = 0;
      let skipped = 0;
      for (const input of list) {
        const candidate = normalizeAssetInput(input);
        const existing = this.db.get('SELECT id FROM assets WHERE serial_number = ? COLLATE NOCASE', [candidate.serial_number]);
        if (existing) {
          if (mode === 'replace') {
            const current = this.getAssetInternal(existing.id);
            const merged = normalizeAssetInput(candidate, current);
            this.db.run(`
              UPDATE assets SET serial_number = ?, nfc_uid = ?, brand = ?, model = ?, category = ?, location = ?,
                status = ?, checked_out_by = ?, checked_out_at = ?, due_date = ?, parent_asset_id = ?, purchase_date = ?, description = ?,
                custom_fields = ?, updated_at = ? WHERE id = ?
            `, [
              merged.serial_number, merged.nfc_uid, merged.brand, merged.model, merged.category, merged.location,
              merged.status, merged.checked_out_by, merged.checked_out_at, merged.due_date, merged.parent_asset_id, merged.purchase_date, merged.description,
              JSON.stringify(merged.custom_fields), nowIso(), existing.id
            ]);
            updated += 1;
          } else {
            skipped += 1;
          }
          continue;
        }
        const now = nowIso();
        this.db.run(`
          INSERT INTO assets (
            id, serial_number, nfc_uid, brand, model, category, location, status,
            checked_out_by, checked_out_at, due_date, parent_asset_id,
            purchase_date, description, custom_fields, photo_blob, photo_mime,
            last_verified_at, last_verified_by, last_verified_method, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)
        `, [
          candidate.id || newId('asset'), candidate.serial_number, candidate.nfc_uid, candidate.brand, candidate.model,
          candidate.category, candidate.location, candidate.status,
          candidate.checked_out_by, candidate.checked_out_at, candidate.due_date, candidate.parent_asset_id, candidate.purchase_date,
          candidate.description, JSON.stringify(candidate.custom_fields), now, now
        ]);
        imported += 1;
      }
      this.insertAudit({
        action: 'IMPORTED', asset: null, user: this.adminActor || null, method: 'MANUAL',
        details: { imported, updated, skipped, mode }
      });
      return { imported, updated, skipped, total: list.length };
    });
    this.schedulePersist();
    return result;
  }

  _upsertRemoteAssetsSync(assets, replace = false) {
    const existingRows = this.db.all('SELECT id, CASE WHEN photo_blob IS NOT NULL THEN 1 ELSE 0 END AS has_blob, photo_mime, updated_at FROM assets');
    const existingById = new Map(existingRows.map((row) => [row.id, row]));
    if (replace) {
      const keep = new Set(assets.map((asset) => asset?.id).filter(Boolean));
      for (const row of existingRows) {
        if (!keep.has(row.id)) this.db.run('DELETE FROM assets WHERE id = ?', [row.id]);
      }
    }
    for (const asset of assets) {
      if (!asset?.id) continue;
      const existing = existingById.get(asset.id);
      const serverHasPhoto = Boolean(asset.has_photo);
      const keepBlob = Boolean(existing?.has_blob && serverHasPhoto);
      const photoMime = serverHasPhoto ? (asset.photo_mime || existing?.photo_mime || 'image/jpeg') : null;
      const custom = asset.custom_fields && typeof asset.custom_fields === 'object'
        ? asset.custom_fields
        : parseJson(asset.custom_fields, {});
      this.db.run(`
        INSERT INTO assets (
          id, serial_number, nfc_uid, brand, model, category, location, status,
          checked_out_by, checked_out_at, due_date, parent_asset_id, purchase_date, description, custom_fields,
          photo_blob, photo_mime, last_verified_at, last_verified_by, last_verified_method,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          serial_number = excluded.serial_number,
          nfc_uid = excluded.nfc_uid,
          brand = excluded.brand,
          model = excluded.model,
          category = excluded.category,
          location = excluded.location,
          status = excluded.status,
          checked_out_by = excluded.checked_out_by,
          checked_out_at = excluded.checked_out_at,
          due_date = excluded.due_date,
          parent_asset_id = excluded.parent_asset_id,
          purchase_date = excluded.purchase_date,
          description = excluded.description,
          custom_fields = excluded.custom_fields,
          photo_mime = excluded.photo_mime,
          photo_blob = CASE WHEN ? = 1 THEN assets.photo_blob ELSE NULL END,
          last_verified_at = excluded.last_verified_at,
          last_verified_by = excluded.last_verified_by,
          last_verified_method = excluded.last_verified_method,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `, [
        asset.id, asset.serial_number || '', normalizeNfcUid(asset.nfc_uid), asset.brand || '', asset.model || '',
        asset.category || '', asset.location || '', asset.status || 'AVAILABLE',
        asset.checked_out_by ?? null, asset.checked_out_at ?? null, asset.due_date ?? null,
        asset.parent_asset_id ?? null,
        asset.purchase_date || '', asset.description || '',
        JSON.stringify(custom), null, photoMime, asset.last_verified_at ?? null, asset.last_verified_by ?? null,
        asset.last_verified_method ?? null, asset.created_at || nowIso(), asset.updated_at || asset.created_at || nowIso(),
        keepBlob ? 1 : 0
      ]);
    }
  }

  upsertRemoteAssets(assets, { replace = false } = {}) {
    const list = Array.isArray(assets) ? assets : [];
    this.db.transaction(() => this._upsertRemoteAssetsSync(list, replace));
    this.schedulePersist();
    return true;
  }

  _upsertRemoteScansSync(scans) {
    for (const scan of scans) {
      if (!scan?.id) continue;
      const details = redactLogDetails(scan.details && typeof scan.details === 'object' ? scan.details : parseJson(scan.details, {}));
      this.db.run(`
        INSERT INTO scan_events (
          id, asset_id, identifier, expected_identifier, method, action, status,
          user_code, user_name, failure_reason, details, created_at, updated_at, expires_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          asset_id = excluded.asset_id,
          identifier = excluded.identifier,
          expected_identifier = excluded.expected_identifier,
          method = excluded.method,
          action = excluded.action,
          status = excluded.status,
          user_code = excluded.user_code,
          user_name = excluded.user_name,
          failure_reason = excluded.failure_reason,
          details = excluded.details,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          expires_at = excluded.expires_at,
          completed_at = excluded.completed_at
      `, [
        scan.id, scan.asset_id ?? null, scan.identifier || '', scan.expected_identifier ?? null,
        scan.method || 'MANUAL', scan.action || 'LOOKUP', scan.status || 'PENDING',
        null, scan.user_name ?? null, scan.failure_reason ?? null, JSON.stringify(details),
        scan.created_at || nowIso(), scan.updated_at || scan.created_at || nowIso(),
        scan.expires_at || nowIso(), scan.completed_at ?? null
      ]);
    }
  }

  upsertRemoteScans(scans) {
    const list = Array.isArray(scans) ? scans : [];
    this.db.transaction(() => this._upsertRemoteScansSync(list));
    this.schedulePersist();
    return true;
  }

  _upsertRemoteAuditsSync(audits) {
    for (const audit of audits) {
      if (!audit?.id) continue;
      const details = redactLogDetails(audit.details && typeof audit.details === 'object' ? audit.details : parseJson(audit.details, {}));
      let snapshot = audit.asset_snapshot;
      if (snapshot && typeof snapshot === 'object') snapshot = JSON.stringify(snapshot);
      else snapshot = snapshot ?? null;
      this.db.run(`
        INSERT INTO audit_logs (
          id, created_at, action, asset_id, asset_snapshot, user_id, user_code,
          user_name, method, details, scan_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          created_at = excluded.created_at,
          action = excluded.action,
          asset_id = excluded.asset_id,
          asset_snapshot = excluded.asset_snapshot,
          user_id = excluded.user_id,
          user_code = excluded.user_code,
          user_name = excluded.user_name,
          method = excluded.method,
          details = excluded.details,
          scan_id = excluded.scan_id
      `, [
        audit.id, audit.created_at || nowIso(), audit.action || 'EVENT', audit.asset_id ?? null,
        snapshot, audit.user_id ?? null, null, audit.user_name ?? null,
        audit.method ?? null, JSON.stringify(details), audit.scan_id ?? null
      ]);
    }
  }

  upsertRemoteAudits(audits) {
    const list = Array.isArray(audits) ? audits : [];
    this.db.transaction(() => this._upsertRemoteAuditsSync(list));
    this.schedulePersist();
    return true;
  }

  async applyRemoteSnapshot(snapshot = {}) {
    const data = snapshot && typeof snapshot === 'object' ? snapshot : {};
    const isDelta = Boolean(data.delta);
    const logsLocked = Boolean(data.logsLocked);
    let preparedUsers = null;
    if (Array.isArray(data.users)) {
      const existingRows = this.db.all('SELECT id, user_code FROM authorized_users');
      const existingById = new Map(existingRows.map((row) => [row.id, row.user_code]));
      preparedUsers = [];
      for (const user of data.users) {
        if (!user?.id) continue;
        let storedCode = user.user_code != null ? String(user.user_code).trim() : '';
        if (!storedCode) {
          const hash = user.code_hash || user.codeHash || '';
          const current = existingById.get(user.id);
          if (current && !isHashedUserCode(current) && !isEncryptedValue(current) && hash) {
            storedCode = (await userCodeMatches(hash, current)) ? current : hash;
          } else {
            storedCode = hash;
          }
        }
        preparedUsers.push({
          ...user,
          stored_code: storedCode
        });
      }
    }
    this.db.transaction(() => {
      if (data.settings && typeof data.settings === 'object') {
        const allowed = [
          'appName', 'scanTimeoutMs', 'catalogView', 'adminIdleLockMs', 'seededSampleData',
          'defaultSeriesPrefix', 'defaultSeriesDigits', 'defaultSeriesNext',
          'soundFeedback', 'appPublicUrl', 'customLabelSettings'
        ];
        for (const key of allowed) {
          if (data.settings[key] !== undefined) {
            this.settings[key] = data.settings[key];
            this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, JSON.stringify(data.settings[key])]);
          }
        }
      }
      if (Array.isArray(data.assets)) {
        this._upsertRemoteAssetsSync(data.assets, !isDelta);
        if (isDelta && Array.isArray(data.assetIds)) {
          const keep = new Set(data.assetIds.filter(Boolean));
          for (const row of this.db.all('SELECT id FROM assets')) {
            if (!keep.has(row.id)) this.db.run('DELETE FROM assets WHERE id = ?', [row.id]);
          }
        }
      }
      if (preparedUsers) {
        this.db.run('DELETE FROM authorized_users');
        for (const user of preparedUsers) {
          this.db.run(
            'INSERT INTO authorized_users (id, user_code, name, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
            [
              user.id, user.stored_code, user.name || '', user.active === false || user.active === 0 ? 0 : 1,
              user.created_at || nowIso(), user.updated_at || user.created_at || nowIso()
            ]
          );
        }
      }
      if (Array.isArray(data.templates)) {
        this.db.run('DELETE FROM templates');
        for (const tpl of data.templates) {
          if (!tpl?.id) continue;
          const fields = Array.isArray(tpl.fields) ? tpl.fields : parseJson(tpl.fields_json, []);
          this.db.run(
            'INSERT INTO templates (id, name, category, fields_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
            [
              tpl.id, tpl.name || '', tpl.category || '', JSON.stringify(fields),
              tpl.created_at || nowIso(), tpl.updated_at || tpl.created_at || nowIso()
            ]
          );
        }
      }
      if (!logsLocked && Array.isArray(data.scan_events)) {
        if (!isDelta) this.db.run('DELETE FROM scan_events');
        this._upsertRemoteScansSync(data.scan_events);
        if (isDelta) {
          this.db.run(
            'DELETE FROM scan_events WHERE id NOT IN (SELECT id FROM scan_events ORDER BY created_at DESC LIMIT 1000)'
          );
        }
      }
      if (!logsLocked && Array.isArray(data.audit_logs)) {
        if (!isDelta) this.db.run('DELETE FROM audit_logs');
        this._upsertRemoteAuditsSync(data.audit_logs);
        if (isDelta) {
          this.db.run(
            'DELETE FROM audit_logs WHERE id NOT IN (SELECT id FROM audit_logs ORDER BY created_at DESC LIMIT 1000)'
          );
        }
      }
    });
    await this.persistNow();
    return true;
  }

  cacheAssetPhoto(id, bytes, mime = 'image/jpeg') {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.db.run('UPDATE assets SET photo_blob = ?, photo_mime = ? WHERE id = ?', [data, mime, id]);
    this.schedulePersist();
    return this.getAssetPhoto(id);
  }

  async dispose() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      try { await this.persistNow(); } catch { /* ignore */ }
    }
    try { await this.persistChain; } catch { /* ignore */ }
    if (this.db) this.db.close();
  }
}
