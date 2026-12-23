import {
  ASSET_STATUSES, STATUS_LABELS, newId, normalizeNfcUid, nowIso
} from './core/schema.js';
import {
  duplicateAssetDraft, matchesIdentifier, assetDisplayName, incrementSerial,
  isAssetOverdue, normalizeSeriesSettings
} from './core/store.js';
import { parseTagPayload } from './core/payload.js';
import { playFeedback } from './core/feedback.js';
import { isNfcSupported, parseNfcEvent, inspectNfcEvent, writeNfcTag, friendlyNfcError } from './core/nfc.js';
import { isCameraScanSupported, friendlyCameraError } from './core/barcode.js';
import { processPhotoFile } from './core/photo.js';
import { csvToAssets, jsonToAssets } from './core/csv.js';
import { buildBackupFilename, buildLogArchive, downloadBlob, formatBytes, timestampSlug } from './core/backup.js';
import { isInsecureRemoteUrl, loadConfig, saveConfig, remoteConfig, localConfig, openStore } from './core/storage-manager.js';
import { LocalStore } from './core/local-store.js';
import { RemoteStore } from './core/remote-store.js';
import { esc, qs, qsa, toast, openModal, closeModal, confirmDialog, formatDate, formatDateTime, debounce } from './ui/dom.js';
import { icon } from './ui/icons.js';
import {
  state, photoCache, UPDATE_CHECK_KEY, APP_SHELL_VERSION,
  getRememberedRole, toggleTheme, initTheme, parseRoute, navigate, applyManifest,
  updateInstallButton, clearPhotoCache, photoUrlFor, refreshAssets, refreshUsers,
  duplicateFieldsLabel, duplicateBadgesHtml, scrollToHighlightedAsset, statusBadge,
  actionLabel, methodLabel, infoTip, bindInfoTips, assetInitials, assetPhotoPlaceholder,
  customRowHtml, collectCustomFields, safeName, storagePillHtml, offlineBannerHtml,
  offlineBannerSlotHtml, renderHeader, renderFooter, peekNextSeriesSerial
} from './views/state.js';
import {
  renderClientView, renderScanStationView, renderCatalogResultsOnly, getFilteredAssets, renderBulkBar
} from './views/catalog.js';
import {
  showRoleScreen, enterRole, openOnboarding, renderOnboarding,
  syncOnboardingInputsFromDom, onboardingNext, onboardingTestRemote, onboardingFinish
} from './views/onboarding.js';
import {
  openLabelSheetModal, refreshLabelUi, printLabelSheet, downloadLabelSheetHtml,
  syncLabelSelectionFromCheckbox, hydrateLabelCustomSpec
} from './views/admin-labels.js';
import {
  stopPinLockTimer, startPinLockCountdown, renderAdminLock, renderAdminView,
  renderAdminRfidDebugResult, updateProvisionPreview, evaluateWriterFromDom,
  updateWriterPreview, refreshLogsTable, updateSeriesPreview
} from './views/admin-views.js';
import {
  makeScanSession, hasActiveScannerCleanup, cleanupActiveScanner,
  mountScanner, scanCandidates, locateAssetForScan
} from './views/scanner-ui.js';
import { openBatchCartModal } from './views/batch-cart.js';
import { openCycleCountModal } from './views/audit-mode.js';

let idleTimer = null;
let staleScanTimer = null;
let externalScanTimer = null;
let lastHandledDeepLink = '';
let sseConnected = false;
const processedExternalScans = new Set();

/* ===================== SERVICE WORKER & INSTALL ===================== */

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

