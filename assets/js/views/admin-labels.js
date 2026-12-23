import { LABEL_PRESETS, buildLabelSheetHtml } from '../core/labels.js';
import { assetDisplayName } from '../core/store.js';
import { downloadBlob, timestampSlug } from '../core/backup.js';
import { esc, openModal, qs, qsa, toast } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { state, infoTip, safeName } from './state.js';

function sortedAssets() {
  return state.assets.slice().sort((a, b) => String(a.serial_number || '').localeCompare(String(b.serial_number || '')));
}

export function hydrateLabelCustomSpec() {
  const saved = state.settings?.customLabelSettings;
  if (saved && typeof saved === 'object') {
    state.labels.customSpec = {
      width: Number(saved.width) || 2.25,
      height: Number(saved.height) || 1.25,
      unit: saved.unit === 'mm' ? 'mm' : 'in',
      showAppName: saved.showAppName !== false,
      showCategory: saved.showCategory !== false,
      showLocation: saved.showLocation !== false
    };
  }
  return state.labels.customSpec;
}

function currentLabelOpts() {
  const customSpec = state.labels.customSpec || hydrateLabelCustomSpec();
  return {
    presetId: state.labels.presetId,
    codeStyle: state.labels.codeStyle,
    payloadMode: state.labels.payloadMode,
    appName: state.settings.appName || 'TagVouch',
    appPublicUrl: state.settings.appPublicUrl || '',
    customSpec
  };
}

function selectedAssetsFromState() {
  const ids = new Set(state.labels.selectedIds || []);
  return sortedAssets().filter((a) => ids.has(a.id));
}

