import {
  ACTION_LABELS, ASSET_STATUSES, SCAN_METHOD_LABELS, SCAN_STATUS_LABELS, STATUS_BADGES,
  STATUS_LABELS, capacityOptions, hydrateAsset, newId, normalizeNfcUid, nowIso
} from './core/schema.js';
import {
  StoreError, incrementSerial, duplicateAssetDraft, matchesIdentifier, isVerifiedToday,
  assetDisplayName, assetMatchesSearch, findScannableDuplicates
} from './core/store.js';
import { buildTagPayload, parseTagPayload } from './core/payload.js';
import { evaluateCapacity, NDEF_CAPACITIES } from './core/ndef.js';
import { isNfcSupported, NfcScanner, parseNfcEvent, inspectNfcEvent, writeNfcTag, friendlyNfcError } from './core/nfc.js';
import { isCameraScanSupported, BarcodeScanner, friendlyCameraError } from './core/barcode.js';
import { WedgeListener } from './core/wedge.js';
import { processPhotoFile } from './core/photo.js';
import { assetsToCsv, assetsToJson, csvToAssets, jsonToAssets } from './core/csv.js';
import { buildBackupFilename, buildLogArchive, downloadBlob, formatBytes, timestampSlug } from './core/backup.js';
import { loadConfig, saveConfig, remoteConfig, localConfig, openStore } from './core/storage-manager.js';
import { LocalStore } from './core/local-store.js';
import { RemoteStore } from './core/remote-store.js';
import { esc, qs, qsa, toast, openModal, closeModal, confirmDialog, formatDateTime, formatDate, timeAgo, debounce } from './ui/dom.js';
import { icon, logoSvg } from './ui/icons.js';

const state = {
  store: null,
  settings: {},
  assets: [],
  users: [],
  templates: [],
  view: 'client',
  clientTab: 'catalog',
  adminTab: 'catalog',
  filters: { search: '', category: '', status: '', signedOutOnly: false, verifiedToday: false, view: 'grid' },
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
  lastStationResult: null,
  duplicateInfo: new Map(),
  highlightAssetId: null
};

const photoCache = new Map();
let idleTimer = null;
let staleScanTimer = null;
let activeModalCleanup = null;
let pinLockTimer = null;
let pinLockUntil = 0;
let externalScanTimer = null;
const processedExternalScans = new Set();

const ROLE_KEY = 'tagvouch.rememberRole';
const THEME_KEY = 'tagvouch.theme';
const UPDATE_CHECK_KEY = 'tagvouch.updateChecked';
// Keep in sync with CACHE_VERSION in sw.js; the query string bypasses stale CDN copies of sw.js.
const APP_SHELL_VERSION = 'tagvouch-v33';
const AMAZON_AFFILIATE_TAG = 'jonesckevin-20';

function amazonTagSearchUrl(capacityId = state.writer?.capacity) {
  const options = capacityOptions();
  const cap = options.find((c) => c.id === capacityId) || options[0];
  const label = String(cap?.label || 'NFC').replace(/\s*\([^)]*\)/g, '').trim();
  return `https://www.amazon.com/s?k=${encodeURIComponent(`${label} NFC tags`)}&tag=${AMAZON_AFFILIATE_TAG}`;
}

function getRememberedRole() {
  try {
    const role = localStorage.getItem(ROLE_KEY);
    return role === 'client' || role === 'admin' || role === 'scan' ? role : null;
  } catch { return null; }
}

function setRememberedRole(role) {
  try {
    if (role) localStorage.setItem(ROLE_KEY, role);
    else localStorage.removeItem(ROLE_KEY);
  } catch { /* ignore */ }
}

function getStoredTheme() {
  try {
    const theme = localStorage.getItem(THEME_KEY);
    return theme === 'light' || theme === 'dark' ? theme : null;
  } catch { return null; }
}

function resolveTheme(preference) {
  if (preference === 'light' || preference === 'dark') return preference;
  try {
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch { return 'light'; }
}

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function themeToggleHtml(compact = true) {
  const dark = currentTheme() === 'dark';
  const title = dark ? 'Switch to light mode' : 'Switch to dark mode';
  const label = dark ? 'Light mode' : 'Dark mode';
  return `<button type="button" class="icon-btn theme-toggle${compact ? '' : ' theme-toggle-labeled'}" data-action="toggle-theme"${compact ? '' : ' data-theme-label="1"'} title="${title}" aria-label="${title}">${icon(dark ? 'sun' : 'moon', 16)}${compact ? '' : `<span>${label}</span>`}</button>`;
}

function syncThemeToggleButtons() {
  const dark = currentTheme() === 'dark';
  const title = dark ? 'Switch to light mode' : 'Switch to dark mode';
  const label = dark ? 'Light mode' : 'Dark mode';
  qsa('[data-action="toggle-theme"]').forEach((btn) => {
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.innerHTML = `${icon(dark ? 'sun' : 'moon', 16)}${btn.dataset.themeLabel === '1' ? `<span>${label}</span>` : ''}`;
  });
}

function applyTheme(theme) {
  const resolved = resolveTheme(theme);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  const meta = qs('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0b1220' : '#4f46e5');
  syncThemeToggleButtons();
  return resolved;
}

function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
  applyTheme(next);
}

function initTheme() {
  applyTheme(getStoredTheme() || resolveTheme(null));
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener?.('change', () => {
    if (!getStoredTheme()) applyTheme(resolveTheme(null));
  });
}

function parseRoute() {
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
    return { view: 'scan', clientTab: 'catalog', adminTab: state.adminTab || 'catalog' };
  }
  return { view: 'client', clientTab: 'catalog', adminTab: state.adminTab || 'catalog' };
}

function navigate(hash) {
  if (location.hash === hash) renderApp();
  else location.hash = hash;
}

function applyManifest(appName) {
  try {
    document.title = appName || 'TagVouch Inventory';
  } catch { /* static manifest remains usable */ }
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    let alreadyChecked = false;
    try { alreadyChecked = sessionStorage.getItem(UPDATE_CHECK_KEY) === '1'; } catch { /* ignore */ }
    if (alreadyChecked && navigator.serviceWorker.controller) return;
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      reloading = true;
      window.location.reload();
    });
    const registration = await navigator.serviceWorker.register(`./sw.js?v=${encodeURIComponent(APP_SHELL_VERSION)}`, { updateViaCache: 'none' });
    if (alreadyChecked) return;
    try { sessionStorage.setItem(UPDATE_CHECK_KEY, '1'); } catch { /* ignore */ }
    const requestActivation = () => {
      if (registration.waiting) registration.waiting.postMessage({ type: 'SKIP_WAITING' });
    };
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      if (!worker) return;
      if (worker.state === 'installed') requestActivation();
      else worker.addEventListener('statechange', () => {
        if (worker.state === 'installed') requestActivation();
      });
    });
    if (registration.waiting) requestActivation();
    if (registration.installing) {
      const worker = registration.installing;
      if (worker.state === 'installed') requestActivation();
      else worker.addEventListener('statechange', () => {
        if (worker.state === 'installed') requestActivation();
      });
    }
    await registration.update();
  } catch { /* PWA install may still be available */ }
}

function isStandaloneDisplay() {
  return Boolean(window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true);
}

function bindInstallPrompt() {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    state.installPrompt = event;
    updateInstallButton();
  });
  window.addEventListener('appinstalled', () => {
    state.installPrompt = null;
    toast('TagVouch installed.', 'success');
    updateInstallButton();
  });
}

function updateInstallButton() {
  const btn = qs('#install-app-btn');
  if (!btn) return;
  btn.hidden = isStandaloneDisplay();
  btn.title = state.installPrompt
    ? 'Install TagVouch as an app'
    : 'Open the browser menu and choose Install or Apps';
}

function showInstallHelp() {
  openModal({
    title: 'Install TagVouch',
    size: 'sm',
    body: `
      <div class="panel mb-3"><div class="panel-body">
        <p class="mb-3">TagVouch can be installed as an app for a separate window, offline use, and quick launching.</p>
        <div class="form-label">Microsoft Edge</div>
        <p class="small mb-3">Open <strong>Settings and more (...) → Apps → Install TagVouch</strong>, or use the install icon in the address bar.</p>
        <div class="form-label">Google Chrome</div>
        <p class="small mb-3">Open <strong>Customize and control (...) → Cast, save, and share → Install TagVouch</strong>, or use the install icon in the address bar.</p>
        <p class="small muted">Installation requires HTTPS or localhost and PWA criteria to be satisfied. Plain HTTP LAN addresses cannot be installed.</p>
      </div></div>
    `,
    footer: '<button type="button" class="btn btn-primary" data-action="close-modal">Close</button>'
  });
}

function storagePillHtml() {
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

function offlineBannerHtml() {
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
      ? `Offline — ${pending} change${pending === 1 ? '' : 's'} queued. Scans and edits work locally and sync automatically when the server is reachable.`
      : `Offline — showing cached inventory${info.lastSyncAt ? ` from ${formatDateTime(info.lastSyncAt)}` : ''}. Scans and edits work locally and sync automatically when the server is reachable.`;
  } else if (pending) {
    message = `${pending} change${pending === 1 ? '' : 's'} waiting to sync.`;
  }
  return `<div style="width:100%;max-width:1200px;margin:0 auto;padding:10px 16px 0"><div class="scan-banner ${bannerClass}">${icon(error ? 'warning' : 'info', 16)} <span class="grow">${esc(message)}</span><button type="button" class="btn btn-secondary btn-sm" data-action="sync-now">${icon('refresh', 14)} Sync now</button>${info.syncWarnings || error ? `<button type="button" class="btn btn-ghost btn-sm" data-action="dismiss-sync-errors">Dismiss</button>` : ''}</div></div>`;
}

function offlineBannerSlotHtml() {
  if (!state.store || state.store.mode !== 'remote') return '';
  return `<div id="offline-banner-slot">${offlineBannerHtml()}</div>`;
}

function applyStoreSyncState() {
  if (!state.store) return;
  state.store.onSyncChange = () => {
    const pill = qs('#storage-pill');
    if (pill) pill.outerHTML = storagePillHtml();
    const slot = qs('#offline-banner-slot');
    if (slot) slot.innerHTML = offlineBannerHtml();
  };
}

async function syncRemoteNow({ manual = false } = {}) {
  if (!state.store || typeof state.store.syncNow !== 'function') return false;
  let changed = false;
  try {
    changed = await state.store.syncNow();
  } catch {
    changed = false;
  }
  if (changed) {
    await refreshAssets();
    const modalOpen = Boolean(qs('#modal-root .modal-backdrop'));
    if (!modalOpen) await renderApp();
    else if (state.view === 'client' || (state.view === 'admin' && state.adminTab === 'catalog')) renderCatalogResultsOnly();
  } else {
    const pill = qs('#storage-pill');
    if (pill) pill.outerHTML = storagePillHtml();
    const slot = qs('#offline-banner-slot');
    if (slot) slot.innerHTML = offlineBannerHtml();
  }
  const info = state.store.getState();
  if (info.syncError && /Unlock Admin/i.test(info.syncError) && state.adminUnlocked && state.settings.adminPinSet) {
    state.adminUnlocked = false;
    state.store.clearAdminToken?.();
    if (state.view === 'admin') await renderApp();
    else toast('Admin unlock is required to sync queued admin changes. Switch to Admin View and unlock while online.', 'warning', 6000);
  }
  if (manual) {
    if (info.pending) {
      toast(`Still ${info.pending} change${info.pending === 1 ? '' : 's'} queued${info.syncError ? ` — ${info.syncError}` : '.'}`, 'warning', 5000);
    } else if (info.sync === 'offline') {
      toast('Still offline — changes remain saved on this device.', 'warning');
    } else {
      toast('Synced with server.', 'success');
    }
  }
  return changed;
}

let offlineWatchersInstalled = false;
function installOfflineWatchers() {
  if (offlineWatchersInstalled) return;
  offlineWatchersInstalled = true;
  window.addEventListener('online', () => {
    if (state.store?.mode === 'remote') syncRemoteNow().catch(() => {});
  });
  window.addEventListener('offline', () => {
    if (state.store?.mode === 'remote') state.store.handleBrowserOffline?.();
  });
  setInterval(() => {
    if (state.store?.mode !== 'remote' || document.hidden || typeof state.store.syncNow !== 'function') return;
    const info = state.store.getState();
    if (info.pending > 0 || info.sync === 'offline' || info.sync === 'error') {
      syncRemoteNow().catch(() => {});
    }
  }, 30000);
}

function evictPhotoCache(assetId, keepKey = null) {
  for (const [key, entry] of photoCache.entries()) {
    if (entry?.assetId !== assetId || key === keepKey) continue;
    if (entry.url) URL.revokeObjectURL(entry.url);
    photoCache.delete(key);
  }
}

function clearPhotoCache() {
  for (const entry of photoCache.values()) {
    if (entry?.url) URL.revokeObjectURL(entry.url);
  }
  photoCache.clear();
}