/* ===================== OFFLINE SYNC WATCHERS ===================== */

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
      toast(`Still ${info.pending} change${info.pending === 1 ? '' : 's'} queued${info.syncError ? ` – ${info.syncError}` : '.'}`, 'warning', 5000);
    } else if (info.sync === 'offline') {
      toast('Still offline – changes remain saved on this device.', 'warning');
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

/* ===================== ITEM DETAIL MODAL ===================== */

async function openItemDetail(assetId, options = {}) {
  const asset = await state.store.getAsset(assetId);
  if (!asset) { toast('Asset not found.', 'error'); return; }
  const customEntries = Object.entries(asset.custom_fields || {});
  const proofAttr = options.directProof ? '1' : '0';
  const overdue = isAssetOverdue(asset);
  const actions = [];
  if (asset.status === 'AVAILABLE') actions.push(`<button type="button" class="btn btn-danger" data-action="item-action" data-action-name="CHECK_OUT" data-id="${esc(asset.id)}" data-proof="${proofAttr}">${icon('logout', 15)} Check Out</button>`);
  if (asset.status === 'SIGNED_OUT') actions.push(`<button type="button" class="btn btn-success" data-action="item-action" data-action-name="CHECK_IN" data-id="${esc(asset.id)}" data-proof="${proofAttr}">${icon('verify', 15)} Check In</button>`);
  actions.push(`<button type="button" class="btn btn-secondary" data-action="item-action" data-action-name="VERIFY" data-id="${esc(asset.id)}" data-proof="${proofAttr}">${icon('verify', 15)} Verify Presence</button>`);
  if (state.adminUnlocked) {
    actions.push(`<button type="button" class="btn btn-secondary" data-action="print-item-label" data-id="${esc(asset.id)}">${icon('printer', 15)} Print Label</button>`);
    actions.push(`<button type="button" class="btn btn-secondary" data-action="edit-asset" data-id="${esc(asset.id)}">${icon('edit', 15)} Edit</button>`);
    actions.push(`<button type="button" class="btn btn-secondary" data-action="duplicate-asset" data-id="${esc(asset.id)}">${icon('copy', 15)} Duplicate (+SN)</button>`);
    actions.push(`<button type="button" class="btn btn-ghost" data-action="delete-asset" data-id="${esc(asset.id)}">${icon('trash', 15)} Delete</button>`);
  }
  const duplicateInfo = state.duplicateInfo?.get(asset.id);
  const parentAsset = asset.parent_asset_id ? state.assets.find((a) => a.id === asset.parent_asset_id) : null;
  const childAssets = state.assets.filter((a) => a.parent_asset_id === asset.id);
  const kitSectionHtml = (parentAsset || childAssets.length) ? `
    <div class="panel mt-3">
      <div class="panel-head">
        <span class="panel-title">${icon('layers', 15)} Asset Kit</span>
        ${childAssets.length ? `<div class="flex gap-2 wrap">
          <button type="button" class="btn btn-sm btn-outline" data-action="kit-batch-cart" data-id="${esc(asset.id)}" data-cart-action="CHECK_OUT">Batch Check Out Kit</button>
          <button type="button" class="btn btn-sm btn-outline" data-action="kit-batch-cart" data-id="${esc(asset.id)}" data-cart-action="CHECK_IN">Batch Check In Kit</button>
        </div>` : ''}
      </div>
      <div class="panel-body stack" style="gap:8px">
        ${parentAsset ? `<div class="small">Part of kit: <button type="button" class="btn btn-ghost btn-sm" data-action="open-item" data-id="${esc(parentAsset.id)}"><span class="mono">${esc(parentAsset.serial_number)}</span> – ${esc(assetDisplayName(parentAsset))}</button></div>` : ''}
        ${childAssets.length ? `<div class="small muted">${childAssets.length} component${childAssets.length === 1 ? '' : 's'} in this kit:</div>
          <div class="stack" style="gap:6px">${childAssets.map((child) => `<div class="cart-item-row"><div class="grow"><strong>${esc(assetDisplayName(child))}</strong> ${statusBadge(child.status)} <span class="mono small muted">${esc(child.serial_number)}</span></div><button type="button" class="btn btn-ghost btn-sm" data-action="open-item" data-id="${esc(child.id)}">View</button></div>`).join('')}</div>` : ''}
      </div>
    </div>
  ` : '';
  const body = `
    ${options.verifiedBanner ? `<div class="scan-banner">${icon('verify', 20)} <span>✓ Physical Scan Verified <span class="small" style="opacity:.85">${options.scanInfo?.method ? `· ${esc(methodLabel(options.scanInfo.method))}` : ''}${asset.last_verified_at ? ` · ${esc(formatDateTime(asset.last_verified_at))}` : ''}</span></span></div>` : ''}
    ${duplicateInfo ? `<div class="scan-banner danger">${icon('warning', 16)} <span>Duplicate scannable ${esc(duplicateFieldsLabel(duplicateInfo))} – edit this item so scanning is unambiguous.</span></div>` : ''}
    <div class="detail-grid">
      <div>
        <div class="detail-photo" id="detail-photo">${asset.has_photo ? '' : assetPhotoPlaceholder(asset)}</div>
        <div class="detail-actions">${actions.join('')}${infoTip(state.adminUnlocked ? 'Admin actions available.' : "Catalog actions require scanning this exact item first (Proof It's There gate).")}</div>
      </div>
      <div>
        <div class="flex items-center justify-between gap-2 wrap mb-2">
          <div><h3 style="font-size:19px">${esc(assetDisplayName(asset))}</h3><div class="mono" style="color:var(--color-primary-light);margin-top:2px">${esc(asset.serial_number)}</div></div>
          <div class="flex items-center gap-2 wrap">${statusBadge(asset.status)} ${overdue ? '<span class="badge badge-overdue">Overdue</span>' : ''} ${duplicateBadgesHtml(asset)}</div>
        </div>
        <dl class="kv-list">
          <dt>NFC UID</dt><dd class="mono">${esc(asset.nfc_uid || '–')}</dd>
          <dt>Brand</dt><dd>${esc(asset.brand || '–')}</dd>
          <dt>Model</dt><dd>${esc(asset.model || '–')}</dd>
          <dt>Category</dt><dd>${esc(asset.category || '–')}</dd>
          <dt>Location</dt><dd>${esc(asset.location || '–')}</dd>
          ${asset.status === 'SIGNED_OUT' ? `<dt>Checked out by</dt><dd>${asset.checked_out_by ? `<strong>${esc(asset.checked_out_by)}</strong>${asset.checked_out_at ? `<br><span class="muted small">${esc(formatDateTime(asset.checked_out_at))}</span>` : ''}` : '<span class="muted">Unknown</span>'}</dd>` : ''}
          ${asset.status === 'SIGNED_OUT' && asset.due_date ? `<dt>Return due</dt><dd>${esc(formatDate(asset.due_date))} ${overdue ? '<span class="badge badge-overdue">Overdue</span>' : ''}</dd>` : ''}
          <dt>Purchase date</dt><dd>${esc(asset.purchase_date ? formatDate(asset.purchase_date) : '–')}</dd>
          ${customEntries.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}
          <dt>Last verified</dt><dd>${asset.last_verified_at ? `${esc(formatDateTime(asset.last_verified_at))}<br><span class="muted small">${esc(asset.last_verified_by || '–')} · ${esc(methodLabel(asset.last_verified_method))}</span>` : '<span class="muted">Never</span>'}</dd>
          <dt>Description</dt><dd>${esc(asset.description || '–')}</dd>
        </dl>
      </div>
    </div>
    ${kitSectionHtml}
    <details class="collapsible-panel mt-3" id="item-history-panel">
      <summary class="section-head" style="cursor:pointer"><h2>Recent Activity History</h2></summary>
      <div class="panel-body" id="item-history-body"><p class="small muted">Expand to load recent activity for this asset.</p></div>
    </details>
  `;
  let photoUrl = null;
  const modal = openModal({ title: 'Asset Details', size: 'xl', body });
  const histPanel = qs('#item-history-panel', modal.body);
  let histLoaded = false;
  histPanel?.addEventListener('toggle', async () => {
    if (!histPanel.open || histLoaded) return;
    histLoaded = true;
    const bodyEl = qs('#item-history-body', modal.body);
    if (!bodyEl) return;
    try {
      const rows = await state.store.listAssetHistory(asset.id, { limit: 30 });
      if (!rows.length) {
        bodyEl.innerHTML = '<p class="small muted">No activity recorded for this asset yet.</p>';
        return;
      }
      bodyEl.innerHTML = `<div class="history-timeline">${rows.map((row) => `
        <div class="history-item">
          <div class="grow">
            <strong>${esc(actionLabel(row.action))}</strong>
            <div class="small muted">${esc(row.user_name || 'System')} · ${esc(methodLabel(row.method))}${row.details?.bulk ? ' · bulk' : ''}${row.details?.batch_cart ? ' · batch cart' : ''}</div>
          </div>
          <span class="small muted" style="white-space:nowrap">${esc(formatDateTime(row.created_at))}</span>
        </div>
      `).join('')}</div>`;
    } catch (error) {
      bodyEl.innerHTML = `<p class="small muted">${esc(error.message || 'Could not load activity history.')}</p>`;
    }
  });
  if (asset.has_photo) {
    const url = await photoUrlFor(asset);
    photoUrl = url;
    const holder = qs('#detail-photo', modal.body);
    if (holder) holder.innerHTML = url ? `<img src="${url}" alt="${esc(assetDisplayName(asset))}">` : assetPhotoPlaceholder(asset);
  }
  if (photoUrl && !Array.from(photoCache.values()).some((entry) => entry.url === photoUrl)) {
    setTimeout(() => URL.revokeObjectURL(photoUrl), 5000);
  }
}

/* ===================== SCANNER & PRESENCE GATE ===================== */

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
      if (hasActiveScannerCleanup()) cleanupActiveScanner();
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
      state.debugTag = {
        inspection,
        parsed,
        res: { raw: res.raw || '', method: res.method || '', uid: res.uid || '', payloadText: res.payloadText || '' },
        associations
      };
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
      if (hasActiveScannerCleanup()) cleanupActiveScanner();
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
  if (hasActiveScannerCleanup()) cleanupActiveScanner();
  modal.body.innerHTML = `<div class="scan-status">${icon('refresh', 16)} <span class="spin" style="display:inline-block">◌</span> Checking tag…</div>`;
  const parsed = parseTagPayload(res.payloadText || res.raw);
  const located = await locateAssetForScan(parsed, res);
  const scanIdentifier = located.matchedIdentifier || parsed.serial || res.uid || res.raw;
  const scan = await state.store.createScan({
    identifier: scanIdentifier,
    method: res.method,
    action: 'VERIFY',
    asset_id: located.asset?.id || null,
    details: { in_app_scan: true, direct_scan: true, payload: parsed, uid: res.uid || null }
  });
  session.add(scan.id);

  if (!located.asset) {
    playFeedback('mismatch', { enabled: state.settings.soundFeedback !== false });
    state.unknownTag = { parsed, res, scanId: scan.id };
    const canAdd = (state.adminUnlocked || !state.settings.adminPinSet) && state.view !== 'scan';
    modal.setTitle('Unknown Tag');
    modal.body.innerHTML = `
      <div class="scan-banner warning">${icon('warning', 18)} <span>No asset matches this tag. ${infoTip("This pending scan is recorded. If you close the scanner, it will be preserved as UNFINISHED.")}</span></div>
      <dl class="kv-list">
        <dt>Scanned value</dt><dd class="mono">${esc(scanIdentifier || '–')}</dd>
        <dt>NFC UID</dt><dd class="mono">${esc(res.uid || '–')}</dd>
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
    playFeedback('verified', { enabled: state.settings.soundFeedback !== false });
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
    <div class="scan-banner info">${icon('verify', 18)} <span>Proof It's There – scan this exact item to ${esc(actionLabel(action).toLowerCase())}. ${infoTip("A mismatch or canceled scan is logged. This action needs a fresh scan, not just a tap from the catalog.")}</span></div>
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
    title: `Proof It's There – ${actionLabel(action)}`,
    size: 'lg',
    body: gateHtml(asset, action),
    onClose: () => {
      try { scanner?.cleanup(); } catch { /* ignore */ }
      if (hasActiveScannerCleanup()) cleanupActiveScanner();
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
  if (hasActiveScannerCleanup()) cleanupActiveScanner();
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
    details: { in_app_scan: true, gate: true, payload: parsed, uid: res.uid || null }
  });
  session.add(scan.id);

  if (!matched) {
    try {
      await state.store.completeAction({
        assetId: asset.id, action, method: res.method, identifier: scannedIdentifier,
        expectedIdentifier: asset.serial_number, scanId: scan.id, autoVerify: true,
        details: { gate: true, scanned: scannedIdentifier }
      });
    } catch {
      session.remove(scan.id);
      playFeedback('mismatch', { enabled: state.settings.soundFeedback !== false });
      const errBox = qs('#gate-error', modal.body);
      if (errBox) {
        errBox.innerHTML = `
          <div class="scan-banner danger">${icon('warning', 18)} <span>Mismatch – scanned <span class="mono">${esc(scannedIdentifier || '–')}</span>, expected <span class="mono">${esc(asset.serial_number)}</span>${asset.nfc_uid ? ` or UID <span class="mono">${esc(asset.nfc_uid)}</span>` : ''}. This mismatch was logged.</span></div>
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
        <dt>Scanned value</dt><dd class="mono">${esc(flow.identifier || '–')}</dd>
      </dl>
      ${action === 'CHECK_OUT' ? `
        <div class="form-group mt-3">
          <label class="form-label" for="checkout-due-date">Return due date (optional)</label>
          <input class="form-input" id="checkout-due-date" type="date" value="${esc(flow.dueDate || '')}">
        </div>
      ` : ''}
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
  flow.modal.setTitle(`Authorize – ${actionLabel(flow.action)}`);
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
      let lockedError = null;
      try {
        await state.store.completeAction({
          assetId: flow.asset.id, action: flow.action, method: flow.method, identifier: flow.identifier,
          expectedIdentifier: flow.expectedIdentifier, scanId: flow.scanId, userCode: code, details: { invalid_user_code: true }
        });
      } catch (err) {
        if (err?.code === 'VERIFY_LOCKED' || err?.status === 429) lockedError = err;
      }
      flow.session.remove(flow.scanId);
      playFeedback('unauthorized', { enabled: state.settings.soundFeedback !== false });
      if (msg) {
        const text = lockedError
          ? (lockedError.message || 'Too many failed user code attempts. Please wait before trying again.')
          : 'Code not recognized or inactive. This attempt was preserved as UNAUTHORIZED_ATTEMPT.';
        msg.innerHTML = `<div class="scan-banner danger">${icon('warning', 18)} <span>${esc(text)}</span></div><div class="detail-actions">${lockedError ? '' : `<button type="button" class="btn btn-primary" data-action="user-retry">${icon('scan', 15)} Try Again</button>`}<button type="button" class="btn btn-ghost" data-action="close-modal">Close</button></div>`;
      }
      const form = qs('#user-code-form', flow.modal.body);
      if (form) form.querySelectorAll('input,button').forEach((el) => { el.disabled = true; });
      return;
    }
    flow.user = user;
    flow.code = code;
    flow.modal.body.innerHTML = userConfirmHtml(flow.asset, flow.action, flow);
  } catch (error) {
    if (error?.code === 'VERIFY_LOCKED' || error?.status === 429) {
      const form = qs('#user-code-form', flow.modal.body);
      if (form) form.querySelectorAll('input,button').forEach((el) => { el.disabled = true; });
      if (msg) {
        msg.innerHTML = `<div class="scan-banner danger">${icon('warning', 18)} <span>${esc(error.message || 'Too many failed user code attempts. Please wait before trying again.')}</span></div><div class="detail-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Close</button></div>`;
      }
      return;
    }
    toast(error.message || 'Could not verify user code.', 'error');
  }
}

