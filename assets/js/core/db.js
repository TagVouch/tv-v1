import { SCHEMA_SQL, SCHEMA_VERSION, defaultSettings, parseJson, redactLogDetails } from './schema.js';

let sqlEnginePromise = null;

export function initSqlEngine() {
  if (!sqlEnginePromise) {
    const base = new URL('../../vendor/sql.js/', import.meta.url).href;
    if (typeof globalThis.initSqlJs !== 'function') {
      return Promise.reject(new Error('sql.js failed to load. Check assets/vendor/sql.js/sql-wasm.js.'));
    }
    sqlEnginePromise = globalThis.initSqlJs({ locateFile: (file) => `${base}${file}` });
  }
  return sqlEnginePromise;
}

function bindParam(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object' && !(value instanceof Uint8Array) && !ArrayBuffer.isView(value)) {
    return JSON.stringify(value);
  }
  return value;
}

export class SqlDatabase {
  constructor(SQL, bytes = null) {
    this.db = bytes && bytes.length ? new SQL.Database(bytes) : new SQL.Database();
    this.inTransaction = false;
    if (!bytes || !bytes.length) {
      this.initializeFresh();
    } else {
      this.migrate();
    }
  }

  initializeFresh() {
    this.db.exec(SCHEMA_SQL);
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_assets_parent ON assets(parent_asset_id);');
    const defaults = defaultSettings();
    for (const [key, value] of Object.entries(defaults)) {
      this.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', [key, JSON.stringify(value)]);
    }
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }

  migrate() {
    let version = 0;
    try {
      const result = this.db.exec('PRAGMA user_version;');
      version = result[0]?.values?.[0]?.[0] || 0;
    } catch {
      version = 0;
    }
    if (version > SCHEMA_VERSION) {
      throw new Error(`This database uses schema version ${version}, but this app supports up to ${SCHEMA_VERSION}.`);
    }
    this.db.exec(SCHEMA_SQL);
    const assetColumns = new Set(this.all('PRAGMA table_info(assets)').map((row) => row.name));
    if (!assetColumns.has('checked_out_by')) this.run('ALTER TABLE assets ADD COLUMN checked_out_by TEXT');
    if (!assetColumns.has('checked_out_at')) this.run('ALTER TABLE assets ADD COLUMN checked_out_at TEXT');
    const defaults = defaultSettings();
    for (const [key, value] of Object.entries(defaults)) {
      this.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', [key, JSON.stringify(value)]);
    }
    if (version < 2) this.backfillCheckoutHolders();
    if (version < 3) this.rebuildAssetsTableForV3();
    const postColumns = new Set(this.all('PRAGMA table_info(assets)').map((row) => row.name));
    if (!postColumns.has('due_date')) this.run('ALTER TABLE assets ADD COLUMN due_date TEXT');
    if (!postColumns.has('parent_asset_id')) this.run('ALTER TABLE assets ADD COLUMN parent_asset_id TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_assets_updated ON assets(updated_at);');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_assets_parent ON assets(parent_asset_id);');
    this.redactLogCredentials();
    if (version < SCHEMA_VERSION) {
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    }
  }

  redactLogCredentials() {
    this.run('UPDATE scan_events SET user_code = NULL WHERE user_code IS NOT NULL');
    this.run('UPDATE audit_logs SET user_code = NULL WHERE user_code IS NOT NULL');
    for (const table of ['scan_events', 'audit_logs']) {
      const rows = this.all(
        `SELECT id, details FROM ${table} WHERE details LIKE '%attempted_user_code%' OR details LIKE '%user_code%' OR details LIKE '%userCode%'`
      );
      for (const row of rows) {
        const details = parseJson(row.details, {});
        const clean = redactLogDetails(details);
        if (JSON.stringify(clean) !== JSON.stringify(details)) {
          this.run(`UPDATE ${table} SET details = ? WHERE id = ?`, [JSON.stringify(clean), row.id]);
        }
      }
    }
  }

  rebuildAssetsTableForV3() {
    const columns = 'id, serial_number, nfc_uid, brand, model, category, location, status, checked_out_by, checked_out_at, purchase_date, description, custom_fields, photo_blob, photo_mime, last_verified_at, last_verified_by, last_verified_method, created_at, updated_at';
    const sql = `
      BEGIN;
      CREATE TABLE assets_v3 (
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
      INSERT INTO assets_v3 (${columns}) SELECT ${columns} FROM assets;
      DROP TABLE assets;
      ALTER TABLE assets_v3 RENAME TO assets;
      CREATE INDEX IF NOT EXISTS idx_assets_serial ON assets(serial_number COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_assets_nfc_uid ON assets(nfc_uid);
      CREATE INDEX IF NOT EXISTS idx_assets_status ON assets(status);
      CREATE INDEX IF NOT EXISTS idx_assets_category ON assets(category);
      CREATE INDEX IF NOT EXISTS idx_assets_verified ON assets(last_verified_at);
      COMMIT;
    `;
    try {
      this.db.exec(sql);
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw error;
    }
  }

  backfillCheckoutHolders() {
    const signedOut = this.all("SELECT id FROM assets WHERE status = 'SIGNED_OUT' AND (checked_out_by IS NULL OR checked_out_by = '')");
    for (const asset of signedOut) {
      const latest = this.get(
        "SELECT action, user_name, created_at FROM audit_logs WHERE asset_id = ? AND action IN ('CHECK_OUT', 'CHECK_IN') ORDER BY created_at DESC LIMIT 1",
        [asset.id]
      );
      if (latest?.action === 'CHECK_OUT' && latest.user_name) {
        this.run('UPDATE assets SET checked_out_by = ?, checked_out_at = ? WHERE id = ?', [latest.user_name, latest.created_at, asset.id]);
      }
    }
  }

  run(sql, params = []) {
    this.db.run(sql, params.map(bindParam));
    return { changes: this.db.getRowsModified() };
  }

  all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    const rows = [];
    try {
      stmt.bind(params.map(bindParam));
      while (stmt.step()) rows.push(stmt.getAsObject());
    } finally {
      stmt.free();
    }
    return rows;
  }

  get(sql, params = []) {
    return this.all(sql, params)[0] || null;
  }

  exec(sql) {
    this.db.exec(sql);
  }

  transaction(fn) {
    if (this.inTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE;');
    this.inTransaction = true;
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      this.inTransaction = false;
      return result;
    } catch (error) {
      this.inTransaction = false;
      try { this.db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw error;
    }
  }

  exportBytes() {
    return this.db.export();
  }

  close() {
    try { this.db.close(); } catch { /* ignore */ }
  }
}
