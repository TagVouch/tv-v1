import { StoreError } from './store.js';
import { defaultSettings, hydrateAsset, hydrateUser, newId, nowIso } from './schema.js';
import {
  pinLockedResult, makePinRecord, verifyPin, pinGuardCheck, pinGuardRecordFailure,
  isHashedUserCode
} from './auth.js';
import { LocalStore } from './local-store.js';
import { validateSqliteBytes } from './backup.js';
import {
  appendOutboxOp, isRetryableSyncError, loadOutbox, loadRemoteMeta,
  mirrorDbName, saveOutbox, saveRemoteMeta
} from './offline-cache.js';

function trimSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

function isNetworkError(error) {
  return error?.code === 'NETWORK' || error?.status === 0;
}

function isStaticPagesHost(baseUrl) {
  try {
    return new URL(trimSlash(baseUrl)).hostname.toLowerCase() === 'tagvouch.4n6post.com';
  } catch {
    return false;
  }
}

export class RemoteStore {
  constructor({ baseUrl, apiKey }) {
    this.mode = 'remote';
    this.baseUrl = trimSlash(baseUrl);
    this.apiKey = String(apiKey || '');
    this.adminToken = null;
    this.adminActor = null;
    this.settings = { ...defaultSettings(), adminPinSet: false };
    this.syncState = 'offline';
    this.onSyncChange = null;
    this.mirror = null;
    this.queue = [];
    this.meta = {};
    this._online = false;
    this._syncing = false;
    this._blockedMessage = '';
    this._sseController = null;
    this._sseActive = false;
    try {
      this.adminToken = sessionStorage.getItem(`tagvouch-admin:${this.baseUrl}`) || null;
      const rawActor = sessionStorage.getItem(`tagvouch-admin-actor:${this.baseUrl}`);
      this.adminActor = rawActor ? JSON.parse(rawActor) : null;
    } catch { /* ignore */ }
  }

  isBrowserOffline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  isOnline() {
    return this._online && !this.isBrowserOffline();
  }

  _readyForServer() {
    return this.isOnline() && this.queue.length === 0 && !this._syncing;
  }

