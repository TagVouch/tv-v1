import { StoreError, duplicateAssetDraft } from './store.js';
import { defaultSettings, hydrateAsset, hydrateUser } from './schema.js';
import { pinLockedResult } from './auth.js';

function trimSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

export class RemoteStore {
  constructor({ baseUrl, apiKey }) {
    this.mode = 'remote';
    this.baseUrl = trimSlash(baseUrl);
    this.apiKey = String(apiKey || '');
    this.adminToken = null;
    this.settings = { ...defaultSettings(), adminPinSet: false };
    this.syncState = 'online';
    this.onSyncChange = null;
    try {
      this.adminToken = sessionStorage.getItem(`tagvouch-admin:${this.baseUrl}`) || null;
    } catch { /* ignore */ }
  }

  async request(path, { method = 'GET', body, headers = {}, raw = false, admin = false, signal } = {}) {
    const finalHeaders = { 'X-API-Key': this.apiKey, ...headers };
    if (admin && this.adminToken) finalHeaders['X-Admin-Token'] = this.adminToken;
    let payload = body;
    if (body !== undefined && body !== null && !(body instanceof Blob) && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer) && typeof body !== 'string') {
      finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json';
      payload = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, { method, headers: finalHeaders, body: payload, signal });
    } catch (error) {
      const wrapped = new StoreError(`Cannot reach the TagVouch server at ${this.baseUrl}.`, 'NETWORK', 0);
      wrapped.cause = error;
      this.emitSync('offline');
      throw wrapped;
    }
    this.emitSync('online');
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

  emitSync(state) {
    this.syncState = state;
    if (typeof this.onSyncChange === 'function') this.onSyncChange(this.getState());
  }

  async init() {
    const health = await this.request('/api/health');
    if (!health || !health.ok) throw new StoreError('Server health check failed.', 'HEALTH', 503);
    await this.refreshSettings();
    await this.expireStaleScans().catch(() => 0);
    return this;
  }

  getState() {
    return { mode: 'remote', label: 'Remote Server', sync: this.syncState, baseUrl: this.baseUrl, linked: false, fileName: null };
  }

  supportsFileLink() { return false; }
  async unlinkFile() {}

  async testConnection() {
    try {
      const data = await this.request('/api/health');
      return { ok: Boolean(data?.ok), message: `Connected to TagVouch server${data?.version ? ` v${data.version}` : ''}.` };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }

  async refreshSettings() {
    const data = await this.request('/api/settings');
    this.settings = { ...defaultSettings(), ...(data.settings || data) };
    return this.getSettings();
  }

  getSettings() {
    const copy = { ...this.settings };
    copy.adminPinSet = Boolean(copy.adminPinSet);
    delete copy.adminPinHash;
    delete copy.adminPinSalt;
    return copy;
  }

  async updateSettings(patch) {
    const data = await this.request('/api/settings', { method: 'PUT', body: patch, admin: true });
    this.settings = { ...this.settings, ...(data.settings || {}) };
    return this.getSettings();
  }

  async setAdminPin(pin) {
    const data = await this.request('/api/admin/pin', { method: 'POST', body: { pin: pin || '' }, admin: true });
    this.settings = { ...this.settings, ...(data.settings || {}) };
    return this.getSettings();
  }

  async verifyAdminPin(pin) {
    try {
      const data = await this.request('/api/admin/unlock', { method: 'POST', body: { pin: String(pin ?? '') } });
      if (data?.token) {
        this.adminToken = data.token;
        try { sessionStorage.setItem(`tagvouch-admin:${this.baseUrl}`, data.token); } catch { /* ignore */ }
      }
      return { ok: true };
    } catch (error) {
      if (error.code === 'PIN_LOCKED' || error.status === 429) {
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
          attemptsRemaining: Number.isFinite(remaining) ? remaining : undefined,
          message: error.message || 'Incorrect Admin PIN.'
        };
      }
      throw error;
    }
  }

  clearAdminToken() {
    this.adminToken = null;
    try { sessionStorage.removeItem(`tagvouch-admin:${this.baseUrl}`); } catch { /* ignore */ }
  }

  async listUsers() {
    const data = await this.request('/api/users', { admin: true });
    return (data.users || []).map(hydrateUser);
  }

  async createUser(input) {
    const data = await this.request('/api/users', { method: 'POST', body: input, admin: true });
    return hydrateUser(data.user);
  }

  async updateUser(id, patch) {
    const data = await this.request(`/api/users/${encodeURIComponent(id)}`, { method: 'PUT', body: patch, admin: true });
    return hydrateUser(data.user);
  }

  async deleteUser(id) {
    await this.request(`/api/users/${encodeURIComponent(id)}`, { method: 'DELETE', admin: true });
    return true;
  }

  async verifyUserCode(code) {
    try {
      const data = await this.request('/api/users/verify', { method: 'POST', body: { code } });
      return data.user ? hydrateUser(data.user) : null;
    } catch (error) {
      if (error.status === 404 || error.status === 401) return null;
      throw error;
    }
  }

  async listTemplates() {
    const data = await this.request('/api/templates');
    return data.templates || [];
  }

  async createTemplate(input) {
    const data = await this.request('/api/templates', { method: 'POST', body: input, admin: true });
    return data.template;
  }

  async deleteTemplate(id) {
    await this.request(`/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE', admin: true });
    return true;
  }

  async listAssets() {
    const data = await this.request('/api/assets');
    return (data.assets || []).map(hydrateAsset);
  }

  async getAsset(id) {
    const data = await this.request(`/api/assets/${encodeURIComponent(id)}`);
    return hydrateAsset(data.asset);
  }

  async findAssetByIdentifier(identifier) {
    try {
      const data = await this.request(`/api/assets/lookup?identifier=${encodeURIComponent(identifier)}`);
      return data.asset ? hydrateAsset(data.asset) : null;
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  async createAsset(input, opts = {}) {
    const data = await this.request('/api/assets', { method: 'POST', body: { ...input, audit: opts.audit !== false }, admin: true });
    return hydrateAsset(data.asset);
  }

  async updateAsset(id, patch) {
    const data = await this.request(`/api/assets/${encodeURIComponent(id)}`, { method: 'PUT', body: patch, admin: true });
    return hydrateAsset(data.asset);
  }

  async deleteAsset(id) {
    await this.request(`/api/assets/${encodeURIComponent(id)}`, { method: 'DELETE', admin: true });
    return true;
  }

  async duplicateAsset(id, opts = {}) {
    const data = await this.request(`/api/assets/${encodeURIComponent(id)}/duplicate`, { method: 'POST', body: opts, admin: true });
    return hydrateAsset(data.asset);
  }

  async batchCreateAssets(inputs) {
    const data = await this.request('/api/assets/batch', { method: 'POST', body: { assets: inputs }, admin: true });
    return (data.assets || []).map(hydrateAsset);
  }

  async setAssetPhoto(id, blobOrBytes, mime = 'image/jpeg') {
    const blob = blobOrBytes instanceof Blob ? blobOrBytes : new Blob([blobOrBytes], { type: mime });
    const response = await this.request(`/api/assets/${encodeURIComponent(id)}/photo`, {
      method: 'POST', body: blob, headers: { 'Content-Type': mime }, raw: true, admin: true
    });
    const data = await response.json().catch(() => ({}));
    return data.asset ? hydrateAsset(data.asset) : this.getAsset(id);
  }

  async getAssetPhoto(id) {
    const response = await this.request(`/api/assets/${encodeURIComponent(id)}/photo`, { raw: true });
    const blob = await response.blob();
    return { blob, mime: blob.type || 'image/jpeg' };
  }

  async removeAssetPhoto(id) {
    const data = await this.request(`/api/assets/${encodeURIComponent(id)}/photo`, { method: 'DELETE', admin: true });
    return hydrateAsset(data.asset);
  }

  async createScan(payload) {
    const data = await this.request('/api/scans', { method: 'POST', body: payload });
    return data.scan;
  }

  async getScan(id) {
    const data = await this.request(`/api/scans/${encodeURIComponent(id)}`);
    return data.scan;
  }

  async updateScan(id, patch) {
    const data = await this.request(`/api/scans/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
    return data.scan;
  }

  async listScans({ limit = 300, status = '', search = '', action = '' } = {}) {
    const params = new URLSearchParams({ limit: String(limit), status, search, action });
    const data = await this.request(`/api/scans?${params.toString()}`);
    return data.scans || [];
  }

  async expireStaleScans() {
    const data = await this.request('/api/scans/expire', { method: 'POST', body: {} });
    return data.changed || 0;
  }

  async addAudit(entry) {
    const data = await this.request('/api/audit', { method: 'POST', body: entry });
    return data.audit;
  }

  async listAudit({ limit = 300, action = '', search = '', from = '', to = '' } = {}) {
    const params = new URLSearchParams({ limit: String(limit), action, search, from, to });
    const data = await this.request(`/api/audit?${params.toString()}`);
    return data.audit || [];
  }

  async completeAction(payload) {
    const data = await this.request('/api/actions/complete', { method: 'POST', body: payload });
    return {
      asset: data.asset ? hydrateAsset(data.asset) : null,
      user: data.user ? hydrateUser(data.user) : null,
      scan: data.scan || null,
      audit: data.audit || null
    };
  }

  async getDashboardStats() {
    const data = await this.request('/api/dashboard');
    return data.stats;
  }

  async getStorageStats() {
    const data = await this.request('/api/storage');
    return data.stats;
  }

  async exportDatabase() {
    const response = await this.request('/api/backup', { raw: true });
    return new Uint8Array(await response.arrayBuffer());
  }

  async restoreDatabase(bytes) {
    const response = await this.request('/api/restore', {
      method: 'POST', body: bytes, raw: true, admin: true,
      headers: { 'Content-Type': 'application/octet-stream' }
    });
    const result = await response.json();
    await this.refreshSettings().catch(() => {});
    return result;
  }

  async restoreFromFile(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return this.restoreDatabase(bytes);
  }

  async createLogArchive(beforeIso) {
    const data = await this.request(`/api/maintenance/logs/archive?before=${encodeURIComponent(beforeIso)}`, { admin: true });
    return {
      scans: data.scan_events || [],
      audits: data.audit_logs || [],
      beforeIso
    };
  }

  async clearLogsBefore(beforeIso) {
    const data = await this.request('/api/maintenance/logs/purge', { method: 'POST', body: { before: beforeIso }, admin: true });
    return { deletedScans: data.deleted_scans || 0, deletedAudits: data.deleted_audit_logs || 0 };
  }

  async vacuum() {
    await this.request('/api/maintenance/vacuum', { method: 'POST', body: {}, admin: true });
    return true;
  }

  async exportAssets(format = 'csv') {
    const response = await this.request(`/api/export?format=${encodeURIComponent(format)}`, { raw: true });
    return response.text();
  }

  async importAssets(assetsInput, { mode = 'skip' } = {}) {
    const data = await this.request('/api/import', { method: 'POST', body: { assets: assetsInput, mode }, admin: true });
    return data.result;
  }

  async dispose() {}
}