async function confirmUserFlow() {
  const flow = state.verifyFlow;
  if (!flow || !flow.user) return;
  const dueInput = qs('#checkout-due-date', flow.modal.body);
  const dueDate = flow.action === 'CHECK_OUT' ? (dueInput?.value.trim() || null) : null;
  flow.dueDate = dueDate || '';
  const buttons = qsa('[data-action="user-confirm"]', flow.modal.body);
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const result = await state.store.completeAction({
      assetId: flow.asset.id, action: flow.action, method: flow.method, identifier: flow.identifier,
      expectedIdentifier: flow.expectedIdentifier, scanId: flow.scanId, userCode: flow.code,
      dueDate,
      details: { confirmed_user: flow.user.name }
    });
    flow.session.remove(flow.scanId);
    playFeedback('action', { enabled: state.settings.soundFeedback !== false });
    await refreshAssets();
    state.directProof = null;
    const stationSummary = {
      action: flow.action,
      serial: flow.asset.serial_number,
      uid: flow.asset.nfc_uid || '',
      name: flow.user?.name || '',
      dueDate: result?.asset?.due_date || null,
      at: nowIso()
    };
    flow.modal.close();
    state.verifyFlow = null;
    toast(`${actionLabel(flow.action)} complete – ${flow.asset.serial_number}`, 'success');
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
    details: { in_app_scan: true, direct_action: true, proof_at: proof.at }
  });
  session.add(scan.id);
  const modal = openModal({
    title: `Authorize – ${actionLabel(action)}`,
    size: 'lg',
    body: '<div class="scan-status">Preparing…</div>',
    onClose: () => session.markAll('Transaction cancelled or timed out')
  });
  await openUserCodeStep({
    asset, action, method: proof.method, identifier: proof.identifier,
    expectedIdentifier: asset.serial_number, scanId: scan.id, session, modal, source: 'direct'
  });
}

/* ===================== ASSET FORM ===================== */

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
    scanner: null,
    scannerMode: null
  };
  const isNew = !existing;
  const reqMark = isNew ? ' *' : '';
  const reqAttr = isNew ? ' required' : '';
  const nextSeries = peekNextSeriesSerial();
  const customEntries = Object.entries(base.custom_fields || {});
  const customRows = (customEntries.length ? customEntries : [['', '']]).map(([k, v]) => customRowHtml(k, v)).join('');
  const body = `
    <form id="asset-form" data-form="asset-form" novalidate>
      <div id="asset-form-error"></div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label" for="asset-serial">Serial / Barcode ${isNew ? '(optional)' : '*'} ${isNew ? infoTip(`Leave blank to auto-assign the next serial from your Default Asset Series (${nextSeries}) so this item is immediately supported in printable QR/Barcode label sheets.`) : ''}</label>
          <div class="input-group">
            <input class="form-input mono" id="asset-serial" name="serial_number" value="${esc(base.serial_number || '')}" placeholder="${isNew ? `Auto: ${esc(nextSeries)}` : ''}" ${isNew ? '' : 'required'} autocomplete="off">
            <button type="button" class="btn btn-secondary" data-action="asset-scan-serial" title="Scan barcode or QR code to populate serial">${icon('camera', 15)} Scan</button>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label" for="asset-nfc">Associated NFC UID ${infoTip('Hardware UID captured from the tag. Read-only here; use Scan to associate or replace it explicitly.')}</label>
          <div class="input-group">
            <input class="form-input mono" id="asset-nfc" name="nfc_uid" value="${esc(base.nfc_uid || '')}" placeholder="Not associated" autocomplete="off" readonly>
            <button type="button" class="btn btn-secondary" data-action="asset-scan-uid" title="Scan NFC or RFID tag to capture its UID">${icon('scan', 15)} ${base.nfc_uid ? 'Recapture' : 'Capture'}</button>
          </div>
        </div>
      </div>
      <div id="asset-inline-scanner" class="mb-3" hidden></div>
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
      <div class="form-group" id="asset-due-date-group" ${base.status === 'SIGNED_OUT' ? '' : 'hidden'}>
        <label class="form-label" for="asset-due-date">Return due date (optional)</label>
        <input class="form-input" id="asset-due-date" name="due_date" type="date" value="${esc(base.due_date || '')}">
      </div>
      <div class="form-row">
        <div class="form-group"><label class="form-label" for="asset-purchase">Purchase date</label><input class="form-input" id="asset-purchase" name="purchase_date" type="date" value="${esc(base.purchase_date || '')}"></div>
        <div class="form-group">
          <label class="form-label" for="asset-parent-kit">Parent kit (optional) ${infoTip('Nest this item inside another asset so they can be checked out or returned together as a kit.')}</label>
          <select class="form-select" id="asset-parent-kit" name="parent_asset_id">
            <option value="">– Standalone (not in a kit) –</option>
            ${state.assets.filter((a) => !existing || a.id !== existing.id).sort((a, b) => String(a.serial_number || '').localeCompare(String(b.serial_number || ''))).map((a) => `<option value="${esc(a.id)}" ${base.parent_asset_id === a.id ? 'selected' : ''}>${esc(a.serial_number)} – ${esc(assetDisplayName(a))}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="form-group">
        <label class="form-label" for="asset-template-select">Apply template</label>
        <select class="form-select" id="asset-template-select">
          <option value="">– Choose a template –</option>
          ${templates.map((tpl) => `<option value="${esc(tpl.id)}">${esc(tpl.name)}</option>`).join('')}
        </select>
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

