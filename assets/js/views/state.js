import {
  ACTION_LABELS, SCAN_METHOD_LABELS, SCAN_STATUS_LABELS, STATUS_BADGES,
  STATUS_LABELS, capacityOptions
} from '../core/schema.js';
import {
  assetDisplayName, findScannableDuplicates, isAssetOverdue, isVerifiedToday,
  allocateSeriesSerials
} from '../core/store.js';
import { esc, qs, qsa, formatDate, formatDateTime, timeAgo } from '../ui/dom.js';
import { icon, logoSvg } from '../ui/icons.js';

export const state = {
  store: null,
  settings: {},
  assets: [],
  users: [],
  templates: [],
  view: 'client',
  clientTab: 'catalog',
  adminTab: 'catalog',
  filters: { search: '', category: '', status: '', signedOutOnly: false, verifiedToday: false, overdueOnly: false, sort: 'serial_asc', view: 'grid' },
  selectedIds: [],
  adminUnlocked: false,
  logsTab: 'scans',
  logsFilter: { search: '', status: '', action: '' },
  logData: { scans: [], audits: [] },
  storageStats: null,
  dashboard: null,
  recentAudit: [],
  onboarding: null,
  assetForm: null,
  userForm: null,
  verifyFlow: null,
  unknownTag: null,
  importPreview: null,
  directProof: null,
  activeScanner: null,
  installPrompt: null,
  bootError: null,
  debugTag: null,
  writer: { format: 'json', capacity: 'NTAG213' },
  labels: {
    presetId: 'medium-18',
    codeStyle: 'both',
    payloadMode: 'serial',
    search: '',
    selectedIds: [],
    customSpec: { width: 2.25, height: 1.25, unit: 'in', showAppName: true, showCategory: true, showLocation: true }
  },
  lastStationResult: null,
  duplicateInfo: new Map(),
  highlightAssetId: null
};

export const photoCache = new Map();

export const ROLE_KEY = 'tagvouch.rememberRole';
export const THEME_KEY = 'tagvouch.theme';
export const UPDATE_CHECK_KEY = 'tagvouch.updateChecked';
// Keep in sync with CACHE_VERSION in sw.js; the query string bypasses stale CDN copies of sw.js.
export const APP_SHELL_VERSION = 'tagvouch-v37';
export const AMAZON_AFFILIATE_TAG = 'jonesckevin-20';

export function amazonTagSearchUrl(capacityId = state.writer?.capacity) {
  const options = capacityOptions();
  const cap = options.find((c) => c.id === capacityId) || options[0];
  const label = String(cap?.label || 'NFC').replace(/\s*\([^)]*\)/g, '').trim();
  return `https://www.amazon.com/s?k=${encodeURIComponent(`${label} NFC tags`)}&tag=${AMAZON_AFFILIATE_TAG}`;
}

export function peekNextSeriesSerial(settings = state.settings, assets = state.assets) {
  try {
    const used = new Set((assets || []).map((a) => String(a?.serial_number || '').trim().toLowerCase()).filter(Boolean));
    const { serials } = allocateSeriesSerials(settings || {}, 1, used);
    return serials[0] || 'TV-0001';
  } catch {
    return 'TV-0001';
  }
}

export function getRememberedRole() {
  try {
    const role = localStorage.getItem(ROLE_KEY);
    return role === 'client' || role === 'admin' || role === 'scan' ? role : null;
  } catch { return null; }
}

export function setRememberedRole(role) {
  try {
    if (role) localStorage.setItem(ROLE_KEY, role);
    else localStorage.removeItem(ROLE_KEY);
  } catch { /* ignore */ }
}

export function getStoredTheme() {
  try {
    const theme = localStorage.getItem(THEME_KEY);
    return theme === 'light' || theme === 'dark' ? theme : null;
  } catch { return null; }
}