function labelControlsHtml(prefix, opts) {
  const presets = Object.values(LABEL_PRESETS);
  const cs = opts.customSpec || { width: 2.25, height: 1.25, unit: 'in', showAppName: true, showCategory: true, showLocation: true };
  return `
    <div class="form-row-3">
      <div class="form-group">
        <label class="form-label" for="${prefix}-preset">Sheet Preset</label>
        <select class="form-select" id="${prefix}-preset" data-label-opt="presetId">
          ${presets.map((p) => `<option value="${esc(p.id)}" ${opts.presetId === p.id ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
        </select>
      </div>
      <div class="form-group">
        <label class="form-label" for="${prefix}-style">Code Style</label>
        <select class="form-select" id="${prefix}-style" data-label-opt="codeStyle">
          <option value="both" ${opts.codeStyle === 'both' ? 'selected' : ''}>QR + Code 128 Barcode</option>
          <option value="qr" ${opts.codeStyle === 'qr' ? 'selected' : ''}>QR Code only</option>
          <option value="barcode" ${opts.codeStyle === 'barcode' ? 'selected' : ''}>Code 128 Barcode only</option>
        </select>
      </div>
      <div class="form-group">
        <label class="form-label" for="${prefix}-payload">QR Payload</label>
        <select class="form-select" id="${prefix}-payload" data-label-opt="payloadMode">
          <option value="serial" ${opts.payloadMode === 'serial' ? 'selected' : ''}>Serial Number (compact)</option>
          <option value="url" ${opts.payloadMode === 'url' ? 'selected' : ''}>App Deep-Link URL (#/scan/SN)</option>
          <option value="json" ${opts.payloadMode === 'json' ? 'selected' : ''}>Full JSON Payload (if fits)</option>
        </select>
      </div>
    </div>
    <div class="label-custom-grid" id="${prefix}-custom-dims" ${opts.presetId === 'custom' ? '' : 'hidden'}>
      <div class="form-group">
        <label class="form-label" for="${prefix}-custom-w">Width</label>
        <input class="form-input mono" type="number" step="0.05" min="0.5" max="300" id="${prefix}-custom-w" data-label-custom="width" value="${esc(cs.width)}">
      </div>
      <div class="form-group">
        <label class="form-label" for="${prefix}-custom-h">Height</label>
        <input class="form-input mono" type="number" step="0.05" min="0.5" max="300" id="${prefix}-custom-h" data-label-custom="height" value="${esc(cs.height)}">
      </div>
      <div class="form-group">
        <label class="form-label" for="${prefix}-custom-unit">Unit</label>
        <select class="form-select" id="${prefix}-custom-unit" data-label-custom="unit">
          <option value="in" ${cs.unit !== 'mm' ? 'selected' : ''}>Inches (in)</option>
          <option value="mm" ${cs.unit === 'mm' ? 'selected' : ''}>Millimeters (mm)</option>
        </select>
      </div>
    </div>
    <div class="label-toggle-row">
      <label class="check-row"><input type="checkbox" data-label-custom-bool="showAppName" ${cs.showAppName !== false ? 'checked' : ''}> Show app name</label>
      <label class="check-row"><input type="checkbox" data-label-custom-bool="showCategory" ${cs.showCategory !== false ? 'checked' : ''}> Show category</label>
      <label class="check-row"><input type="checkbox" data-label-custom-bool="showLocation" ${cs.showLocation !== false ? 'checked' : ''}> Show location</label>
      <button type="button" class="btn btn-ghost btn-sm" data-action="labels-save-defaults">${icon('check', 13)} Save as Default</button>
    </div>
  `;
}

function labelPickerRowsHtml(search = '') {
  const q = String(search || '').trim().toLowerCase();
  const list = sortedAssets().filter((a) => {
    if (!q) return true;
    const hay = [a.serial_number, a.brand, a.model, a.category, a.location].join(' ').toLowerCase();
    return hay.includes(q);
  });
  const selected = new Set(state.labels.selectedIds || []);
  if (!list.length) return '<div class="muted small" style="padding:12px">No assets match your filter.</div>';
  return list.map((asset) => `
    <label class="label-asset-row">
      <input type="checkbox" data-label-asset-id="${esc(asset.id)}" ${selected.has(asset.id) ? 'checked' : ''}>
      <span class="mono" style="font-weight:600;min-width:90px">${esc(asset.serial_number)}</span>
      <span class="grow">${esc(assetDisplayName(asset))}</span>
      <span class="small muted">${esc(asset.location || '')}</span>
    </label>
  `).join('');
}

export function renderAdminLabelsPanel() {
  hydrateLabelCustomSpec();
  const all = sortedAssets();
  if (!state.labels.selectedIds?.length && all.length) {
    state.labels.selectedIds = all.slice(0, 6).map((a) => a.id);
  }
  const previewAssets = selectedAssetsFromState();
  const previewHtml = buildLabelSheetHtml(previewAssets, {
    ...currentLabelOpts(),
    standalone: false
  });
  return `
    <details class="collapsible-panel" open id="admin-labels-panel">
      <summary class="section-head"><h2>Printable QR / Barcode Label Sheets ${infoTip('Generate pure-SVG Code 128B barcode and QR code label sheets directly from your catalog – works 100% offline. Assets auto-numbered by the Default Asset Series are ready to print immediately.')}</h2></summary>
      <div class="panel">
        <div class="panel-body">
          ${labelControlsHtml('panel-label', state.labels)}
          <div class="form-row" style="align-items:center">
            <div class="form-group">
              <input class="form-input" id="panel-label-search" type="search" placeholder="Filter assets to print…" value="${esc(state.labels.search || '')}">
            </div>
            <div class="flex gap-2 wrap" style="margin-bottom:14px">
              <button type="button" class="btn btn-outline btn-sm" data-action="labels-select-all">Select All (${all.length})</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="labels-clear">Clear</button>
              <button type="button" class="btn btn-primary btn-sm" data-action="labels-print">${icon('printer', 14)} Print Sheet</button>
              <button type="button" class="btn btn-secondary btn-sm" data-action="labels-download">${icon('download', 14)} Download HTML</button>
            </div>
          </div>
          <div class="label-asset-list" id="panel-label-list">${labelPickerRowsHtml(state.labels.search)}</div>
          <div class="label-preview-wrap" id="panel-label-preview">${previewHtml}</div>
        </div>
      </div>
    </details>
  `;
}

export function refreshLabelUi(root = document) {
  const isCustom = state.labels.presetId === 'custom';
  qsa('#panel-label-custom-dims, #modal-label-custom-dims', root).forEach((el) => {
    el.hidden = !isCustom;
  });
  const listEl = qs('#panel-label-list', root) || qs('#modal-label-list', root);
  if (listEl) listEl.innerHTML = labelPickerRowsHtml(state.labels.search);
  const previewEl = qs('#panel-label-preview', root) || qs('#modal-label-preview', root);
  if (previewEl) {
    previewEl.innerHTML = buildLabelSheetHtml(selectedAssetsFromState(), {
      ...currentLabelOpts(),
      standalone: false
    });
  }
}

export function openLabelSheetModal(preselectedIds = null) {
  hydrateLabelCustomSpec();
  const all = sortedAssets();
  if (Array.isArray(preselectedIds) && preselectedIds.length) {
    state.labels.selectedIds = preselectedIds.filter((id) => all.some((a) => a.id === id));
  } else if (!state.labels.selectedIds?.length && all.length) {
    state.labels.selectedIds = all.map((a) => a.id);
  }
  state.labels.search = '';
  const previewHtml = buildLabelSheetHtml(selectedAssetsFromState(), {
    ...currentLabelOpts(),
    standalone: false
  });
  const body = `
    <div id="label-sheet-modal-body">
      ${labelControlsHtml('modal-label', state.labels)}
      <div class="form-row" style="align-items:center">
        <div class="form-group">
          <input class="form-input" id="modal-label-search" type="search" placeholder="Filter assets to print…" value="">
        </div>
        <div class="flex gap-2 wrap" style="margin-bottom:14px">
          <button type="button" class="btn btn-outline btn-sm" data-action="labels-select-all">Select All (${all.length})</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="labels-clear">Clear</button>
        </div>
      </div>
      <div class="label-asset-list" id="modal-label-list">${labelPickerRowsHtml('')}</div>
      <div class="label-preview-wrap" id="modal-label-preview">${previewHtml}</div>
    </div>
  `;
  openModal({
    title: 'Print QR / Barcode Asset Labels',
    size: 'xl',
    body,
    footer: `
      <button type="button" class="btn btn-ghost" data-action="close-modal">Close</button>
      <button type="button" class="btn btn-secondary" data-action="labels-download">${icon('download', 14)} Download Printable HTML</button>
      <button type="button" class="btn btn-primary" data-action="labels-print">${icon('printer', 14)} Print Sheet</button>
    `
  });
}

export function printLabelSheet() {
  const assets = selectedAssetsFromState();
  if (!assets.length) {
    toast('Select at least one asset to print.', 'warning');
    return;
  }
  let printRoot = qs('#print-root');
  if (!printRoot) {
    printRoot = document.createElement('div');
    printRoot.id = 'print-root';
    printRoot.className = 'print-root';
    document.body.appendChild(printRoot);
  }
  printRoot.innerHTML = buildLabelSheetHtml(assets, {
    ...currentLabelOpts(),
    standalone: false
  });
  window.print();
}

export function downloadLabelSheetHtml() {
  const assets = selectedAssetsFromState();
  if (!assets.length) {
    toast('Select at least one asset to download.', 'warning');
    return;
  }
  const html = buildLabelSheetHtml(assets, {
    ...currentLabelOpts(),
    standalone: true
  });
  const filename = `${safeName(state.settings.appName || 'tagvouch')}-labels-${state.labels.presetId}-${timestampSlug()}.html`;
  downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), filename);
  toast('Printable label sheet HTML downloaded.', 'success');
}

export function syncLabelSelectionFromCheckbox(checkbox) {
  const id = checkbox?.dataset?.labelAssetId;
  if (!id) return;
  const set = new Set(state.labels.selectedIds || []);
  if (checkbox.checked) set.add(id);
  else set.delete(id);
  state.labels.selectedIds = Array.from(set);
  // Keep any duplicate picker (panel + modal) in sync
  qsa(`[data-label-asset-id="${id.replace(/["\\]/g, '\\$&')}"]`).forEach((el) => {
    if (el !== checkbox) el.checked = checkbox.checked;
  });
  refreshLabelUi();
}
