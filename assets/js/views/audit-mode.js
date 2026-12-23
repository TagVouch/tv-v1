import { assetDisplayName } from '../core/store.js';
import { parseTagPayload } from '../core/payload.js';
import { isNfcSupported } from '../core/nfc.js';
import { playFeedback } from '../core/feedback.js';
import { downloadBlob, timestampSlug } from '../core/backup.js';
import { esc, openModal, qs, qsa, toast } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { state, statusBadge, safeName } from './state.js';
import { cleanupActiveScanner, locateAssetForScan, mountScanner } from './scanner-ui.js';

function csvCell(value) {
  const s = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function openCycleCountModal({ initialLocation = '', initialCategory = '' } = {}) {
  let scopeLocation = initialLocation;
  let scopeCategory = initialCategory;
  let activeTab = 'missing';
  const scannedIds = new Set();
  const outOfScope = new Map();
  let scanner = null;

  const locations = Array.from(new Set(state.assets.map((a) => a.location).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  const categories = Array.from(new Set(state.assets.map((a) => a.category).filter(Boolean))).sort((a, b) => a.localeCompare(b));

  const getScopeAssets = () => state.assets.filter((a) => {
    if (a.status === 'RETIRED') return false;
    if (scopeLocation && a.location !== scopeLocation) return false;
    if (scopeCategory && a.category !== scopeCategory) return false;
    return true;
  });

  const renderResults = (root) => {
    const scope = getScopeAssets();
    const scopeIds = new Set(scope.map((a) => a.id));
    const accounted = scope.filter((a) => scannedIds.has(a.id));
    const missing = scope.filter((a) => !scannedIds.has(a.id));
    const extra = Array.from(outOfScope.values()).filter((a) => !scopeIds.has(a.id));

    const summary = qs('#audit-summary', root);
    if (summary) {
      summary.textContent = `${accounted.length} of ${scope.length} accounted · ${missing.length} missing · ${extra.length} out-of-scope`;
    }
    qsa('[data-audit-tab]', root).forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.auditTab === activeTab);
      const kind = btn.dataset.auditTab;
      if (kind === 'missing') btn.textContent = `Missing (${missing.length})`;
      if (kind === 'accounted') btn.textContent = `Accounted (${accounted.length})`;
      if (kind === 'extra') btn.textContent = `Out of Scope (${extra.length})`;
    });
    const listEl = qs('#audit-list', root);
    if (!listEl) return;
    const rows = activeTab === 'accounted' ? accounted : activeTab === 'extra' ? extra : missing;
    if (!rows.length) {
      listEl.innerHTML = `<div class="muted small" style="padding:14px;text-align:center">${activeTab === 'missing' ? 'All scoped items are accounted for!' : 'No items in this tab yet.'}</div>`;
      return;
    }
    listEl.innerHTML = rows.map((asset) => `
      <div class="cart-item-row">
        <div class="grow">
          <strong>${esc(assetDisplayName(asset))}</strong> ${statusBadge(asset.status)}
          <div class="small muted"><span class="mono">${esc(asset.serial_number)}</span> · ${esc(asset.location || 'No location')}${asset.category ? ` · ${esc(asset.category)}` : ''}</div>
        </div>
      </div>
    `).join('');
  };

  const exportCsv = () => {
    const scope = getScopeAssets();
    const scopeIds = new Set(scope.map((a) => a.id));
    const lines = ['bucket,serial_number,brand,model,category,location,status'];
    for (const a of scope) {
      const bucket = scannedIds.has(a.id) ? 'ACCOUNTED' : 'MISSING';
      lines.push([bucket, a.serial_number, a.brand, a.model, a.category, a.location, a.status].map(csvCell).join(','));
    }
    for (const a of outOfScope.values()) {
      if (!scopeIds.has(a.id)) {
        lines.push(['OUT_OF_SCOPE', a.serial_number, a.brand, a.model, a.category, a.location, a.status].map(csvCell).join(','));
      }
    }
    const blob = new Blob([`${lines.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
    downloadBlob(blob, `${safeName(state.settings.appName || 'tagvouch')}-cycle-count-${timestampSlug()}.csv`);
    toast('Cycle count discrepancy report downloaded.', 'success');
  };

  const modal = openModal({
    title: 'Cycle Count / Inventory Audit Mode',
    size: 'xl',
    body: `
      <div class="stack" id="audit-mode-root">
        <div class="form-row">
          <div class="form-group">
            <label class="form-label" for="audit-scope-location">Location Scope</label>
            <select class="form-select" id="audit-scope-location">
              <option value="">All locations</option>
              ${locations.map((loc) => `<option value="${esc(loc)}" ${scopeLocation === loc ? 'selected' : ''}>${esc(loc)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label class="form-label" for="audit-scope-category">Category Scope</label>
            <select class="form-select" id="audit-scope-category">
              <option value="">All categories</option>
              ${categories.map((cat) => `<option value="${esc(cat)}" ${scopeCategory === cat ? 'selected' : ''}>${esc(cat)}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="scan-banner info" id="audit-summary-banner">${icon('checkSquare', 16)} <strong id="audit-summary">0 of 0 accounted</strong></div>
        <div id="audit-scanner"></div>
        <div id="audit-feedback"></div>
        <div class="segmented" role="tablist">
          <button type="button" class="active" data-audit-tab="missing">Missing (0)</button>
          <button type="button" data-audit-tab="accounted">Accounted (0)</button>
          <button type="button" data-audit-tab="extra">Out of Scope (0)</button>
        </div>
        <div class="panel">
          <div class="panel-body" id="audit-list" style="max-height:240px;overflow:auto;padding:8px"></div>
        </div>
      </div>
    `,
    footer: `
      <button type="button" class="btn btn-ghost" data-action="close-modal">Close</button>
      <button type="button" class="btn btn-secondary" id="audit-reset-btn">${icon('refresh', 14)} Reset Count</button>
      <button type="button" class="btn btn-primary" id="audit-export-btn">${icon('download', 14)} Export CSV Report</button>
    `,
    onClose: () => {
      try { scanner?.cleanup(); } catch { /* ignore */ }
      cleanupActiveScanner();
    }
  });

  const root = modal.body;
  renderResults(root);

  qs('#audit-scope-location', root)?.addEventListener('change', (e) => {
    scopeLocation = e.target.value;
    renderResults(root);
  });
  qs('#audit-scope-category', root)?.addEventListener('change', (e) => {
    scopeCategory = e.target.value;
    renderResults(root);
  });
  qsa('[data-audit-tab]', root).forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.auditTab;
      renderResults(root);
    });
  });
  qs('#audit-reset-btn', modal.root)?.addEventListener('click', () => {
    scannedIds.clear();
    outOfScope.clear();
    const fb = qs('#audit-feedback', root);
    if (fb) fb.innerHTML = '';
    renderResults(root);
  });
  qs('#audit-export-btn', modal.root)?.addEventListener('click', exportCsv);

  scanner = mountScanner(qs('#audit-scanner', root), {
    initialTab: isNfcSupported() ? 'nfc' : 'manual',
    continuous: true,
    onResult: async (res) => {
      const parsed = parseTagPayload(res.payloadText || res.raw);
      const located = await locateAssetForScan(parsed, res);
      const fb = qs('#audit-feedback', root);
      if (!located.asset) {
        playFeedback('mismatch', { enabled: state.settings.soundFeedback !== false });
        if (fb) fb.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} <span>Unknown tag: <span class="mono">${esc(located.matchedIdentifier || res.raw)}</span></span></div>`;
        return;
      }
      const asset = located.asset;
      const scopeIds = new Set(getScopeAssets().map((a) => a.id));
      if (scopeIds.has(asset.id)) {
        scannedIds.add(asset.id);
        playFeedback('verified', { enabled: state.settings.soundFeedback !== false });
        if (fb) fb.innerHTML = `<div class="scan-banner">${icon('check', 16)} <span>Accounted: <strong>${esc(asset.serial_number)}</strong> (${esc(assetDisplayName(asset))})</span></div>`;
      } else {
        outOfScope.set(asset.id, asset);
        playFeedback('mismatch', { enabled: state.settings.soundFeedback !== false });
        if (fb) fb.innerHTML = `<div class="scan-banner warning">${icon('warning', 16)} <span>Out of scope: <strong>${esc(asset.serial_number)}</strong> (${esc(asset.location || 'No location')})</span></div>`;
      }
      renderResults(root);
    }
  });
}