async function handleAssetFormSubmit() {
  const form = qs('#asset-form');
  const af = state.assetForm;
  if (!form || !af) return;
  const errBox = qs('#asset-form-error', form);
  const serial = String(qs('#asset-serial', form).value || '').trim();
  if (af.existing && !serial) {
    if (errBox) errBox.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} Serial number is required.</div>`;
    return;
  }
  const statusVal = qs('#asset-status', form).value;
  const payload = {
    serial_number: serial,
    nfc_uid: qs('#asset-nfc', form).value.trim(),
    brand: qs('#asset-brand', form).value.trim(),
    model: qs('#asset-model', form).value.trim(),
    category: qs('#asset-category', form).value.trim(),
    location: qs('#asset-location', form).value.trim(),
    status: statusVal,
    due_date: statusVal === 'SIGNED_OUT' ? (qs('#asset-due-date', form)?.value || null) : null,
    parent_asset_id: qs('#asset-parent-kit', form)?.value || null,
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
      state.filters = { search: '', category: '', status: '', signedOutOnly: false, verifiedToday: false, overdueOnly: false, view: state.filters.view };
      af.modal.close();
      state.assetForm = null;
      await renderApp();
      if (af.onSaved) af.onSaved(saved);
      toast(`Saved with duplicate scannable ${duplicateFieldsLabel(duplicateInfo)}. The item is highlighted – edit it to make the value unique.`, 'warning', 8000);
      scrollToHighlightedAsset();
      return;
    }
    if (state.highlightAssetId === saved.id) state.highlightAssetId = null;
    af.modal.close();
    toast(wasExisting ? 'Asset updated.' : `Asset created (${saved.serial_number}).`, 'success');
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

/* ===================== USERS ===================== */

async function openUserForm(user = null) {
  state.userForm = { id: user?.id || null };
  const body = `
    <form id="user-form" data-form="user-form">
      <div id="user-form-error"></div>
      <div class="form-group">
        <label class="form-label" for="user-code-field">User code ${user?.code_unavailable ? '' : '*'} ${user?.code_unavailable ? infoTip('Only a verification hash is cached offline. Leave blank to keep the existing code, or enter a new one to replace it.') : infoTip('6+ alphanumeric characters are recommended for stronger security.')}</label>
        <input class="form-input mono" id="user-code-field" name="user_code" value="${esc(user?.user_code || '')}"${user?.code_unavailable ? ' placeholder="New code (leave blank to keep current)"' : ' required'} autocomplete="off">
      </div>
      <div class="form-group"><label class="form-label" for="user-name-field">Full name *</label><input class="form-input" id="user-name-field" name="name" value="${esc(user?.name || '')}" required></div>
      <div class="form-group"><label class="check-row"><input type="checkbox" name="active" ${user ? (user.active ? 'checked' : '') : 'checked'}> Active – allowed to authorize transactions</label></div>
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
  const input = { name: form.elements.name.value.trim(), active: form.elements.active.checked };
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

/* ===================== NFC WRITER ===================== */

async function performNfcWrite({ readOnly }) {
  const data = evaluateWriterFromDom();
  if (!data.serial) { toast('Enter a serial number before writing.', 'warning'); return; }
  if (data.usage.overflow) { toast('Payload does not fit the selected tag capacity.', 'error'); return; }
  if (!isNfcSupported()) { toast('Web NFC is not supported in this browser.', 'error'); return; }
  const autoLink = Boolean(qs('#writer-autolink-uid')?.checked);
  try {
    toast('Hold an NFC tag near the back of your phone…', 'info', 5000);
    const writeRes = await writeNfcTag({ payload: data.payload, format: data.format, readOnly, captureUid: autoLink });
    let linkedSerial = null;
    if (autoLink && writeRes?.uid) {
      const targetAsset = state.assets.find((a) => String(a.serial_number || '').trim().toLowerCase() === data.serial.toLowerCase());
      if (targetAsset) {
        try {
          await state.store.updateAsset(targetAsset.id, { nfc_uid: writeRes.uid });
          await refreshAssets();
          linkedSerial = targetAsset.serial_number;
        } catch { /* ignore link failure */ }
      }
    }
    await state.store.addAudit({
      action: 'TAG_WRITTEN', asset: null, user: state.store.getAdminActor?.() || null, method: 'NFC',
      details: { serial: data.serial, format: data.format, capacity: data.capacityId, total_bytes: data.usage.totalBytes, read_only: readOnly, uid: writeRes?.uid || null, auto_linked: Boolean(linkedSerial) }
    });
    if (readOnly) {
      await state.store.addAudit({
        action: 'TAG_LOCKED', asset: null, user: state.store.getAdminActor?.() || null, method: 'NFC',
        details: { serial: data.serial, permanent: true }
      });
    }
    playFeedback('action', { enabled: state.settings.soundFeedback !== false });
    const baseMsg = readOnly ? 'Tag written and permanently locked.' : 'Tag written successfully.';
    toast(linkedSerial ? `${baseMsg} Auto-linked UID ${writeRes.uid} to ${linkedSerial}.` : baseMsg, 'success', 5000);
  } catch (error) {
    toast(friendlyNfcError(error), 'error', 6000);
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
    title: 'Final Confirmation – Permanent Lock',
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

/* ===================== REMOTE CONNECT & DB TOOLS ===================== */

function updateInsecureWarning(inputId, warningId) {
  const el = qs(`#${warningId}`);
  const val = qs(`#${inputId}`)?.value || '';
  if (el) el.hidden = !isInsecureRemoteUrl(val);
}

function openRemoteConnectModal() {
  const body = `
    <div id="remote-connect-error"></div>
    <div class="form-group"><label class="form-label" for="remote-connect-url">Server URL * ${infoTip('Connect this browser to a shared TagVouch Flask server. Your local browser database remains in IndexedDB and can be reconnected by clearing storage config or using a backup.')}</label><input class="form-input" id="remote-connect-url" placeholder="https://inventory.example.com or http://localhost:5055"></div>
    <div id="remote-connect-http-warning" class="insecure-url-warning mb-2" hidden>${icon('warning', 16)} <span>This URL uses unencrypted <strong>HTTP</strong>. Use <strong>HTTPS</strong> outside localhost.</span></div>
    <div class="form-group">
      <label class="form-label" for="remote-connect-key">API Key *</label>
      <input class="form-input mono" id="remote-connect-key" type="password" placeholder="TAGVOUCH_API_KEY">
      <label class="check-row mt-2"><input type="checkbox" id="remote-connect-session-only"> Keep API key for this browser tab only</label>
    </div>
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
  const sessionOnly = Boolean(qs('#remote-connect-session-only')?.checked);
  if (!url || !key) { toast('Enter Server URL and API Key.', 'warning'); return; }
  try {
    const next = new RemoteStore({ baseUrl: url, apiKey: key });
    await next.init();
    const old = state.store;
    saveConfig(remoteConfig(url, key, { sessionOnly }));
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
    title: 'Archive downloaded – clear old logs?',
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

/* ===================== BULK, ACTOR & OPS MODALS ===================== */

function openBulkEditModal() {
  const ids = (state.selectedIds || []).slice();
  if (!ids.length) return;
  const modal = openModal({
    title: `Bulk Edit (${ids.length} assets)`,
    size: 'sm',
    body: `
      <form id="bulk-edit-form">
        <p class="small muted mb-3">Leave a field blank to keep each asset's existing value.</p>
        <div class="form-group">
          <label class="form-label" for="bulk-location">Location</label>
          <input class="form-input" id="bulk-location" placeholder="Unchanged">
        </div>
        <div class="form-group">
          <label class="form-label" for="bulk-category">Category</label>
          <input class="form-input" id="bulk-category" placeholder="Unchanged">
        </div>
        <div class="form-group">
          <label class="form-label" for="bulk-status">Status</label>
          <select class="form-select" id="bulk-status">
            <option value="">– Unchanged –</option>
            ${ASSET_STATUSES.map((s) => `<option value="${s}">${esc(STATUS_LABELS[s])}</option>`).join('')}
          </select>
        </div>
      </form>
    `,
    footer: `<button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button type="submit" form="bulk-edit-form" class="btn btn-primary">${icon('check', 14)} Apply Changes</button>`
  });
  qs('#bulk-edit-form', modal.body)?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const patch = {};
    const loc = qs('#bulk-location', modal.body)?.value.trim();
    const cat = qs('#bulk-category', modal.body)?.value.trim();
    const st = qs('#bulk-status', modal.body)?.value;
    if (loc) patch.location = loc;
    if (cat) patch.category = cat;
    if (st) patch.status = st;
    if (!Object.keys(patch).length) { toast('Enter at least one field to update.', 'warning'); return; }
    try {
      const res = await state.store.bulkUpdateAssets(ids, patch);
      state.selectedIds = [];
      await refreshAssets();
      modal.close();
      toast(`Updated ${res.count} asset${res.count === 1 ? '' : 's'}.`, 'success');
      await renderApp();
    } catch (error) {
      toast(error.message || 'Bulk update failed.', 'error');
    }
  });
}

function openBulkKitModal() {
  const ids = (state.selectedIds || []).slice();
  if (!ids.length) return;
  const selectedSet = new Set(ids);
  const candidates = state.assets
    .filter((a) => !selectedSet.has(a.id))
    .sort((a, b) => String(a.serial_number || '').localeCompare(String(b.serial_number || '')));
  const modal = openModal({
    title: `Assign Kit (${ids.length} assets)`,
    size: 'sm',
    body: `
      <form id="bulk-kit-form">
        <div class="form-group">
          <label class="form-label" for="bulk-kit-parent">Parent kit asset</label>
          <select class="form-select" id="bulk-kit-parent">
            <option value="">– Remove from kit (make standalone) –</option>
            ${candidates.map((a) => `<option value="${esc(a.id)}">${esc(a.serial_number)} – ${esc(assetDisplayName(a))}</option>`).join('')}
          </select>
        </div>
      </form>
    `,
    footer: `<button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button type="submit" form="bulk-kit-form" class="btn btn-primary">${icon('layers', 14)} Assign Kit</button>`
  });
  qs('#bulk-kit-form', modal.body)?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const parentId = qs('#bulk-kit-parent', modal.body)?.value || null;
    try {
      const res = await state.store.bulkUpdateAssets(ids, { parent_asset_id: parentId });
      state.selectedIds = [];
      await refreshAssets();
      modal.close();
      toast(parentId ? `Assigned ${res.count} item(s) to kit.` : `Removed ${res.count} item(s) from kit.`, 'success');
      await renderApp();
    } catch (error) {
      toast(error.message || 'Could not assign kit.', 'error');
    }
  });
}

function openSwitchActorModal() {
  const modal = openModal({
    title: 'Identify Acting Admin User',
    size: 'sm',
    body: `
      <form id="switch-actor-form">
        <p class="small muted mb-3">Enter your authorized user code to record your name on admin audit logs.</p>
        <div class="form-group">
          <label class="form-label" for="switch-actor-code">Authorized User Code</label>
          <input class="form-input mono" id="switch-actor-code" type="password" placeholder="e.g. 1001" autocomplete="off" required>
        </div>
        <div id="switch-actor-error" class="form-error"></div>
      </form>
    `,
    footer: `<button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button type="submit" form="switch-actor-form" class="btn btn-primary">${icon('check', 14)} Switch User</button>`
  });
  qs('#switch-actor-form', modal.body)?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const code = qs('#switch-actor-code', modal.body)?.value.trim() || '';
    const errEl = qs('#switch-actor-error', modal.body);
    try {
      const res = await state.store.identifyAdminActor(code);
      state.settings = state.store.getSettings();
      modal.close();
      toast(`Now acting as ${res.actor?.name || 'Admin'}.`, 'success');
      await renderApp();
    } catch (error) {
      if (errEl) errEl.textContent = error.message || 'Invalid or inactive user code.';
    }
  });
}

async function loadAdminOpsPanel() {
  const container = qs('#admin-ops-card');
  if (!container || state.store?.mode !== 'remote' || typeof state.store.getAdminOps !== 'function') return;
  try {
    const ops = await state.store.getAdminOps();
    const wh = ops.webhooks || {};
    const bk = ops.backups || {};
    const backups = Array.isArray(bk.files) ? bk.files : [];
    const evts = new Set(Array.isArray(wh.events) ? wh.events : []);
    container.innerHTML = `
      <div class="card-grid">
        <div class="panel">
          <div class="panel-head"><span class="panel-title">${icon('bell', 15)} Webhook Alerts</span><span class="badge ${wh.enabled ? 'badge-success' : 'badge-muted'}">${wh.enabled ? 'Enabled' : 'Disabled'}</span></div>
          <div class="panel-body">
            <form id="admin-webhook-form">
              <label class="check-row mb-2"><input type="checkbox" id="ops-wh-enabled" ${wh.enabled ? 'checked' : ''}> Enable outbound JSON webhooks (HMAC-SHA256 signed)</label>
              <div class="form-group"><label class="form-label" for="ops-wh-url">Webhook URL (http/https)</label><input class="form-input mono" id="ops-wh-url" value="${esc(wh.url || '')}" placeholder="https://hooks.example.com/tagvouch"></div>
              <div class="form-group"><label class="form-label" for="ops-wh-secret">Signing Secret ${wh.secretSet ? '<span class="badge badge-success">Set</span>' : ''}</label><input class="form-input mono" id="ops-wh-secret" type="password" placeholder="${wh.secretSet ? 'Leave blank to keep existing' : 'Optional HMAC secret'}" autocomplete="new-password"></div>
              <div class="form-group">
                <span class="form-label">Events</span>
                <div class="flex gap-2 wrap">
                  ${['UNAUTHORIZED_ATTEMPT', 'VERIFIED_MISMATCH', 'OVERDUE_DIGEST', 'CHECK_OUT', 'CHECK_IN'].map((evt) => `<label class="check-row small"><input type="checkbox" data-wh-evt="${evt}" ${evts.has(evt) ? 'checked' : ''}> ${esc(evt)}</label>`).join('')}
                </div>
              </div>
              <div class="detail-actions">
                <button type="submit" class="btn btn-primary btn-sm">${icon('check', 14)} Save Webhooks</button>
                <button type="button" class="btn btn-secondary btn-sm" id="ops-wh-test">Send Test</button>
                <button type="button" class="btn btn-outline btn-sm" id="ops-wh-digest">Send Overdue Digest</button>
              </div>
            </form>
          </div>
        </div>
        <div class="panel">
          <div class="panel-head"><span class="panel-title">${icon('database', 15)} Server Rotating Backups</span><span class="badge ${bk.enabled ? 'badge-success' : 'badge-muted'}">${bk.enabled ? 'Scheduled' : 'Manual'}</span></div>
          <div class="panel-body">
            <form id="admin-backup-form">
              <label class="check-row mb-2"><input type="checkbox" id="ops-bk-enabled" ${bk.enabled ? 'checked' : ''}> Enable automatic rotating snapshots</label>
              <div class="form-row">
                <div class="form-group"><label class="form-label" for="ops-bk-interval">Interval (hours)</label><input class="form-input" id="ops-bk-interval" type="number" min="1" max="168" value="${Number(bk.intervalHours) || 24}"></div>
                <div class="form-group"><label class="form-label" for="ops-bk-retain">Retain count</label><input class="form-input" id="ops-bk-retain" type="number" min="1" max="100" value="${Number(bk.retainCount) || 14}"></div>
              </div>
              <div class="detail-actions mb-3">
                <button type="submit" class="btn btn-primary btn-sm">${icon('check', 14)} Save Schedule</button>
                <button type="button" class="btn btn-secondary btn-sm" id="ops-bk-create">${icon('plus', 14)} Snapshot Now</button>
              </div>
            </form>
            ${backups.length ? `<div class="history-timeline" style="max-height:180px;overflow:auto">${backups.map((b) => `
              <div class="history-item">
                <div class="grow"><span class="mono small">${esc(b.filename)}</span><div class="small muted">${esc(formatBytes(b.sizeBytes || 0))} · ${esc(formatDateTime(b.createdAt))}</div></div>
                <div class="flex gap-1">
                  <button type="button" class="btn btn-ghost btn-sm" data-bk-download="${esc(b.filename)}">${icon('download', 13)}</button>
                  <button type="button" class="btn btn-rose-soft btn-sm" data-bk-restore="${esc(b.filename)}">Restore</button>
                </div>
              </div>
            `).join('')}</div>` : '<p class="small muted">No server snapshots stored yet.</p>'}
          </div>
        </div>
      </div>
    `;
    qs('#admin-webhook-form', container)?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const events = qsa('[data-wh-evt]', container).filter((c) => c.checked).map((c) => c.dataset.whEvt);
      const patch = {
        webhooks: {
          enabled: Boolean(qs('#ops-wh-enabled', container)?.checked),
          url: qs('#ops-wh-url', container)?.value.trim() || '',
          events
        }
      };
      const secret = qs('#ops-wh-secret', container)?.value.trim();
      if (secret) patch.webhooks.secret = secret;
      await state.store.updateAdminOps(patch);
      toast('Webhook settings saved.', 'success');
      await loadAdminOpsPanel();
    });
    qs('#ops-wh-test', container)?.addEventListener('click', async () => {
      const res = await state.store.testWebhook();
      toast(res?.ok ? 'Test webhook delivered.' : (res?.error || 'Webhook test failed.'), res?.ok ? 'success' : 'error');
    });
    qs('#ops-wh-digest', container)?.addEventListener('click', async () => {
      const res = await state.store.sendOverdueDigest();
      toast(res?.ok ? `Overdue digest sent (${res.overdueCount || 0} overdue).` : (res?.error || 'Digest failed.'), res?.ok ? 'success' : 'error');
    });
    qs('#admin-backup-form', container)?.addEventListener('submit', async (e) => {
      e.preventDefault();
      await state.store.updateAdminOps({
        backups: {
          enabled: Boolean(qs('#ops-bk-enabled', container)?.checked),
          intervalHours: Math.max(1, Math.min(168, Number(qs('#ops-bk-interval', container)?.value) || 24)),
          retainCount: Math.max(1, Math.min(100, Number(qs('#ops-bk-retain', container)?.value) || 14))
        }
      });
      toast('Backup schedule saved.', 'success');
      await loadAdminOpsPanel();
    });
    qs('#ops-bk-create', container)?.addEventListener('click', async () => {
      const res = await state.store.createServerBackup();
      toast(`Created snapshot ${res?.backup?.filename || ''}.`, 'success');
      await loadAdminOpsPanel();
    });
    qsa('[data-bk-download]', container).forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fn = btn.dataset.bkDownload;
        const blob = await state.store.downloadServerBackup(fn);
        downloadBlob(blob, fn);
      });
    });
    qsa('[data-bk-restore]', container).forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fn = btn.dataset.bkRestore;
        const ok = await confirmDialog({
          title: 'Restore server snapshot?',
          message: `Restore ${fn}? This replaces the live server database.`,
          confirmLabel: 'Restore Snapshot',
          danger: true
        });
        if (!ok) return;
        await state.store.restoreServerBackup(fn);
        clearPhotoCache();
        await refreshAssets();
        toast('Server snapshot restored.', 'success');
        await renderApp();
      });
    });
  } catch (error) {
    container.innerHTML = `<div class="panel"><div class="panel-body"><p class="small muted">Server operations unavailable: ${esc(error.message || 'error')}</p></div></div>`;
  }
}

/* ===================== RENDER, BOOT & TIMERS ===================== */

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
    if (state.adminTab === 'activity' && state.store?.mode === 'remote') {
      loadAdminOpsPanel().catch(() => {});
    }
    resetIdleTimer();
  }
  if (route.scanTarget && route.scanTarget !== lastHandledDeepLink) {
    lastHandledDeepLink = route.scanTarget;
    startDirectScanFromValue(route.scanTarget, 'BARCODE');
  } else if (!route.scanTarget) {
    lastHandledDeepLink = '';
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

  let inFlight = false;
  const poll = async () => {
    if (sseConnected) return;
    if (inFlight) return;
    if (document.hidden) return;
    if (typeof state.store?.isOnline === 'function' && !state.store.isOnline()) return;
    if (state.view === 'admin') return;
    if (qs('#modal-root .modal-backdrop')) return;
    inFlight = true;
    try {
      const scans = await state.store.listPendingScans();
      for (const scan of scans) {
        if (!scan?.id || processedExternalScans.has(scan.id)) continue;
        const details = scan.details || {};
        if (details.direct_scan || details.gate || details.direct_action || details.in_app_scan) continue;
        const identifier = String(scan.identifier || scan.expected_identifier || '').trim();
        if (!identifier) continue;

        if (processedExternalScans.size > 500) {
          const iter = processedExternalScans.values();
          for (let i = 0; i < 100; i += 1) {
            const next = iter.next();
            if (next.done) break;
            processedExternalScans.delete(next.value);
          }
        }
        processedExternalScans.add(scan.id);
        let claimed = false;
        if (typeof state.store?.claimPendingScan === 'function') {
          const result = await state.store.claimPendingScan(scan.id);
          claimed = Boolean(result?.claimed);
        } else {
          await state.store.updateScan(scan.id, {
            status: 'COMPLETED',
            details: { ...details, external_wifi_scan: true, delivered_to_pwa: true }
          });
          claimed = true;
        }
        if (!claimed) continue;
        toast(`Wi-Fi scan received: ${identifier}`, 'info');
        startDirectScanFromValue(identifier, scan.method || 'NFC');
        break;
      }
    } catch {
      // The remote server may be temporarily offline; the next poll retries.
    } finally {
      inFlight = false;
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

async function attachStore(store, { showRole = false } = {}) {
  state.store = store;
  state.settings = store.getSettings();
  hydrateLabelCustomSpec();
  state.adminUnlocked = !state.settings.adminPinSet;
  applyStoreSyncState();
  await refreshAssets();
  state.filters.view = state.settings.catalogView || 'grid';
  applyManifest(state.settings.appName);
  scheduleStaleScanSweep();
  scheduleExternalScanPolling();
  if (typeof store.startEventStream === 'function') {
    store.stopEventStream?.();
    store.startEventStream({
      onStatus: (connected) => { sseConnected = Boolean(connected); },
      onEvent: (evt) => {
        if (!evt?.type) return;
        if (evt.type === 'scan.pending' && evt.data?.identifier && state.view !== 'admin' && !qs('#modal-root .modal-backdrop')) {
          const scanId = evt.data.id;
          if (scanId && !processedExternalScans.has(scanId)) {
            processedExternalScans.add(scanId);
            store.claimPendingScan?.(scanId).then((res) => {
              if (res?.claimed) {
                toast(`Wi-Fi scan received: ${evt.data.identifier}`, 'info');
                startDirectScanFromValue(evt.data.identifier, evt.data.method || 'NFC');
              }
            }).catch(() => {});
          }
        } else if (evt.type === 'asset.changed' || evt.type === 'settings.changed') {
          syncRemoteNow().catch(() => {});
        }
      }
    });
  }
  const route = parseRoute();
  state.view = route.view;
  state.clientTab = route.clientTab;
  state.adminTab = route.adminTab;
  await renderApp();
  if (showRole && !route.scanTarget) {
    const remembered = getRememberedRole();
    if (remembered === 'admin') navigate(`#/admin/${state.adminTab || 'catalog'}`, renderApp);
    else if (remembered === 'scan') navigate('#/scan', renderApp);
    else if (remembered === 'client') navigate('#/client/catalog', renderApp);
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

async function toggleInlineAssetScanner(mode) {
  const af = state.assetForm;
  if (!af?.modal) return;
  const holder = qs('#asset-inline-scanner', af.modal.body);
  if (!holder) return;
  if (af.scanner && af.scannerMode === mode) {
    cleanupActiveScanner();
    af.scanner = null;
    af.scannerMode = null;
    holder.hidden = true;
    holder.innerHTML = '';
    return;
  }
  cleanupActiveScanner();
  af.scannerMode = mode;
  holder.hidden = false;
  holder.innerHTML = '<div class="scan-status">Starting scanner…</div>';
  const initialTab = mode === 'serial'
    ? (isCameraScanSupported() ? 'camera' : 'wedge')
    : (isNfcSupported() ? 'nfc' : (isCameraScanSupported() ? 'camera' : 'wedge'));
  const allowedTabs = mode === 'serial' ? ['camera', 'wedge', 'manual'] : ['nfc', 'camera', 'wedge'];
  af.scanner = mountScanner(holder, {
    allowedTabs,
    initialTab,
    onResult: (res) => {
      const parsed = parseTagPayload(res.payloadText || res.raw);
      if (mode === 'serial') {
        const value = String(parsed.serial || res.raw || '').trim();
        const input = qs('#asset-serial', af.modal.body);
        if (input && value) {
          input.value = value;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus?.();
        }
        toast(value ? `Serial captured: ${value}` : 'No serial found.', value ? 'success' : 'warning');
      } else {
        const captured = res.uid || parsed.serial || res.raw || '';
        const input = qs('#asset-nfc', af.modal.body);
        if (input && captured) {
          input.value = res.uid ? (normalizeNfcUid(res.uid) || String(res.uid)) : String(captured).trim();
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus?.();
        }
        toast(captured ? 'Tag UID captured.' : 'No UID found on that tag.', captured ? 'success' : 'warning');
      }
      af.scanner = null;
      af.scannerMode = null;
      cleanupActiveScanner();
      holder.hidden = true;
      holder.innerHTML = '';
    }
  });
}

async function handleAction(action, target) {
  const id = target.dataset.id;
  switch (action) {
    case 'sync-now': await syncRemoteNow({ manual: true }); break;
    case 'dismiss-sync-errors': await state.store?.clearSyncErrors?.(); await renderApp(); break;
    case 'toggle-theme': toggleTheme(); break;
    case 'open-role-screen': showRoleScreen(); break;
    case 'enter-role': enterRole(target.dataset.role, renderApp); break;
    case 'admin-tab': navigate(`#/admin/${target.dataset.tab}`, renderApp); break;
    case 'kpi-filter': {
      const kpi = target.dataset.kpi;
      if (kpi === 'unfinished') {
        state.logsTab = 'scans';
        state.logsFilter = { search: '', status: '', action: '' };
        navigate('#/admin/activity', renderApp);
        break;
      }
      state.filters.search = '';
      state.filters.category = '';
      state.filters.status = '';
      state.filters.signedOutOnly = kpi === 'signed_out';
      state.filters.verifiedToday = kpi === 'verified_today';
      state.filters.overdueOnly = kpi === 'overdue';
      navigate('#/admin/catalog', renderApp);
      break;
    }
    case 'open-scanner': openScannerModal(target.dataset.scanTab || null); break;
    case 'open-batch-cart':
      openBatchCartModal({ onCompleted: async () => { await renderApp(); } });
      break;
    case 'kit-batch-cart':
      closeModal();
      openBatchCartModal({
        initialAction: target.dataset.cartAction || 'CHECK_OUT',
        kitId: id,
        onCompleted: async () => { await renderApp(); }
      });
      break;
    case 'open-cycle-count':
      openCycleCountModal({
        initialLocation: '',
        initialCategory: state.filters.category || ''
      });
      break;
    case 'open-label-sheet': openLabelSheetModal(); break;
    case 'print-item-label': openLabelSheetModal([id]); break;
    case 'labels-save-defaults': {
      await state.store.updateSettings({ customLabelSettings: state.labels.customSpec });
      state.settings = state.store.getSettings();
      toast('Label defaults saved.', 'success');
      break;
    }
    case 'bulk-select-filtered': {
      const ids = getFilteredAssets().map((a) => a.id);
      state.selectedIds = Array.from(new Set([...(state.selectedIds || []), ...ids]));
      renderCatalogResultsOnly();
      break;
    }
    case 'bulk-clear':
      state.selectedIds = [];
      renderCatalogResultsOnly();
      break;
    case 'bulk-print-labels':
      if (state.selectedIds?.length) openLabelSheetModal(state.selectedIds);
      break;
    case 'bulk-edit-open':
      openBulkEditModal();
      break;
    case 'bulk-kit-open':
      openBulkKitModal();
      break;
    case 'bulk-delete': {
      const ids = (state.selectedIds || []).slice();
      if (!ids.length) break;
      const ok = await confirmDialog({
        title: `Delete ${ids.length} selected asset${ids.length === 1 ? '' : 's'}?`,
        message: 'Selected items will be removed from the catalog and child kit links cleared. Audit entries are preserved.',
        confirmLabel: `Delete ${ids.length} Asset${ids.length === 1 ? '' : 's'}`,
        danger: true
      });
      if (!ok) break;
      const res = await state.store.bulkDeleteAssets(ids);
      state.selectedIds = [];
      await refreshAssets();
      toast(`Deleted ${res.count} asset${res.count === 1 ? '' : 's'}.`, 'success');
      await renderApp();
      break;
    }
    case 'admin-switch-actor':
      openSwitchActorModal();
      break;
    case 'labels-select-all':
      state.labels.selectedIds = state.assets.map((a) => a.id);
      refreshLabelUi();
      break;
    case 'labels-clear':
      state.labels.selectedIds = [];
      refreshLabelUi();
      break;
    case 'labels-print': printLabelSheet(); break;
    case 'labels-download': downloadLabelSheetHtml(); break;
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
    case 'asset-scan-uid': await toggleInlineAssetScanner('uid'); break;
    case 'asset-scan-serial': await toggleInlineAssetScanner('serial'); break;
    case 'edit-asset': closeModal(); await openAssetForm({ assetId: id }); break;
    case 'duplicate-asset': closeModal(); await openDuplicateAsset(id); break;
    case 'delete-asset': await deleteAssetFlow(id); break;
    case 'close-modal': closeModal(); break;
    case 'filter-pill': {
      const filter = target.dataset.filter;
      if (filter === 'all') {
        state.filters.signedOutOnly = false;
        state.filters.verifiedToday = false;
        state.filters.overdueOnly = false;
      } else if (filter === 'signed_out') {
        state.filters.signedOutOnly = !state.filters.signedOutOnly;
        if (state.filters.signedOutOnly) { state.filters.verifiedToday = false; state.filters.overdueOnly = false; }
      } else if (filter === 'verified_today') {
        state.filters.verifiedToday = !state.filters.verifiedToday;
        if (state.filters.verifiedToday) { state.filters.signedOutOnly = false; state.filters.overdueOnly = false; }
      } else if (filter === 'overdue') {
        state.filters.overdueOnly = !state.filters.overdueOnly;
        if (state.filters.overdueOnly) { state.filters.signedOutOnly = false; state.filters.verifiedToday = false; }
      }
      await renderApp();
      break;
    }
    case 'clear-filters':
      state.filters = { search: '', category: '', status: '', signedOutOnly: false, verifiedToday: false, overdueOnly: false, sort: state.filters.sort || 'serial_asc', view: state.filters.view };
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
      if (target.dataset.target === 'writer-custom-rows') updateWriterPreview();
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
          toast('File permission granted – loaded newer changes from the linked .sqlite file.', 'success', 5000);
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
      const sessionOnly = Boolean(qs('#db-remote-session-only')?.checked);
      if (!url || !key) { toast('Enter Server URL and API Key.', 'warning'); break; }
      try {
        const next = new RemoteStore({ baseUrl: url, apiKey: key });
        await next.init();
        const old = state.store;
        saveConfig(remoteConfig(url, key, { sessionOnly }));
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
      if (!promptEvent) { showInstallHelp(); break; }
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
    case 'onboarding-finish': await onboardingFinish({ attachStore }); break;
    default:
      break;
  }
}

/* ===================== DELEGATED DOM LISTENERS ===================== */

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

const debouncedRefreshLogs = debounce(() => { refreshLogsTable().catch(() => {}); }, 250);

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
  if (el.id === 'panel-label-search' || el.id === 'modal-label-search') {
    state.labels.search = el.value;
    refreshLabelUi();
    return;
  }
  if (el.id === 'ob-remote-url') updateInsecureWarning('ob-remote-url', 'ob-remote-http-warning');
  if (el.id === 'db-remote-url') updateInsecureWarning('db-remote-url', 'db-remote-http-warning');
  if (el.id === 'remote-connect-url') updateInsecureWarning('remote-connect-url', 'remote-connect-http-warning');
  if (el.closest('#db-series-form')) updateSeriesPreview();
  if (el.closest('#provision-form')) updateProvisionPreview();
  if (['writer-sn', 'writer-brand', 'writer-model', 'writer-desc'].includes(el.id) || el.closest('#writer-custom-rows')) updateWriterPreview();
});

document.addEventListener('change', async (event) => {
  const el = event.target;
  try {
    if (el.dataset?.labelOpt) {
      state.labels[el.dataset.labelOpt] = el.value;
      refreshLabelUi();
      return;
    }
    if (el.dataset?.labelCustom) {
      const k = el.dataset.labelCustom;
      state.labels.customSpec = { ...(state.labels.customSpec || {}), [k]: k === 'unit' ? el.value : Number(el.value) };
      refreshLabelUi();
      return;
    }
    if (el.dataset?.labelCustomBool) {
      const k = el.dataset.labelCustomBool;
      state.labels.customSpec = { ...(state.labels.customSpec || {}), [k]: Boolean(el.checked) };
      refreshLabelUi();
      return;
    }
    if (el.dataset?.labelAssetId) {
      syncLabelSelectionFromCheckbox(el);
      return;
    }
    if (el.dataset?.selectAssetId) {
      const sid = el.dataset.selectAssetId;
      const set = new Set(state.selectedIds || []);
      if (el.checked) set.add(sid);
      else set.delete(sid);
      state.selectedIds = Array.from(set);
      el.closest('.asset-card, .asset-row')?.classList.toggle('is-selected', el.checked);
      renderBulkBar();
      return;
    }
    if (el.id === 'catalog-sort') {
      state.filters.sort = el.value || 'serial_asc';
      renderCatalogResultsOnly();
      return;
    }
    if (el.id === 'asset-status') {
      const group = qs('#asset-due-date-group');
      if (group) group.hidden = el.value !== 'SIGNED_OUT';
      return;
    }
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
      const userCode = qs('#admin-actor-code', form)?.value.trim() || '';
      const result = await state.store.verifyAdminPin(pin, { userCode });
      if (!result?.ok) {
        if (result?.locked) { startPinLockCountdown(result.retryAfter || 60); return; }
        const err = qs('#admin-pin-error', form);
        if (err) err.textContent = result?.message || 'Incorrect PIN. Try again.';
        const input = qs(result?.actorError ? '#admin-actor-code' : '#admin-pin-input', form);
        if (input) { input.value = ''; input.focus(); }
        return;
      }
      stopPinLockTimer();
      state.adminUnlocked = true;
      state.settings = state.store.getSettings();
      toast(result?.actor?.name ? `Admin unlocked as ${result.actor.name}.` : 'Admin unlocked.', 'success');
      if (state.store.mode === 'remote') await syncRemoteNow();
      await renderApp();
      return;
    }
    if (kind === 'provision-form') {
      const first = qs('#provision-first', form).value.trim();
      const count = Math.max(1, Math.min(100, Number(qs('#provision-count', form).value) || 0));
      if (count < 1) { toast('Enter a count between 1 and 100.', 'warning'); return; }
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
      for (let i = 0; i < count; i += 1) {
        if (first) {
          inputs.push({ ...base, serial_number: serial });
          serial = incrementSerial(serial);
        } else {
          inputs.push({ ...base, serial_number: '' });
        }
      }
      try {
        const created = await state.store.batchCreateAssets(inputs);
        await refreshAssets();
        state.labels.selectedIds = created.map((a) => a.id);
        toast(`Provisioned ${created.length} asset${created.length === 1 ? '' : 's'}${templateName ? ` from ${templateName}` : ''}.`, 'success');
        await renderApp();
        const printNow = await confirmDialog({
          title: 'Print labels for provisioned assets?',
          message: `Created ${created.length} asset${created.length === 1 ? '' : 's'} (${created[0]?.serial_number || ''}${created.length > 1 ? ` – ${created[created.length - 1]?.serial_number || ''}` : ''}). Open the QR / Barcode label sheet now?`,
          confirmLabel: 'Open Label Sheet'
        });
        if (printNow) openLabelSheetModal(created.map((a) => a.id));
      } catch (error) {
        const err = qs('#provision-error', form);
        if (err) err.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} ${esc(error.message)}</div>`;
      }
      return;
    }
    if (kind === 'db-series-form') {
      const normalized = normalizeSeriesSettings({
        defaultSeriesPrefix: qs('#db-series-prefix', form).value,
        defaultSeriesDigits: Number(qs('#db-series-digits', form).value),
        defaultSeriesNext: Number(qs('#db-series-next', form).value)
      });
      await state.store.updateSettings({
        defaultSeriesPrefix: normalized.prefix,
        defaultSeriesDigits: normalized.digits,
        defaultSeriesNext: normalized.nextNumber
      });
      state.settings = state.store.getSettings();
      toast(`Default series saved. Next serial: ${peekNextSeriesSerial()}`, 'success');
      await renderApp();
      return;
    }
    if (kind === 'db-settings-form') {
      const appName = qs('#db-app-name', form).value.trim() || 'TagVouch Inventory';
      const scanSec = Math.max(5, Math.min(900, Number(qs('#db-scan-timeout', form).value) || 120));
      const idleSec = Math.max(30, Math.min(3600, Number(qs('#db-idle-lock', form).value) || 300));
      const appPublicUrl = qs('#db-public-url', form)?.value.trim() || '';
      const soundFeedback = Boolean(qs('#db-sound-feedback', form)?.checked);
      await state.store.updateSettings({ appName, scanTimeoutMs: scanSec * 1000, adminIdleLockMs: idleSec * 1000, appPublicUrl, soundFeedback });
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
      const sessionOnly = Boolean(qs('#db-secrets-session-only', form)?.checked);
      if (!key) { toast('Enter a secrets key.', 'warning'); return; }
      const result = await state.store.applySecretsKey(key, { sessionOnly });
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