async function photoUrlFor(asset) {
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

async function hydratePhotos(root) {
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

async function refreshAssets() {
  if (!state.store) return;
  state.settings = state.store.getSettings();
  state.assets = await state.store.listAssets();
  state.duplicateInfo = findScannableDuplicates(state.assets);
  if (!state.settings.adminPinSet && state.view === 'admin') state.adminUnlocked = true;
  if (!state.filters.view) state.filters.view = state.settings.catalogView || 'grid';
}

function duplicateFieldsLabel(info) {
  if (!info?.fields?.length) return '';
  return info.fields
    .map((field) => field === 'serial' ? 'serial number' : 'NFC UID')
    .join(' and ');
}

function duplicateBadgesHtml(asset) {
  const info = state.duplicateInfo?.get(asset.id);
  if (!info) return '';
  return `<span class="badge badge-danger duplicate-flag" title="Another item uses the same scannable value. Edit this item to make it unique.">${icon('warning', 11)} Duplicate ${esc(duplicateFieldsLabel(info))} — fix needed</span>`;
}

function assetItemClass(asset, baseClass) {
  const classes = [baseClass];
  if (state.duplicateInfo?.has(asset.id)) classes.push('asset-duplicate');
  if (state.highlightAssetId === asset.id) classes.push('asset-highlight');
  return classes.join(' ');
}

function duplicateBannerHtml() {
  const count = state.duplicateInfo?.size || 0;
  if (!count) return '';
  return `<div class="scan-banner danger duplicate-banner">${icon('warning', 18)} <span><strong>Duplicate scannable fields need fixing:</strong> ${count} item${count === 1 ? '' : 's'} share a serial number or NFC UID. Scanning those values is ambiguous — edit the highlighted item${count === 1 ? '' : 's'} to make them unique.</span></div>`;
}

function scrollToHighlightedAsset() {
  const id = state.highlightAssetId;
  if (!id) return;
  setTimeout(() => {
    const escaped = globalThis.CSS?.escape ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
    const el = qs(`[data-action="open-item"][data-id="${escaped}"]`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 60);
}

function statusBadge(status) {
  return `<span class="badge ${STATUS_BADGES[status] || 'badge-muted'}">${esc(STATUS_LABELS[status] || status)}</span>`;
}

function scanStatusBadge(status) {
  const cls = status === 'COMPLETED' ? 'badge-success'
    : status === 'PENDING' ? 'badge-primary'
      : status === 'UNFINISHED' ? 'badge-warning'
        : status === 'UNAUTHORIZED_ATTEMPT' ? 'badge-danger'
          : status === 'MISMATCH' ? 'badge-danger' : 'badge-muted';
  return `<span class="badge ${cls}">${esc(SCAN_STATUS_LABELS[status] || status)}</span>`;
}

function actionLabel(action) {
  return ACTION_LABELS[action] || String(action || '').replaceAll('_', ' ');
}

function methodLabel(method) {
  return SCAN_METHOD_LABELS[method] || method || 'Manual';
}

function infoTip(text) {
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

function bindInfoTips() {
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

function assetInitials(asset) {
  return (assetDisplayName(asset) || '?').slice(0, 2).toUpperCase();
}

function assetPhotoPlaceholder(asset) {
  return `<div class="asset-photo-placeholder">${icon('tag', 28)}<span>${esc(assetInitials(asset))}</span></div>`;
}

function renderHeader() {
  const isAdmin = state.view === 'admin';
  const isScan = state.view === 'scan';
  const roleLabel = isAdmin ? 'Admin' : isScan ? 'Scan Station' : 'Client';
  const roleBadge = isAdmin ? 'badge-primary' : isScan ? 'badge-info' : 'badge-success';
  const locked = isAdmin && state.settings.adminPinSet && state.adminUnlocked;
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

function renderFooter() {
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

function checkedOutByHtml(asset) {
  if (asset.status !== 'SIGNED_OUT' || !asset.checked_out_by) return '';
  const title = asset.checked_out_at ? `Checked out ${formatDateTime(asset.checked_out_at)}` : 'Checked out';
  return `<span class="checked-out-by" title="${esc(title)}">${icon('user', 12)} Checked out to <strong>${esc(asset.checked_out_by)}</strong></span>`;
}

function renderScanStationView() {
  const last = state.lastStationResult;
  return `
    <div class="view stack">
      <section class="panel hero-scan station-hero">
        <div class="hero-head">
          <div>
            <h2>Scan Station — Check In / Check Out ${infoTip("Focused scanning for signing items in and out. After a scan, TagVouch checks the item out when available or checks it in when signed out — then asks for the user code.")}</h2>
          </div>
          <button type="button" class="btn btn-sm btn-ghost" data-action="open-scanner">${icon('scan', 14)} All scan options</button>
        </div>
        <div class="hero-actions">
          <button type="button" class="btn btn-primary btn-lg station-scan-btn" data-action="open-scanner" data-scan-tab="nfc">${icon('nfc', 26)} Sense NFC / RFID Tag</button>
          <button type="button" class="btn btn-success btn-lg station-scan-btn" data-action="open-scanner" data-scan-tab="camera">${icon('camera', 26)} Scan Barcode / QR</button>
        </div>
        <form class="wedge-inline" data-form="client-wedge-form">
          <input id="client-wedge-input" class="form-input mono" placeholder="USB / Bluetooth keyboard-wedge RFID or Barcode scanner (press Enter)…" autocomplete="off">
          <button type="submit" class="btn btn-dark">${icon('keyboard', 15)} Scan</button>
        </form>
      </section>
      ${last ? `
      <section class="panel station-result">
        <div class="panel-body flex items-center gap-3 wrap">
          <div class="station-result-icon">${icon('check', 20)}</div>
          <div class="grow">
            <div class="station-result-title">${esc(actionLabel(last.action))} complete — <span class="mono">${esc(last.serial)}</span></div>
            <div class="small muted">${last.name ? `Authorized by ${esc(last.name)}` : 'Completed'}${last.at ? ` · ${esc(formatDateTime(last.at))}` : ''}${last.uid ? ` · NFC UID <span class="mono">${esc(last.uid)}</span>` : ''}</div>
          </div>
          <button type="button" class="btn btn-primary" data-action="open-scanner">${icon('scan', 15)} Scan Next Item</button>
        </div>
      </section>` : ''}
    </div>
  `;
}

function renderClientView() {
  return `
    <div class="view stack">
      <section class="panel hero-scan">
        <div class="hero-head">
          <div>
            <h2>Physical Scan — Prove Presence, Sign Out, or Return ${infoTip("Direct scans immediately verify physical presence. Clicking an item below requires scanning it to prove it's there.")}</h2>
          </div>
          <button type="button" class="btn btn-sm btn-ghost" data-action="open-scanner">${icon('scan', 14)} All scan options</button>
        </div>
        <div class="hero-actions">
          <button type="button" class="btn btn-primary btn-lg" data-action="open-scanner" data-scan-tab="nfc">${icon('nfc', 18)} Sense NFC / RFID Tag</button>
          <button type="button" class="btn btn-success btn-lg" data-action="open-scanner" data-scan-tab="camera">${icon('camera', 18)} Scan Barcode / QR</button>
        </div>
        <form class="wedge-inline" data-form="client-wedge-form">
          <input id="client-wedge-input" class="form-input mono" placeholder="USB / Bluetooth keyboard-wedge RFID or Barcode scanner (press Enter)…" autocomplete="off">
          <button type="submit" class="btn btn-dark">${icon('keyboard', 15)} Scan</button>
        </form>
      </section>
      <div class="section-head">
        <h2>Asset Catalog ${infoTip("Browse, search, and act on inventory with fresh physical-presence proof.")}</h2>
      </div>
      ${renderCatalog('client')}
    </div>
  `;
}

function getFilteredAssets() {
  const f = state.filters;
  return state.assets.filter((asset) => {
    if (f.signedOutOnly && asset.status !== 'SIGNED_OUT') return false;
    if (f.verifiedToday && !isVerifiedToday(asset)) return false;
    if (f.status && asset.status !== f.status) return false;
    if (f.category && asset.category !== f.category) return false;
    if (f.search && !assetMatchesSearch(asset, f.search)) return false;
    return true;
  });
}

function renderCatalog(mode) {
  const f = state.filters;
  const isAdmin = mode === 'admin';
  const categories = Array.from(new Set(state.assets.map((a) => a.category).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  const signedOutCount = state.assets.filter((a) => a.status === 'SIGNED_OUT').length;
  const verifiedCount = state.assets.filter((a) => isVerifiedToday(a)).length;
  const hasFilters = f.search || f.category || f.status || f.signedOutOnly || f.verifiedToday;
  return `
    <div class="catalog-controls">
      <div class="catalog-top-row">
        <div class="filter-pills">
          <button type="button" class="pill ${!f.signedOutOnly && !f.verifiedToday ? 'active' : ''}" data-action="filter-pill" data-filter="all"><span>All</span><span class="pill-count">${state.assets.length}</span></button>
          <button type="button" class="pill pill-alert ${f.signedOutOnly ? 'active' : ''}" data-action="filter-pill" data-filter="signed_out">${icon('logout', 14)} <span>Signed Out</span><span class="pill-count">${signedOutCount}</span></button>
          <button type="button" class="pill pill-verify ${f.verifiedToday ? 'active' : ''}" data-action="filter-pill" data-filter="verified_today">${icon('verify', 14)} <span>Verified Today</span><span class="pill-count">${verifiedCount}</span></button>
          ${hasFilters ? `<button type="button" class="btn btn-ghost btn-sm" data-action="clear-filters">Clear filters</button>` : ''}
        </div>
        <div class="catalog-actions">
          <button type="button" class="btn btn-sm ${f.view === 'grid' ? 'btn-primary' : 'btn-outline'}" data-action="set-catalog-view" data-view="grid">${icon('grid', 14)} Grid</button>
          <button type="button" class="btn btn-sm ${f.view === 'list' ? 'btn-primary' : 'btn-outline'}" data-action="set-catalog-view" data-view="list">${icon('list', 14)} List</button>
          ${isAdmin ? `<button type="button" class="btn btn-sm btn-success" data-action="add-asset">${icon('plus', 14)} Add Asset</button>` : ''}
        </div>
      </div>
      <div class="catalog-filter-row">
        <div class="search-wrap">
          <span class="search-icon">${icon('search', 16)}</span>
          <input class="form-input" id="catalog-search" type="search" placeholder="Search serial, brand, model, location, custom fields…" value="${esc(f.search)}" autocomplete="off">
        </div>
        <select class="form-select" id="catalog-category" aria-label="Category filter">
          <option value="">All categories</option>
          ${categories.map((cat) => `<option value="${esc(cat)}" ${f.category === cat ? 'selected' : ''}>${esc(cat)}</option>`).join('')}
        </select>
        <select class="form-select" id="catalog-status" aria-label="Status filter">
          <option value="">All statuses</option>
          ${ASSET_STATUSES.map((s) => `<option value="${s}" ${f.status === s ? 'selected' : ''}>${esc(STATUS_LABELS[s])}</option>`).join('')}
        </select>
      </div>
    </div>
    <div id="catalog-results"></div>
  `;
}

function verifiedBadgeHtml(asset) {
  if (!asset.last_verified_at) return '<span class="badge badge-muted">Not yet verified</span>';
  if (isVerifiedToday(asset)) return '<span class="badge badge-verified">✓ Verified today</span>';
  return `<span class="badge badge-muted">✓ Verified ${esc(timeAgo(asset.last_verified_at))}</span>`;
}

function assetQuickActionsHtml(asset, isAdmin) {
  if (isAdmin) {
    return `
      <button type="button" class="btn btn-sm btn-outline" data-action="edit-asset" data-id="${esc(asset.id)}">${icon('edit', 13)} Edit</button>
      <button type="button" class="btn btn-sm btn-ghost" data-action="duplicate-asset" data-id="${esc(asset.id)}" title="Duplicate with incremented serial number">+SN</button>
      <button type="button" class="btn btn-sm btn-rose-soft" data-action="delete-asset" data-id="${esc(asset.id)}" title="Delete asset">${icon('trash', 13)} Del</button>`;
  }
  const checkout = asset.status === 'SIGNED_OUT'
    ? `<button type="button" class="btn btn-sm btn-success" data-action="item-action" data-action-name="CHECK_IN" data-id="${esc(asset.id)}" data-proof="0">Check In</button>`
    : `<button type="button" class="btn btn-sm btn-primary" data-action="item-action" data-action-name="CHECK_OUT" data-id="${esc(asset.id)}" data-proof="0">Check Out</button>`;
  return `${checkout}<button type="button" class="btn btn-sm btn-outline" data-action="item-action" data-action-name="VERIFY" data-id="${esc(asset.id)}" data-proof="0">Verify</button>`;
}

function renderCatalogResultsHtml() {
  const filtered = getFilteredAssets();
  const isAdmin = state.view === 'admin';
  const banner = duplicateBannerHtml();
  if (!filtered.length) {
    return `${banner}<div class="empty-state"><div class="empty-icon">${icon('tag', 24)}</div><h3>No assets match</h3><p>${state.assets.length ? 'Try clearing filters or searching a different serial number.' : 'Add your first asset from Admin → Inventory Manager or Provision & Write Tag.'}</p>${(state.filters.search || state.filters.category || state.filters.status || state.filters.signedOutOnly || state.filters.verifiedToday) ? `<button type="button" class="btn btn-secondary" data-action="clear-filters">Clear filters</button>` : ''}</div>`;
  }
  if (state.filters.view === 'list') {
    return `${banner}<div class="asset-list">${filtered.map((asset) => `
        <div class="${assetItemClass(asset, 'asset-row')}" data-action="open-item" data-id="${esc(asset.id)}" role="button" tabindex="0">
          <div class="asset-row-photo" ${asset.has_photo ? `data-photo-asset="${esc(asset.id)}" data-photo-key="${esc(asset.updated_at || '')}"` : ''}>${asset.has_photo ? '' : assetInitials(asset)}</div>
          <div class="asset-row-main">
            <div class="asset-row-title"><strong>${esc(assetDisplayName(asset))}</strong> ${statusBadge(asset.status)} ${checkedOutByHtml(asset)} ${duplicateBadgesHtml(asset)} ${verifiedBadgeHtml(asset)}</div>
            <div class="asset-row-sub"><span class="mono">${esc(asset.serial_number)}</span>${asset.category ? ` · ${esc(asset.category)}` : ''}${asset.location ? ` · ${esc(asset.location)}` : ''}${asset.brand || asset.model ? ` · ${esc([asset.brand, asset.model].filter(Boolean).join(' '))}` : ''}</div>
              <div class="asset-row-sub"><span class="muted">NFC UID</span> <span class="mono">${esc(asset.nfc_uid || 'Not associated')}</span></div>
          </div>
          <div class="asset-row-actions">
            <div class="asset-card-actions">${assetQuickActionsHtml(asset, isAdmin)}</div>
          </div>
        </div>`).join('')}</div>`;
  }
  return `${banner}<div class="asset-grid">${filtered.map((asset) => `
    <div class="${assetItemClass(asset, 'asset-card')}" data-action="open-item" data-id="${esc(asset.id)}" role="button" tabindex="0">
      <div class="asset-photo" ${asset.has_photo ? `data-photo-asset="${esc(asset.id)}" data-photo-key="${esc(asset.updated_at || '')}"` : ''}>
        ${asset.has_photo ? '' : assetPhotoPlaceholder(asset)}
        <span class="asset-status-overlay">${statusBadge(asset.status)}</span>
      </div>
      <div class="asset-card-body">
        <div>
          <div class="asset-title">${esc(assetDisplayName(asset))}</div>
          <div class="asset-sub">
            <span class="badge badge-muted mono">${esc(asset.serial_number)}</span>
            <span>${icon('tag', 13)} ${esc(asset.location || 'Unassigned')}</span>
          </div>
          <div class="small muted mt-1">NFC UID <span class="mono">${esc(asset.nfc_uid || 'Not associated')}</span></div>
        </div>
        <div class="flex items-center gap-2 wrap">${verifiedBadgeHtml(asset)} ${duplicateBadgesHtml(asset)}</div>
        <div class="asset-meta">
          ${asset.status === 'SIGNED_OUT' ? checkedOutByHtml(asset) : ''}
          ${asset.category ? `<span>${esc(asset.category)}</span>` : ''}
          ${asset.status !== 'SIGNED_OUT' && asset.last_verified_by ? `<span>${icon('user', 13)} ${esc(asset.last_verified_by)}</span>` : ''}
        </div>
        <div class="asset-card-foot">
          <div class="asset-card-actions">${assetQuickActionsHtml(asset, isAdmin)}</div>
        </div>
      </div>
    </div>`).join('')}</div>`;
}

function renderCatalogResultsOnly() {
  const root = qs('#catalog-results');
  if (!root) return;
  root.innerHTML = renderCatalogResultsHtml();
  hydratePhotos(root);
}

async function openItemDetail(assetId, options = {}) {
  const asset = await state.store.getAsset(assetId);
  if (!asset) { toast('Asset not found.', 'error'); return; }
  const customEntries = Object.entries(asset.custom_fields || {});
  const proofAttr = options.directProof ? '1' : '0';
  const actions = [];
  if (asset.status === 'AVAILABLE') actions.push(`<button type="button" class="btn btn-danger" data-action="item-action" data-action-name="CHECK_OUT" data-id="${esc(asset.id)}" data-proof="${proofAttr}">${icon('logout', 15)} Check Out</button>`);
  if (asset.status === 'SIGNED_OUT') actions.push(`<button type="button" class="btn btn-success" data-action="item-action" data-action-name="CHECK_IN" data-id="${esc(asset.id)}" data-proof="${proofAttr}">${icon('verify', 15)} Check In</button>`);
  actions.push(`<button type="button" class="btn btn-secondary" data-action="item-action" data-action-name="VERIFY" data-id="${esc(asset.id)}" data-proof="${proofAttr}">${icon('verify', 15)} Verify Presence</button>`);
  if (state.adminUnlocked) {
    actions.push(`<button type="button" class="btn btn-secondary" data-action="edit-asset" data-id="${esc(asset.id)}">${icon('edit', 15)} Edit</button>`);
    actions.push(`<button type="button" class="btn btn-secondary" data-action="duplicate-asset" data-id="${esc(asset.id)}">${icon('copy', 15)} Duplicate (+SN)</button>`);
    actions.push(`<button type="button" class="btn btn-ghost" data-action="delete-asset" data-id="${esc(asset.id)}">${icon('trash', 15)} Delete</button>`);
  }
  const duplicateInfo = state.duplicateInfo?.get(asset.id);
  const body = `
    ${options.verifiedBanner ? `<div class="scan-banner">${icon('verify', 20)} <span>✓ Physical Scan Verified <span class="small" style="opacity:.85">${options.scanInfo?.method ? `· ${esc(methodLabel(options.scanInfo.method))}` : ''}${asset.last_verified_at ? ` · ${esc(formatDateTime(asset.last_verified_at))}` : ''}</span></span></div>` : ''}
    ${duplicateInfo ? `<div class="scan-banner danger">${icon('warning', 16)} <span>Duplicate scannable ${esc(duplicateFieldsLabel(duplicateInfo))} — edit this item so scanning is unambiguous.</span></div>` : ''}
    <div class="detail-grid">
      <div>
        <div class="detail-photo" id="detail-photo">${asset.has_photo ? '' : assetPhotoPlaceholder(asset)}</div>
        <div class="detail-actions">${actions.join('')}${infoTip(state.adminUnlocked ? 'Admin actions available.' : "Catalog actions require scanning this exact item first (Proof It's There gate).")}</div>
      </div>
      <div>
        <div class="flex items-center justify-between gap-2 wrap mb-2">
          <div><h3 style="font-size:19px">${esc(assetDisplayName(asset))}</h3><div class="mono" style="color:var(--color-primary-light);margin-top:2px">${esc(asset.serial_number)}</div></div>
          <div class="flex items-center gap-2 wrap">${statusBadge(asset.status)} ${duplicateBadgesHtml(asset)}</div>
        </div>
        <dl class="kv-list">
          <dt>NFC UID</dt><dd class="mono">${esc(asset.nfc_uid || '—')}</dd>
          <dt>Brand</dt><dd>${esc(asset.brand || '—')}</dd>
          <dt>Model</dt><dd>${esc(asset.model || '—')}</dd>
          <dt>Category</dt><dd>${esc(asset.category || '—')}</dd>
          <dt>Location</dt><dd>${esc(asset.location || '—')}</dd>
          ${asset.status === 'SIGNED_OUT' ? `<dt>Checked out by</dt><dd>${asset.checked_out_by ? `<strong>${esc(asset.checked_out_by)}</strong>${asset.checked_out_at ? `<br><span class="muted small">${esc(formatDateTime(asset.checked_out_at))}</span>` : ''}` : '<span class="muted">Unknown</span>'}</dd>` : ''}
          <dt>Purchase date</dt><dd>${esc(asset.purchase_date ? formatDate(asset.purchase_date) : '—')}</dd>
          ${customEntries.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}
          <dt>Last verified</dt><dd>${asset.last_verified_at ? `${esc(formatDateTime(asset.last_verified_at))}<br><span class="muted small">${esc(asset.last_verified_by || '—')} · ${esc(methodLabel(asset.last_verified_method))}</span>` : '<span class="muted">Never</span>'}</dd>
          <dt>Description</dt><dd>${esc(asset.description || '—')}</dd>
        </dl>
      </div>
    </div>
  `;
  let photoUrl = null;
  const modal = openModal({ title: 'Asset Details', size: 'xl', body });
  if (asset.has_photo) {
    const url = await photoUrlFor(asset);
    photoUrl = url;
    const holder = qs('#detail-photo', modal.body);
    if (holder) holder.innerHTML = url ? `<img src="${url}" alt="${esc(assetDisplayName(asset))}">` : assetPhotoPlaceholder(asset);
  }
  // Revoke only if we created a temporary URL; cached URLs stay valid for the session.
  if (photoUrl && !Array.from(photoCache.values()).some((entry) => entry.url === photoUrl)) {
    setTimeout(() => URL.revokeObjectURL(photoUrl), 5000);
  }
}

function makeScanSession() {
  const ids = new Set();
  return {
    add(id) { if (id) ids.add(id); },
    remove(id) { if (id) ids.delete(id); },
    async markAll(reason = 'Cancelled or abandoned before completion') {
      const list = Array.from(ids);
      ids.clear();
      for (const id of list) {
        try { await state.store.updateScan(id, { status: 'UNFINISHED', failure_reason: reason }); } catch { /* already terminal */ }
      }
    }
  };
}

function cleanupActiveScanner() {
  if (typeof activeModalCleanup === 'function') {
    try { activeModalCleanup(); } catch { /* ignore */ }
  }
  activeModalCleanup = null;
  state.activeScanner = null;
}

function mountScanner(container, { onResult, allowedTabs = ['nfc', 'camera', 'wedge', 'manual'], initialTab = 'manual' } = {}) {
  const nfc = new NfcScanner();
  const camera = new BarcodeScanner();
  const wedge = new WedgeListener();
  const tabs = allowedTabs;
  const tabLabels = {
    nfc: [icon('nfc', 14), 'NFC'],
    camera: [icon('camera', 14), 'Camera'],
    wedge: [icon('keyboard', 14), 'Wedge'],
    manual: [icon('edit', 14), 'Manual']
  };
  let activeTab = initialTab;
  let alive = true;

  container.innerHTML = `
    <div class="scanner-stage">
      <div class="segmented" id="scanner-tabs" role="tablist">
        ${tabs.map((tab) => `<button type="button" data-scan-tab="${tab}">${tabLabels[tab][0]} ${tabLabels[tab][1]}</button>`).join('')}
      </div>
      ${tabs.includes('nfc') ? `<div class="scan-target" data-scan-panel="nfc">
        <div class="scan-icon">${icon('nfc', 28)}</div>
        <h3>Tap an NFC tag</h3>
        <p>${isNfcSupported() ? 'Hold the tag against the back of your phone. Chrome on Android is required for Web NFC.' : 'Web NFC is not supported in this browser. Use Camera, Wedge, or Manual input instead. Chrome on Android supports Web NFC.'}</p>
        <button type="button" class="btn btn-primary" id="nfc-start-btn" ${isNfcSupported() ? '' : 'disabled'}>${icon('nfc', 15)} Start NFC Reader</button>
        <div class="scan-status" id="nfc-scan-status"></div>
      </div>` : ''}
      ${tabs.includes('camera') ? `<div data-scan-panel="camera">
        <div class="scan-target">
          <div class="scan-icon">${icon('camera', 28)}</div>
          <h3>Scan a barcode or QR code</h3>
          <p>${isCameraScanSupported() ? 'Uses the rear camera. Camera access requires HTTPS or localhost.' : 'Camera scanning is not supported in this browser.'}</p>
          <div class="flex gap-2 wrap" style="justify-content:center">
            <button type="button" class="btn btn-primary" id="camera-start-btn" ${isCameraScanSupported() ? '' : 'disabled'}>${icon('camera', 15)} Start Camera</button>
            <button type="button" class="btn btn-secondary" id="camera-torch-btn" hidden>${icon('sparkles', 15)} Torch</button>
            <button type="button" class="btn btn-ghost" id="camera-stop-btn" hidden>Stop</button>
          </div>
          <div class="scan-status" id="camera-scan-status"></div>
        </div>
        <div id="camera-reader" class="mt-2"></div>
      </div>` : ''}
      ${tabs.includes('wedge') ? `<div data-scan-panel="wedge">
        <div class="scan-target">
          <div class="scan-icon">${icon('keyboard', 28)}</div>
          <h3>Keyboard-wedge reader</h3>
          <p>Works with USB or Bluetooth barcode/UHF readers that type an identifier and press Enter. Keep this panel open — no need to click into a text field.</p>
          <button type="button" class="btn btn-secondary btn-lg wedge-box" data-wedge-capture id="wedge-capture" tabindex="0">${icon('keyboard', 16)} Ready for scanner input…</button>
          <div class="scan-status" id="wedge-scan-status">Waiting for a rapid scan ending in Enter.</div>
        </div>
      </div>` : ''}
      ${tabs.includes('manual') ? `<div data-scan-panel="manual">
        <div class="scan-target">
          <div class="scan-icon">${icon('edit', 28)}</div>
          <h3>Enter an identifier manually</h3>
          <p>Use the item's serial number or NFC UID as a human fallback.</p>
          <div class="input-group" style="width:100%;max-width:460px">
            <input class="form-input" id="scan-manual-input" placeholder="Serial number or NFC UID" autocomplete="off">
            <button type="button" class="btn btn-primary" id="scan-manual-btn">Lookup</button>
          </div>
          <div class="scan-status" id="manual-scan-status"></div>
        </div>
      </div>` : ''}
    </div>
  `;

  const tabButtons = qsa('[data-scan-tab]', container);
  const panels = qsa('[data-scan-panel]', container);
  const statusEl = (id) => qs(`#${id}`, container);

  function emit(result) {
    if (!alive || !result) return;
    alive = false;
    stopHardware();
    onResult(result);
  }

  async function stopHardware() {
    try { await nfc.stop(); } catch { /* ignore */ }
    try { await camera.stop(); } catch { /* ignore */ }
    try { wedge.disable(); } catch { /* ignore */ }
  }

  function selectTab(tab) {
    activeTab = tab;
    tabButtons.forEach((b) => b.classList.toggle('active', b.dataset.scanTab === tab));
    panels.forEach((p) => { p.hidden = p.dataset.scanPanel !== tab; });
    if (tab !== 'nfc') nfc.stop().catch(() => {});
    if (tab !== 'camera') camera.stop().catch(() => {});
    if (tab === 'wedge') {
      wedge.enable((value) => {
        const st = statusEl('wedge-scan-status');
        if (st) st.textContent = `Read: ${value}`;
        emit({ raw: value, method: 'WEDGE', payloadText: value });
      });
    } else {
      wedge.disable();
    }
    if (tab === 'camera') {
      const torchBtn = statusEl('camera-torch-btn');
      if (torchBtn) torchBtn.hidden = true;
    }
  }

  tabButtons.forEach((btn) => btn.addEventListener('click', () => selectTab(btn.dataset.scanTab)));

  const nfcStart = qs('#nfc-start-btn', container);
  if (nfcStart) {
    nfcStart.addEventListener('click', async () => {
      const st = statusEl('nfc-scan-status');
      try {
        nfcStart.disabled = true;
        if (st) st.textContent = 'Hold an NFC tag near the back of your phone…';
        await nfc.start((reading, rawEvent) => {
          const parsed = parseNfcEvent(reading);
          const raw = parsed.payloadText || parsed.uid;
          if (st) st.textContent = `Read NFC ${parsed.uid ? `UID ${parsed.uid}` : 'tag'}`;
          emit({ raw, method: 'NFC', uid: parsed.uid, payloadText: parsed.payloadText, rawEvent });
        }, (error) => {
          if (st) st.textContent = friendlyNfcError(error);
          nfcStart.disabled = false;
        });
      } catch (error) {
        if (st) st.textContent = friendlyNfcError(error);
        nfcStart.disabled = false;
      }
    });
  }

  const cameraStart = qs('#camera-start-btn', container);
  const cameraStop = qs('#camera-stop-btn', container);
  const torchBtn = qs('#camera-torch-btn', container);
  if (cameraStart) {
    cameraStart.addEventListener('click', async () => {
      const st = statusEl('camera-scan-status');
      try {
        cameraStart.disabled = true;
        if (st) st.textContent = 'Requesting camera…';
        const info = await camera.start('camera-reader', (text) => {
          if (st) st.textContent = `Read: ${text}`;
          emit({ raw: text, method: 'BARCODE', payloadText: text });
        }, () => {});
        if (st) st.textContent = 'Point the camera at a barcode or QR code.';
        if (cameraStop) cameraStop.hidden = false;
        if (torchBtn) {
          torchBtn.hidden = !info.torchSupported;
          torchBtn.textContent = 'Torch';
        }
      } catch (error) {
        if (st) st.textContent = friendlyCameraError(error);
        cameraStart.disabled = false;
      }
    });
    cameraStop?.addEventListener('click', async () => {
      await camera.stop();
      cameraStart.disabled = false;
      cameraStop.hidden = true;
      if (torchBtn) torchBtn.hidden = true;
      const st = statusEl('camera-scan-status');
      if (st) st.textContent = 'Camera stopped.';
    });
    torchBtn?.addEventListener('click', async () => {
      const next = !camera.torchOn;
      const ok = await camera.setTorch(next);
      torchBtn.textContent = ok && next ? 'Torch Off' : 'Torch';
      if (!ok) torchBtn.hidden = true;
    });
  }

  function handleManual(value) {
    const clean = String(value || '').trim();
    if (!clean) return;
    const st = statusEl('manual-scan-status');
    if (st) st.textContent = `Looking up ${clean}…`;
    emit({ raw: clean, method: 'MANUAL', payloadText: clean });
  }

  const manualInput = qs('#scan-manual-input', container);
  const manualBtn = qs('#scan-manual-btn', container);
  manualInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handleManual(manualInput.value);
    }
  });
  manualBtn?.addEventListener('click', () => handleManual(manualInput?.value || ''));

  const scannerApi = {
    cleanup() {
      alive = false;
      stopHardware();
      if (state.activeScanner && state.activeScanner.id === scannerId) state.activeScanner = null;
    },
    emitManual: handleManual,
    selectTab,
    getActiveTab: () => activeTab
  };
  const scannerId = newId('scanner');
  const active = { ...scannerApi, id: scannerId };
  state.activeScanner = active;
  activeModalCleanup = () => scannerApi.cleanup();
  selectTab(initialTab);
  return scannerApi;
}

function scanCandidates(parsed, res) {
  return [...new Set([parsed?.serial, res?.uid, res?.raw].map((v) => String(v || '').trim()).filter(Boolean))];
}

function openAdminRfidDebug() {
  let debugScanner = null;
  if (!isNfcSupported()) {
    toast('Web NFC is not supported in this browser. RFID/NFC debugging requires Chrome on Android over HTTPS or localhost.', 'error', 7000);
  }
  const modal = openModal({
    title: 'RFID / NFC Expert Debug',
    size: 'lg',
    body: `
      <div class="scan-banner info"><span>Holding the tag here captures only metadata exposed by the browser. Low-level hardware fields such as ATQA/SAK are not available in standard Web NFC.</span></div>
      ${isNfcSupported()
        ? ''
        : '<div class="scan-banner warning"><span>Web NFC is unavailable here. Use Chrome on Android over HTTPS or localhost. NFC hardware UID capture does not work in Safari, Firefox, desktop Chrome, or this embedded preview.</span></div>'}
      <div id="admin-rfid-debug-scanner"></div>
      <div id="admin-rfid-debug-result" class="mt-3"></div>
    `,
    onClose: () => {
      try { debugScanner?.cleanup(); } catch { /* ignore */ }
      if (activeModalCleanup) cleanupActiveScanner();
    }
  });
  const holder = qs('#admin-rfid-debug-scanner', modal.body);
  debugScanner = mountScanner(holder, {
    allowedTabs: ['nfc'],
    initialTab: 'nfc',
    onResult: async (res) => {
      const parsed = parseTagPayload(res.payloadText || res.raw);
      const inspection = inspectNfcEvent(res.rawEvent || {
        serialNumber: res.uid || '',
        message: { records: res.payloadText ? [{ recordType: 'text', data: res.payloadText }] : [] }
      }, parsed);
      const associations = [];
      const seenAssetIds = new Set();
      const candidates = [
        ['Hardware UID', res.uid],
        ['Payload serial', parsed.serial],
        ['Raw identifier', res.raw]
      ];
      for (const [matchType, value] of candidates) {
        if (!value) continue;
        for (const asset of state.assets) {
          if (seenAssetIds.has(asset.id) || !matchesIdentifier(asset, value)) continue;
          seenAssetIds.add(asset.id);
          associations.push({ matchType, value: String(value).trim(), asset });
        }
        const located = await state.store.findAssetByIdentifier(value);
        if (located && !seenAssetIds.has(located.id)) {
          seenAssetIds.add(located.id);
          associations.push({ matchType, value: String(value).trim(), asset: located });
        }
      }
      state.debugTag = { inspection, parsed, res: {
        raw: res.raw || '',
        method: res.method || '',
        uid: res.uid || '',
        payloadText: res.payloadText || ''
      }, associations };
      const result = qs('#admin-rfid-debug-result', modal.body);
      if (result) {
        result.innerHTML = `
          ${renderAdminRfidDebugResult(state.debugTag)}
          <div class="detail-actions mt-3">
            <button type="button" class="btn btn-secondary" data-action="admin-rfid-copy">${icon('copy', 14)} Copy Raw JSON</button>
            <button type="button" class="btn btn-primary" data-action="close-modal">Close</button>
          </div>
        `;
      }
      holder.innerHTML = '';
      await renderApp();
      if (modal.body?.isConnected) {
        const nextResult = qs('#admin-rfid-debug-result', modal.body);
        if (nextResult) nextResult.innerHTML = renderAdminRfidDebugResult(state.debugTag);
      }
    }
  });
}

function renderAdminRfidDebugResult(debugTag) {
  const inspection = debugTag.inspection;
  return `
    <dl class="kv-list">
      <dt>Raw serial number</dt><dd class="mono">${esc(inspection.raw.serialNumber || 'Not exposed')}</dd>
      <dt>Normalized UID</dt><dd class="mono">${esc(inspection.browserApi.uidNormalized || '—')}</dd>
      <dt>Payload text</dt><dd class="mono">${esc(inspection.browserApi.payloadText || '—')}</dd>
      <dt>NDEF record count</dt><dd>${inspection.browserApi.ndefRecordCount}</dd>
      <dt>Tag empty</dt><dd>${inspection.hardwareMetadata.tagEmpty ? 'Yes' : 'No / unknown'}</dd>
      <dt>ATQA</dt><dd class="muted">Not exposed by Web NFC</dd>
      <dt>SAK</dt><dd class="muted">Not exposed by Web NFC</dd>
      <dt>Tag type</dt><dd class="muted">Not exposed by Web NFC</dd>
      <dt>Data format</dt><dd>${esc(inspection.hardwareMetadata.dataFormat)}</dd>
      <dt>Payload bytes in records</dt><dd>${inspection.hardwareMetadata.sizeBytes}</dd>
      <dt>Writable</dt><dd class="muted">Not exposed by Web NFC</dd>
      <dt>Can be locked</dt><dd class="muted">Not exposed by Web NFC</dd>
    </dl>
    ${debugTag.associations.length ? `
      <div class="mt-3"><strong>Associations</strong>
        ${debugTag.associations.map((association) => `<div class="small mt-1"><span class="badge badge-primary">${esc(association.matchType)}</span> <span class="mono">${esc(association.value)}</span> → <strong>${esc(assetDisplayName(association.asset))}</strong> <span class="mono">(${esc(association.asset.serial_number)})</span></div>`).join('')}
      </div>
    ` : '<div class="scan-banner warning mt-3"><span>No TagVouch asset is associated with this UID or payload.</span></div>'}
    <details class="panel mt-3">
      <summary class="panel-head" style="cursor:pointer"><span class="panel-title">Raw data as scanned — expert view</span></summary>
      <div class="panel-body">
        <pre class="mono" style="max-height:420px;overflow:auto;white-space:pre-wrap;word-break:break-word">${esc(JSON.stringify(debugTag.inspection, null, 2))}</pre>
      </div>
    </details>
  `;
}

async function locateAssetForScan(parsed, res) {
  const candidates = scanCandidates(parsed, res);
  for (const candidate of candidates) {
    const asset = await state.store.findAssetByIdentifier(candidate);
    if (asset) {
      let matched = candidate;
      if (parsed?.serial && matchesIdentifier(asset, parsed.serial)) matched = parsed.serial;
      else if (res?.uid && matchesIdentifier(asset, res.uid)) matched = res.uid;
      else if (res?.raw && matchesIdentifier(asset, res.raw)) matched = res.raw;
      return { asset, matchedIdentifier: matched, candidates };
    }
  }
  return { asset: null, matchedIdentifier: parsed?.serial || res?.uid || res?.raw || '', candidates };
}

function openScannerModal(initialTab = null) {
  state.verifyFlow = null;
  const session = makeScanSession();
  let scanner = null;
  const modal = openModal({
    title: 'Scan an Item',
    size: 'lg',
    body: '<div id="scanner-mount"></div>',
    onClose: () => {
      try { scanner?.cleanup(); } catch { /* ignore */ }
      if (activeModalCleanup) cleanupActiveScanner();
      session.markAll('Scanner closed before completion');
    }
  });
  scanner = mountScanner(qs('#scanner-mount', modal.body), {
    initialTab: initialTab || (isNfcSupported() ? 'nfc' : 'camera'),
    onResult: (res) => handleDirectScanResult(res, session, modal, scanner)
  });
}

function startDirectScanFromValue(raw, method = 'WEDGE', extra = {}) {
  const value = String(raw || '').trim();
  if (!value) { toast('Scan or enter an identifier.', 'warning'); return; }
  state.verifyFlow = null;
  const session = makeScanSession();
  const modal = openModal({
    title: 'Scan an Item',
    size: 'lg',
    body: '<div class="scan-status">Checking tag…</div>',
    onClose: () => session.markAll('Scanner closed before completion')
  });
  handleDirectScanResult({ raw: value, method, payloadText: value, ...extra }, session, modal, null)
    .catch((error) => toast(error.message || 'Could not verify item.', 'error'));
}

async function handleDirectScanResult(res, session, modal, scanner) {
  try { scanner?.cleanup(); } catch { /* ignore */ }
  if (activeModalCleanup) cleanupActiveScanner();
  modal.body.innerHTML = `<div class="scan-status">${icon('refresh', 16)} <span class="spin" style="display:inline-block">◌</span> Checking tag…</div>`;
  const parsed = parseTagPayload(res.payloadText || res.raw);
  const located = await locateAssetForScan(parsed, res);
  const scanIdentifier = located.matchedIdentifier || parsed.serial || res.uid || res.raw;
  const scan = await state.store.createScan({
    identifier: scanIdentifier,
    method: res.method,
    action: 'VERIFY',
    asset_id: located.asset?.id || null,
    details: { direct_scan: true, payload: parsed, uid: res.uid || null }
  });
  session.add(scan.id);

  if (!located.asset) {
    state.unknownTag = { parsed, res, scanId: scan.id };
    const canAdd = (state.adminUnlocked || !state.settings.adminPinSet) && state.view !== 'scan';
    modal.setTitle('Unknown Tag');
    modal.body.innerHTML = `
      <div class="scan-banner warning">${icon('warning', 18)} <span>No asset matches this tag. ${infoTip("This pending scan is recorded. If you close the scanner, it will be preserved as UNFINISHED.")}</span></div>
      <dl class="kv-list">
        <dt>Scanned value</dt><dd class="mono">${esc(scanIdentifier || '—')}</dd>
        <dt>NFC UID</dt><dd class="mono">${esc(res.uid || '—')}</dd>
        <dt>Format</dt><dd>${esc(parsed.kind || 'plain')}</dd>
        ${parsed.serial ? `<dt>Tag serial</dt><dd class="mono">${esc(parsed.serial)}</dd>` : ''}
        ${parsed.brand ? `<dt>Tag brand</dt><dd>${esc(parsed.brand)}</dd>` : ''}
        ${parsed.model ? `<dt>Tag model</dt><dd>${esc(parsed.model)}</dd>` : ''}
        ${parsed.description ? `<dt>Tag description</dt><dd>${esc(parsed.description)}</dd>` : ''}
      </dl>
      <div class="detail-actions mt-3">
        <button type="button" class="btn btn-primary" data-action="scan-again">${icon('scan', 15)} Scan Again</button>
        ${canAdd ? `<button type="button" class="btn btn-success" data-action="unknown-add">${icon('plus', 15)} Add to Inventory</button>` : ''}
        <button type="button" class="btn btn-ghost" data-action="close-modal">Close</button>
      </div>
    `;
    return;
  }

  try {
    const result = await state.store.completeAction({
      assetId: located.asset.id,
      action: 'VERIFY',
      method: res.method,
      identifier: scanIdentifier,
      scanId: scan.id,
      autoVerify: true,
      details: { direct_scan: true, tag_payload: parsed, uid: res.uid || null }
    });
    session.remove(scan.id);
    await refreshAssets();
    state.directProof = { assetId: located.asset.id, method: res.method, identifier: scanIdentifier, at: nowIso() };
    modal.close();
    toast('✓ Physical Scan Verified', 'success');
    const freshAsset = state.assets.find((a) => a.id === located.asset.id) || await state.store.getAsset(located.asset.id);
    if (state.view === 'scan' && freshAsset && (freshAsset.status === 'AVAILABLE' || freshAsset.status === 'SIGNED_OUT')) {
      await startDirectActionFlow(freshAsset, freshAsset.status === 'AVAILABLE' ? 'CHECK_OUT' : 'CHECK_IN');
      return;
    }
    await openItemDetail(located.asset.id, { verifiedBanner: true, directProof: state.directProof, scanInfo: result });
  } catch (error) {
    session.remove(scan.id);
    modal.body.innerHTML = `<div class="scan-banner danger">${icon('warning', 18)} ${esc(error.message || 'Could not verify item.')}</div><div class="detail-actions"><button type="button" class="btn btn-primary" data-action="scan-again">${icon('scan', 15)} Scan Again</button><button type="button" class="btn btn-ghost" data-action="close-modal">Close</button></div>`;
  }
}

function gateHtml(asset, action) {
  return `
    <div class="scan-banner info">${icon('verify', 18)} <span>Proof It's There — scan this exact item to ${esc(actionLabel(action).toLowerCase())}. ${infoTip("A mismatch or canceled scan is logged. This action needs a fresh scan, not just a tap from the catalog.")}</span></div>
    <div class="panel mb-3">
      <div class="panel-body flex gap-3 items-center wrap">
        <div class="asset-row-photo" style="width:92px">${asset.has_photo ? `<img data-proof-photo="${esc(asset.id)}" alt="">` : assetInitials(asset)}</div>
        <div class="grow">
          <strong>${esc(assetDisplayName(asset))}</strong> ${statusBadge(asset.status)}
          <div class="mono small" style="color:var(--color-primary-light)">${esc(asset.serial_number)}</div>
          <div class="small muted mt-1">Expected NFC UID: <span class="mono">${esc(asset.nfc_uid || 'Not assigned')}</span></div>
        </div>
      </div>
    </div>
    <div id="gate-scanner"></div>
    <div id="gate-error" class="mt-3"></div>
  `;
}

async function startPresenceGate(asset, action) {
  cleanupActiveScanner();
  state.verifyFlow = null;
  const session = makeScanSession();
  let scanner = null;
  const modal = openModal({
    title: `Proof It's There — ${actionLabel(action)}`,
    size: 'lg',
    body: gateHtml(asset, action),
    onClose: () => {
      try { scanner?.cleanup(); } catch { /* ignore */ }
      if (activeModalCleanup) cleanupActiveScanner();
      session.markAll('Presence gate cancelled or timed out');
      if (state.verifyFlow?.modal === modal) state.verifyFlow = null;
    }
  });
  state.verifyFlow = { asset, action, modal, session, source: 'gate' };
  if (asset.has_photo) {
    const url = await photoUrlFor(asset);
    const img = qs('[data-proof-photo]', modal.body);
    if (img && url) img.src = url;
  }
  scanner = mountScanner(qs('#gate-scanner', modal.body), {
    initialTab: isNfcSupported() ? 'nfc' : 'camera',
    onResult: (res) => handleGateResult(asset, action, res, session, modal, scanner)
  });
}

async function handleGateResult(asset, action, res, session, modal, scanner) {
  try { scanner?.cleanup(); } catch { /* ignore */ }
  if (activeModalCleanup) cleanupActiveScanner();
  const parsed = parseTagPayload(res.payloadText || res.raw);
  const candidates = scanCandidates(parsed, res);
  let matched = null;
  for (const candidate of candidates) {
    if (matchesIdentifier(asset, candidate)) { matched = candidate; break; }
  }
  const scannedIdentifier = matched || parsed.serial || res.uid || res.raw;
  const scan = await state.store.createScan({
    identifier: scannedIdentifier,
    expected_identifier: asset.serial_number,
    method: res.method,
    action,
    asset_id: asset.id,
    details: { gate: true, payload: parsed, uid: res.uid || null }
  });
  session.add(scan.id);

  if (!matched) {
    try {
      await state.store.completeAction({
        assetId: asset.id, action, method: res.method, identifier: scannedIdentifier,
        expectedIdentifier: asset.serial_number, scanId: scan.id, autoVerify: true,
        details: { gate: true, scanned: scannedIdentifier }
      });
    } catch (error) {
      session.remove(scan.id);
      const errBox = qs('#gate-error', modal.body);
      if (errBox) {
        errBox.innerHTML = `
          <div class="scan-banner danger">${icon('warning', 18)} <span>Mismatch — scanned <span class="mono">${esc(scannedIdentifier || '—')}</span>, expected <span class="mono">${esc(asset.serial_number)}</span>${asset.nfc_uid ? ` or UID <span class="mono">${esc(asset.nfc_uid)}</span>` : ''}. This mismatch was logged.</span></div>
          <div class="detail-actions"><button type="button" class="btn btn-primary" data-action="gate-retry">${icon('scan', 15)} Try Again</button><button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button></div>`;
      }
      return;
    }
  }

  await openUserCodeStep({
    asset, action, method: res.method, identifier: scannedIdentifier,
    expectedIdentifier: asset.serial_number, scanId: scan.id, session, modal, source: 'gate'
  });
}

function userCodeStepHtml(asset, action, flow, error = '') {
  return `
    <div class="scan-banner info">${icon('verify', 18)} <span>Fresh scan verified. Authorize ${esc(actionLabel(action).toLowerCase())} for <strong>${esc(asset.serial_number)}</strong>.</span></div>
    <div class="panel mb-3"><div class="panel-body flex gap-3 items-center wrap">
      <div class="grow"><strong>${esc(assetDisplayName(asset))}</strong><div class="small muted">${esc(asset.category || 'Uncategorized')} · ${esc(asset.location || 'No location')}${asset.status === 'SIGNED_OUT' && asset.checked_out_by ? ` · Checked out to ${esc(asset.checked_out_by)}` : ''}</div></div>
      <span class="badge badge-primary">${esc(methodLabel(flow.method))}</span>
    </div></div>
    <form data-form="user-code-form" id="user-code-form">
      <div class="form-group">
        <label class="form-label" for="user-code-input">Authorized User Code ${infoTip("The user's name is shown for confirmation before anything is changed.")}</label>
        <input class="form-input" id="user-code-input" name="user_code" placeholder="Enter admin-approved user code" autocomplete="off" required>
      </div>
      ${error ? `<div class="scan-banner danger">${icon('warning', 18)} <span>${esc(error)}</span></div>` : ''}
      <div class="detail-actions">
        <button type="submit" class="btn btn-primary">${icon('verify', 15)} Verify User Code</button>
        <button type="button" class="btn btn-ghost" data-action="user-code-cancel">Cancel</button>
      </div>
    </form>
    <div id="user-step-message" class="mt-3"></div>
  `;
}

function userConfirmHtml(asset, action, flow) {
  return `
    <div class="scan-banner">${icon('verify', 18)} <span>Confirm ${esc(actionLabel(action))} as <strong>${esc(flow.user?.name || '')}</strong>?</span></div>
    <div class="panel mb-3"><div class="panel-body">
      <dl class="kv-list">
        <dt>Asset</dt><dd><strong>${esc(assetDisplayName(asset))}</strong> <span class="mono">(${esc(asset.serial_number)})</span></dd>
        <dt>Action</dt><dd>${esc(actionLabel(action))}</dd>
        <dt>Authorized user</dt><dd>${esc(flow.user?.name || '')} <span class="muted">(code ${esc(flow.user?.user_code || '')})</span></dd>
        <dt>Scan method</dt><dd>${esc(methodLabel(flow.method))}</dd>
        <dt>Scanned value</dt><dd class="mono">${esc(flow.identifier || '—')}</dd>
      </dl>
    </div></div>
    <div id="user-step-message"></div>
    <div class="detail-actions">
      <button type="button" class="btn btn-success" data-action="user-confirm">${icon('check', 15)} Confirm ${esc(actionLabel(action))}</button>
      <button type="button" class="btn btn-ghost" data-action="user-back">Back</button>
      <button type="button" class="btn btn-ghost" data-action="user-code-cancel">Cancel</button>
    </div>
  `;
}

async function openUserCodeStep(flow) {
  state.verifyFlow = flow;
  flow.modal.setTitle(`Authorize — ${actionLabel(flow.action)}`);
  flow.modal.body.innerHTML = userCodeStepHtml(flow.asset, flow.action, flow, '');
  const input = qs('#user-code-input', flow.modal.body);
  if (input) setTimeout(() => input.focus(), 40);
}

async function verifyUserCodeFlow() {
  const flow = state.verifyFlow;
  if (!flow) return;
  const input = qs('#user-code-input', flow.modal.body);
  const code = String(input?.value || '').trim();
  if (!code) { toast('Enter an authorized user code.', 'warning'); return; }
  const msg = qs('#user-step-message', flow.modal.body);
  try {
    const user = await state.store.verifyUserCode(code);
    if (!user) {
      try {
        await state.store.completeAction({
          assetId: flow.asset.id, action: flow.action, method: flow.method, identifier: flow.identifier,
          expectedIdentifier: flow.expectedIdentifier, scanId: flow.scanId, userCode: code, details: { invalid_user_code: true }
        });
      } catch { /* expected unauthorized/Failed */ }
      flow.session.remove(flow.scanId);
      if (msg) {
        msg.innerHTML = `<div class="scan-banner danger">${icon('warning', 18)} <span>Code not recognized or inactive. This attempt was preserved as UNAUTHORIZED_ATTEMPT.</span></div><div class="detail-actions"><button type="button" class="btn btn-primary" data-action="user-retry">${icon('scan', 15)} Try Again</button><button type="button" class="btn btn-ghost" data-action="close-modal">Close</button></div>`;
      }
      const form = qs('#user-code-form', flow.modal.body);
      if (form) form.querySelectorAll('input,button').forEach((el) => { el.disabled = true; });
      return;
    }
    flow.user = user;
    flow.code = code;
    flow.modal.body.innerHTML = userConfirmHtml(flow.asset, flow.action, flow);
  } catch (error) {
    toast(error.message || 'Could not verify user code.', 'error');
  }
}

async function confirmUserFlow() {
  const flow = state.verifyFlow;
  if (!flow || !flow.user) return;
  const buttons = qsa('[data-action="user-confirm"]', flow.modal.body);
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const result = await state.store.completeAction({
      assetId: flow.asset.id, action: flow.action, method: flow.method, identifier: flow.identifier,
      expectedIdentifier: flow.expectedIdentifier, scanId: flow.scanId, userCode: flow.code,
      details: { confirmed_user: flow.user.name }
    });
    flow.session.remove(flow.scanId);
    await refreshAssets();
    state.directProof = null;
    const stationSummary = {
      action: flow.action,
      serial: flow.asset.serial_number,
      uid: flow.asset.nfc_uid || '',
      name: flow.user?.name || '',
      at: nowIso()
    };
    flow.modal.close();
    state.verifyFlow = null;
    toast(`${actionLabel(flow.action)} complete — ${flow.asset.serial_number}`, 'success');
    if (state.view === 'scan') {
      state.lastStationResult = stationSummary;
      await renderApp();
      return;
    }
    await openItemDetail(flow.asset.id, { verifiedBanner: true, directProof: null, scanInfo: result });
  } catch (error) {
    flow.session.remove(flow.scanId);
    const msg = qs('#user-step-message', flow.modal.body);
    if (msg) msg.innerHTML = `<div class="scan-banner danger">${icon('warning', 18)} <span>${esc(error.message || 'Action failed.')}</span></div><div class="detail-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Close</button></div>`;
    buttons.forEach((b) => { b.disabled = false; });
  }
}

async function startDirectActionFlow(asset, action) {
  const proof = state.directProof && state.directProof.assetId === asset.id ? state.directProof : null;
  if (!proof) { await startPresenceGate(asset, action); return; }
  cleanupActiveScanner();
  const session = makeScanSession();
  const scan = await state.store.createScan({
    identifier: proof.identifier, expected_identifier: asset.serial_number,
    method: proof.method, action, asset_id: asset.id,
    details: { direct_action: true, proof_at: proof.at }
  });
  session.add(scan.id);
  let modal = null;
  modal = openModal({
    title: `Authorize — ${actionLabel(action)}`,
    size: 'lg',
    body: '<div class="scan-status">Preparing…</div>',
    onClose: () => session.markAll('Transaction cancelled or timed out')
  });
  await openUserCodeStep({
    asset, action, method: proof.method, identifier: proof.identifier,
    expectedIdentifier: asset.serial_number, scanId: scan.id, session, modal, source: 'direct'
  });
}

async function openAssetForm({ assetId = null, draft = null, onSaved = null } = {}) {
  const existing = assetId ? await state.store.getAsset(assetId) : null;
  const templates = await state.store.listTemplates();
  const base = existing || draft || { status: 'AVAILABLE', custom_fields: {} };
  state.assetForm = {
    assetId: existing?.id || null,
    existing,
    onSaved,
    pendingPhoto: undefined,
    removePhoto: false,
    previewUrl: null,
    scanner: null
  };
  const isNew = !existing;
  const reqMark = isNew ? ' *' : '';
  const reqAttr = isNew ? ' required' : '';
  const customEntries = Object.entries(base.custom_fields || {});
  const customRows = (customEntries.length ? customEntries : [['', '']]).map(([k, v]) => customRowHtml(k, v)).join('');
  const body = `
    <form id="asset-form" data-form="asset-form" novalidate>
      <div id="asset-form-error"></div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label" for="asset-serial">Serial number * ${isNew ? infoTip('Serial number, Brand, Model, Category, Location, and Description are required so new items are searchable.') : ''}</label>
          <input class="form-input" id="asset-serial" name="serial_number" value="${esc(base.serial_number || '')}" required autocomplete="off">
        </div>
        <div class="form-group">
          <label class="form-label" for="asset-nfc">Associated NFC UID ${infoTip('Hardware UID captured from the tag. Read-only here; use Scan to associate or replace it explicitly.')}</label>
          <div class="input-group">
            <input class="form-input mono" id="asset-nfc" name="nfc_uid" value="${esc(base.nfc_uid || '')}" placeholder="Not associated" autocomplete="off" readonly>
            <button type="button" class="btn btn-secondary" data-action="asset-scan-uid" title="Scan NFC or RFID tag to capture its UID">${icon('scan', 15)} ${base.nfc_uid ? 'Recapture' : 'Capture'}</button>
          </div>
        </div>
      </div>
      <div id="asset-nfc-scanner" class="mb-3" hidden></div>
      <div class="form-row">
        <div class="form-group"><label class="form-label" for="asset-brand">Brand${reqMark}</label><input class="form-input" id="asset-brand" name="brand" value="${esc(base.brand || '')}"${reqAttr}></div>
        <div class="form-group"><label class="form-label" for="asset-model">Model${reqMark}</label><input class="form-input" id="asset-model" name="model" value="${esc(base.model || '')}"${reqAttr}></div>
      </div>
      <div class="form-row-3">
        <div class="form-group"><label class="form-label" for="asset-category">Category${reqMark}</label><input class="form-input" id="asset-category" name="category" value="${esc(base.category || '')}"${reqAttr}></div>
        <div class="form-group"><label class="form-label" for="asset-location">Location${reqMark}</label><input class="form-input" id="asset-location" name="location" value="${esc(base.location || '')}"${reqAttr}></div>
        <div class="form-group">
          <label class="form-label" for="asset-status">Status</label>
          <select class="form-select" id="asset-status" name="status">${ASSET_STATUSES.map((s) => `<option value="${s}" ${base.status === s ? 'selected' : ''}>${esc(STATUS_LABELS[s])}</option>`).join('')}</select>
        </div>
      </div>
      <div class="form-row">
        <div class="form-group"><label class="form-label" for="asset-purchase">Purchase date</label><input class="form-input" id="asset-purchase" name="purchase_date" type="date" value="${esc(base.purchase_date || '')}"></div>
        <div class="form-group">
          <label class="form-label" for="asset-template-select">Apply template</label>
          <select class="form-select" id="asset-template-select">
            <option value="">— Choose a template —</option>
            ${templates.map((tpl) => `<option value="${esc(tpl.id)}">${esc(tpl.name)}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="form-group"><label class="form-label" for="asset-description">Description${reqMark}</label><textarea class="form-textarea" id="asset-description" name="description"${reqAttr}>${esc(base.description || '')}</textarea></div>
      <fieldset class="fieldset">
        <legend>Custom fields</legend>
        <div id="asset-custom-rows">${customRows}</div>
        <button type="button" class="btn btn-secondary btn-sm" data-action="add-custom-row" data-target="asset-custom-rows">${icon('plus', 14)} Add custom field</button>
      </fieldset>
      <fieldset class="fieldset">
        <legend>Photo ${infoTip('Stored directly inside SQLite, cropped to 16:10 and compressed to JPEG.')}</legend>
        <div class="detail-photo mb-2" id="asset-photo-preview">${existing?.has_photo ? assetPhotoPlaceholder(existing) : assetPhotoPlaceholder(base)}</div>
        <div class="input-group">
          <input type="file" class="form-input" id="asset-photo-input" accept="image/*">
          <button type="button" class="btn btn-ghost" data-action="remove-asset-photo">Remove</button>
        </div>
      </fieldset>
      <div class="form-group">
        <label class="check-row"><input type="checkbox" id="asset-save-template"> Save custom fields as a reusable template</label>
        <input class="form-input mt-2" id="asset-template-name" placeholder="Template name (e.g. Camera Kit)" disabled>
      </div>
    </form>
  `;
  const modal = openModal({
    title: existing ? 'Edit Asset' : (draft ? 'Duplicate Asset (+SN)' : 'Add Asset'),
    size: 'lg',
    body,
    onClose: () => {
      if (state.assetForm?.scanner) {
        try { cleanupActiveScanner(); } catch { /* ignore */ }
        state.assetForm.scanner = null;
      }
    },
    footer: `<button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button type="submit" form="asset-form" class="btn btn-primary">${existing ? 'Save Changes' : 'Create Asset'}</button>`
  });
  state.assetForm.modal = modal;
  const saveTpl = qs('#asset-save-template', modal.body);
  saveTpl?.addEventListener('change', () => {
    const nameInput = qs('#asset-template-name', modal.body);
    if (nameInput) nameInput.disabled = !saveTpl.checked;
  });
  if (existing?.has_photo) {
    const url = await photoUrlFor(existing);
    const holder = qs('#asset-photo-preview', modal.body);
    if (holder && url) holder.innerHTML = `<img src="${url}" alt="">`;
  }
}

function customRowHtml(key = '', value = '') {
  return `<div class="custom-field-row"><input class="form-input custom-key" placeholder="Field name" value="${esc(key)}"><input class="form-input custom-value" placeholder="Value" value="${esc(value)}"><button type="button" class="icon-btn" data-action="remove-custom-row" title="Remove field">${icon('trash', 14)}</button></div>`;
}

function collectCustomFields(containerId) {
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

async function handleAssetFormSubmit() {
  const form = qs('#asset-form');
  const af = state.assetForm;
  if (!form || !af) return;
  const errBox = qs('#asset-form-error', form);
  const serial = String(qs('#asset-serial', form).value || '').trim();
  if (!serial) {
    if (errBox) errBox.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} Serial number is required.</div>`;
    return;
  }
  const payload = {
    serial_number: serial,
    nfc_uid: qs('#asset-nfc', form).value.trim(),
    brand: qs('#asset-brand', form).value.trim(),
    model: qs('#asset-model', form).value.trim(),
    category: qs('#asset-category', form).value.trim(),
    location: qs('#asset-location', form).value.trim(),
    status: qs('#asset-status', form).value,
    purchase_date: qs('#asset-purchase', form).value,
    description: qs('#asset-description', form).value.trim(),
    custom_fields: collectCustomFields('asset-custom-rows')
  };
  if (!af.existing) {
    const required = [
      ['brand', 'Brand'],
      ['model', 'Model'],
      ['category', 'Category'],
      ['location', 'Location'],
      ['description', 'Description']
    ];
    const missing = required.filter(([key]) => !payload[key]).map(([, label]) => label);
    if (missing.length) {
      if (errBox) errBox.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} Required searchable fields missing: ${esc(missing.join(', '))}.</div>`;
      return;
    }
  }
  try {
    const saveBtn = qs('button[form="asset-form"]', af.modal.root);
    if (saveBtn) saveBtn.disabled = true;
    let saved;
    if (af.existing) {
      saved = await state.store.updateAsset(af.existing.id, payload);
      if (af.pendingPhoto) { await state.store.setAssetPhoto(saved.id, af.pendingPhoto.blob, af.pendingPhoto.mime); saved = await state.store.getAsset(saved.id); }
      else if (af.removePhoto) { await state.store.removeAssetPhoto(saved.id); saved = await state.store.getAsset(saved.id); }
    } else {
      saved = await state.store.createAsset(payload);
      if (af.pendingPhoto) { await state.store.setAssetPhoto(saved.id, af.pendingPhoto.blob, af.pendingPhoto.mime); saved = await state.store.getAsset(saved.id); }
    }
    const saveTplCheckbox = qs('#asset-save-template', form);
    const tplName = qs('#asset-template-name', form)?.value.trim();
    if (saveTplCheckbox?.checked && tplName) {
      const fields = Object.entries(payload.custom_fields).map(([key, value]) => ({ key, value }));
      await state.store.createTemplate({ name: tplName, category: payload.category, fields });
    }
    await refreshAssets();
    const duplicateInfo = state.duplicateInfo.get(saved.id);
    const wasExisting = Boolean(af.existing);
    if (duplicateInfo) {
      state.highlightAssetId = saved.id;
      state.filters = { search: '', category: '', status: '', signedOutOnly: false, verifiedToday: false, view: state.filters.view };
      af.modal.close();
      state.assetForm = null;
      await renderApp();
      if (af.onSaved) af.onSaved(saved);
      toast(`Saved with duplicate scannable ${duplicateFieldsLabel(duplicateInfo)}. The item is highlighted — edit it to make the value unique.`, 'warning', 8000);
      scrollToHighlightedAsset();
      return;
    }
    if (state.highlightAssetId === saved.id) state.highlightAssetId = null;
    af.modal.close();
    toast(wasExisting ? 'Asset updated.' : 'Asset created.', 'success');
    state.assetForm = null;
    if (af.onSaved) af.onSaved(saved);
    else await openItemDetail(saved.id);
  } catch (error) {
    if (errBox) errBox.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} ${esc(error.message || 'Could not save asset.')}</div>`;
    const saveBtn = qs('button[form="asset-form"]', af.modal.root);
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function openDuplicateAsset(assetId) {
  const asset = await state.store.getAsset(assetId);
  if (!asset) { toast('Asset not found.', 'error'); return; }
  const used = new Set(state.assets.map((a) => a.serial_number));
  const draft = duplicateAssetDraft(asset, used);
  await openAssetForm({ draft });
}

async function deleteAssetFlow(assetId) {
  const asset = await state.store.getAsset(assetId);
  if (!asset) return;
  const ok = await confirmDialog({ title: 'Delete asset?', message: `Delete ${assetDisplayName(asset)} (${asset.serial_number})? This removes it from the catalog and keeps an audit entry.`, confirmLabel: 'Delete Asset', danger: true });
  if (!ok) return;
  await state.store.deleteAsset(assetId);
  if (state.highlightAssetId === assetId) state.highlightAssetId = null;
  await refreshAssets();
  closeModal();
  toast('Asset deleted.', 'success');
  await renderApp();
}

async function openUserForm(user = null) {
  state.userForm = { id: user?.id || null };
  const body = `
    <form id="user-form" data-form="user-form">
      <div id="user-form-error"></div>
      <div class="form-group">
        <label class="form-label" for="user-code-field">User code ${user?.code_unavailable ? '' : '*'} ${user?.code_unavailable ? infoTip('Only a verification hash is cached offline. Leave blank to keep the existing code, or enter a new one to replace it.') : ''}</label>
        <input class="form-input mono" id="user-code-field" name="user_code" value="${esc(user?.user_code || '')}"${user?.code_unavailable ? ' placeholder="New code (leave blank to keep current)"' : ' required'} autocomplete="off">
      </div>
      <div class="form-group"><label class="form-label" for="user-name-field">Full name *</label><input class="form-input" id="user-name-field" name="name" value="${esc(user?.name || '')}" required></div>
      <div class="form-group"><label class="check-row"><input type="checkbox" name="active" ${user ? (user.active ? 'checked' : '') : 'checked'}> Active — allowed to authorize transactions</label></div>
    </form>
  `;
  const modal = openModal({
    title: user ? 'Edit Authorized User' : 'Add Authorized User',
    size: 'sm',
    body,
    footer: `<button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button type="submit" form="user-form" class="btn btn-primary">${user ? 'Save User' : 'Add User'}</button>`
  });
  state.userForm.modal = modal;
}

async function handleUserFormSubmit() {
  const form = qs('#user-form');
  const uf = state.userForm;
  if (!form || !uf) return;
  const code = form.elements.user_code.value.trim();
  const input = {
    name: form.elements.name.value.trim(),
    active: form.elements.active.checked
  };
  if (code || !uf.id) input.user_code = code;
  try {
    if (uf.id) await state.store.updateUser(uf.id, input);
    else await state.store.createUser(input);
    await refreshUsers();
    uf.modal.close();
    toast(uf.id ? 'User updated.' : 'User added.', 'success');
    await renderApp();
  } catch (error) {
    const err = qs('#user-form-error', form);
    if (err) err.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} ${esc(error.message)}</div>`;
  }
}

async function deleteUserFlow(userId) {
  const user = state.users.find((u) => u.id === userId);
  const ok = await confirmDialog({ title: 'Delete authorized user?', message: `Remove ${user?.name || 'this user'} (code ${user?.user_code || ''})? Existing audit logs keep their name.`, confirmLabel: 'Delete User', danger: true });
  if (!ok) return;
  await state.store.deleteUser(userId);
  await refreshUsers();
  toast('User removed.', 'success');
  await renderApp();
}

async function refreshUsers() {
  state.users = await state.store.listUsers();
}

async function refreshTemplates() {
  state.templates = await state.store.listTemplates();
}

function pinLockRemaining() {
  return Math.max(0, Math.ceil((pinLockUntil - Date.now()) / 1000));
}

function stopPinLockTimer() {
  if (pinLockTimer) clearInterval(pinLockTimer);
  pinLockTimer = null;
}

function startPinLockCountdown(seconds) {
  const sec = Math.max(1, Math.ceil(Number(seconds) || 1));
  pinLockUntil = Date.now() + sec * 1000;
  stopPinLockTimer();
  const sync = () => {
    const left = pinLockRemaining();
    const input = qs('#admin-pin-input');
    const btn = qs('#unlock-admin-btn');
    const err = qs('#admin-pin-error');
    if (left <= 0) {
      stopPinLockTimer();
      pinLockUntil = 0;
      if (input) { input.disabled = false; input.value = ''; input.focus?.(); }
      if (btn) btn.disabled = false;
      if (err) err.textContent = 'You can try again now.';
      return;
    }
    if (input) { input.disabled = true; input.value = ''; }
    if (btn) btn.disabled = true;
    if (err) err.textContent = `Too many incorrect attempts. Try again in ${left}s.`;
  };
  sync();
  pinLockTimer = setInterval(sync, 250);
}

function renderAdminLock() {
  const left = pinLockRemaining();
  return `
    <div class="view" style="max-width:460px;margin:40px auto">
      <div class="panel">
        <div class="panel-body" style="text-align:center;padding:28px">
          <div class="empty-icon" style="width:54px;height:54px;margin:0 auto 12px;border-radius:15px;background:var(--color-primary-soft);color:var(--color-primary-light);display:flex;align-items:center;justify-content:center">${icon('lock', 26)}</div>
          <h2>Admin View Locked ${infoTip('Enter the Admin PIN (4–8 digits) to open inventory management, provisioning, users, logs, and database tools. 5 incorrect attempts trigger a temporary timeout that escalates on repeat lockouts.')}</h2>
          <p class="small mt-2">Enter the Admin PIN (4–8 digits) to unlock.</p>
          <form id="unlock-admin-form" data-form="unlock-admin-form" class="mt-3">
            <input class="form-input" id="admin-pin-input" type="password" inputmode="numeric" minlength="4" maxlength="8" placeholder="4–8 digit PIN" autocomplete="off" style="text-align:center;letter-spacing:0.5em;font-size:18px" required ${left > 0 ? 'disabled' : ''}>
            <div id="admin-pin-error" class="form-error">${left > 0 ? `Too many incorrect attempts. Try again in ${left}s.` : ''}</div>
            <button type="submit" id="unlock-admin-btn" class="btn btn-primary btn-lg btn-block mt-3" ${left > 0 ? 'disabled' : ''}>${icon('unlock', 17)} Unlock Admin</button>
          </form>
          <button type="button" class="btn btn-ghost mt-3" data-action="open-role-screen">${icon('users', 15)} Switch Role</button>
        </div>
      </div>
    </div>
  `;
}

function renderAdminTabs(active) {
  const tabs = [
    ['catalog', '1. Inventory Manager'],
    ['provision', '2. Provision & Write Tag'],
    ['users', '3. Authorized Users'],
    ['activity', '4. Activity & DB Manager']
  ];
  return `<nav class="tab-bar admin-tabs" role="navigation" aria-label="Admin sections">
    ${tabs.map(([id, label]) => `<button type="button" class="${active === id ? 'active' : ''}" data-action="admin-tab" data-tab="${id}">${label}</button>`).join('')}
  </nav>`;
}

function renderAdminKpis(stats) {
  return `<section class="kpi-grid" aria-label="Inventory summary">
    <button type="button" class="kpi-card" data-action="kpi-filter" data-kpi="all">
      <div class="kpi-label">Total Assets</div>
      <div class="kpi-value">${stats.total}</div>
      <div class="kpi-sub">${stats.available} available</div>
    </button>
    <button type="button" class="kpi-card kpi-out" data-action="kpi-filter" data-kpi="signed_out">
      <div class="kpi-label">Signed Out</div>
      <div class="kpi-value">${stats.signedOut}</div>
      <div class="kpi-sub">Awaiting check-in</div>
    </button>
    <button type="button" class="kpi-card kpi-verified" data-action="kpi-filter" data-kpi="verified_today">
      <div class="kpi-label">Verified Today</div>
      <div class="kpi-value">${stats.verifiedToday}</div>
      <div class="kpi-sub">Physical presence</div>
    </button>
    <button type="button" class="kpi-card kpi-unfinished" data-action="kpi-filter" data-kpi="unfinished">
      <div class="kpi-label">Unfinished Scans</div>
      <div class="kpi-value">${stats.unfinishedScans + stats.pendingScans}</div>
      <div class="kpi-sub">${stats.unauthorizedAttempts} unauthorized</div>
    </button>
  </section>`;
}

async function renderAdminView() {
  if (state.settings.adminPinSet && !state.adminUnlocked) return renderAdminLock();
  const tab = state.adminTab;
  const stats = await state.store.getDashboardStats();
  state.dashboard = stats;
  let body = '';
  if (tab === 'catalog') body = renderCatalog('admin');
  else if (tab === 'provision') body = `<div class="stack">${await renderAdminProvision()}${await renderAdminWriter()}</div>`;
  else if (tab === 'users') { await refreshUsers(); body = renderAdminUsers(); }
  else body = await renderAdminActivity();
  return `<div class="view stack">${renderAdminKpis(stats)}${renderAdminTabs(tab)}${body}</div>`;
}

async function renderAdminActivity() {
  const logs = await renderAdminLogs();
  const database = await renderAdminDatabase();
  const debug = renderAdminRfidDebug();
  return `<div class="stack">${debug}${logs}${database}</div>`;
}

function renderAdminRfidDebug() {
  const latest = state.debugTag;
  return `
    <details class="collapsible-panel" open>
      <summary class="section-head"><h2>RFID / NFC Expert Debug ${infoTip('Shows raw browser NFC scan data and TagVouch associations. Standard Web NFC data is limited; low-level fields such as ATQA/SAK may be unavailable.')}</h2></summary>
      <div class="panel" style="margin:12px">
      <div class="panel-body">
        ${latest ? `
          <dl class="kv-list mb-3">
            <dt>Hardware UID</dt><dd class="mono">${esc(latest.inspection.browserApi.uidRaw || '—')}</dd>
            <dt>Normalized UID</dt><dd class="mono">${esc(latest.inspection.browserApi.uidNormalized || '—')}</dd>
            <dt>NDEF records</dt><dd>${latest.inspection.browserApi.ndefRecordCount}</dd>
            <dt>Payload text</dt><dd class="mono">${esc(latest.inspection.browserApi.payloadText || '—')}</dd>
            <dt>Tag empty</dt><dd>${latest.inspection.hardwareMetadata.tagEmpty ? 'Yes' : 'No / unknown'}</dd>
          </dl>
          ${latest.associations.length ? `
            <div class="mb-3">
              <strong>Associations</strong>
              ${latest.associations.map((association) => `<div class="small mt-1"><span class="badge badge-primary">${esc(association.matchType)}</span> <span class="mono">${esc(association.value)}</span> → <strong>${esc(assetDisplayName(association.asset))}</strong> <span class="mono">(${esc(association.asset.serial_number)})</span></div>`).join('')}
            </div>
          ` : '<div class="scan-banner warning mb-3"><span>No TagVouch asset is associated with this UID or payload.</span></div>'}
          <details class="panel mb-3">
            <summary class="panel-head" style="cursor:pointer"><span class="panel-title">Raw data as scanned — expert view</span></summary>
            <div class="panel-body">
              <pre class="mono" style="max-height:420px;overflow:auto;white-space:pre-wrap;word-break:break-word">${esc(JSON.stringify(latest.inspection, null, 2))}</pre>
            </div>
          </details>
        ` : '<div class="muted mb-3">No RFID/NFC scan captured yet.</div>'}
        <div class="detail-actions">
          <button type="button" class="btn btn-primary" data-action="admin-rfid-debug">${icon('nfc', 15)} ${latest ? 'Scan Another Tag' : 'Scan RFID / NFC Tag'}</button>
          ${latest ? `<button type="button" class="btn btn-secondary" data-action="admin-rfid-copy">${icon('copy', 14)} Copy Raw JSON</button>` : ''}
        </div>
      </div>
      </div>
    </details>
  `;
}

async function renderAdminProvision() {
  const templates = await state.store.listTemplates();
  const first = state.assets.length ? incrementSerial(state.assets[0].serial_number) : 'TV-0001';
  return `
    <details class="collapsible-panel" open>
      <summary class="section-head"><h2>Batch Provisioning ${infoTip('Create a range of new assets from one template and serial sequence. Serial range, Brand, Model, Category, Location, and Description are required so provisioned items are searchable.')}</h2></summary>
    <div class="panel">
      <div class="panel-body">
        <form id="provision-form" data-form="provision-form">
          <div id="provision-error"></div>
          <div class="form-row-3">
            <div class="form-group"><label class="form-label" for="provision-first">First serial *</label><input class="form-input mono" id="provision-first" name="first_serial" value="${esc(first)}" required></div>
            <div class="form-group"><label class="form-label" for="provision-count">Count (1–100) *</label><input class="form-input" id="provision-count" name="count" type="number" min="1" max="100" value="5" required></div>
            <div class="form-group"><label class="form-label" for="provision-status">Status</label><select class="form-select" id="provision-status" name="status">${ASSET_STATUSES.map((s) => `<option value="${s}">${esc(STATUS_LABELS[s])}</option>`).join('')}</select></div>
          </div>
          <div class="form-row">
            <div class="form-group"><label class="form-label" for="provision-brand">Brand *</label><input class="form-input" id="provision-brand" name="brand" required></div>
            <div class="form-group"><label class="form-label" for="provision-model">Model *</label><input class="form-input" id="provision-model" name="model" required></div>
          </div>
          <div class="form-row-3">
            <div class="form-group"><label class="form-label" for="provision-category">Category *</label><input class="form-input" id="provision-category" name="category" required></div>
            <div class="form-group"><label class="form-label" for="provision-location">Location *</label><input class="form-input" id="provision-location" name="location" required></div>
            <div class="form-group"><label class="form-label" for="provision-purchase">Purchase date</label><input class="form-input" id="provision-purchase" name="purchase_date" type="date"></div>
          </div>
          <div class="form-row">
            <div class="form-group"><label class="form-label" for="provision-template">Apply template</label><select class="form-select" id="provision-template"><option value="">— Choose a template —</option>${templates.map((tpl) => `<option value="${esc(tpl.id)}">${esc(tpl.name)}</option>`).join('')}</select></div>
            <div class="form-group"><label class="form-label" for="provision-description">Description *</label><input class="form-input" id="provision-description" name="description" required></div>
          </div>
          <fieldset class="fieldset">
            <legend>Shared custom fields</legend>
            <div id="provision-custom-rows">${customRowHtml('', '')}</div>
            <button type="button" class="btn btn-secondary btn-sm" data-action="add-custom-row" data-target="provision-custom-rows">${icon('plus', 14)} Add custom field</button>
          </fieldset>
          <div class="byte-meter" id="provision-preview"></div>
          <div class="detail-actions mt-3">
            <button type="submit" class="btn btn-primary btn-lg">${icon('plus', 16)} Provision Assets</button>
          </div>
        </form>
      </div>
    </div>
    </details>
  `;
}

function updateProvisionPreview() {
  const firstInput = qs('#provision-first');
  const countInput = qs('#provision-count');
  const preview = qs('#provision-preview');
  if (!firstInput || !countInput || !preview) return;
  const first = firstInput.value.trim();
  const count = Math.max(1, Math.min(100, Number(countInput.value) || 1));
  const serials = [];
  let cur = first || 'ITEM-0001';
  for (let i = 0; i < Math.min(count, 8); i += 1) {
    serials.push(cur);
    cur = incrementSerial(cur);
  }
  preview.innerHTML = `<div class="meter-labels"><span>Serial preview (${count} asset${count === 1 ? '' : 's'})</span><span class="mono">${esc(serials[0] || '—')}${count > 1 ? ` → ${esc(serials[serials.length - 1])}` : ''}</span></div><div class="meter-detail">${esc(serials.join(', '))}${count > 8 ? `, … +${count - 8} more` : ''}</div>`;
}

function evaluateWriterFromDom() {
  const serial = qs('#writer-sn')?.value.trim() || '';
  const brand = qs('#writer-brand')?.value.trim() || '';
  const model = qs('#writer-model')?.value.trim() || '';
  const description = qs('#writer-desc')?.value.trim() || '';
  const format = qs('#writer-format')?.value || 'json';
  const capacityId = qs('#writer-capacity')?.value || 'NTAG213';
  const custom = {};
  qsa('#writer-custom-rows .custom-field-row').forEach((row) => {
    const k = qs('.custom-key', row)?.value.trim();
    const v = qs('.custom-value', row)?.value.trim();
    if (k) custom[k] = v;
  });
  const payload = buildTagPayload({ serial_number: serial, brand, model, description, custom_fields: custom }, format);
  const cap = NDEF_CAPACITIES.find((c) => c.id === capacityId) || NDEF_CAPACITIES[0];
  const usage = evaluateCapacity(payload, format, cap.bytes);
  return { serial, brand, model, description, format, capacityId, capacity: cap, payload, usage, custom };
}

function renderWriterMeter(container, usage, format) {
  if (!container) return;
  const percent = usage.percent;
  const cls = usage.overflow ? 'over' : percent >= 80 ? 'warn' : '';
  container.innerHTML = `
    <div class="meter-labels"><span>UTF-8 ${usage.textBytes} B · NDEF+TLV ${usage.totalBytes} B</span><span>${usage.capacity} B capacity</span></div>
    <div class="meter-track" role="meter" aria-valuemin="0" aria-valuemax="${usage.capacity}" aria-valuenow="${usage.totalBytes}"><div class="meter-fill ${cls}" style="width:${percent}%"></div></div>
    <div class="meter-detail ${usage.overflow ? 'over' : ''}">${usage.overflow ? `Over by ${usage.totalBytes - usage.capacity} bytes — reduce payload or choose a larger tag.` : `${usage.remaining} bytes remaining (${usage.percent}% of ${esc(usage.capacity)} B safe NDEF capacity) · ${esc(format.toUpperCase())} payload`}</div>
  `;
}

function updateWriterPreview() {
  const payloadEl = qs('#writer-payload');
  const meterEl = qs('#writer-meter');
  if (!payloadEl) return;
  const data = evaluateWriterFromDom();
  payloadEl.textContent = data.payload;
  renderWriterMeter(meterEl, data.usage, data.format);
  const buyLink = qs('#writer-buy-link');
  if (buyLink) buyLink.href = amazonTagSearchUrl(data.capacityId);
  const writeBtn = qs('#writer-write-btn');
  if (writeBtn) {
    const unsupported = !isNfcSupported();
    const lockChecked = Boolean(qs('#writer-readonly')?.checked);
    writeBtn.disabled = unsupported || data.usage.overflow;
    writeBtn.classList.toggle('btn-danger', lockChecked);
    writeBtn.classList.toggle('btn-primary', !lockChecked);
    writeBtn.innerHTML = unsupported ? 'Web NFC unavailable'
      : data.usage.overflow ? 'Payload too large'
        : lockChecked ? `${icon('lock', 14)} Write &amp; Lock Tag Permanently`
          : 'Write to NFC Tag';
  }
}

async function renderAdminWriter() {
  const templates = await state.store.listTemplates();
  const selected = state.assets.slice().sort((a, b) => a.serial_number.localeCompare(b.serial_number));
  return `
    <details class="collapsible-panel" open>
      <summary class="section-head"><h2>Pro NFC Tag Writer ${infoTip('Write compact JSON or pipe-delimited payloads directly to NFC tags.')}</h2></summary>
    <div class="detail-grid">
      <div class="panel">
        <div class="panel-head"><span class="panel-title">Tag Payload</span><button type="button" class="btn btn-ghost btn-sm" data-action="writer-copy">${icon('copy', 14)} Copy Payload</button></div>
        <div class="panel-body">
          <div class="form-group">
            <label class="form-label" for="writer-prefill">Prefill from asset</label>
            <select class="form-select" id="writer-prefill"><option value="">— Choose an asset (optional) —</option>${selected.map((a) => `<option value="${esc(a.id)}">${esc(a.serial_number)} — ${esc(assetDisplayName(a))}</option>`).join('')}</select>
          </div>
          <div class="form-row">
            <div class="form-group"><label class="form-label" for="writer-sn">Serial Number *</label><input class="form-input mono" id="writer-sn" value="" autocomplete="off"></div>
            <div class="form-group"><label class="form-label" for="writer-brand">Brand</label><input class="form-input" id="writer-brand"></div>
          </div>
          <div class="form-group"><label class="form-label" for="writer-model">Model</label><input class="form-input" id="writer-model"></div>
          <div class="form-group"><label class="form-label" for="writer-desc">Description</label><textarea class="form-textarea" id="writer-desc"></textarea></div>
          <fieldset class="fieldset">
            <legend>Custom fields (written in JSON format)</legend>
            <div id="writer-custom-rows">${customRowHtml('', '')}</div>
            <button type="button" class="btn btn-secondary btn-sm" data-action="add-custom-row" data-target="writer-custom-rows">${icon('plus', 14)} Add custom field</button>
          </fieldset>
          <div class="form-row">
            <div class="form-group">
              <label class="form-label" for="writer-format">Payload format</label>
              <select class="form-select" id="writer-format"><option value="json" ${state.writer.format === 'json' ? 'selected' : ''}>Compact JSON</option><option value="pipe" ${state.writer.format === 'pipe' ? 'selected' : ''}>Pipe-delimited</option></select>
            </div>
            <div class="form-group">
              <label class="form-label" for="writer-capacity">Target tag capacity</label>
              <select class="form-select" id="writer-capacity">${capacityOptions().map((c) => `<option value="${esc(c.id)}" ${state.writer.capacity === c.id ? 'selected' : ''}>${esc(c.label)} — ${c.bytes} B NDEF</option>`).join('')}</select>
              <a class="btn btn-amber btn-sm mt-2 writer-buy-link" id="writer-buy-link" href="${esc(amazonTagSearchUrl(state.writer.capacity))}" target="_blank" rel="sponsored noopener noreferrer" title="Buy matching NFC tags on Amazon (affiliate link)">${icon('cart', 14)} Buy Now on Amazon</a>
            </div>
          </div>
          <div class="form-group">
            <label class="check-row lock-tag-row" for="writer-readonly">
              <input type="checkbox" id="writer-readonly">
              <span>${icon('warning', 15)} <strong>Lock tag permanently after writing</strong> <span class="small">(makeReadOnly — irreversible)</span></span>
            </label>
          </div>
          <div class="detail-actions">
            <button type="button" class="btn btn-primary" id="writer-write-btn" data-action="writer-write">Write to NFC Tag</button>
            ${!isNfcSupported() ? infoTip('Web NFC is not available in this browser. You can still build and copy the payload for another writer.') : ''}
          </div>
        </div>
      </div>
      <div>
        <div class="panel">
          <div class="panel-head"><span class="panel-title">Payload Preview ${infoTip('JSON carries serial, brand, model, description, and custom fields — best for TagVouch-written tags. Pipe writes SN|Brand|Model|Description — compact and readable by simple readers. The byte meter includes UTF-8 text plus NDEF record and TLV overhead, so the remaining count reflects what actually fits on the tag.')}</span></div>
          <div class="panel-body">
            <pre class="code-box" id="writer-payload"></pre>
            <div class="byte-meter" id="writer-meter"></div>
          </div>
        </div>
      </div>
    </div>
    </details>
  `;
}

async function performNfcWrite({ readOnly }) {
  const data = evaluateWriterFromDom();
  if (!data.serial) { toast('Enter a serial number before writing.', 'warning'); return; }
  if (data.usage.overflow) { toast('Payload does not fit the selected tag capacity.', 'error'); return; }
  if (!isNfcSupported()) { toast('Web NFC is not supported in this browser.', 'error'); return; }
  try {
    toast('Hold an NFC tag near the back of your phone…', 'info', 5000);
    await writeNfcTag({ payload: data.payload, format: data.format, readOnly });
    await state.store.addAudit({
      action: 'TAG_WRITTEN', asset: null, user: null, method: 'NFC',
      details: { serial: data.serial, format: data.format, capacity: data.capacityId, total_bytes: data.usage.totalBytes, read_only: readOnly }
    });
    if (readOnly) {
      await state.store.addAudit({
        action: 'TAG_LOCKED', asset: null, user: null, method: 'NFC',
        details: { serial: data.serial, permanent: true }
      });
    }
    toast(readOnly ? 'Tag written and permanently locked.' : 'Tag written successfully.', 'success');
  } catch (error) {
    toast(friendlyNfcError(error), 'error', 6000);
  }
}

function renderAdminUsers() {
  return `
    <details class="collapsible-panel" open>
      <summary class="section-head">
      <h2>Authorized Users ${infoTip("Every check in, check out, and catalog verify requires one of these user codes.")}</h2>
      <button type="button" class="btn btn-primary" data-action="add-user">${icon('plus', 15)} Add User</button>
      </summary>
    ${state.users.length ? `<div class="table-scroll"><table class="log-table"><thead><tr><th>Code</th><th>Name</th><th>Status</th><th>Actions</th></tr></thead><tbody>
      ${state.users.map((user) => `<tr><td class="mono">${user.code_unavailable ? '<span class="badge badge-muted">Cached hash only</span>' : esc(user.user_code)}</td><td><strong>${esc(user.name)}</strong></td><td>${user.active ? '<span class="badge badge-success">Active</span>' : '<span class="badge badge-muted">Inactive</span>'}</td><td><div class="flex gap-2"><button type="button" class="btn btn-secondary btn-sm" data-action="edit-user" data-id="${esc(user.id)}">${icon('edit', 13)} Edit</button><button type="button" class="btn btn-ghost btn-sm" data-action="delete-user" data-id="${esc(user.id)}">${icon('trash', 13)} Delete</button></div></td></tr>`).join('')}
    </tbody></table></div>` : `<div class="empty-state"><div class="empty-icon">${icon('users', 24)}</div><h3>No authorized users yet</h3><p>Add a user code so staff can authorize check in, check out, and verification transactions.</p><button type="button" class="btn btn-primary" data-action="add-user">${icon('plus', 15)} Add First User</button></div>`}
    </details>
  `;
}

async function renderAdminLogs() {
  const data = await state.store.listScans({ limit: 300, status: state.logsFilter.status, search: state.logsFilter.search, action: '' });
  const audit = await state.store.listAudit({ limit: 300, action: state.logsTab === 'audit' ? state.logsFilter.action : '', search: state.logsFilter.search });
  state.logData = { scans: data, audits: audit };
  return `
    <details class="collapsible-panel" open>
      <summary class="section-head">
      <h2>Scan &amp; Audit Logs ${infoTip("Pending scans are logged immediately; canceled, abandoned, mismatched, and unauthorized attempts stay preserved.")}</h2>
      <button type="button" class="btn btn-secondary" data-action="refresh-logs">${icon('refresh', 15)} Refresh</button>
      </summary>
    <div class="catalog-toolbar">
      <div class="search-wrap"><span class="search-icon">${icon('search', 16)}</span><input class="form-input" id="logs-search" type="search" placeholder="Search identifier, user, status, action…" value="${esc(state.logsFilter.search)}"></div>
      ${state.logsTab === 'scans' ? `<select class="form-select" id="logs-status" style="width:auto;min-width:160px"><option value="">All scan statuses</option>${Object.entries(SCAN_STATUS_LABELS).map(([k, v]) => `<option value="${k}" ${state.logsFilter.status === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>` : `<select class="form-select" id="logs-action" style="width:auto;min-width:190px"><option value="">All audit actions</option>${Object.entries(ACTION_LABELS).map(([k, v]) => `<option value="${k}" ${state.logsFilter.action === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>`}
    </div>
    <div class="segmented mb-3" style="display:inline-flex">
      <button type="button" class="${state.logsTab === 'scans' ? 'active' : ''}" data-action="logs-tab" data-tab="scans">Scan Events (${state.logData.scans.length})</button>
      <button type="button" class="${state.logsTab === 'audit' ? 'active' : ''}" data-action="logs-tab" data-tab="audit">Audit Logs (${state.logData.audits.length})</button>
    </div>
    <div id="logs-table-container">${renderLogsTableHtml()}</div>
    </details>
  `;
}

function renderLogsTableHtml() {
  if (state.logsTab === 'scans') {
    const rows = state.logData.scans || [];
    if (!rows.length) return `<div class="empty-state"><div class="empty-icon">${icon('scan', 24)}</div><h3>No scan events</h3><p>Scan an item to start building the scan log.</p></div>`;
    return `<div class="table-scroll"><table class="log-table"><thead><tr><th>Time</th><th>Status</th><th>Action</th><th>Identifier</th><th>Method</th><th>User</th><th>Detail</th></tr></thead><tbody>
      ${rows.map((scan) => `<tr><td style="white-space:nowrap">${esc(formatDateTime(scan.created_at))}</td><td>${scanStatusBadge(scan.status)}</td><td>${esc(actionLabel(scan.action))}</td><td class="mono">${esc(scan.identifier || '—')}</td><td>${esc(methodLabel(scan.method))}</td><td>${esc(scan.user_name || scan.user_code || '—')}</td><td class="small muted">${esc(scan.failure_reason || (scan.details?.status_after ? `${scan.details.status_before || '—'} → ${scan.details.status_after}` : ''))}</td></tr>`).join('')}
    </tbody></table></div>`;
  }
  const rows = state.logData.audits || [];
  if (!rows.length) return `<div class="empty-state"><div class="empty-icon">${icon('list', 24)}</div><h3>No audit logs</h3><p>Completed transactions, verification, mismatches, and admin changes appear here.</p></div>`;
  return `<div class="table-scroll"><table class="log-table"><thead><tr><th>Time</th><th>Action</th><th>Asset</th><th>User</th><th>Method</th><th>Details</th></tr></thead><tbody>
    ${rows.map((row) => `<tr><td style="white-space:nowrap">${esc(formatDateTime(row.created_at))}</td><td><span class="badge ${row.action === 'VERIFIED_PRESENT' ? 'badge-verified' : row.action.includes('UNAUTHORIZED') || row.action.includes('MISMATCH') ? 'badge-danger' : 'badge-primary'}">${esc(actionLabel(row.action))}</span></td><td>${row.asset_snapshot?.serial_number ? `<span class="mono">${esc(row.asset_snapshot.serial_number)}</span><br><span class="small muted">${esc(assetDisplayName(row.asset_snapshot))}</span>${row.asset_snapshot?.nfc_uid ? `<br><span class="small muted">UID <span class="mono">${esc(row.asset_snapshot.nfc_uid)}</span></span>` : ''}` : '—'}</td><td>${esc(row.user_name || row.user_code || '—')}</td><td>${esc(methodLabel(row.method))}</td><td class="small muted" style="max-width:340px;word-break:break-word">${esc(JSON.stringify(row.details || {}))}</td></tr>`).join('')}
  </tbody></table></div>`;
}

async function refreshLogsTable() {
  const data = await state.store.listScans({ limit: 300, status: state.logsFilter.status, search: state.logsFilter.search, action: '' });
  const audit = await state.store.listAudit({ limit: 300, action: state.logsTab === 'audit' ? state.logsFilter.action : '', search: state.logsFilter.search });
  state.logData = { scans: data, audits: audit };
  const root = qs('#logs-table-container');
  if (root) root.innerHTML = renderLogsTableHtml();
}

async function renderAdminDatabase() {
  const stats = await state.store.getStorageStats();
  const templates = await state.store.listTemplates();
  state.storageStats = stats;
  state.templates = templates;
  const info = state.store.getState();
  const total = Math.max(1, stats.totalBytes);
  const usedPct = Math.min(100, Math.round((stats.usedBytes / total) * 100));
  const photoPct = Math.min(100, Math.round((stats.photoBytes / total) * 100));
  const logPct = Math.min(100, Math.round((stats.logBytes / total) * 100));
  const isRemote = info.mode === 'remote';
  const offlineCache = isRemote && info.sync === 'offline';
  const supportsFileLink = state.store.supportsFileLink();
  const cfg = loadConfig() || {};
  const storageModeTip = isRemote
    ? 'Connected to the TagVouch server. Multiple phones and desktops share this database. Inventory, recent logs, active user verification hashes, and viewed photos are cached in this browser for offline use; queued changes sync automatically when the server is reachable.'
    : `Local mode stores SQLite inside this browser and persists automatically to IndexedDB.${supportsFileLink ? '' : ' File System Access API is not available in this browser; IndexedDB auto-save and .sqlite backups still work.'}`;
  const secretsTip = isRemote
    ? (state.settings.secretsEnabled ? 'The server has TAGVOUCH_SECRETS_KEY set, so stored credentials are encrypted at rest.' : 'Set TAGVOUCH_SECRETS_KEY on the server environment to enable encrypted credential storage.')
    : 'Optional at-rest encryption for passwords/PINs and authorized user codes using AES-256-GCM. Only enabled when a secrets key exists. The key is stored on this device separately from the SQLite file. Without it, encrypted credentials in the database cannot be unlocked.';
  return `
    <details class="collapsible-panel" open>
      <summary class="section-head"><h2>Database &amp; Storage ${infoTip('Plain-English storage tools for backups, log cleanup, imports, and local/remote SQLite.')}</h2></summary>
    <div style="margin:12px">
    <div class="card-grid">
      <div class="panel">
        <div class="panel-head"><span class="panel-title">Storage Size</span><span class="badge ${isRemote ? 'badge-accent' : 'badge-primary'}">${isRemote ? 'Remote Server' : 'Local SQLite'}</span></div>
        <div class="panel-body">
          <div class="stat-value">${esc(formatBytes(stats.totalBytes))}</div>
          <div class="stat-label mb-3">${offlineCache ? 'Offline cache size on this device' : 'Total database size'} · ${stats.assetCount} assets · ${stats.photoCount} photos</div>
          <div class="meter-labels"><span>Database pages used</span><span>${esc(formatBytes(stats.usedBytes))}</span></div>
          <div class="meter-track mb-2"><div class="meter-fill" style="width:${usedPct}%"></div></div>
          <div class="meter-labels"><span>Photos stored in SQLite</span><span>${esc(formatBytes(stats.photoBytes))}</span></div>
          <div class="meter-track mb-2"><div class="meter-fill" style="width:${photoPct}%"></div></div>
          <div class="meter-labels"><span>Scan &amp; audit log data</span><span>${esc(formatBytes(stats.logBytes))}</span></div>
          <div class="meter-track mb-2"><div class="meter-fill" style="width:${logPct}%"></div></div>
          <div class="meter-detail">${stats.scanCount} scan events · ${stats.auditCount} audit rows · ${esc(formatBytes(stats.freeBytes))} free pages</div>
          <div class="detail-actions"><button type="button" class="btn btn-secondary btn-sm" data-action="db-vacuum">${icon('database', 14)} Compact (VACUUM)</button></div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><span class="panel-title">Storage Mode ${infoTip(storageModeTip)}</span></div>
        <div class="panel-body">
          ${isRemote ? `
            <dl class="kv-list mb-3">
              <dt>Server</dt><dd class="mono">${esc(info.baseUrl)}</dd>
              <dt>Sync status</dt><dd>${esc(info.sync)}${info.pending ? ` · ${info.pending} queued` : ''}${info.lastSyncAt ? ` · last sync ${esc(formatDateTime(info.lastSyncAt))}` : ''}</dd>
              ${info.syncError ? `<dt>Sync message</dt><dd>${esc(info.syncError)}</dd>` : ''}
            </dl>
            <div class="form-group"><label class="form-label" for="db-remote-url">Server URL</label><input class="form-input" id="db-remote-url" value="${esc(cfg.baseUrl || info.baseUrl || '')}" placeholder="https://inventory.example.com"></div>
            <div class="form-group"><label class="form-label" for="db-remote-key">API Key</label><input class="form-input mono" id="db-remote-key" type="password" value="${esc(cfg.apiKey || '')}" placeholder="TAGVOUCH_API_KEY"></div>
            <div class="detail-actions">
              <button type="button" class="btn btn-secondary" data-action="db-remote-test">${icon('refresh', 15)} Test Connection</button>
              <button type="button" class="btn btn-primary" data-action="db-remote-save">Save &amp; Reconnect</button>
            </div>
          ` : `
            <dl class="kv-list mb-3">
              <dt>Linked file</dt><dd>${info.linked ? `<span class="mono">${esc(info.fileName)}</span> ${info.needsFilePermission ? '<span class="badge badge-warning">Permission needed</span>' : '<span class="badge badge-success">Synced</span>'}` : '<span class="muted">Not linked</span>'}</dd>
              <dt>Sync status</dt><dd>${esc(info.sync)}</dd>
            </dl>
            <div class="detail-actions">
              ${supportsFileLink ? `
                <button type="button" class="btn btn-primary" data-action="db-link-file">${icon('download', 15)} Link New .sqlite File</button>
                <button type="button" class="btn btn-secondary" data-action="db-open-file">${icon('upload', 15)} Open Linked .sqlite</button>
                ${info.linked ? `<button type="button" class="btn btn-ghost" data-action="db-unlink">Unlink</button>` : ''}
                ${info.needsFilePermission ? `<button type="button" class="btn btn-secondary" data-action="db-grant-permission">Grant File Permission</button>` : ''}
              ` : ''}
            </div>
            <div class="detail-actions"><button type="button" class="btn btn-ghost btn-sm" data-action="db-connect-remote">${icon('database', 14)} Connect to a Remote Server Instead…</button></div>
          `}
          <div class="detail-actions"><button type="button" class="btn btn-dark btn-sm" data-action="open-setup">${icon('refresh', 14)} Re-run Setup Wizard</button></div>
        </div>
      </div>
    </div>
    <div class="card-grid mt-3">
      <div class="panel">
        <div class="panel-head"><span class="panel-title">Backup &amp; Restore (.sqlite) ${infoTip('Download a complete copy of the database, or restore a previously downloaded .sqlite file. Restoring replaces current data.')}</span></div>
        <div class="panel-body">
          <div class="detail-actions">
            <button type="button" class="btn btn-primary" data-action="db-backup">${icon('download', 15)} Download .sqlite Backup</button>
            <label class="btn btn-secondary" for="db-restore-input" style="margin:0">${icon('upload', 15)} Restore from .sqlite<input type="file" id="db-restore-input" accept=".sqlite,.db,application/vnd.sqlite3,application/octet-stream" hidden></label>
          </div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><span class="panel-title">Backup &amp; Clear Old Logs ${infoTip('Downloads a JSON archive of old scan + audit logs first. Only after the archive is downloaded are those log rows removed and VACUUM run. Assets, photos, users, templates, and settings stay intact.')}</span></div>
        <div class="panel-body">
          <div class="form-group"><label class="form-label" for="db-log-retention">Clear logs older than</label><select class="form-select" id="db-log-retention"><option value="7">7 days</option><option value="30" selected>30 days</option><option value="90">90 days</option><option value="365">1 year</option><option value="all">All logs</option></select></div>
          <button type="button" class="btn btn-danger" data-action="db-clear-logs">${icon('archive', 15)} Download Log Archive &amp; Clear</button>
        </div>
      </div>
    </div>
    <div class="card-grid mt-3">
      <div class="panel">
        <div class="panel-head"><span class="panel-title">Import &amp; Export ${infoTip('Flattened export keeps core columns and custom.<key> columns. JSON import/export supports the same fields.')}</span></div>
        <div class="panel-body">
          <div class="detail-actions">
            <button type="button" class="btn btn-secondary" data-action="db-export-csv">${icon('download', 15)} Export CSV</button>
            <button type="button" class="btn btn-secondary" data-action="db-export-json">${icon('download', 15)} Export JSON</button>
            <label class="btn btn-secondary" for="db-import-input" style="margin:0">${icon('upload', 15)} Import CSV / JSON<input type="file" id="db-import-input" accept=".csv,.json,text/csv,application/json" hidden></label>
          </div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><span class="panel-title">App Settings &amp; Admin PIN</span></div>
        <div class="panel-body">
          <form id="db-settings-form" data-form="db-settings-form">
            <div class="form-group"><label class="form-label" for="db-app-name">App name</label><input class="form-input" id="db-app-name" value="${esc(state.settings.appName || 'TagVouch Inventory')}"></div>
            <div class="form-row">
              <div class="form-group"><label class="form-label" for="db-scan-timeout">Scan timeout (seconds)</label><input class="form-input" id="db-scan-timeout" type="number" min="5" max="900" value="${Math.round((state.settings.scanTimeoutMs || 120000) / 1000)}"></div>
              <div class="form-group"><label class="form-label" for="db-idle-lock">Admin idle lock (seconds)</label><input class="form-input" id="db-idle-lock" type="number" min="30" max="3600" value="${Math.round((state.settings.adminIdleLockMs || 300000) / 1000)}"></div>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">${icon('check', 14)} Save Settings</button>
          </form>
          <hr class="hr">
          <form id="db-pin-form" data-form="db-pin-form">
            <div class="form-label">Admin View PIN <span class="badge ${state.settings.adminPinSet ? 'badge-success' : 'badge-muted'}">${state.settings.adminPinSet ? 'Set' : 'Not set'}</span> ${infoTip('Optional 4–8 digit PIN. Leave blank when removing. After 5 incorrect attempts, login is temporarily locked with an escalating timeout.')}</div>
            <div class="form-row">
              <input class="form-input" id="db-pin-new" type="password" inputmode="numeric" minlength="4" maxlength="8" placeholder="New 4–8 digit PIN" autocomplete="off">
              <input class="form-input" id="db-pin-confirm" type="password" inputmode="numeric" minlength="4" maxlength="8" placeholder="Confirm PIN" autocomplete="off">
            </div>
            <div class="detail-actions">
              <button type="submit" class="btn btn-secondary btn-sm">${icon('lock', 14)} Save PIN</button>
              ${state.settings.adminPinSet ? `<button type="button" class="btn btn-ghost btn-sm" data-action="db-remove-pin">Remove PIN</button>` : ''}
            </div>
          </form>
          <hr class="hr">
          <div class="form-label">Encrypted Credential Storage <span class="badge ${state.settings.secretsEnabled ? 'badge-success' : 'badge-muted'}">${state.settings.secretsEnabled ? 'Enabled' : 'Disabled'}</span> ${infoTip(secretsTip)}</div>
          ${state.settings.secretsLocked ? `<div class="scan-banner danger">${icon('warning', 16)} <span>Encrypted credentials were found, but no matching secrets key is available. Enter the secrets key${isRemote ? ' on the server' : ''} to unlock them.</span></div>` : ''}
          ${isRemote ? '' : `
            <form id="db-secrets-form" data-form="db-secrets-form">
              <div class="form-row">
                <input class="form-input" id="db-secrets-key" type="password" placeholder="${state.settings.secretsEnabled ? 'Enter a new secrets key to re-encrypt' : 'Enter a secrets key to enable encryption'}" autocomplete="new-password">
                <button type="submit" class="btn btn-secondary btn-sm">${icon('lock', 14)} ${state.settings.secretsEnabled ? 'Change Key' : 'Enable Encryption'}</button>
              </div>
              ${state.settings.secretsEnabled ? `<div class="detail-actions"><button type="button" class="btn btn-ghost btn-sm" data-action="db-remove-secrets-key">Remove Key &amp; Decrypt</button></div>` : ''}
            </form>
          `}
        </div>
      </div>
    </div>
    ${templates.length ? `<div class="panel mt-3"><div class="panel-head"><span class="panel-title">Reusable Templates</span></div><div class="panel-body"><div class="flex gap-2 wrap">${templates.map((tpl) => `<span class="pill">${esc(tpl.name)} <span class="pill-count">${tpl.fields?.length || 0}</span><button type="button" class="btn btn-ghost btn-sm" data-action="delete-template" data-id="${esc(tpl.id)}" title="Delete template">${icon('x', 12)}</button></span>`).join('')}</div></div></div>` : ''}
    </div>
    </details>
  `;
}

async function renderStartupError(error) {
  state.bootError = error;
  document.getElementById('app').innerHTML = `
    <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px">
      <div class="panel" style="max-width:540px;width:100%"><div class="panel-body" style="text-align:center;padding:28px">
        <div class="empty-icon" style="width:54px;height:54px;margin:0 auto 12px;border-radius:15px;background:var(--color-danger-soft);color:var(--color-danger);display:flex;align-items:center;justify-content:center">${icon('warning', 26)}</div>
        <h2>Could not open TagVouch storage</h2>
        <p class="small mt-2">${esc(error?.message || 'Unknown storage error.')}</p>
        <div class="detail-actions" style="justify-content:center">
          <button type="button" class="btn btn-primary" data-action="retry-boot">${icon('refresh', 15)} Retry</button>
          <button type="button" class="btn btn-secondary" data-action="open-setup">Set Up Storage</button>
        </div>
      </div></div>
    </div>
  `;
}

async function renderApp() {
  if (!state.store) return;
  const route = parseRoute();
  state.view = route.view;
  state.clientTab = route.clientTab;
  state.adminTab = route.adminTab;
  if (!state.settings.adminPinSet) state.adminUnlocked = true;
  if (state.view === 'admin' && state.settings.adminPinSet && !state.adminUnlocked) {
    document.getElementById('app').innerHTML = `<div class="app-shell">${renderHeader()}${offlineBannerSlotHtml()}<main class="app-main">${renderAdminLock()}</main>${renderFooter()}</div>`;
    resetIdleTimer();
    return;
  }
  let content = '';
  if (state.view === 'scan') content = renderScanStationView();
  else if (state.view === 'client') content = renderClientView();
  else content = await renderAdminView();
  document.getElementById('app').innerHTML = `<div class="app-shell">${renderHeader()}${offlineBannerSlotHtml()}<main class="app-main">${content}</main>${renderFooter()}</div>`;
  updateInstallButton();
  if (state.view === 'client' || (state.view === 'admin' && state.adminTab === 'catalog')) {
    renderCatalogResultsOnly();
  }
  if (state.view === 'admin') {
    if (state.adminTab === 'provision') {
      updateProvisionPreview();
      updateWriterPreview();
    }
    resetIdleTimer();
  }
}

function scheduleStaleScanSweep() {
  if (staleScanTimer) clearInterval(staleScanTimer);
  staleScanTimer = setInterval(async () => {
    if (!state.store) return;
    try { await state.store.expireStaleScans(); } catch { /* ignore */ }
  }, 30000);
}

function scheduleExternalScanPolling() {
  if (externalScanTimer) clearInterval(externalScanTimer);
  externalScanTimer = null;
  if (typeof state.store?.listPendingScans !== 'function') return;

  const poll = async () => {
    try {
      const scans = await state.store.listPendingScans();
      for (const scan of scans) {
        if (!scan?.id || processedExternalScans.has(scan.id)) continue;
        if (scan.details?.direct_scan) continue;
        const identifier = String(scan.identifier || scan.expected_identifier || '').trim();
        if (!identifier) continue;

        processedExternalScans.add(scan.id);
        await state.store.updateScan(scan.id, {
          status: 'COMPLETED',
          details: { ...scan.details, external_wifi_scan: true, delivered_to_pwa: true }
        }).catch(() => {});
        toast(`Wi-Fi scan received: ${identifier}`, 'info');
        startDirectScanFromValue(identifier, 'NFC');
      }
    } catch {
      // The remote server may be temporarily offline; the next poll retries.
    }
  };

  poll();
  externalScanTimer = setInterval(poll, 1000);
}

function resetIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  if (state.view !== 'admin' || !state.settings.adminPinSet || !state.adminUnlocked) return;
  const ms = Math.max(30000, Number(state.settings.adminIdleLockMs) || 300000);
  idleTimer = setTimeout(async () => {
    state.adminUnlocked = false;
    if (state.store?.mode === 'remote') state.store.clearAdminToken?.();
    toast('Admin view locked after inactivity.', 'info');
    if (state.view === 'admin') await renderApp();
  }, ms);
}

function bindActivity() {
  ['pointerdown', 'keydown'].forEach((evt) => document.addEventListener(evt, () => {
    if (state.view === 'admin' && state.settings.adminPinSet && state.adminUnlocked) resetIdleTimer();
  }, { passive: true }));
}

/* ===================== ROLE SELECTION ===================== */

function ensureRoleRoot() {
  let root = qs('#role-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'role-root';
    document.body.appendChild(root);
  }
  return root;
}

function hideRoleScreen() {
  const root = qs('#role-root');
  if (root) root.remove();
}

function showRoleScreen() {
  const root = ensureRoleRoot();
  root.className = 'onboarding-overlay role-overlay';
  const info = state.store?.getState?.() || {};
  const storageHint = info.mode === 'remote'
    ? 'Option 2 — Remote TagVouch Server'
    : (info.linked ? `Option 1 — Linked to ${info.fileName}` : 'Option 1 — Standalone Local SQLite');
  const remembered = getRememberedRole();
  root.innerHTML = `
    <div class="wizard-shell role-shell">
      <div class="wizard-utility">${themeToggleHtml(false)}</div>
      <div class="wizard-brand">
        <div class="wizard-logo">${logoSvg(64)}</div>
        <h1>${esc(state.settings.appName || 'TagVouch')}</h1>
        <p>${esc(storageHint)}</p>
      </div>
      <div class="choice-grid role-grid">
        <button type="button" class="choice-card emerald" data-action="enter-role" data-role="client">
          <div class="choice-icon">${icon('scan', 22)}</div>
          <h3>Client View</h3>
          <p>Field scanning with <strong>Physical Presence Proof</strong>, Check-Out / Return, Spot-Check Verify, and Photo Catalog.</p>
        </button>
        <button type="button" class="choice-card amber" data-action="enter-role" data-role="scan">
          <div class="choice-icon">${icon('keyboard', 22)}</div>
          <h3>Scan Station</h3>
          <p>Focused check-in / check-out station — scan an item, enter the user code, and confirm. No catalog browsing or admin tools.</p>
        </button>
        <button type="button" class="choice-card" data-action="enter-role" data-role="admin">
          <div class="choice-icon">${icon('shield', 22)}</div>
          <h3>Admin View</h3>
          <p>Manage inventory &amp; photos, write/lock NFC tags, manage authorized users, audit logs, and SQLite backups.</p>
        </button>
      </div>
      <div class="role-remember">
        <label class="check-row"><input type="checkbox" id="remember-role" ${remembered ? 'checked' : ''}> Remember my role on this device</label>
      </div>
    </div>`;
}

function enterRole(role) {
  if (role !== 'client' && role !== 'admin' && role !== 'scan') return;
  const checkbox = qs('#remember-role');
  setRememberedRole(checkbox?.checked ? role : null);
  hideRoleScreen();
  if (role === 'admin') {
    const tab = ['catalog', 'provision', 'users', 'activity'].includes(state.adminTab) ? state.adminTab : 'catalog';
    navigate(`#/admin/${tab}`);
  } else if (role === 'scan') {
    navigate('#/scan');
  } else {
    navigate('#/client/catalog');
  }
}

/* ===================== ONBOARDING ===================== */

function openOnboarding(initial = {}) {
  hideRoleScreen();
  state.onboarding = {
    step: initial.step || 1,
    choice: initial.choice || null,
    newData: { adminPin: '', pinConfirm: '', userCode: '', userName: '', secretsKey: '', sampleData: true, linkFileName: '' },
    existingMode: 'file',
    file: null,
    remoteUrl: '',
    remoteKey: '',
    testResult: null,
    linkedFile: false,
    error: ''
  };
  ensureOnboardingRoot();
  renderOnboarding();
}

function ensureOnboardingRoot() {
  let root = qs('#onboarding-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'onboarding-root';
    root.className = 'onboarding-overlay';
    document.body.appendChild(root);
  }
}

function closeOnboarding() {
  const root = qs('#onboarding-root');
  if (root) root.remove();
  state.onboarding = null;
}

function onboardingStepsHtml(step) {
  return `<div class="wizard-steps">
    <div class="wizard-dot ${step === 1 ? 'active' : step > 1 ? 'done' : ''}">${step > 1 ? '✓' : '1'}</div>
    <div class="wizard-line ${step > 1 ? 'done' : ''}"></div>
    <div class="wizard-dot ${step === 2 ? 'active' : step > 2 ? 'done' : ''}">${step > 2 ? '✓' : '2'}</div>
    <div class="wizard-line ${step > 2 ? 'done' : ''}"></div>
    <div class="wizard-dot ${step === 3 ? 'active' : ''}">3</div>
  </div>`;
}

function renderOnboarding() {
  const root = qs('#onboarding-root');
  const ob = state.onboarding;
  if (!root || !ob) return;
  const displayStep = ob.choice === 'existing' ? 2 : ob.step;
  let body = '';
  if (ob.step === 1) {
    body = `
      <div class="choice-grid">
        <button type="button" class="choice-card emerald ${ob.choice === 'new' ? 'selected' : ''}" data-action="onboarding-choice" data-choice="new">
          <div class="choice-icon">${icon('plus', 22)}</div>
          <div>
            <h3>Start a New Inventory</h3>
            <p>Option 1 — Standalone Local SQLite. Best for starting fresh on this device with optional local <code>.sqlite</code> file auto-sync.</p>
          </div>
          <span class="badge badge-success">Recommended for Standalone</span>
        </button>
        <button type="button" class="choice-card ${ob.choice === 'existing' ? 'selected' : ''}" data-action="onboarding-choice" data-choice="existing">
          <div class="choice-icon">${icon('database', 22)}</div>
          <div>
            <h3>Connect an Existing Database</h3>
            <p>Open an existing <code>.sqlite</code> / <code>.db</code> backup file OR connect to a running TagVouch Docker / Server instance (Option 2).</p>
          </div>
          <span class="badge badge-primary">Existing File or Server</span>
        </button>
      </div>
    `;
  } else if (ob.step === 2 && ob.choice === 'new') {
    const d = ob.newData;
    body = `
      <div class="wizard-card stack">
        <h2>Step 2: Configure Your New Vault</h2>
        <div class="form-row">
          <div class="form-group"><label class="form-label" for="ob-user-name">First Authorized User Name *</label><input class="form-input" id="ob-user-name" value="${esc(d.userName)}" placeholder="e.g. Alex Rivera" autocomplete="off"></div>
          <div class="form-group"><label class="form-label" for="ob-user-code">User Code (PIN / Badge) *</label><input class="form-input mono" id="ob-user-code" value="${esc(d.userCode)}" placeholder="e.g. 1001" autocomplete="off"></div>
        </div>
        <div class="form-row">
          <div class="form-group"><label class="form-label" for="ob-pin">Optional Admin PIN, 4–8 digits (leave blank to disable)</label><input class="form-input mono" id="ob-pin" type="password" inputmode="numeric" minlength="4" maxlength="8" value="${esc(d.adminPin)}" placeholder="e.g. 1234" autocomplete="off"></div>
          <div class="form-group"><label class="form-label" for="ob-pin-confirm">Confirm Admin PIN</label><input class="form-input mono" id="ob-pin-confirm" type="password" inputmode="numeric" minlength="4" maxlength="8" value="${esc(d.pinConfirm)}" placeholder="Repeat PIN" autocomplete="off"></div>
        </div>
        <div class="form-group">
          <label class="form-label" for="ob-secrets-key">Optional Secrets Key (enables encrypted password &amp; user-code storage) ${infoTip('When set, the Admin PIN hash and authorized user codes are encrypted at rest with AES-256-GCM. The key is stored on this device, not in the SQLite database.')}</label>
          <input class="form-input" id="ob-secrets-key" type="password" value="${esc(d.secretsKey)}" placeholder="Leave blank to keep credentials unencrypted" autocomplete="new-password">
        </div>
        <div class="sample-toggle">
          <div>
            <div style="font-size:13px;font-weight:700">Load Sample Assets and Users ${infoTip('Great for testing scanning, presence verification, and photo cards immediately. Uncheck to start completely blank.')}</div>
          </div>
          <input type="checkbox" id="ob-sample" ${d.sampleData ? 'checked' : ''}>
        </div>
        ${ob.error ? `<div class="scan-banner danger">${icon('warning', 16)} <span>${esc(ob.error)}</span></div>` : ''}
        <div class="wizard-actions">
          <button type="button" class="btn btn-outline" data-action="onboarding-back">← Back</button>
          <button type="button" class="btn btn-primary" data-action="onboarding-next">Next: Storage &amp; Backup →</button>
        </div>
      </div>
    `;
  } else if (ob.step === 3 && ob.choice === 'new') {
    const d = ob.newData;
    const canLink = Boolean(state.store?.supportsFileLink());
    body = `
      <div class="wizard-card stack">
        <h2>Step 3: Optional Local File Auto-Sync ${infoTip('TagVouch saves your SQLite database in browser storage automatically. You can also link a visible inventory.sqlite file in any folder (such as Documents, OneDrive, or Google Drive) so backups stay visible on disk. Uses Chrome/Edge File System Access API. On unsupported browsers, download .sqlite backups anytime from Admin → Activity & DB Manager.')}</h2>
        <div class="link-file-box">
          <div class="link-status">${d.linkFileName ? `✓ Linked to ${esc(d.linkFileName)}` : (canLink ? 'No local file linked yet.' : 'File System Access API is not available in this browser — IndexedDB and backup downloads still work.')}</div>
          ${canLink ? `<button type="button" class="btn btn-primary" data-action="onboarding-link-file">${d.linkFileName ? 'Change Linked File' : 'Link Local .sqlite File'}</button>` : ''}
        </div>
        ${ob.error ? `<div class="scan-banner danger">${icon('warning', 16)} <span>${esc(ob.error)}</span></div>` : ''}
        <div class="wizard-actions">
          <button type="button" class="btn btn-outline" data-action="onboarding-back">← Back</button>
          <div class="flex gap-2 wrap">
            <button type="button" class="btn btn-ghost" data-action="onboarding-finish">Skip for now</button>
            <button type="button" class="btn btn-success" data-action="onboarding-finish">Finish &amp; Open ${esc(state.settings.appName || 'TagVouch')} ✓</button>
          </div>
        </div>
      </div>
    `;
  } else if (ob.step === 2 && ob.choice === 'existing') {
    body = `
      <div class="wizard-card stack">
        <h2>Connect Existing Database</h2>
        <div class="tab-bar">
          <button type="button" class="${ob.existingMode === 'file' ? 'active' : ''}" data-action="onboarding-existing-mode" data-mode="file">Open Local .sqlite File</button>
          <button type="button" class="${ob.existingMode === 'remote' ? 'active' : ''}" data-action="onboarding-existing-mode" data-mode="remote">Connect Remote Server (Option 2)</button>
        </div>
        ${ob.existingMode === 'file' ? `
          <div id="ob-dropzone" class="dropzone" role="button" tabindex="0">
            <div class="dropzone-icon">Drag &amp; drop a <code>.sqlite</code> or <code>.db</code> file here</div>
            <div class="small muted" style="margin:4px 0 12px">or choose a file from your device</div>
            <span class="btn btn-primary btn-sm">${icon('upload', 14)} Browse File</span>
            <input type="file" id="ob-sqlite-file" accept=".sqlite,.db,application/vnd.sqlite3,application/octet-stream" hidden>
          </div>
          ${ob.file ? `<div class="scan-banner">${icon('check', 16)} <span>Selected: <strong>${esc(ob.file.name)}</strong> (${esc(formatBytes(ob.file.size))}) — validated before loading.</span></div>` : ''}
        ` : `
          <div class="form-group"><label class="form-label" for="ob-remote-url">TagVouch Server URL *</label><input class="form-input" id="ob-remote-url" type="url" value="${esc(ob.remoteUrl)}" placeholder="https://inventory.example.com or http://localhost:5055"></div>
          <div class="form-group"><label class="form-label" for="ob-remote-key">API Key *</label><input class="form-input mono" id="ob-remote-key" type="password" value="${esc(ob.remoteKey)}" placeholder="TAGVOUCH_API_KEY"></div>
          <div>
            <button type="button" class="btn btn-primary" data-action="onboarding-test-remote">${icon('refresh', 15)} ${ob.testResult ? 'Test Connection Again' : 'Test Connection'}</button>
          </div>
          ${ob.testResult ? `<div class="scan-banner ${ob.testResult.ok ? '' : 'danger'}">${icon(ob.testResult.ok ? 'check' : 'warning', 16)} <span>${esc(ob.testResult.message)}</span></div>` : ''}
        `}
        ${ob.error ? `<div class="scan-banner danger">${icon('warning', 16)} <span>${esc(ob.error)}</span></div>` : ''}
        <div class="wizard-actions">
          <button type="button" class="btn btn-outline" data-action="onboarding-back">← Back</button>
          ${ob.existingMode === 'file'
            ? `<button type="button" class="btn btn-primary" data-action="onboarding-finish" ${ob.file ? '' : 'disabled'}>Open Existing Database →</button>`
            : `<button type="button" class="btn btn-primary" data-action="onboarding-finish">Connect &amp; Open →</button>`}
        </div>
      </div>
    `;
  } else {
    ob.step = 1;
    renderOnboarding();
    return;
  }
  root.innerHTML = `
    <div class="wizard-shell">
      <div class="wizard-utility">${themeToggleHtml(false)}</div>
      <div class="wizard-brand">
        <div class="wizard-logo">${logoSvg(64)}</div>
        <h1>Welcome to ${esc(state.settings.appName || 'TagVouch')}</h1>
        <p>No database was found on this device yet. Let's get you set up in under a minute.</p>
      </div>
      ${onboardingStepsHtml(displayStep)}
      ${body}
    </div>
  `;
  const dropzone = qs('#ob-dropzone', root);
  if (dropzone) {
    dropzone.addEventListener('click', (event) => {
      if (event.target.closest('#ob-sqlite-file')) return;
      qs('#ob-sqlite-file')?.click();
    });
    dropzone.addEventListener('dragover', (event) => { event.preventDefault(); dropzone.classList.add('dragover'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (event) => {
      event.preventDefault();
      dropzone.classList.remove('dragover');
      const file = event.dataTransfer?.files?.[0];
      if (file) { state.onboarding.file = file; state.onboarding.error = ''; renderOnboarding(); }
    });
  }
}

function syncOnboardingInputsFromDom() {
  const ob = state.onboarding;
  if (!ob) return;
  const val = (id) => qs(`#${id}`)?.value;
  if (ob.step === 2 && ob.choice === 'new') {
    ob.newData.adminPin = val('ob-pin') ?? ob.newData.adminPin;
    ob.newData.pinConfirm = val('ob-pin-confirm') ?? ob.newData.pinConfirm;
    ob.newData.userCode = val('ob-user-code') ?? ob.newData.userCode;
    ob.newData.userName = val('ob-user-name') ?? ob.newData.userName;
    ob.newData.secretsKey = val('ob-secrets-key') ?? ob.newData.secretsKey;
    const sample = qs('#ob-sample');
    if (sample) ob.newData.sampleData = sample.checked;
  } else if (ob.step === 2 && ob.choice === 'existing') {
    ob.remoteUrl = val('ob-remote-url') ?? ob.remoteUrl;
    ob.remoteKey = val('ob-remote-key') ?? ob.remoteKey;
  }
}

async function onboardingNext() {
  const ob = state.onboarding;
  if (!ob) return;
  syncOnboardingInputsFromDom();
  ob.error = '';
  if (ob.choice === 'new' && ob.step === 2) {
    const d = ob.newData;
    if (d.adminPin || d.pinConfirm) {
      if (!/^\d{4,8}$/.test(d.adminPin)) { ob.error = 'Admin PIN must be 4 to 8 digits, or leave both PIN fields blank.'; renderOnboarding(); return; }
      if (d.adminPin !== d.pinConfirm) { ob.error = 'Admin PIN and confirmation do not match.'; renderOnboarding(); return; }
    }
    if (!d.userCode || !d.userName) { ob.error = 'Enter the first authorized user name and user code.'; renderOnboarding(); return; }
    ob.step = 3;
    renderOnboarding();
  }
}

async function onboardingTestRemote() {
  const ob = state.onboarding;
  if (!ob) return;
  syncOnboardingInputsFromDom();
  if (!ob.remoteUrl || !ob.remoteKey) { ob.error = 'Enter both the Server URL and API Key.'; renderOnboarding(); return; }
  ob.error = '';
  ob.testResult = { ok: false, message: 'Testing connection…' };
  renderOnboarding();
  try {
    const temp = new RemoteStore({ baseUrl: ob.remoteUrl.trim(), apiKey: ob.remoteKey.trim() });
    const result = await temp.testConnection();
    ob.testResult = result;
  } catch (error) {
    ob.testResult = { ok: false, message: error.message || 'Connection failed.' };
  }
  renderOnboarding();
}

async function onboardingFinish() {
  const ob = state.onboarding;
  if (!ob || !state.store) return;
  syncOnboardingInputsFromDom();
  ob.error = '';
  try {
    if (ob.choice === 'new') {
      const d = ob.newData;
      if (!d.userCode || !d.userName) throw new Error('First authorized user code and name are required.');
      if (d.secretsKey && d.secretsKey.trim()) {
        await state.store.applySecretsKey(d.secretsKey.trim());
        state.settings = state.store.getSettings();
      }
      if (d.adminPin) await state.store.setAdminPin(d.adminPin);
      await state.store.createUser({ user_code: d.userCode.trim(), name: d.userName.trim(), active: true });
      if (d.sampleData) {
        const samples = (await import('./core/schema.js')).sampleAssets();
        await state.store.batchCreateAssets(samples);
        const susers = (await import('./core/schema.js')).sampleUsers();
        for (const u of susers) {
          try { await state.store.createUser(u); } catch { /* duplicate sample code skipped */ }
        }
      }
      saveConfig(localConfig());
      await state.store.updateSettings({ seededSampleData: Boolean(d.sampleData) }).catch(() => {});
      closeOnboarding();
      await attachStore(state.store, { showRole: true });
      toast('Inventory ready.', 'success');
      return;
    }
    if (ob.existingMode === 'file') {
      if (!ob.file) throw new Error('No .sqlite file selected.');
      await state.store.restoreFromFile(ob.file);
      saveConfig(localConfig());
      closeOnboarding();
      clearPhotoCache();
      await attachStore(state.store, { showRole: true });
      toast('Existing database loaded.', 'success');
      return;
    }
    const remote = new RemoteStore({ baseUrl: ob.remoteUrl.trim(), apiKey: ob.remoteKey.trim() });
    await remote.init();
    const old = state.store;
    saveConfig(remoteConfig(ob.remoteUrl, ob.remoteKey));
    closeOnboarding();
    clearPhotoCache();
    try { await old.dispose?.(); } catch { /* ignore */ }
    await attachStore(remote, { showRole: true });
    toast('Connected to remote inventory.', 'success');
  } catch (error) {
    ob.error = error.message || 'Setup failed.';
    renderOnboarding();
  }
}

/* ===================== BOOT & ATTACH ===================== */

async function attachStore(store, { showRole = false } = {}) {
  state.store = store;
  state.settings = store.getSettings();
  state.adminUnlocked = !state.settings.adminPinSet;
  applyStoreSyncState();
  await refreshAssets();
  state.filters.view = state.settings.catalogView || 'grid';
  applyManifest(state.settings.appName);
  scheduleStaleScanSweep();
  scheduleExternalScanPolling();
  const route = parseRoute();
  state.view = route.view;
  state.clientTab = route.clientTab;
  state.adminTab = route.adminTab;
  await renderApp();
  if (showRole) {
    const remembered = getRememberedRole();
    if (remembered === 'admin') navigate(`#/admin/${state.adminTab || 'catalog'}`);
    else if (remembered === 'scan') navigate('#/scan');
    else if (remembered === 'client') navigate('#/client/catalog');
    else showRoleScreen();
  }
}

async function boot() {
  initTheme();
  registerServiceWorker();
  bindInstallPrompt();
  bindActivity();
  bindInfoTips();
  installOfflineWatchers();
  const config = loadConfig();
  try {
    if (config?.mode === 'remote') {
      const store = await openStore(config);
      await attachStore(store, { showRole: true });
      return;
    }
    const store = new LocalStore();
    await store.init();
    state.store = store;
    state.settings = store.getSettings();
    if (!store.existed) {
      openOnboarding();
      return;
    }
    if (!config) saveConfig(localConfig());
    await attachStore(store, { showRole: true });
  } catch (error) {
    await renderStartupError(error);
  }
}

/* ===================== ACTION HANDLERS ===================== */

async function handleAction(action, target, event) {
  const id = target.dataset.id;
  switch (action) {
    case 'sync-now': await syncRemoteNow({ manual: true }); break;
    case 'dismiss-sync-errors': await state.store?.clearSyncErrors?.(); await renderApp(); break;
    case 'toggle-theme': toggleTheme(); break;
    case 'open-role-screen': showRoleScreen(); break;
    case 'enter-role': enterRole(target.dataset.role); break;
    case 'admin-tab': navigate(`#/admin/${target.dataset.tab}`); break;
    case 'kpi-filter': {
      const kpi = target.dataset.kpi;
      if (kpi === 'unfinished') {
        state.logsTab = 'scans';
        state.logsFilter = { search: '', status: '', action: '' };
        navigate('#/admin/activity');
        break;
      }
      state.filters.search = '';
      state.filters.category = '';
      state.filters.status = '';
      state.filters.signedOutOnly = kpi === 'signed_out';
      state.filters.verifiedToday = kpi === 'verified_today';
      navigate('#/admin/catalog');
      break;
    }
    case 'open-scanner': openScannerModal(target.dataset.scanTab || null); break;
    case 'admin-rfid-debug': openAdminRfidDebug(); break;
    case 'admin-rfid-copy': {
      if (!state.debugTag) break;
      try {
        await navigator.clipboard.writeText(JSON.stringify(state.debugTag, null, 2));
        toast('Raw RFID/NFC debug data copied.', 'success');
      } catch {
        toast('Clipboard access is unavailable.', 'error');
      }
      break;
    }
    case 'open-item': await openItemDetail(id); break;
    case 'item-action': {
      const asset = state.assets.find((a) => a.id === id) || await state.store.getAsset(id);
      if (!asset) { toast('Asset not found.', 'error'); break; }
      const actionName = target.dataset.actionName;
      if (target.dataset.proof === '1' && state.directProof?.assetId === id) await startDirectActionFlow(asset, actionName);
      else await startPresenceGate(asset, actionName);
      break;
    }
    case 'add-asset': await openAssetForm(); break;
    case 'asset-scan-uid': {
      const af = state.assetForm;
      if (!af?.modal) break;
      const holder = qs('#asset-nfc-scanner', af.modal.body);
      if (!holder) break;
      if (af.scanner) {
        cleanupActiveScanner();
        af.scanner = null;
        holder.hidden = true;
        holder.innerHTML = '';
        break;
      }
      holder.hidden = false;
      holder.innerHTML = '<div class="scan-status">Starting scanner…</div>';
      af.scanner = mountScanner(holder, {
        initialTab: isNfcSupported() ? 'nfc' : (isCameraScanSupported() ? 'camera' : 'wedge'),
        onResult: (res) => {
          const parsed = parseTagPayload(res.payloadText || res.raw);
          const captured = res.uid || parsed.serial || res.raw || '';
          const input = qs('#asset-nfc', af.modal.body);
          if (input && captured) {
            input.value = res.uid ? (normalizeNfcUid(res.uid) || String(res.uid)) : String(captured).trim();
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus?.();
          }
          af.scanner = null;
          cleanupActiveScanner();
          holder.hidden = true;
          holder.innerHTML = '';
          toast(captured ? 'Tag UID captured.' : 'No UID found on that tag.', captured ? 'success' : 'warning');
        }
      });
      break;
    }
    case 'edit-asset': closeModal(); await openAssetForm({ assetId: id }); break;
    case 'duplicate-asset': closeModal(); await openDuplicateAsset(id); break;
    case 'delete-asset': await deleteAssetFlow(id); break;
    case 'close-modal': closeModal(); break;
    case 'filter-pill': {
      const filter = target.dataset.filter;
      if (filter === 'all') { state.filters.signedOutOnly = false; state.filters.verifiedToday = false; }
      else if (filter === 'signed_out') { state.filters.signedOutOnly = !state.filters.signedOutOnly; if (state.filters.signedOutOnly) state.filters.verifiedToday = false; }
      else if (filter === 'verified_today') { state.filters.verifiedToday = !state.filters.verifiedToday; if (state.filters.verifiedToday) state.filters.signedOutOnly = false; }
      await renderApp();
      break;
    }
    case 'clear-filters':
      state.filters = { search: '', category: '', status: '', signedOutOnly: false, verifiedToday: false, view: state.filters.view };
      await renderApp();
      break;
    case 'set-catalog-view': {
      const view = target.dataset.view;
      state.filters.view = view;
      await state.store.updateSettings({ catalogView: view }).catch(() => {});
      state.settings = state.store.getSettings();
      await renderApp();
      break;
    }
    case 'add-custom-row': {
      const root = qs(`#${target.dataset.target || 'asset-custom-rows'}`);
      if (root) root.insertAdjacentHTML('beforeend', customRowHtml('', ''));
      if (action === 'add-custom-row' && target.dataset.target === 'writer-custom-rows') updateWriterPreview();
      break;
    }
    case 'remove-custom-row':
      target.closest('.custom-field-row')?.remove();
      if (qs('#writer-payload')) updateWriterPreview();
      break;
    case 'remove-asset-photo': {
      const af = state.assetForm;
      if (!af) break;
      af.pendingPhoto = null;
      af.removePhoto = true;
      const holder = qs('#asset-photo-preview');
      if (holder) holder.innerHTML = assetPhotoPlaceholder(af.existing || {});
      const input = qs('#asset-photo-input');
      if (input) input.value = '';
      break;
    }
    case 'scan-again': closeModal(); openScannerModal(); break;
    case 'unknown-add': {
      const unknown = state.unknownTag;
      if (!unknown) break;
      closeModal();
      const draft = {
        serial_number: unknown.parsed.serial || '',
        nfc_uid: unknown.res.uid || '',
        brand: unknown.parsed.brand || '',
        model: unknown.parsed.model || '',
        description: unknown.parsed.description || '',
        custom_fields: unknown.parsed.custom || {},
        status: 'AVAILABLE'
      };
      await openAssetForm({ draft });
      break;
    }
    case 'gate-retry': {
      const flow = state.verifyFlow;
      if (!flow) break;
      flow.modal.close();
      state.verifyFlow = null;
      if (flow.source === 'gate') await startPresenceGate(flow.asset, flow.action);
      else await startDirectActionFlow(flow.asset, flow.action);
      break;
    }
    case 'user-code-cancel': {
      const flow = state.verifyFlow;
      if (flow) { await flow.session.markAll('Cancelled by user before confirmation'); flow.modal.close(); state.verifyFlow = null; }
      break;
    }
    case 'user-back': {
      const flow = state.verifyFlow;
      if (!flow) break;
      flow.user = null; flow.code = '';
      flow.modal.body.innerHTML = userCodeStepHtml(flow.asset, flow.action, flow, '');
      const input = qs('#user-code-input', flow.modal.body);
      if (input) setTimeout(() => input.focus(), 40);
      break;
    }
    case 'user-retry': {
      const flow = state.verifyFlow;
      if (!flow) break;
      flow.modal.close();
      state.verifyFlow = null;
      if (flow.source === 'gate') await startPresenceGate(flow.asset, flow.action);
      else await startDirectActionFlow(flow.asset, flow.action);
      break;
    }
    case 'user-confirm': await confirmUserFlow(); break;
    case 'add-user': await openUserForm(); break;
    case 'edit-user': {
      const user = state.users.find((u) => u.id === id);
      if (user) await openUserForm(user);
      break;
    }
    case 'delete-user': await deleteUserFlow(id); break;
    case 'logs-tab':
      state.logsTab = target.dataset.tab;
      state.logsFilter.search = '';
      state.logsFilter.status = '';
      state.logsFilter.action = '';
      await renderApp();
      break;
    case 'refresh-logs': await refreshLogsTable(); toast('Logs refreshed.', 'info', 1500); break;
    case 'writer-copy': {
      const payload = qs('#writer-payload')?.textContent || '';
      if (!payload) break;
      try { await navigator.clipboard.writeText(payload); toast('Payload copied.', 'success'); }
      catch { toast('Clipboard unavailable.', 'error'); }
      break;
    }
    case 'writer-write': await handleWriterWrite(); break;
    case 'readonly-confirm': await handleReadonlyConfirm(); break;
    case 'db-backup': {
      const bytes = await state.store.exportDatabase();
      const cfg = loadConfig() || {};
      const name = buildBackupFilename(state.settings.appName || 'tagvouch');
      downloadBlob(new Blob([bytes], { type: 'application/vnd.sqlite3' }), name);
      toast('Backup download started.', 'success');
      break;
    }
    case 'db-link-file': {
      try {
        const name = await state.store.linkNewFile('inventory.sqlite');
        toast(`Linked to ${name}.`, 'success');
        await renderApp();
      } catch (error) {
        if (error?.name !== 'AbortError') toast(error.message || 'Could not link file.', 'error');
      }
      break;
    }
    case 'db-open-file': {
      const ok = await confirmDialog({ title: 'Open a linked .sqlite file?', message: 'The chosen file replaces the current local database in TagVouch. Make sure you have a backup if needed.', confirmLabel: 'Choose File' });
      if (!ok) break;
      try {
        const name = await state.store.openLinkedFile();
        clearPhotoCache();
        await refreshAssets();
        await renderApp();
        toast(`Loaded ${name} and linked it for automatic sync.`, 'success');
      } catch (error) {
        if (error?.name !== 'AbortError') toast(error.message || 'Could not open file.', 'error');
      }
      break;
    }
    case 'db-unlink': await state.store.unlinkFile(); toast('Local file unlinked. IndexedDB persistence remains active.', 'info'); await renderApp(); break;
    case 'db-grant-permission': {
      try {
        const result = await state.store.requestFilePermission();
        if (!result.granted) {
          toast('File permission was not granted.', 'warning');
        } else if (result.action === 'loaded-file') {
          clearPhotoCache();
          state.settings = state.store.getSettings();
          state.adminUnlocked = !state.settings.adminPinSet;
          await refreshAssets();
          toast('File permission granted — loaded newer changes from the linked .sqlite file.', 'success', 5000);
        } else if (result.action === 'invalid-file') {
          toast(result.message || 'Linked file is not a compatible TagVouch database; it was not overwritten.', 'error', 6000);
        } else {
          toast('File permission granted and local changes synced to the linked file.', 'success');
        }
        await renderApp();
      } catch (error) { toast(error.message || 'Could not request permission.', 'error'); }
      break;
    }
    case 'db-remote-test': {
      const url = qs('#db-remote-url')?.value.trim();
      const key = qs('#db-remote-key')?.value.trim();
      if (!url || !key) { toast('Enter Server URL and API Key.', 'warning'); break; }
      const temp = new RemoteStore({ baseUrl: url, apiKey: key });
      const res = await temp.testConnection();
      toast(res.message, res.ok ? 'success' : 'error', 5000);
      break;
    }
    case 'db-remote-save': {
      const url = qs('#db-remote-url')?.value.trim();
      const key = qs('#db-remote-key')?.value.trim();
      if (!url || !key) { toast('Enter Server URL and API Key.', 'warning'); break; }
      try {
        const next = new RemoteStore({ baseUrl: url, apiKey: key });
        await next.init();
        const old = state.store;
        saveConfig(remoteConfig(url, key));
        clearPhotoCache();
        try { await old.dispose?.(); } catch { /* ignore */ }
        await attachStore(next);
        toast('Reconnected to remote server.', 'success');
      } catch (error) { toast(error.message || 'Could not connect.', 'error'); }
      break;
    }
    case 'db-connect-remote': openRemoteConnectModal(); break;
    case 'remote-connect-test': await testRemoteConnectFromModal(); break;
    case 'remote-connect-submit': await handleRemoteConnectSubmit(); break;
    case 'db-clear-logs': await handleClearOldLogs(); break;
    case 'db-export-csv': {
      const csv = await state.store.exportAssets('csv');
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${safeName(state.settings.appName || 'tagvouch')}-assets-${timestampSlug()}.csv`);
      toast('CSV export downloaded.', 'success');
      break;
    }
    case 'db-export-json': {
      const json = await state.store.exportAssets('json');
      downloadBlob(new Blob([json], { type: 'application/json' }), `${safeName(state.settings.appName || 'tagvouch')}-assets-${timestampSlug()}.json`);
      toast('JSON export downloaded.', 'success');
      break;
    }
    case 'db-import-confirm': await confirmImportPreview(); break;
    case 'db-vacuum': {
      const ok = await confirmDialog({ title: 'Compact database?', message: 'Run VACUUM to reclaim unused pages? This can take a moment on large databases.', confirmLabel: 'Run VACUUM' });
      if (!ok) break;
      await state.store.vacuum();
      toast('Database compacted.', 'success');
      await renderApp();
      break;
    }
    case 'db-remove-pin': {
      const ok = await confirmDialog({ title: 'Remove Admin PIN?', message: 'Admin View will open without a PIN on this inventory.', confirmLabel: 'Remove PIN', danger: true });
      if (!ok) break;
      await state.store.setAdminPin('');
      state.settings = state.store.getSettings();
      state.adminUnlocked = true;
      toast('Admin PIN removed.', 'success');
      await renderApp();
      break;
    }
    case 'db-remove-secrets-key': {
      const ok = await confirmDialog({ title: 'Remove secrets key?', message: 'Stored credentials will be decrypted and saved as plaintext in the database.', confirmLabel: 'Remove Key', danger: true });
      if (!ok) break;
      await state.store.applySecretsKey('');
      state.settings = state.store.getSettings();
      toast('Secrets key removed. Credentials are stored unencrypted.', 'info');
      await renderApp();
      break;
    }
    case 'delete-template': {
      const ok = await confirmDialog({ title: 'Delete template?', message: 'Existing assets keep their custom fields; the reusable template is removed.', confirmLabel: 'Delete Template', danger: true });
      if (!ok) break;
      await state.store.deleteTemplate(id);
      toast('Template deleted.', 'success');
      await renderApp();
      break;
    }
    case 'admin-lock': {
      state.adminUnlocked = false;
      if (state.store.mode === 'remote') state.store.clearAdminToken?.();
      if (idleTimer) clearTimeout(idleTimer);
      toast('Admin view locked.', 'info');
      await renderApp();
      break;
    }
    case 'install-app': {
      const promptEvent = state.installPrompt;
      if (!promptEvent) {
        showInstallHelp();
        break;
      }
      state.installPrompt = null;
      updateInstallButton();
      try {
        await promptEvent.prompt();
        const choice = await promptEvent.userChoice;
        if (choice?.outcome === 'dismissed') toast('Installation dismissed. You can install later from the browser menu.', 'info');
      } catch {
        showInstallHelp();
      }
      break;
    }
    case 'retry-boot': await boot(); break;
    case 'open-setup': {
      clearPhotoCache();
      if (!state.store) {
        const local = new LocalStore();
        await local.init();
        state.store = local;
        state.settings = local.getSettings();
      }
      openOnboarding();
      break;
    }
    case 'onboarding-choice':
      state.onboarding.choice = target.dataset.choice;
      state.onboarding.step = 2;
      state.onboarding.error = '';
      renderOnboarding();
      break;
    case 'onboarding-pick-file': qs('#ob-sqlite-file')?.click(); break;
    case 'onboarding-existing-mode':
      syncOnboardingInputsFromDom();
      state.onboarding.existingMode = target.dataset.mode;
      state.onboarding.testResult = null;
      state.onboarding.error = '';
      renderOnboarding();
      break;
    case 'onboarding-next': await onboardingNext(); break;
    case 'onboarding-back':
      syncOnboardingInputsFromDom();
      if (state.onboarding.step > 1) state.onboarding.step -= 1;
      state.onboarding.error = '';
      renderOnboarding();
      break;
    case 'onboarding-test-remote': await onboardingTestRemote(); break;
    case 'onboarding-link-file': {
      try {
        const name = await state.store.linkNewFile('inventory.sqlite');
        state.onboarding.newData.linkFileName = name;
        state.onboarding.linkedFile = true;
        renderOnboarding();
      } catch (error) {
        if (error?.name !== 'AbortError') {
          state.onboarding.error = error.message || 'Could not link file.';
          renderOnboarding();
        }
      }
      break;
    }
    case 'onboarding-finish': await onboardingFinish(); break;
    default:
      break;
  }
}

async function handleWriterWrite() {
  const data = evaluateWriterFromDom();
  if (!data.serial) { toast('Enter a serial number before writing.', 'warning'); return; }
  if (data.usage.overflow) { toast('Payload does not fit the selected tag capacity.', 'error'); return; }
  const readOnly = Boolean(qs('#writer-readonly')?.checked);
  if (!readOnly) { await performNfcWrite({ readOnly: false }); return; }
  const ok = await confirmDialog({
    title: 'Permanently lock NFC tag?',
    message: 'After writing, makeReadOnly() permanently locks the tag configuration. It cannot be undone, erased, or rewritten. Continue to the final confirmation?',
    confirmLabel: 'Continue to Final Confirmation', danger: true
  });
  if (!ok) return;
  const modal = openModal({
    title: 'Final Confirmation — Permanent Lock',
    size: 'sm',
    body: `
      <div class="scan-banner danger">${icon('warning', 18)} <span>This NFC tag will become permanently read-only after the payload is written.</span></div>
      <p class="small mb-3">Payload for <strong>${esc(data.serial)}</strong> · ${data.usage.totalBytes} B of ${data.capacity.bytes} B (${data.capacity.label}).</p>
      <label class="check-row lock-tag-row"><input type="checkbox" id="readonly-confirm-check"> <span>${icon('warning', 15)} I understand this lock is permanent and cannot be reversed.</span></label>
    `,
    footer: `<button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button type="button" class="btn btn-danger" id="readonly-confirm-btn" data-action="readonly-confirm" disabled>${icon('lock', 15)} Write &amp; Lock Permanently</button>`
  });
  const checkbox = qs('#readonly-confirm-check', modal.body);
  checkbox?.addEventListener('change', () => {
    const btn = qs('#readonly-confirm-btn', modal.root);
    if (btn) btn.disabled = !checkbox.checked;
  });
}

async function handleReadonlyConfirm() {
  const checkbox = qs('#readonly-confirm-check');
  const data = evaluateWriterFromDom();
  if (!checkbox?.checked) { toast('Confirm that you understand the permanent lock.', 'warning'); return; }
  if (data.usage.overflow) { toast('Payload too large.', 'error'); return; }
  closeModal();
  await performNfcWrite({ readOnly: true });
}

function openRemoteConnectModal() {
  const body = `
    <div id="remote-connect-error"></div>
    <div class="form-group"><label class="form-label" for="remote-connect-url">Server URL * ${infoTip('Connect this browser to a shared TagVouch Flask server. Your local browser database remains in IndexedDB and can be reconnected by clearing storage config or using a backup.')}</label><input class="form-input" id="remote-connect-url" placeholder="https://inventory.example.com or http://localhost:5055"></div>
    <div class="form-group"><label class="form-label" for="remote-connect-key">API Key *</label><input class="form-input mono" id="remote-connect-key" type="password" placeholder="TAGVOUCH_API_KEY"></div>
    <div class="detail-actions"><button type="button" class="btn btn-secondary" data-action="remote-connect-test">${icon('refresh', 15)} Test Connection</button></div>
    <div id="remote-connect-result" class="mt-3"></div>
  `;
  openModal({
    title: 'Connect to Remote Server',
    size: 'sm',
    body,
    footer: `<button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button type="button" class="btn btn-primary" data-action="remote-connect-submit">${icon('database', 15)} Connect</button>`
  });
}

async function testRemoteConnectFromModal() {
  const url = qs('#remote-connect-url')?.value.trim();
  const key = qs('#remote-connect-key')?.value.trim();
  const resultEl = qs('#remote-connect-result');
  if (!url || !key) { if (resultEl) resultEl.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} <span>Enter Server URL and API Key.</span></div>`; return false; }
  if (resultEl) resultEl.innerHTML = `<div class="scan-banner info">${icon('refresh', 16)} <span>Testing connection…</span></div>`;
  const temp = new RemoteStore({ baseUrl: url, apiKey: key });
  const res = await temp.testConnection();
  if (resultEl) resultEl.innerHTML = `<div class="scan-banner ${res.ok ? '' : 'danger'}">${icon(res.ok ? 'check' : 'warning', 16)} <span>${esc(res.message)}</span></div>`;
  return res.ok;
}

async function handleRemoteConnectSubmit() {
  const url = qs('#remote-connect-url')?.value.trim();
  const key = qs('#remote-connect-key')?.value.trim();
  if (!url || !key) { toast('Enter Server URL and API Key.', 'warning'); return; }
  try {
    const next = new RemoteStore({ baseUrl: url, apiKey: key });
    await next.init();
    const old = state.store;
    saveConfig(remoteConfig(url, key));
    closeModal();
    clearPhotoCache();
    try { await old.dispose?.(); } catch { /* ignore */ }
    await attachStore(next);
    toast('Connected to remote server.', 'success');
  } catch (error) {
    const resultEl = qs('#remote-connect-result');
    if (resultEl) resultEl.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} <span>${esc(error.message || 'Connection failed.')}</span></div>`;
  }
}

async function handleClearOldLogs() {
  const retention = qs('#db-log-retention')?.value || '30';
  const beforeIso = retention === 'all' ? new Date(Date.now() + 60000).toISOString() : new Date(Date.now() - Number(retention) * 86400000).toISOString();
  const archive = await state.store.createLogArchive(beforeIso);
  const count = archive.scans.length + archive.audits.length;
  if (!count) { toast('No logs are older than the selected retention period.', 'info'); return; }
  const blob = buildLogArchive({ scans: archive.scans, audits: archive.audits, appName: state.settings.appName, retentionBefore: beforeIso });
  const filename = `${safeName(state.settings.appName || 'tagvouch')}-logs-archive-${timestampSlug()}.json`;
  downloadBlob(blob, filename);
  const ok = await confirmDialog({
    title: 'Archive downloaded — clear old logs?',
    message: `${archive.scans.length} scan events and ${archive.audits.length} audit rows are in the archive. Confirm the archive download finished; clearing removes those rows and runs VACUUM while keeping assets, photos, users, templates, and settings.`,
    confirmLabel: 'Clear Logs & VACUUM',
    danger: true
  });
  if (!ok) { toast('Logs were not cleared. Archive download remains available.', 'info'); return; }
  const cleared = await state.store.clearLogsBefore(beforeIso);
  await state.store.vacuum();
  toast(`Cleared ${cleared.deletedScans} scan events and ${cleared.deletedAudits} audit rows. Database compacted.`, 'success', 5500);
  await renderApp();
}

function safeName(value) {
  return String(value || 'tagvouch').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'tagvouch';
}

async function handleRestoreFile(file) {
  if (!file) return;
  const ok = await confirmDialog({
    title: 'Restore from .sqlite backup?',
    message: `Restore ${file.name} (${formatBytes(file.size)})? This replaces the current TagVouch database. Make a backup first if you need the current data.`,
    confirmLabel: 'Restore Database',
    danger: true
  });
  if (!ok) return;
  try {
    await state.store.restoreFromFile(file);
    clearPhotoCache();
    state.settings = state.store.getSettings();
    state.adminUnlocked = !state.settings.adminPinSet;
    if (state.settings.adminPinSet && state.store.mode === 'remote') state.store.clearAdminToken?.();
    await refreshAssets();
    toast('Database restored.', 'success');
    await renderApp();
  } catch (error) {
    toast(error.message || 'Restore failed.', 'error', 6000);
  }
}

async function handleImportFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const isJson = /\.json$/i.test(file.name) || /^\s*[[{]/.test(text);
    const parsed = isJson ? jsonToAssets(text) : csvToAssets(text);
    state.importPreview = { assets: parsed.assets, errors: parsed.errors, filename: file.name, mode: 'skip' };
    const preview = `
      <div class="scan-banner ${parsed.assets.length ? '' : 'warning'}">${icon(parsed.assets.length ? 'check' : 'warning', 16)} <span>${parsed.assets.length} valid asset row${parsed.assets.length === 1 ? '' : 's'} found in <strong>${esc(file.name)}</strong>.</span></div>
      ${parsed.errors.length ? `<div class="scan-banner danger">${icon('warning', 16)} <span>${parsed.errors.length} row warning${parsed.errors.length === 1 ? '' : 's'}: ${esc(parsed.errors.slice(0, 4).join(' '))}${parsed.errors.length > 4 ? ' …' : ''}</span></div>` : ''}
      <div class="form-group mt-3"><label class="form-label" for="import-mode">When a serial number already exists</label><select class="form-select" id="import-mode"><option value="skip">Skip existing assets (keep current data)</option><option value="replace">Replace existing asset fields (keep photos and verification history)</option></select></div>
      ${parsed.assets.slice(0, 6).map((a) => `<div class="flex items-center justify-between gap-2" style="padding:5px 0;border-bottom:1px solid var(--color-border)"><span class="mono small">${esc(a.serial_number)}</span><span class="small muted">${esc([a.brand, a.model].filter(Boolean).join(' '))}</span></div>`).join('')}
      ${parsed.assets.length > 6 ? `<p class="form-hint">… and ${parsed.assets.length - 6} more.</p>` : ''}
    `;
    openModal({
      title: 'Import Preview',
      size: 'md',
      body: preview,
      footer: `<button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button type="button" class="btn btn-primary" data-action="db-import-confirm" ${parsed.assets.length ? '' : 'disabled'}>${icon('upload', 15)} Import ${parsed.assets.length} Asset${parsed.assets.length === 1 ? '' : 's'}</button>`
    });
    qs('#import-mode')?.addEventListener('change', (event) => { if (state.importPreview) state.importPreview.mode = event.target.value; });
  } catch (error) {
    toast(error.message || 'Could not parse import file.', 'error');
  }
}

async function confirmImportPreview() {
  const preview = state.importPreview;
  if (!preview) return;
  const mode = qs('#import-mode')?.value || preview.mode || 'skip';
  try {
    const result = await state.store.importAssets(preview.assets, { mode });
    state.importPreview = null;
    closeModal();
    await refreshAssets();
    toast(`Imported ${result.imported}, updated ${result.updated}, skipped ${result.skipped}.`, 'success', 5000);
    await renderApp();
  } catch (error) {
    toast(error.message || 'Import failed.', 'error', 6000);
  }
}

/* ===================== EVENT WIRING ===================== */

document.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-action]');
  if (!target) return;
  const action = target.dataset.action;
  if (target.tagName === 'A' && target.getAttribute('href')) return;
  event.preventDefault();
  if (target.disabled) return;
  try { await handleAction(action, target, event); }
  catch (error) { toast(error.message || 'Something went wrong.', 'error', 5000); }
});

document.addEventListener('keydown', async (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const target = event.target.closest('[data-action="open-item"]');
  if (target && event.target === target) {
    event.preventDefault();
    try { await openItemDetail(target.dataset.id); } catch (error) { toast(error.message, 'error'); }
  }
});

document.addEventListener('input', (event) => {
  const el = event.target;
  if (el.id === 'catalog-search') {
    state.filters.search = el.value;
    renderCatalogResultsOnly();
    return;
  }
  if (el.id === 'logs-search') {
    state.logsFilter.search = el.value;
    debouncedRefreshLogs();
    return;
  }
  if (el.closest('#provision-form')) updateProvisionPreview();
  if (['writer-sn', 'writer-brand', 'writer-model', 'writer-desc'].includes(el.id) || el.closest('#writer-custom-rows')) updateWriterPreview();
});

const debouncedRefreshLogs = debounce(() => { refreshLogsTable().catch(() => {}); }, 250);

document.addEventListener('change', async (event) => {
  const el = event.target;
  try {
    if (el.id === 'catalog-category') { state.filters.category = el.value; await renderApp(); return; }
    if (el.id === 'catalog-status') { state.filters.status = el.value; await renderApp(); return; }
    if (el.id === 'logs-status') { state.logsFilter.status = el.value; await refreshLogsTable(); return; }
    if (el.id === 'logs-action') { state.logsFilter.action = el.value; await refreshLogsTable(); return; }
    if (el.id === 'asset-photo-input') {
      const file = el.files?.[0];
      if (!file) return;
      try {
        const processed = await processPhotoFile(file);
        if (!state.assetForm) return;
        state.assetForm.pendingPhoto = processed;
        state.assetForm.removePhoto = false;
        const holder = qs('#asset-photo-preview');
        if (holder) {
          const url = URL.createObjectURL(processed.blob);
          holder.innerHTML = `<img src="${url}" alt="Selected photo preview">`;
        }
        toast('Photo prepared for SQLite storage.', 'success', 1800);
      } catch (error) { toast(error.message || 'Could not process photo.', 'error'); el.value = ''; }
      return;
    }
    if (el.id === 'asset-template-select') {
      const tpl = (await state.store.listTemplates()).find((t) => t.id === el.value);
      if (!tpl) return;
      const cat = qs('#asset-category');
      if (cat && tpl.category) cat.value = tpl.category;
      const rows = qs('#asset-custom-rows');
      if (rows) {
        const fields = Array.isArray(tpl.fields) ? tpl.fields : Object.entries(tpl.fields || {}).map(([key, value]) => ({ key, value }));
        rows.innerHTML = (fields.length ? fields : [{ key: '', value: '' }]).map((f) => customRowHtml(f.key, f.value)).join('');
      }
      return;
    }
    if (el.id === 'provision-template') {
      const tpl = (await state.store.listTemplates()).find((t) => t.id === el.value);
      if (!tpl) return;
      const cat = qs('#provision-category');
      if (cat && tpl.category) cat.value = tpl.category;
      const rows = qs('#provision-custom-rows');
      if (rows) {
        const fields = Array.isArray(tpl.fields) ? tpl.fields : Object.entries(tpl.fields || {}).map(([key, value]) => ({ key, value }));
        rows.innerHTML = (fields.length ? fields : [{ key: '', value: '' }]).map((f) => customRowHtml(f.key, f.value)).join('');
      }
      return;
    }
    if (el.id === 'writer-format') { state.writer.format = el.value; updateWriterPreview(); return; }
    if (el.id === 'writer-capacity') { state.writer.capacity = el.value; updateWriterPreview(); return; }
    if (el.id === 'writer-readonly') { updateWriterPreview(); return; }
    if (el.id === 'writer-prefill') {
      const asset = state.assets.find((a) => a.id === el.value);
      if (!asset) return;
      qs('#writer-sn').value = asset.serial_number || '';
      qs('#writer-brand').value = asset.brand || '';
      qs('#writer-model').value = asset.model || '';
      qs('#writer-desc').value = asset.description || '';
      const rows = qs('#writer-custom-rows');
      if (rows) {
        const entries = Object.entries(asset.custom_fields || {});
        rows.innerHTML = (entries.length ? entries : [['', '']]).map(([k, v]) => customRowHtml(k, v)).join('');
      }
      updateWriterPreview();
      return;
    }
    if (el.id === 'ob-sqlite-file') {
      state.onboarding.file = el.files?.[0] || null;
      renderOnboarding();
      return;
    }
    if (el.id === 'db-restore-input') { await handleRestoreFile(el.files?.[0]); el.value = ''; return; }
    if (el.id === 'db-import-input') { await handleImportFile(el.files?.[0]); el.value = ''; return; }
  } catch (error) {
    toast(error.message || 'Could not complete that change.', 'error');
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  const kind = form.dataset.form;
  try {
    if (kind === 'client-wedge-form') {
      const input = qs('#client-wedge-input', form);
      const value = input?.value.trim();
      if (!value) { toast('Scan or enter an identifier.', 'warning'); return; }
      input.value = '';
      startDirectScanFromValue(value, 'WEDGE');
      return;
    }
    if (kind === 'user-code-form') { await verifyUserCodeFlow(); return; }
    if (kind === 'asset-form') { await handleAssetFormSubmit(); return; }
    if (kind === 'user-form') { await handleUserFormSubmit(); return; }
    if (kind === 'unlock-admin-form') {
      const pin = qs('#admin-pin-input', form)?.value || '';
      const result = await state.store.verifyAdminPin(pin);
      if (!result?.ok) {
        if (result?.locked) {
          startPinLockCountdown(result.retryAfter || 60);
          return;
        }
        const err = qs('#admin-pin-error', form);
        if (err) err.textContent = result?.message || 'Incorrect PIN. Try again.';
        const input = qs('#admin-pin-input', form);
        if (input) { input.value = ''; input.focus(); }
        return;
      }
      stopPinLockTimer();
      pinLockUntil = 0;
      state.adminUnlocked = true;
      toast('Admin unlocked.', 'success');
      if (state.store.mode === 'remote') await syncRemoteNow();
      await renderApp();
      return;
    }
    if (kind === 'provision-form') {
      const first = qs('#provision-first', form).value.trim();
      const count = Math.max(1, Math.min(100, Number(qs('#provision-count', form).value) || 0));
      if (!first || count < 1) { toast('Enter a first serial and count between 1 and 100.', 'warning'); return; }
      const templateName = qs('#provision-template', form)?.selectedOptions?.[0]?.textContent || '';
      const base = {
        brand: qs('#provision-brand', form).value.trim(),
        model: qs('#provision-model', form).value.trim(),
        category: qs('#provision-category', form).value.trim(),
        location: qs('#provision-location', form).value.trim(),
        status: qs('#provision-status', form).value,
        purchase_date: qs('#provision-purchase', form).value,
        description: qs('#provision-description', form).value.trim(),
        custom_fields: collectCustomFields('provision-custom-rows')
      };
      const required = [
        ['brand', 'Brand'], ['model', 'Model'], ['category', 'Category'],
        ['location', 'Location'], ['description', 'Description']
      ];
      const missing = required.filter(([key]) => !base[key]).map(([, label]) => label);
      if (missing.length) {
        const err = qs('#provision-error', form);
        if (err) err.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} Required searchable fields missing: ${esc(missing.join(', '))}.</div>`;
        return;
      }
      const inputs = [];
      let serial = first;
      for (let i = 0; i < count; i += 1) { inputs.push({ ...base, serial_number: serial }); serial = incrementSerial(serial); }
      try {
        const created = await state.store.batchCreateAssets(inputs);
        await refreshAssets();
        toast(`Provisioned ${created.length} asset${created.length === 1 ? '' : 's'}${templateName ? ` from ${templateName}` : ''}.`, 'success');
        await renderApp();
      } catch (error) {
        const err = qs('#provision-error', form);
        if (err) err.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} ${esc(error.message)}</div>`;
      }
      return;
    }
    if (kind === 'db-settings-form') {
      const appName = qs('#db-app-name', form).value.trim() || 'TagVouch Inventory';
      const scanSec = Math.max(5, Math.min(900, Number(qs('#db-scan-timeout', form).value) || 120));
      const idleSec = Math.max(30, Math.min(3600, Number(qs('#db-idle-lock', form).value) || 300));
      await state.store.updateSettings({ appName, scanTimeoutMs: scanSec * 1000, adminIdleLockMs: idleSec * 1000 });
      state.settings = state.store.getSettings();
      applyManifest(state.settings.appName);
      toast('Settings saved.', 'success');
      await renderApp();
      return;
    }
    if (kind === 'db-pin-form') {
      const pin = qs('#db-pin-new', form).value.trim();
      const confirm = qs('#db-pin-confirm', form).value.trim();
      if (!pin) { toast('Enter a 4–8 digit PIN, or use Remove PIN.', 'warning'); return; }
      if (!/^\d{4,8}$/.test(pin)) { toast('PIN must be 4 to 8 digits.', 'error'); return; }
      if (pin !== confirm) { toast('PIN confirmation does not match.', 'error'); return; }
      await state.store.setAdminPin(pin);
      if (state.store.mode === 'remote') {
        const unlock = await state.store.verifyAdminPin(pin);
        if (!unlock?.ok) toast(unlock?.message || 'PIN saved, but the admin session could not be refreshed.', 'warning', 5000);
      }
      stopPinLockTimer();
      state.settings = state.store.getSettings();
      toast('Admin PIN saved.', 'success');
      await renderApp();
      return;
    }
    if (kind === 'db-secrets-form') {
      const key = qs('#db-secrets-key', form)?.value.trim() || '';
      if (!key) { toast('Enter a secrets key.', 'warning'); return; }
      const result = await state.store.applySecretsKey(key);
      state.settings = state.store.getSettings();
      toast(result.secretsEnabled ? 'Secrets key saved. Stored credentials are encrypted.' : 'Secrets key saved.', 'success');
      await renderApp();
      return;
    }
    if (kind === 'remote-connect-form') { await handleRemoteConnectSubmit(); return; }
  } catch (error) {
    toast(error.message || 'Request failed.', 'error', 6000);
  }
});

window.addEventListener('hashchange', () => { renderApp().catch((error) => toast(error.message, 'error')); });
window.addEventListener('beforeunload', () => {
  if (state.store?.persistNow) state.store.persistNow().catch(() => {});
});

boot().catch(async (error) => { await renderStartupError(error); });