  async request(path, { method = 'GET', body, headers = {}, raw = false, admin = false, signal, timeoutMs = 20000, probe = false } = {}) {
    if (isStaticPagesHost(this.baseUrl)) {
      throw new StoreError(
        'tagvouch.4n6post.com is static and does not provide TagVouch API endpoints.',
        'STATIC_PAGES_HOST',
        400
      );
    }
    const finalHeaders = { 'X-API-Key': this.apiKey, ...headers };
    if (admin && this.adminToken) finalHeaders['X-Admin-Token'] = this.adminToken;
    else if (admin && !this.adminToken && this.adminActor?.id) finalHeaders['X-Admin-Actor-Id'] = this.adminActor.id;
    let payload = body;
    if (body !== undefined && body !== null && !(body instanceof Blob) && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer) && typeof body !== 'string') {
      finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json';
      payload = JSON.stringify(body);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 20000));
    const onAbort = () => controller.abort();
    try { signal?.addEventListener?.('abort', onAbort); } catch { /* ignore */ }
    let response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, { method, headers: finalHeaders, body: payload, signal: controller.signal });
    } catch (error) {
      clearTimeout(timer);
      try { signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
      this._setOnline(false);
      if (probe) return null;
      const wrapped = new StoreError(
        `Cannot reach the TagVouch server at ${this.baseUrl}. Offline changes are saved on this device and will sync automatically.`,
        'NETWORK',
        0
      );
      wrapped.cause = error;
      throw wrapped;
    }
    clearTimeout(timer);
    try { signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
    this._setOnline(true);
    if (!response.ok) {
      let message = `Request failed (${response.status})`;
      let code = 'HTTP_ERROR';
      let data = {};
      try {
        data = await response.json();
        message = data.error || data.message || message;
        code = data.code || code;
      } catch { /* ignore non-json errors */ }
      const error = new StoreError(message, code, response.status);
      error.data = data;
      error.retryAfter = data.retryAfter;
      error.attemptsRemaining = data.attemptsRemaining;
      throw error;
    }
    if (raw) return response;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) return response.json();
    return response.text();
  }

  _setOnline(value) {
    if (this._online === value) return;
    this._online = value;
    this.emitSync();
  }

  emitSync() {
    this.syncState = this._syncing
      ? 'syncing'
      : (!this.isOnline() ? 'offline' : (this._blockedMessage ? 'error' : 'online'));
    if (typeof this.onSyncChange === 'function') this.onSyncChange(this.getState());
  }

  handleBrowserOffline() {
    this._online = false;
    this.emitSync();
  }

  getState() {
    const warnings = Array.isArray(this.meta?.syncWarnings) ? this.meta.syncWarnings : [];
    const lastWarning = warnings.length ? warnings[warnings.length - 1]?.message : '';
    return {
      mode: 'remote',
      label: 'Remote Server (offline cache)',
      sync: this.syncState,
      baseUrl: this.baseUrl,
      linked: false,
      fileName: null,
      pending: this.queue.length,
      online: this.isOnline(),
      lastSyncAt: this.meta?.lastSyncAt || null,
      syncError: this._blockedMessage || lastWarning || '',
      syncWarnings: warnings.length
    };
  }

  async init() {
    if (isStaticPagesHost(this.baseUrl)) {
      throw new StoreError(
        'tagvouch.4n6post.com is the static TagVouch website, not an API server. Configure the LAN/HTTPS URL of a running TagVouch server instead.',
        'STATIC_PAGES_HOST',
        400
      );
    }
    this.mirror = new LocalStore({ idbName: mirrorDbName(this.baseUrl), mode: 'mirror' });
    await this.mirror.init();
    this.queue = await loadOutbox(this.baseUrl);
    this.meta = await loadRemoteMeta(this.baseUrl);
    this.settings = { ...defaultSettings(), ...(this.meta.settings || {}) };
    const reachable = await this._probeHealth();
    if (!reachable) {
      this._online = false;
      if (!this.meta?.lastSyncAt) {
        throw new StoreError(
          this._blockedMessage
            || `Cannot reach the TagVouch server at ${this.baseUrl}, and this device has not cached the inventory yet. Connect once while online to enable offline use.`,
          'OFFLINE_NO_CACHE',
          503
        );
      }
      this.emitSync();
      return this;
    }
    this._online = true;
    await this.syncNow();
    return this;
  }

  async _probeHealth() {
    try {
      const health = await this.request('/api/health', { timeoutMs: 6000, probe: true });
      return Boolean(health?.ok);
    } catch (error) {
      if (error?.status === 401) this._blockedMessage = 'The server rejected the API key.';
      return false;
    }
  }

  async syncNow() {
    if (!this.mirror) return false;
    if (this._syncing) return false;
    this._syncing = true;
    this._blockedMessage = '';
    this.emitSync();
    let changed = false;
    try {
      const reachable = await this._probeHealth();
      if (!reachable) {
        this._online = false;
        return false;
      }
      this._online = true;
      await this._flushQueueInternal();
      if (this.queue.length === 0) {
        await this._expireServerScansInternal();
        await this._refreshSnapshotInternal();
        this.meta = { ...this.meta, lastSyncAt: nowIso() };
        await saveRemoteMeta(this.baseUrl, this.meta);
        changed = true;
      }
    } catch (error) {
      if (isNetworkError(error)) {
        this._online = false;
      } else {
        this._blockedMessage = error?.message || 'Sync failed.';
        this.meta = { ...this.meta, lastSyncError: this._blockedMessage };
        await saveRemoteMeta(this.baseUrl, this.meta);
      }
    } finally {
      this._syncing = false;
      this.emitSync();
    }
    return changed;
  }

  async _expireServerScansInternal() {
    await this.request('/api/scans/expire', { method: 'POST', body: {} });
    await this.mirror.expireStaleScans();
  }

  async _enqueue(type, payload) {
    const op = { id: newId('op'), type, payload, createdAt: nowIso() };
    this.queue = appendOutboxOp(this.queue, op);
    await saveOutbox(this.baseUrl, this.queue);
    this.emitSync();
    return op;
  }

  async clearSyncErrors() {
    this._blockedMessage = '';
    this.meta = { ...this.meta, syncWarnings: [], lastSyncError: '' };
    await saveRemoteMeta(this.baseUrl, this.meta);
    this.emitSync();
  }

  async _recordSyncWarning(op, error) {
    const warnings = Array.isArray(this.meta.syncWarnings) ? this.meta.syncWarnings.slice(-19) : [];
    warnings.push({ at: nowIso(), type: op.type, message: error?.message || 'Sync failed.', opId: op.id });
    this.meta = { ...this.meta, syncWarnings: warnings };
    await saveRemoteMeta(this.baseUrl, this.meta);
  }

  async _flushQueueInternal() {
    while (this.queue.length) {
      const op = this.queue[0];
      try {
        await this._executeOp(op);
        this.queue.shift();
        await saveOutbox(this.baseUrl, this.queue);
        this.emitSync();
      } catch (error) {
        if (isRetryableSyncError(error)) {
          if (error.status === 401 && error.code === 'ADMIN_LOCKED') {
            this._blockedMessage = 'Unlock Admin while online to sync queued admin changes.';
          } else if (error.status === 401) {
            this._blockedMessage = error.message || 'The server rejected the request.';
          } else if (error.status === 423) {
            this._blockedMessage = error.message || 'Encrypted credentials are locked on the server.';
          }
          throw error;
        }
        await this._recordSyncWarning(op, error);
        this.queue.shift();
        await saveOutbox(this.baseUrl, this.queue);
        this.emitSync();
      }
    }
  }

  async _executeOp(op) {
    const payload = op.payload || {};
    switch (op.type) {
      case 'settings.update':
        return this.request('/api/settings', { method: 'PUT', body: payload.patch || {}, admin: true });
      case 'asset.create': {
        try {
          return await this.request('/api/assets', { method: 'POST', body: payload.asset, admin: true });
        } catch (error) {
          if (error.status === 409 && payload.asset?.id) {
            const existing = await this.request(`/api/assets/${encodeURIComponent(payload.asset.id)}`).catch(() => null);
            if (existing?.asset) return { asset: existing.asset };
          }
          throw error;
        }
      }
      case 'asset.update':
        return this.request(`/api/assets/${encodeURIComponent(payload.id)}`, { method: 'PUT', body: payload.patch, admin: true });
      case 'asset.delete': {
        try {
          return await this.request(`/api/assets/${encodeURIComponent(payload.id)}`, { method: 'DELETE', admin: true });
        } catch (error) {
          if (error.status === 404) return { ok: true };
          throw error;
        }
      }
      case 'assets.batch':
        return this.request('/api/assets/batch', { method: 'POST', body: { assets: payload.assets || [] }, admin: true });
      case 'assets.bulkUpdate':
        return this.request('/api/assets/bulk-update', { method: 'POST', body: { ids: payload.ids || [], patch: payload.patch || {} }, admin: true });
      case 'assets.bulkDelete':
        return this.request('/api/assets/bulk-delete', { method: 'POST', body: { ids: payload.ids || [] }, admin: true });
      case 'asset.photo.set': {
        const bytes = payload.bytes instanceof Uint8Array ? payload.bytes : new Uint8Array(payload.bytes || []);
        return this.request(`/api/assets/${encodeURIComponent(payload.id)}/photo`, {
          method: 'POST',
          body: bytes,
          headers: { 'Content-Type': payload.mime || 'image/jpeg' },
          raw: true,
          admin: true
        });
      }
      case 'asset.photo.remove': {
        try {
          return await this.request(`/api/assets/${encodeURIComponent(payload.id)}/photo`, { method: 'DELETE', admin: true });
        } catch (error) {
          if (error.status === 404) return { ok: true };
          throw error;
        }
      }
      case 'user.create':
        return this.request('/api/users', { method: 'POST', body: payload.user, admin: true });
      case 'user.update':
        return this.request(`/api/users/${encodeURIComponent(payload.id)}`, { method: 'PUT', body: payload.patch, admin: true });
      case 'user.delete': {
        try {
          return await this.request(`/api/users/${encodeURIComponent(payload.id)}`, { method: 'DELETE', admin: true });
        } catch (error) {
          if (error.status === 404) return { ok: true };
          throw error;
        }
      }
      case 'template.create':
        return this.request('/api/templates', { method: 'POST', body: payload.template, admin: true });
      case 'template.delete': {
        try {
          return await this.request(`/api/templates/${encodeURIComponent(payload.id)}`, { method: 'DELETE', admin: true });
        } catch (error) {
          if (error.status === 404) return { ok: true };
          throw error;
        }
      }
      case 'scan.create':
        return this.request('/api/scans', { method: 'POST', body: payload.scan });
      case 'scan.update':
        return this.request(`/api/scans/${encodeURIComponent(payload.id)}`, { method: 'PATCH', body: payload.patch });
      case 'action.batchComplete':
        return this.request('/api/actions/batch-complete', { method: 'POST', body: payload });
      case 'action.complete': {
        try {
          return await this.request('/api/actions/complete', { method: 'POST', body: payload });
        } catch (error) {
          if (error.status === 409 && payload.scanId) {
            const existing = await this.request(`/api/scans/${encodeURIComponent(payload.scanId)}`).catch(() => null);
            if (existing?.scan?.status === 'COMPLETED') return { asset: null, alreadyApplied: true };
            if (existing?.scan?.status === 'UNFINISHED' && existing.scan.failure_reason === 'Auto-timeout') {
              return this.request('/api/actions/complete', { method: 'POST', body: { ...payload, scanId: null } });
            }
          }
          throw error;
        }
      }
      case 'audit.add':
        return this.request('/api/audit', { method: 'POST', body: payload.entry || {}, admin: true });
      case 'import.assets':
        return this.request('/api/import', { method: 'POST', body: { assets: payload.assets || [], mode: payload.mode || 'skip' }, admin: true });
      case 'logs.clear':
        return this.request('/api/maintenance/logs/purge', { method: 'POST', body: { before: payload.beforeIso }, admin: true });
      case 'db.vacuum':
        return this.request('/api/maintenance/vacuum', { method: 'POST', body: {}, admin: true });
      case 'db.restore': {
        const bytes = payload.bytes instanceof Uint8Array ? payload.bytes : new Uint8Array(payload.bytes || []);
        return this.request('/api/restore', {
          method: 'POST',
          body: bytes,
          headers: { 'Content-Type': 'application/octet-stream' },
          admin: true
        });
      }
      default:
        throw new StoreError(`Unsupported offline operation: ${op.type}`, 'SYNC_UNSUPPORTED', 400);
    }
  }

  async _refreshSnapshotInternal() {
    try {
      const hasCachedAssets = typeof this.mirror?.listAssets === 'function' ? this.mirror.listAssets().length > 0 : false;
      const since = hasCachedAssets && this.meta?.lastSyncAt ? this.meta.lastSyncAt : '';
      const query = since ? `?limit=500&since=${encodeURIComponent(since)}` : '?limit=500';
      const data = await this.request(`/api/sync/snapshot${query}`, { admin: true });
      await this.mirror.applyRemoteSnapshot({
        delta: Boolean(data.delta),
        logsLocked: Boolean(data.logsLocked),
        assetIds: Array.isArray(data.assetIds) ? data.assetIds : undefined,
        settings: data.settings,
        assets: data.assets || [],
        users: data.users || [],
        templates: data.templates || [],
        scan_events: data.scan_events || [],
        audit_logs: data.audit_logs || []
      });
      this.settings = { ...defaultSettings(), ...(data.settings || {}) };
      this.meta = { ...this.meta, settings: this.settings };
      return true;
    } catch (error) {
      if (error.status !== 404 && error.status !== 423) throw error;
    }
    const [settingsRes, assetsRes, templatesRes] = await Promise.all([
      this.request('/api/settings'),
      this.request('/api/assets'),
      this.request('/api/templates')
    ]);
    let scansRes = null;
    let auditsRes = null;
    try {
      [scansRes, auditsRes] = await Promise.all([
        this.request('/api/scans?limit=500', { admin: true }),
        this.request('/api/audit?limit=500', { admin: true })
      ]);
    } catch (error) {
      if (!(error?.status === 401 && (error.code === 'ADMIN_LOCKED' || error.code === 'UNAUTHORIZED'))) throw error;
    }
    const settings = settingsRes.settings || settingsRes;
    const snapshot = {
      settings,
      assets: assetsRes.assets || [],
      templates: templatesRes.templates || []
    };
    if (scansRes) snapshot.scan_events = scansRes.scans || [];
    if (auditsRes) snapshot.audit_logs = auditsRes.audit || [];
    await this.mirror.applyRemoteSnapshot(snapshot);
    this.settings = { ...defaultSettings(), ...settings };
    this.meta = { ...this.meta, settings: this.settings };
    return true;
  }

  async _tryRemote(fn, fallback) {
    if (this._readyForServer()) {
      try {
        return await fn();
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    return fallback();
  }

  async refreshSettings() {
    return this._tryRemote(async () => {
      const data = await this.request('/api/settings');
      const settings = data.settings || data;
      this.settings = { ...defaultSettings(), ...settings };
      this.meta = { ...this.meta, settings: this.settings };
      await saveRemoteMeta(this.baseUrl, this.meta);
      await this.mirror.applyRemoteSnapshot({ settings });
      return this.getSettings();
    }, () => this.getSettings());
  }

  getSettings() {
    const copy = { ...this.settings };
    copy.adminPinSet = Boolean(copy.adminPinSet);
    copy.hasActiveUsers = Boolean(copy.hasActiveUsers ?? this.mirror?.getSettings?.().hasActiveUsers);
    copy.adminActor = this.adminActor ? { id: this.adminActor.id || null, name: this.adminActor.name || '' } : null;
    delete copy.adminPinHash;
    delete copy.adminPinSalt;
    return copy;
  }

  setAdminActor(actor) {
    if (actor && actor.name) {
      this.adminActor = { id: actor.id || null, name: String(actor.name).trim() };
      try { sessionStorage.setItem(`tagvouch-admin-actor:${this.baseUrl}`, JSON.stringify(this.adminActor)); } catch { /* ignore */ }
    } else {
      this.adminActor = null;
      try { sessionStorage.removeItem(`tagvouch-admin-actor:${this.baseUrl}`); } catch { /* ignore */ }
    }
    this.mirror?.setAdminActor?.(this.adminActor);
    return this.adminActor;
  }

  getAdminActor() {
    return this.adminActor ? { ...this.adminActor } : null;
  }

  async identifyAdminActor(userCode) {
    const clean = String(userCode ?? '').trim();
    if (!clean) throw new StoreError('Authorized user code is required.', 'VALIDATION', 422);
    if (this.isOnline()) {
      try {
        const data = await this.request('/api/admin/actor', { method: 'POST', body: { userCode: clean }, admin: true });
        if (data?.token) {
          this.adminToken = data.token;
          try { sessionStorage.setItem(`tagvouch-admin:${this.baseUrl}`, data.token); } catch { /* ignore */ }
        }
        const actor = this.setAdminActor(data?.actor || null);
        return { ok: true, actor };
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const res = await this.mirror.identifyAdminActor(clean);
    this.setAdminActor(res.actor);
    return res;
  }

  async updateSettings(patch) {
    const allowed = [
      'appName', 'scanTimeoutMs', 'catalogView', 'adminIdleLockMs', 'seededSampleData',
      'defaultSeriesPrefix', 'defaultSeriesDigits', 'defaultSeriesNext',
      'soundFeedback', 'appPublicUrl', 'customLabelSettings'
    ];
    const clean = {};
    for (const key of allowed) {
      if (patch && patch[key] !== undefined) clean[key] = patch[key];
    }
    if (!Object.keys(clean).length) return this.getSettings();
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/settings', { method: 'PUT', body: clean, admin: true });
        const next = data.settings || clean;
        this.settings = { ...this.settings, ...next };
        this.meta = { ...this.meta, settings: this.settings };
        await saveRemoteMeta(this.baseUrl, this.meta);
        await this.mirror.applyRemoteSnapshot({ settings: next });
        return this.getSettings();
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    await this.mirror.updateSettings(clean);
    this.settings = { ...this.settings, ...clean };
    this.meta = { ...this.meta, settings: this.settings };
    await saveRemoteMeta(this.baseUrl, this.meta);
    await this._enqueue('settings.update', { patch: clean });
    return this.getSettings();
  }

  async setAdminPin(pin) {
    if (!this.isOnline()) {
      throw new StoreError('Changing the Admin PIN requires a connection to the server.', 'OFFLINE_UNSUPPORTED', 503);
    }
    if (this.queue.length) {
      await this.syncNow();
      if (this.queue.length) {
        throw new StoreError('Sync queued changes before changing the Admin PIN.', 'SYNC_PENDING', 409);
      }
    }
    const data = await this.request('/api/admin/pin', { method: 'POST', body: { pin: pin || '' }, admin: true });
    this.settings = { ...this.settings, ...(data.settings || {}) };
    if (pin) {
      try {
        this.meta = { ...this.meta, offlinePin: await makePinRecord(String(pin)) };
      } catch { /* offline unlock stays unavailable */ }
    } else {
      this.meta = { ...this.meta, offlinePin: null };
    }
    this.meta = { ...this.meta, settings: this.settings };
    await saveRemoteMeta(this.baseUrl, this.meta);
    return this.getSettings();
  }

  async verifyAdminPin(pin, { userCode = '' } = {}) {
    const cleanCode = String(userCode ?? '').trim();
    if (this.isOnline()) {
      try {
        const body = { pin: String(pin ?? '') };
        if (cleanCode) body.userCode = cleanCode;
        const data = await this.request('/api/admin/unlock', { method: 'POST', body });
        if (data?.token) {
          this.adminToken = data.token;
          try { sessionStorage.setItem(`tagvouch-admin:${this.baseUrl}`, data.token); } catch { /* ignore */ }
          try {
            this.meta = { ...this.meta, offlinePin: await makePinRecord(String(pin ?? '')), pinGuard: null };
            await saveRemoteMeta(this.baseUrl, this.meta);
          } catch { /* offline unlock stays unavailable */ }
        }
        if (data?.actor) this.setAdminActor(data.actor);
        else if (cleanCode) this.setAdminActor(null);
        return { ok: true, actor: this.getAdminActor() };
      } catch (error) {
        if (error.code === 'PIN_LOCKED' || error.code === 'VERIFY_LOCKED' || error.status === 429) {
          return pinLockedResult(error.retryAfter || 60);
        }
        if (error.code === 'SECRETS_LOCKED' || error.status === 423) {
          return { ok: false, locked: false, message: error.message || 'Encrypted credentials could not be unlocked.' };
        }
        if (error.status === 401 || error.status === 403) {
          const remaining = Number(error.attemptsRemaining);
          return {
            ok: false,
            locked: false,
            actorError: Boolean(error.data?.actorError),
            attemptsRemaining: Number.isFinite(remaining) ? remaining : undefined,
            message: error.message || 'Incorrect Admin PIN.'
          };
        }
        if (!isNetworkError(error)) throw error;
      }
    }
    if (this.settings.adminPinSet) {
      const guard = this.meta?.pinGuard || null;
      const status = pinGuardCheck(guard);
      if (status.locked) return pinLockedResult(status.retryAfter);
      const record = this.meta?.offlinePin;
      if (!record?.hash || !record?.salt) {
        return {
          ok: false,
          locked: false,
          message: 'Offline Admin unlock is not enabled on this device yet. Connect to the server and unlock Admin once, then it will work offline.'
        };
      }
      const valid = await verifyPin(String(pin ?? ''), record.hash, record.salt);
      if (!valid) {
        const result = pinGuardRecordFailure(guard);
        this.meta = { ...this.meta, pinGuard: result.guard };
        await saveRemoteMeta(this.baseUrl, this.meta);
        if (result.locked) return pinLockedResult(result.retryAfter);
        const remaining = result.attemptsRemaining;
        return {
          ok: false,
          locked: false,
          attemptsRemaining: remaining,
          message: `Incorrect Admin PIN. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
        };
      }
      this.meta = { ...this.meta, pinGuard: null };
      await saveRemoteMeta(this.baseUrl, this.meta);
    }
    if (cleanCode) {
      try {
        const res = await this.mirror.identifyAdminActor(cleanCode);
        this.setAdminActor(res.actor);
      } catch (error) {
        return { ok: false, locked: error.status === 429, actorError: true, message: error.message || 'Authorized user code is invalid or inactive.' };
      }
    }
    return { ok: true, actor: this.getAdminActor() };
  }

  clearAdminToken() {
    this.adminToken = null;
    this.setAdminActor(null);
    try { sessionStorage.removeItem(`tagvouch-admin:${this.baseUrl}`); } catch { /* ignore */ }
  }

  async listUsers() {
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/users', { admin: true });
        const users = (data.users || []).map(hydrateUser);
        await this.mirror.applyRemoteSnapshot({ users });
        return users;
      } catch (error) {
        const adminLocked = error?.status === 401 && error.code === 'ADMIN_LOCKED';
        if (!isNetworkError(error) && !adminLocked) throw error;
      }
    }
    const users = await this.mirror.listUsers();
    return users.map((user) => isHashedUserCode(user.user_code)
      ? { ...user, user_code: '', code_unavailable: true }
      : user);
  }

  async _cacheUsers(users) {
    const current = await this.mirror.listUsers();
    const byId = new Map(current.map((user) => [user.id, user]));
    for (const user of users) byId.set(user.id, user);
    await this.mirror.applyRemoteSnapshot({ users: Array.from(byId.values()) });
  }

  async createUser(input) {
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/users', { method: 'POST', body: input, admin: true });
        const user = hydrateUser(data.user);
        await this._cacheUsers([user]);
        return user;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const user = await this.mirror.createUser(input);
    await this._enqueue('user.create', {
      user: {
        id: user.id, user_code: user.user_code, name: user.name, active: user.active,
        created_at: user.created_at, updated_at: user.updated_at
      }
    });
    return user;
  }

  async updateUser(id, patch) {
    if (this._readyForServer()) {
      try {
        const data = await this.request(`/api/users/${encodeURIComponent(id)}`, { method: 'PUT', body: patch, admin: true });
        const user = hydrateUser(data.user);
        await this._cacheUsers([user]);
        return user;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const user = await this.mirror.updateUser(id, patch);
    const clean = isHashedUserCode(user.user_code)
      ? { ...user, user_code: '', code_unavailable: true }
      : user;
    await this._enqueue('user.update', { id, patch });
    return clean;
  }

  async deleteUser(id) {
    if (this._readyForServer()) {
      try {
        await this.request(`/api/users/${encodeURIComponent(id)}`, { method: 'DELETE', admin: true });
        const users = (await this.mirror.listUsers()).filter((user) => user.id !== id);
        await this.mirror.applyRemoteSnapshot({ users });
        return true;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    await this.mirror.deleteUser(id);
    await this._enqueue('user.delete', { id });
    return true;
  }

  async verifyUserCode(code) {
    return this._tryRemote(async () => {
      try {
        const data = await this.request('/api/users/verify', { method: 'POST', body: { code } });
        return data.user ? hydrateUser(data.user) : null;
      } catch (error) {
        if (error.status === 404 || error.status === 401) return null;
        throw error;
      }
    }, () => this.mirror.verifyUserCode(code));
  }

  async listTemplates() {
    return this._tryRemote(async () => {
      const data = await this.request('/api/templates');
      const templates = data.templates || [];
      await this.mirror.applyRemoteSnapshot({ templates });
      return templates;
    }, () => this.mirror.listTemplates());
  }

  async createTemplate(input) {
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/templates', { method: 'POST', body: input, admin: true });
        const template = data.template;
        const templates = (await this.mirror.listTemplates()).filter((tpl) => tpl.id !== template.id);
        await this.mirror.applyRemoteSnapshot({ templates: [...templates, template] });
        return template;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const template = await this.mirror.createTemplate(input);
    await this._enqueue('template.create', {
      template: {
        id: template.id, name: template.name, category: template.category,
        fields: template.fields, created_at: template.created_at, updated_at: template.updated_at
      }
    });
    return template;
  }

  async deleteTemplate(id) {
    if (this._readyForServer()) {
      try {
        await this.request(`/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE', admin: true });
        const templates = (await this.mirror.listTemplates()).filter((tpl) => tpl.id !== id);
        await this.mirror.applyRemoteSnapshot({ templates });
        return true;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    await this.mirror.deleteTemplate(id);
    await this._enqueue('template.delete', { id });
    return true;
  }

  _assetPayload(asset) {
    return {
      id: asset.id,
      serial_number: asset.serial_number,
      nfc_uid: asset.nfc_uid || null,
      brand: asset.brand || '',
      model: asset.model || '',
      category: asset.category || '',
      location: asset.location || '',
      status: asset.status || 'AVAILABLE',
      checked_out_by: asset.checked_out_by ?? null,
      checked_out_at: asset.checked_out_at ?? null,
      due_date: asset.due_date ?? null,
      parent_asset_id: asset.parent_asset_id ?? null,
      purchase_date: asset.purchase_date || '',
      description: asset.description || '',
      custom_fields: asset.custom_fields && typeof asset.custom_fields === 'object' ? asset.custom_fields : {},
      last_verified_at: asset.last_verified_at ?? null,
      last_verified_by: asset.last_verified_by ?? null,
      last_verified_method: asset.last_verified_method ?? null,
      created_at: asset.created_at,
      updated_at: asset.updated_at
    };
  }

  async listAssets() {
    return this._tryRemote(async () => {
      const data = await this.request('/api/assets');
      const assets = (data.assets || []).map(hydrateAsset);
      this.mirror.upsertRemoteAssets(assets, { replace: true });
      return assets;
    }, () => this.mirror.listAssets());
  }

  async getAsset(id) {
    return this._tryRemote(async () => {
      const data = await this.request(`/api/assets/${encodeURIComponent(id)}`);
      const asset = hydrateAsset(data.asset);
      if (asset) this.mirror.upsertRemoteAssets([asset]);
      return asset;
    }, () => this.mirror.getAsset(id));
  }

  async findAssetByIdentifier(identifier) {
    return this._tryRemote(async () => {
      try {
        const data = await this.request(`/api/assets/lookup?identifier=${encodeURIComponent(identifier)}`);
        const asset = data.asset ? hydrateAsset(data.asset) : null;
        if (asset) this.mirror.upsertRemoteAssets([asset]);
        return asset;
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    }, () => this.mirror.findAssetByIdentifier(identifier));
  }

  async createAsset(input, opts = {}) {
    const audit = opts.audit !== false;
    const rawSerial = String(input?.serial_number ?? '').trim();
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/assets', { method: 'POST', body: { ...input, audit }, admin: true });
        const asset = hydrateAsset(data.asset);
        this.mirror.upsertRemoteAssets([asset]);
        if (!rawSerial || data.settings) {
          if (data.settings) {
            this.settings = { ...this.settings, ...data.settings };
            this.meta = { ...this.meta, settings: this.settings };
            await saveRemoteMeta(this.baseUrl, this.meta);
            await this.mirror.applyRemoteSnapshot({ settings: data.settings });
          } else {
            await this.refreshSettings().catch(() => {});
          }
        }
        return asset;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const prevNext = this.mirror.settings?.defaultSeriesNext;
    const asset = await this.mirror.createAsset(input, { audit });
    const nextNext = this.mirror.settings?.defaultSeriesNext;
    if (nextNext !== undefined && nextNext !== prevNext) {
      this.settings = { ...this.settings, defaultSeriesNext: nextNext };
      this.meta = { ...this.meta, settings: this.settings };
      await saveRemoteMeta(this.baseUrl, this.meta);
      await this._enqueue('settings.update', { patch: { defaultSeriesNext: nextNext } });
    }
    await this._enqueue('asset.create', { asset: this._assetPayload(asset) });
    return asset;
  }

  async updateAsset(id, patch) {
    if (this._readyForServer()) {
      try {
        const data = await this.request(`/api/assets/${encodeURIComponent(id)}`, { method: 'PUT', body: patch, admin: true });
        const asset = hydrateAsset(data.asset);
        this.mirror.upsertRemoteAssets([asset]);
        return asset;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const asset = await this.mirror.updateAsset(id, patch);
    const partialPatch = {};
    for (const [key, value] of Object.entries(patch || {})) {
      if (value !== undefined) partialPatch[key] = value;
    }
    await this._enqueue('asset.update', { id, patch: partialPatch });
    return asset;
  }

  async deleteAsset(id) {
    if (this._readyForServer()) {
      try {
        await this.request(`/api/assets/${encodeURIComponent(id)}`, { method: 'DELETE', admin: true });
        await this.mirror.deleteAsset(id);
        return true;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const ok = await this.mirror.deleteAsset(id);
    if (ok) await this._enqueue('asset.delete', { id });
    return ok;
  }

  async duplicateAsset(id, opts = {}) {
    if (this._readyForServer()) {
      try {
        const data = await this.request(`/api/assets/${encodeURIComponent(id)}/duplicate`, { method: 'POST', body: opts, admin: true });
        const asset = hydrateAsset(data.asset);
        this.mirror.upsertRemoteAssets([asset]);
        return asset;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const asset = await this.mirror.duplicateAsset(id, opts);
    await this._enqueue('asset.create', { asset: this._assetPayload(asset) });
    return asset;
  }

  async batchCreateAssets(inputs) {
    const list = Array.isArray(inputs) ? inputs : [];
    const needsSeriesRefresh = list.some((item) => !String(item?.serial_number ?? '').trim());
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/assets/batch', { method: 'POST', body: { assets: list }, admin: true });
        const assets = (data.assets || []).map(hydrateAsset);
        this.mirror.upsertRemoteAssets(assets);
        if (data.settings) {
          this.settings = { ...this.settings, ...data.settings };
          this.meta = { ...this.meta, settings: this.settings };
          await saveRemoteMeta(this.baseUrl, this.meta);
          await this.mirror.applyRemoteSnapshot({ settings: data.settings });
        } else if (needsSeriesRefresh) {
          await this.refreshSettings().catch(() => {});
        }
        return assets;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const prevNext = this.mirror.settings?.defaultSeriesNext;
    const created = await this.mirror.batchCreateAssets(list);
    const nextNext = this.mirror.settings?.defaultSeriesNext;
    if (nextNext !== undefined && nextNext !== prevNext) {
      this.settings = { ...this.settings, defaultSeriesNext: nextNext };
      this.meta = { ...this.meta, settings: this.settings };
      await saveRemoteMeta(this.baseUrl, this.meta);
      await this._enqueue('settings.update', { patch: { defaultSeriesNext: nextNext } });
    }
    await this._enqueue('assets.batch', { assets: created.map((asset) => this._assetPayload(asset)) });
    return created;
  }

  async setAssetPhoto(id, blobOrBytes, mime = 'image/jpeg') {
    const bytes = blobOrBytes instanceof Uint8Array
      ? blobOrBytes
      : new Uint8Array(await blobOrBytes.arrayBuffer());
    if (this._readyForServer()) {
      try {
        const response = await this.request(`/api/assets/${encodeURIComponent(id)}/photo`, {
          method: 'POST', body: bytes, headers: { 'Content-Type': mime }, raw: true, admin: true
        });
        const data = await response.json().catch(() => ({}));
        const asset = data.asset ? hydrateAsset(data.asset) : await this.getAsset(id);
        this.mirror.cacheAssetPhoto(id, bytes, mime);
        if (asset) this.mirror.upsertRemoteAssets([asset]);
        return asset;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const asset = await this.mirror.setAssetPhoto(id, bytes, mime);
    await this._enqueue('asset.photo.set', { id, bytes, mime });
    return asset;
  }

  async getAssetPhoto(id) {
    if (this._readyForServer()) {
      try {
        const response = await this.request(`/api/assets/${encodeURIComponent(id)}/photo`, { raw: true });
        const blob = await response.blob();
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const mime = blob.type || 'image/jpeg';
        this.mirror.cacheAssetPhoto(id, bytes, mime);
        return { blob: new Blob([bytes], { type: mime }), mime };
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const cached = this.mirror.getAssetPhoto(id);
    if (cached) return cached;
    throw new StoreError('This photo has not been cached on this device yet. It will load when the server is reachable.', 'OFFLINE_PHOTO', 404);
  }

  async removeAssetPhoto(id) {
    if (this._readyForServer()) {
      try {
        const data = await this.request(`/api/assets/${encodeURIComponent(id)}/photo`, { method: 'DELETE', admin: true });
        const asset = hydrateAsset(data.asset);
        this.mirror.upsertRemoteAssets([asset]);
        return asset;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const asset = await this.mirror.removeAssetPhoto(id);
    await this._enqueue('asset.photo.remove', { id });
    return asset;
  }

  async createScan(payload) {
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/scans', { method: 'POST', body: payload });
        this.mirror.upsertRemoteScans([data.scan]);
        return data.scan;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const scan = this.mirror.createScan(payload);
    await this._enqueue('scan.create', { scan });
    return scan;
  }

  async listPendingScans() {
    if (!this.isOnline()) return [];
    const data = await this.request('/api/scans/pending?limit=20');
    return data.scans || [];
  }

  async claimPendingScan(id) {
    if (!this.isOnline()) return { claimed: false, scan: null };
    try {
      const data = await this.request(`/api/scans/${encodeURIComponent(id)}/claim`, { method: 'POST', body: {} });
      return { claimed: true, scan: data.scan || null };
    } catch (error) {
      if (error.status === 409) return { claimed: false, scan: null };
      if (error.status === 404 && error.code === 'NOT_FOUND') {
        const scan = await this.updateScan(id, {
          status: 'COMPLETED',
          details: { external_wifi_scan: true, delivered_to_pwa: true }
        });
        return { claimed: true, scan };
      }
      throw error;
    }
  }

  async getScan(id) {
    return this._tryRemote(async () => {
      const data = await this.request(`/api/scans/${encodeURIComponent(id)}`);
      if (data.scan) this.mirror.upsertRemoteScans([data.scan]);
      return data.scan;
    }, () => this.mirror.getScan(id));
  }

  async updateScan(id, patch) {
    if (this._readyForServer()) {
      try {
        const data = await this.request(`/api/scans/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
        this.mirror.upsertRemoteScans([data.scan]);
        return data.scan;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const scan = await this.mirror.updateScan(id, patch);
    await this._enqueue('scan.update', { id, patch });
    return scan;
  }

  async listScans({ limit = 300, status = '', search = '', action = '' } = {}) {
    return this._tryRemote(async () => {
      const params = new URLSearchParams({ limit: String(limit), status, search, action });
      const data = await this.request(`/api/scans?${params.toString()}`, { admin: true });
      const scans = data.scans || [];
      if (!status && !search && !action) await this.mirror.applyRemoteSnapshot({ scan_events: scans });
      return scans;
    }, () => this.mirror.listScans({ limit, status, search, action }));
  }

  async expireStaleScans() {
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/scans/expire', { method: 'POST', body: {} });
        await this.mirror.expireStaleScans();
        return data.changed || 0;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    return this.mirror.expireStaleScans();
  }

  async addAudit(entry) {
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/audit', { method: 'POST', body: entry, admin: true });
        if (data.audit) this.mirror.upsertRemoteAudits([data.audit]);
        return data.audit;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const audit = await this.mirror.addAudit(entry);
    await this._enqueue('audit.add', { entry });
    return audit;
  }

  async listAudit({ limit = 300, action = '', search = '', from = '', to = '' } = {}) {
    return this._tryRemote(async () => {
      const params = new URLSearchParams({ limit: String(limit), action, search, from, to });
      const data = await this.request(`/api/audit?${params.toString()}`, { admin: true });
      const audits = data.audit || [];
      if (!action && !search && !from && !to) await this.mirror.applyRemoteSnapshot({ audit_logs: audits });
      return audits;
    }, () => this.mirror.listAudit({ limit, action, search, from, to }));
  }

  async bulkUpdateAssets(ids, patch) {
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/assets/bulk-update', { method: 'POST', body: { ids, patch }, admin: true });
        const assets = (data.assets || []).map(hydrateAsset);
        if (assets.length) this.mirror.upsertRemoteAssets(assets);
        return { assets, count: data.count ?? assets.length };
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const result = await this.mirror.bulkUpdateAssets(ids, patch);
    await this._enqueue('assets.bulkUpdate', { ids, patch });
    return result;
  }

  async bulkDeleteAssets(ids) {
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/assets/bulk-delete', { method: 'POST', body: { ids }, admin: true });
        await this.mirror.bulkDeleteAssets(ids);
        return { deleted: data.deleted || ids, count: data.count ?? (data.deleted?.length || 0) };
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const result = await this.mirror.bulkDeleteAssets(ids);
    if (result.count > 0) await this._enqueue('assets.bulkDelete', { ids: result.deleted });
    return result;
  }

  async listAssetHistory(assetId, { limit = 30 } = {}) {
    return this._tryRemote(async () => {
      const data = await this.request(`/api/assets/${encodeURIComponent(assetId)}/history?limit=${encodeURIComponent(limit)}`, { admin: true });
      return data.history || [];
    }, () => this.mirror.listAssetHistory(assetId, { limit }));
  }

  async batchCompleteActions(payload) {
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/actions/batch-complete', { method: 'POST', body: payload });
        const succeeded = (data.succeeded || []).map((entry) => ({
          asset: entry.asset ? hydrateAsset(entry.asset) : null,
          scan: entry.scan || null,
          audit: entry.audit || null
        }));
        const assets = succeeded.map((s) => s.asset).filter(Boolean);
        const scans = succeeded.map((s) => s.scan).filter(Boolean);
        const audits = succeeded.map((s) => s.audit).filter(Boolean);
        if (assets.length) this.mirror.upsertRemoteAssets(assets);
        if (scans.length) this.mirror.upsertRemoteScans(scans);
        if (audits.length) this.mirror.upsertRemoteAudits(audits);
        return {
          action: data.action,
          user: data.user ? hydrateUser(data.user) : null,
          succeeded,
          failed: data.failed || [],
          total: data.total ?? ((data.succeeded?.length || 0) + (data.failed?.length || 0))
        };
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const result = await this.mirror.batchCompleteActions(payload);
    await this._enqueue('action.batchComplete', payload);
    return result;
  }

  async completeAction(payload) {
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/actions/complete', { method: 'POST', body: payload });
        const result = {
          asset: data.asset ? hydrateAsset(data.asset) : null,
          user: data.user ? hydrateUser(data.user) : null,
          scan: data.scan || null,
          audit: data.audit || null
        };
        if (result.asset) this.mirror.upsertRemoteAssets([result.asset]);
        if (result.scan) this.mirror.upsertRemoteScans([result.scan]);
        if (result.audit) this.mirror.upsertRemoteAudits([result.audit]);
        return result;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const result = await this.mirror.completeAction(payload);
    const performedAt = result.audit?.created_at || result.scan?.completed_at || nowIso();
    await this._enqueue('action.complete', {
      ...payload,
      scanId: payload.scanId || result.scan?.id || null,
      performedAt
    });
    return result;
  }

  async getDashboardStats() {
    return this._tryRemote(async () => {
      const data = await this.request('/api/dashboard');
      return data.stats;
    }, () => this.mirror.getDashboardStats());
  }

  async getStorageStats() {
    return this._tryRemote(async () => {
      const data = await this.request('/api/storage', { admin: true });
      return data.stats;
    }, () => this.mirror.getStorageStats());
  }

  async exportDatabase() {
    return this._tryRemote(async () => {
      const response = await this.request('/api/backup', { raw: true, admin: true });
      return new Uint8Array(await response.arrayBuffer());
    }, () => this.mirror.exportDatabase());
  }

  async restoreDatabase(bytes) {
    if (this.queue.length) {
      throw new StoreError('Sync pending offline changes before restoring a database.', 'SYNC_PENDING', 409);
    }
    if (this._readyForServer()) {
      try {
        const response = await this.request('/api/restore', {
          method: 'POST',
          body: bytes,
          raw: true,
          admin: true,
          headers: { 'Content-Type': 'application/octet-stream' }
        });
        const result = await response.json();
        await this._refreshSnapshotInternal();
        return result;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const check = validateSqliteBytes(bytes);
    if (!check.valid) throw new StoreError(check.error, 'INVALID_DATABASE', 422);
    const result = await this.mirror.restoreDatabase(bytes);
    await this._enqueue('db.restore', { bytes });
    return result;
  }

  async restoreFromFile(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return this.restoreDatabase(bytes);
  }

  async createLogArchive(beforeIso) {
    return this._tryRemote(async () => {
      const data = await this.request(`/api/maintenance/logs/archive?before=${encodeURIComponent(beforeIso)}`, { admin: true });
      return {
        scans: data.scan_events || [],
        audits: data.audit_logs || [],
        beforeIso
      };
    }, () => this.mirror.createLogArchive(beforeIso));
  }

  async clearLogsBefore(beforeIso) {
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/maintenance/logs/purge', { method: 'POST', body: { before: beforeIso }, admin: true });
        const result = { deletedScans: data.deleted_scans || 0, deletedAudits: data.deleted_audit_logs || 0 };
        await this.mirror.clearLogsBefore(beforeIso);
        return result;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const result = await this.mirror.clearLogsBefore(beforeIso);
    await this._enqueue('logs.clear', { beforeIso });
    return result;
  }

  async vacuum() {
    if (this._readyForServer()) {
      try {
        await this.request('/api/maintenance/vacuum', { method: 'POST', body: {}, admin: true });
        return true;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    await this.mirror.vacuum();
    await this._enqueue('db.vacuum', {});
    return true;
  }

  async exportAssets(format = 'csv') {
    return this._tryRemote(async () => {
      const response = await this.request(`/api/export?format=${encodeURIComponent(format)}`, { raw: true, admin: true });
      return response.text();
    }, () => this.mirror.exportAssets(format));
  }

  async importAssets(assetsInput, { mode = 'skip' } = {}) {
    const list = Array.isArray(assetsInput) ? assetsInput : [];
    if (this._readyForServer()) {
      try {
        const data = await this.request('/api/import', { method: 'POST', body: { assets: list, mode }, admin: true });
        await this._refreshSnapshotInternal().catch(() => {});
        return data.result;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const beforeSerials = new Set((await this.mirror.listAssets()).map((asset) => String(asset.serial_number || '').toLowerCase()));
    const result = await this.mirror.importAssets(list, { mode });
    const afterAssets = await this.mirror.listAssets();
    const newBySerial = new Map();
    for (const asset of afterAssets) {
      const key = String(asset.serial_number || '').toLowerCase();
      if (!beforeSerials.has(key)) newBySerial.set(key, asset);
    }
    const queued = list.map((input) => {
      const key = String(input?.serial_number || '').toLowerCase();
      const created = newBySerial.get(key);
      return created ? this._assetPayload(created) : input;
    });
    await this._enqueue('import.assets', { assets: queued, mode });
    return result;
  }

  async testConnection() {
    try {
      const data = await this.request('/api/health', { timeoutMs: 6000 });
      return { ok: Boolean(data?.ok), message: `Connected to TagVouch server${data?.version ? ` v${data.version}` : ''}.` };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }

  supportsFileLink() { return false; }
  async unlinkFile() {}

  async persistNow() {
    if (this.mirror) await this.mirror.persistNow();
  }

  startEventStream({ onEvent, onStatus } = {}) {
    this.stopEventStream();
    if (typeof fetch !== 'function' || typeof ReadableStream === 'undefined' || isStaticPagesHost(this.baseUrl)) {
      onStatus?.(false);
      return;
    }
    this._sseActive = true;
    const run = async () => {
      let backoff = 1500;
      while (this._sseActive) {
        const controller = new AbortController();
        this._sseController = controller;
        try {
          const response = await fetch(`${this.baseUrl}/api/events`, {
            method: 'GET',
            headers: { 'X-API-Key': this.apiKey, Accept: 'text/event-stream' },
            signal: controller.signal
          });
          if (!response.ok || !response.body) {
            onStatus?.(false);
            throw new Error(`SSE HTTP ${response.status}`);
          }
          backoff = 1500;
          onStatus?.(true);
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let eventName = 'message';
          while (this._sseActive) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buffer.indexOf('\n\n')) !== -1) {
              const block = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              const lines = block.split('\n');
              const dataLines = [];
              eventName = 'message';
              for (const rawLine of lines) {
                const line = rawLine.replace(/\r$/, '');
                if (!line || line.startsWith(':')) continue;
                if (line.startsWith('event:')) eventName = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
              }
              if (dataLines.length) {
                let parsed = {};
                try { parsed = JSON.parse(dataLines.join('\n')); } catch { parsed = {}; }
                onEvent?.({ type: eventName, data: parsed });
              }
            }
          }
        } catch {
          onStatus?.(false);
        } finally {
          onStatus?.(false);
          if (this._sseController === controller) this._sseController = null;
        }
        if (!this._sseActive) break;
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(30000, backoff * 2);
      }
    };
    run().catch(() => {});
  }

  stopEventStream() {
    this._sseActive = false;
    if (this._sseController) {
      try { this._sseController.abort(); } catch { /* ignore */ }
      this._sseController = null;
    }
  }

  async getAdminOps() {
    return this.request('/api/admin/ops', { admin: true });
  }

  async updateAdminOps(patch) {
    return this.request('/api/admin/ops', { method: 'PUT', body: patch, admin: true });
  }

  async createServerBackup() {
    return this.request('/api/admin/backups/create', { method: 'POST', body: {}, admin: true });
  }

  async downloadServerBackup(filename) {
    const res = await this.request(`/api/admin/backups/${encodeURIComponent(filename)}`, { raw: true, admin: true });
    return res.blob();
  }

  async restoreServerBackup(filename) {
    const res = await this.request(`/api/admin/backups/${encodeURIComponent(filename)}/restore`, { method: 'POST', body: {}, admin: true });
    await this._refreshSnapshotInternal().catch(() => {});
    return res;
  }

  async testWebhook() {
    return this.request('/api/admin/webhooks/test', { method: 'POST', body: {}, admin: true });
  }

  async sendOverdueDigest() {
    return this.request('/api/admin/webhooks/overdue-digest', { method: 'POST', body: {}, admin: true });
  }

  async dispose() {
    this.stopEventStream();
    if (this.mirror) await this.mirror.dispose();
  }
}