export function resolveTheme(preference) {
  if (preference === 'light' || preference === 'dark') return preference;
  try {
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch { return 'light'; }
}

export function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function themeToggleHtml(compact = true) {
  const dark = currentTheme() === 'dark';
  const title = dark ? 'Switch to light mode' : 'Switch to dark mode';
  const label = dark ? 'Light mode' : 'Dark mode';
  return `<button type="button" class="icon-btn theme-toggle${compact ? '' : ' theme-toggle-labeled'}" data-action="toggle-theme"${compact ? '' : ' data-theme-label="1"'} title="${title}" aria-label="${title}">${icon(dark ? 'sun' : 'moon', 16)}${compact ? '' : `<span>${label}</span>`}</button>`;
}

export function syncThemeToggleButtons() {
  const dark = currentTheme() === 'dark';
  const title = dark ? 'Switch to light mode' : 'Switch to dark mode';
  const label = dark ? 'Light mode' : 'Dark mode';
  qsa('[data-action="toggle-theme"]').forEach((btn) => {
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.innerHTML = `${icon(dark ? 'sun' : 'moon', 16)}${btn.dataset.themeLabel === '1' ? `<span>${label}</span>` : ''}`;
  });
}

export function applyTheme(theme) {
  const resolved = resolveTheme(theme);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  const meta = qs('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0b1220' : '#4f46e5');
  syncThemeToggleButtons();
  return resolved;
}

export function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
  applyTheme(next);
}

export function initTheme() {
  applyTheme(getStoredTheme() || resolveTheme(null));
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener?.('change', () => {
    if (!getStoredTheme()) applyTheme(resolveTheme(null));
  });
}

export function parseRoute() {
  const parts = (location.hash || '#/client/catalog').replace(/^#\/?/, '').split('/').filter(Boolean);
  const first = parts[0] || 'client';
  if (first === 'admin') {
    const raw = parts[1] || 'catalog';
    const legacyMap = { dashboard: 'catalog', writer: 'provision', logs: 'activity', database: 'activity' };
    const mapped = legacyMap[raw] || raw;
    const tab = ['catalog', 'provision', 'users', 'activity'].includes(mapped) ? mapped : 'catalog';
    return { view: 'admin', adminTab: tab, clientTab: 'catalog' };
  }
  if (first === 'scan' || first === 'station') {
    const scanTarget = parts.length > 1 ? decodeURIComponent(parts.slice(1).join('/')).trim() : '';
    return { view: 'scan', clientTab: 'catalog', adminTab: state.adminTab || 'catalog', scanTarget };
  }
  return { view: 'client', clientTab: 'catalog', adminTab: state.adminTab || 'catalog', scanTarget: '' };
}

export function navigate(hash, fallbackRender = null) {
  if (location.hash === hash) {
    if (typeof fallbackRender === 'function') fallbackRender();
  } else {
    location.hash = hash;
  }
}

export function applyManifest(appName) {
  try {
    document.title = appName || 'TagVouch Inventory';
  } catch { /* static manifest remains usable */ }
}

export function isStandaloneDisplay() {
  return Boolean(window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true);
}

export function updateInstallButton() {
  const btn = qs('#install-app-btn');
  if (!btn) return;
  btn.hidden = isStandaloneDisplay();
  btn.title = state.installPrompt
    ? 'Install TagVouch as an app'
    : 'Open the browser menu and choose Install or Apps';
}

export function evictPhotoCache(assetId, keepKey = null) {
  for (const [key, entry] of photoCache.entries()) {
    if (entry?.assetId !== assetId || key === keepKey) continue;
    if (entry.url) URL.revokeObjectURL(entry.url);
    photoCache.delete(key);
  }
}

export function clearPhotoCache() {
  for (const entry of photoCache.values()) {
    if (entry?.url) URL.revokeObjectURL(entry.url);
  }
  photoCache.clear();
}

export async function photoUrlFor(asset) {
  if (!asset?.has_photo) {
    if (asset?.id) evictPhotoCache(asset.id);
    return null;
  }
  const key = `${asset.id}|${asset.updated_at || ''}|${asset.photo_mime || ''}`;
  if (photoCache.has(key)) return photoCache.get(key).url;
  try {
    const result = await state.store.getAssetPhoto(asset.id);
    if (!result?.blob) return null;
    const url = URL.createObjectURL(result.blob);
    photoCache.set(key, { url, assetId: asset.id });
    evictPhotoCache(asset.id, key);
    return url;
  } catch {
    return null;
  }
}

export async function hydratePhotos(root) {
  const nodes = qsa('[data-photo-asset]', root);
  for (const node of nodes) {
    const id = node.dataset.photoAsset;
    const key = node.dataset.photoKey || '';
    const asset = state.assets.find((a) => a.id === id) || { id, has_photo: true, updated_at: key };
    if (!node.isConnected) continue;
    const url = await photoUrlFor(asset);
    if (!node.isConnected) continue;
    if (url) {
      node.innerHTML = `<img src="${url}" alt="${esc(assetDisplayName(asset))}">`;
    } else {
      node.title = 'Photo is not cached on this device yet.';
      if (node.classList.contains('asset-photo')) node.innerHTML = assetPhotoPlaceholder(asset);
      else node.textContent = assetInitials(asset);
    }
  }
}

export async function refreshAssets() {
  if (!state.store) return;
  state.settings = state.store.getSettings();
  state.assets = await state.store.listAssets();
  state.duplicateInfo = findScannableDuplicates(state.assets);
  if (!state.settings.adminPinSet && state.view === 'admin') state.adminUnlocked = true;
  if (!state.filters.view) state.filters.view = state.settings.catalogView || 'grid';
}

export async function refreshUsers() {
  state.users = await state.store.listUsers();
}

export async function refreshTemplates() {
  state.templates = await state.store.listTemplates();
}

export function duplicateFieldsLabel(info) {
  if (!info?.fields?.length) return '';
  return info.fields
    .map((field) => field === 'serial' ? 'serial number' : 'NFC UID')
    .join(' and ');
}

export function duplicateBadgesHtml(asset) {
  const info = state.duplicateInfo?.get(asset.id);
  if (!info) return '';
  return `<span class="badge badge-danger duplicate-flag" title="Another item uses the same scannable value. Edit this item to make it unique.">${icon('warning', 11)} Duplicate ${esc(duplicateFieldsLabel(info))} – fix needed</span>`;
}

export function assetItemClass(asset, baseClass) {
  const classes = [baseClass];
  if (state.duplicateInfo?.has(asset.id)) classes.push('asset-duplicate');
  if (state.highlightAssetId === asset.id) classes.push('asset-highlight');
  return classes.join(' ');
}

export function duplicateBannerHtml() {
  const count = state.duplicateInfo?.size || 0;
  if (!count) return '';
  return `<div class="scan-banner danger duplicate-banner">${icon('warning', 18)} <span><strong>Duplicate scannable fields need fixing:</strong> ${count} item${count === 1 ? '' : 's'} share a serial number or NFC UID. Scanning those values is ambiguous – edit the highlighted item${count === 1 ? '' : 's'} to make them unique.</span></div>`;
}

export function scrollToHighlightedAsset() {
  const id = state.highlightAssetId;
  if (!id) return;
  setTimeout(() => {
    const escaped = globalThis.CSS?.escape ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
    const el = qs(`[data-action="open-item"][data-id="${escaped}"]`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 60);
}

export function statusBadge(status) {
  return `<span class="badge ${STATUS_BADGES[status] || 'badge-muted'}">${esc(STATUS_LABELS[status] || status)}</span>`;
}

export function scanStatusBadge(status) {
  const cls = status === 'COMPLETED' ? 'badge-success'
    : status === 'PENDING' ? 'badge-primary'
      : status === 'UNFINISHED' ? 'badge-warning'
        : status === 'UNAUTHORIZED_ATTEMPT' ? 'badge-danger'
          : status === 'MISMATCH' ? 'badge-danger' : 'badge-muted';
  return `<span class="badge ${cls}">${esc(SCAN_STATUS_LABELS[status] || status)}</span>`;
}

export function actionLabel(action) {
  return ACTION_LABELS[action] || String(action || '').replaceAll('_', ' ');
}

export function methodLabel(method) {
  return SCAN_METHOD_LABELS[method] || method || 'Manual';
}

export function assetInitials(asset) {
  return (assetDisplayName(asset) || '?').slice(0, 2).toUpperCase();
}

export function assetPhotoPlaceholder(asset) {
  return `<div class="asset-photo-placeholder">${icon('tag', 28)}<span>${esc(assetInitials(asset))}</span></div>`;
}

export function verifiedBadgeHtml(asset) {
  if (!asset.last_verified_at) return '<span class="badge badge-muted">Not yet verified</span>';
  if (isVerifiedToday(asset)) return '<span class="badge badge-verified">✓ Verified today</span>';
  return `<span class="badge badge-muted">✓ Verified ${esc(timeAgo(asset.last_verified_at))}</span>`;
}

export function checkedOutByHtml(asset) {
  if (asset.status !== 'SIGNED_OUT') return '';
  const parts = [];
  if (asset.checked_out_by) {
    const title = asset.checked_out_at ? `Checked out ${formatDateTime(asset.checked_out_at)}` : 'Checked out';
    parts.push(`<span class="checked-out-by" title="${esc(title)}">${icon('user', 12)} Checked out to <strong>${esc(asset.checked_out_by)}</strong></span>`);
  }
  if (asset.due_date) {
    const overdue = isAssetOverdue(asset);
    const label = `Due ${formatDate(asset.due_date)}`;
    parts.push(
      overdue
        ? `<span class="badge badge-overdue" title="${esc(label)}">${icon('calendar', 11)} Overdue (${esc(asset.due_date)})</span>`
        : `<span class="due-meta" title="Return due date">${icon('calendar', 12)} ${esc(label)}</span>`
    );
  }
  return parts.join(' ');
}

export function customRowHtml(key = '', value = '') {
  return `<div class="custom-field-row"><input class="form-input custom-key" placeholder="Field name" value="${esc(key)}"><input class="form-input custom-value" placeholder="Value" value="${esc(value)}"><button type="button" class="icon-btn" data-action="remove-custom-row" title="Remove field">${icon('trash', 14)}</button></div>`;
}

export function collectCustomFields(containerId) {
  const root = qs(`#${containerId}`);
  const out = {};
  if (!root) return out;
  qsa('.custom-field-row', root).forEach((row) => {
    const key = String(qs('.custom-key', row)?.value || '').trim();
    const value = String(qs('.custom-value', row)?.value || '').trim();
    if (key) out[key] = value;
  });
  return out;
}

export function safeName(value) {
  return String(value || 'tagvouch').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'tagvouch';
}

export function storagePillHtml() {
  if (!state.store) return '';
  const info = state.store.getState();
  const pending = Number(info.pending || 0);
  const offline = info.sync === 'error' || info.sync === 'offline';
  let syncLabel;
  if (info.mode === 'local') {
    syncLabel = info.sync === 'saving' ? 'Saving…' : info.sync === 'error' ? 'Save error' : info.needsFilePermission ? 'Relink file' : info.linked ? `Linked: ${info.fileName}` : 'Saved';
  } else if (info.sync === 'syncing') {
    syncLabel = 'Syncing…';
  } else if (info.sync === 'offline') {
    syncLabel = pending ? `Offline · ${pending} queued` : 'Offline · cached';
  } else if (info.sync === 'error') {
    syncLabel = pending ? `Sync blocked · ${pending} queued` : 'Sync issue';
  } else {
    syncLabel = pending ? `Connected · ${pending} queued` : 'Connected';
  }
  const title = [info.label, syncLabel, info.lastSyncAt ? `Last sync ${formatDateTime(info.lastSyncAt)}` : ''].filter(Boolean).join(' · ');
  return `<span class="storage-pill ${offline ? 'offline' : ''}" id="storage-pill" title="${esc(title)}"><span class="dot"></span>${esc(info.mode === 'local' ? 'Local' : 'Remote')} · ${esc(syncLabel)}</span>`;
}

export function offlineBannerHtml() {
  if (!state.store || state.store.mode !== 'remote') return '';
  const info = state.store.getState();
  const pending = Number(info.pending || 0);
  const offline = info.sync === 'offline';
  const error = info.syncError || '';
  if (!offline && !pending && !error) return '';
  let bannerClass = 'info';
  let message = '';
  if (error) {
    bannerClass = 'danger';
    message = `${error}${pending ? ` ${pending} change${pending === 1 ? '' : 's'} queued.` : ''}`;
  } else if (offline) {
    bannerClass = 'warning';
    message = pending
      ? `Offline – ${pending} change${pending === 1 ? '' : 's'} queued. Scans and edits work locally and sync automatically when the server is reachable.`
      : `Offline – showing cached inventory${info.lastSyncAt ? ` from ${formatDateTime(info.lastSyncAt)}` : ''}. Scans and edits work locally and sync automatically when the server is reachable.`;
  } else if (pending) {
    message = `${pending} change${pending === 1 ? '' : 's'} waiting to sync.`;
  }
  return `<div style="width:100%;max-width:1200px;margin:0 auto;padding:10px 16px 0"><div class="scan-banner ${bannerClass}">${icon(error ? 'warning' : 'info', 16)} <span class="grow">${esc(message)}</span><button type="button" class="btn btn-secondary btn-sm" data-action="sync-now">${icon('refresh', 14)} Sync now</button>${info.syncWarnings || error ? `<button type="button" class="btn btn-ghost btn-sm" data-action="dismiss-sync-errors">Dismiss</button>` : ''}</div></div>`;
}

export function offlineBannerSlotHtml() {
  if (!state.store || state.store.mode !== 'remote') return '';
  return `<div id="offline-banner-slot">${offlineBannerHtml()}</div>`;
}

export function renderHeader() {
  const isAdmin = state.view === 'admin';
  const isScan = state.view === 'scan';
  const roleLabel = isAdmin ? 'Admin' : isScan ? 'Scan Station' : 'Client';
  const roleBadge = isAdmin ? 'badge-primary' : isScan ? 'badge-info' : 'badge-success';
  const locked = isAdmin && state.settings.adminPinSet && state.adminUnlocked;
  const actor = state.settings?.adminActor || state.store?.getAdminActor?.() || null;
  const showActorChip = isAdmin && state.adminUnlocked && (actor?.name || state.settings?.hasActiveUsers);
  return `
    <header class="app-header">
      <div class="header-inner">
        <div class="brand">
          <span class="brand-mark">${logoSvg(36)}</span>
          <div class="brand-text">
            <div class="brand-title">
              <h1>${esc(state.settings.appName || 'TagVouch')}</h1>
              <span class="badge ${roleBadge}">${roleLabel}</span>
            </div>
            <div class="brand-sub">${storagePillHtml()}</div>
          </div>
        </div>
        <div class="header-actions">
          ${showActorChip ? `<button type="button" class="btn btn-outline btn-sm actor-chip" data-action="admin-switch-actor" title="Switch acting admin user">${icon('user', 13)} <span class="btn-label">${esc(actor?.name || 'Identify User')}</span></button>` : ''}
          ${themeToggleHtml(true)}
          ${locked ? `<button type="button" class="icon-btn" data-action="admin-lock" title="Lock admin view">${icon('lock', 16)}</button>` : ''}
          ${isStandaloneDisplay() ? '' : `<button type="button" id="install-app-btn" class="icon-btn install-btn" data-action="install-app" title="Install TagVouch as an app">${icon('install', 16)}<span class="btn-label">Install App</span></button>`}
          <button type="button" class="btn btn-outline btn-sm" data-action="open-role-screen" title="Switch Role" aria-label="Switch Role">${icon('users', 14)} <span class="btn-label">Switch Role</span></button>
          <button type="button" class="btn btn-primary btn-sm" data-action="open-scanner">${icon('scan', 15)} <span class="btn-label">Scan</span></button>
        </div>
      </div>
    </header>
  `;
}

export function renderFooter() {
  return `
    <footer class="app-footer">
      <div class="footer-inner">
        <a class="footer-link" href="https://github.com/jonesckevin/TagVouch" target="_blank" rel="noopener noreferrer" title="TagVouch on GitHub">${icon('github', 15)} <span>jonesckevin/TagVouch</span></a>
        <span class="footer-name">TagVouch</span>
        <span class="footer-version">v1.0.0</span>
      </div>
    </footer>
  `;
}

export function infoTip(text) {
  const value = String(text ?? '').trim();
  if (!value) return '';
  return `<span class="info-tip" tabindex="0" role="note" aria-label="${esc(value)}" data-tooltip="${esc(value)}">${icon('info', 13)}</span>`;
}

let tooltipEl = null;
let tooltipTarget = null;

function ensureTooltip() {
  if (!tooltipEl) {
    tooltipEl = document.createElement('div');
    tooltipEl.id = 'tv-tooltip';
    tooltipEl.className = 'tooltip-bubble';
    tooltipEl.setAttribute('role', 'tooltip');
    tooltipEl.hidden = true;
    document.body.appendChild(tooltipEl);
  }
  return tooltipEl;
}

function showInfoTip(target) {
  const text = target?.getAttribute('data-tooltip');
  if (!text) return;
  const el = ensureTooltip();
  tooltipTarget = target;
  el.textContent = text;
  el.hidden = false;
  const margin = 8;
  const gap = 7;
  const trigger = target.getBoundingClientRect();
  const bubble = el.getBoundingClientRect();
  const maxLeft = Math.max(margin, window.innerWidth - bubble.width - margin);
  const left = Math.min(Math.max(trigger.left, margin), maxLeft);
  let top = trigger.bottom + gap;
  if (top + bubble.height > window.innerHeight - margin) {
    top = Math.max(margin, trigger.top - bubble.height - gap);
  }
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
}

function hideInfoTip() {
  if (!tooltipTarget) return;
  tooltipTarget = null;
  if (tooltipEl) tooltipEl.hidden = true;
}

export function bindInfoTips() {
  document.addEventListener('pointerover', (event) => {
    const tip = event.target.closest?.('.info-tip');
    if (tip && event.pointerType !== 'touch') showInfoTip(tip);
  });
  document.addEventListener('pointerout', (event) => {
    const tip = event.target.closest?.('.info-tip');
    if (tip && tip === tooltipTarget && !tip.contains(event.relatedTarget)) hideInfoTip();
  });
  document.addEventListener('focusin', (event) => {
    const tip = event.target.closest?.('.info-tip');
    if (tip) showInfoTip(tip);
  });
  document.addEventListener('focusout', (event) => {
    const tip = event.target.closest?.('.info-tip');
    if (tip && tip === tooltipTarget) hideInfoTip();
  });
  document.addEventListener('click', (event) => {
    const tip = event.target.closest?.('.info-tip');
    if (!tip) { hideInfoTip(); return; }
    if (tooltipTarget !== tip) showInfoTip(tip);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideInfoTip();
  });
  window.addEventListener('scroll', hideInfoTip, true);
  window.addEventListener('resize', hideInfoTip);
}
