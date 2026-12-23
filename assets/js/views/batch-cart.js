import { assetDisplayName } from '../core/store.js';
import { parseTagPayload } from '../core/payload.js';
import { isNfcSupported } from '../core/nfc.js';
import { playFeedback } from '../core/feedback.js';
import { esc, openModal, qs, qsa, toast } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { state, statusBadge, methodLabel, refreshAssets } from './state.js';
import { cleanupActiveScanner, locateAssetForScan, mountScanner } from './scanner-ui.js';

export function openBatchCartModal({ initialAction = 'CHECK_OUT', kitId = null, onCompleted = null } = {}) {
  let cartAction = initialAction === 'CHECK_IN' ? 'CHECK_IN' : 'CHECK_OUT';
  const items = new Map();
  let scanner = null;
  let lastResult = null;

  if (kitId) {
    const kit = state.assets.find((a) => a.id === kitId);
    const members = state.assets.filter((a) => a.parent_asset_id === kitId);
    const targets = [kit, ...members].filter(Boolean);
    for (const asset of targets) {
      if (cartAction === 'CHECK_OUT' && asset.status === 'AVAILABLE') {
        items.set(asset.id, { asset, method: 'MANUAL', identifier: asset.serial_number });
      } else if (cartAction === 'CHECK_IN' && asset.status === 'SIGNED_OUT') {
        items.set(asset.id, { asset, method: 'MANUAL', identifier: asset.serial_number });
      }
    }
  }

  const renderCartList = (root) => {
    const listEl = qs('#batch-cart-list', root);
    const countEl = qs('#batch-cart-count', root);
    const submitBtn = qs('#batch-cart-submit', root);
    const dueGroup = qs('#batch-cart-due-group', root);
    if (dueGroup) dueGroup.hidden = cartAction !== 'CHECK_OUT';
    if (countEl) countEl.textContent = String(items.size);
    if (submitBtn) {
      submitBtn.disabled = items.size === 0;
      submitBtn.innerHTML = `${icon('check', 15)} Submit ${cartAction === 'CHECK_OUT' ? 'Check Out' : 'Check In'} (${items.size})`;
    }
    if (!listEl) return;
    if (!items.size) {
      listEl.innerHTML = '<div class="muted small" style="padding:12px;text-align:center">Scan NFC tags, barcodes, or enter serial numbers to add items to the cart.</div>';
      return;
    }
    listEl.innerHTML = Array.from(items.values()).map(({ asset, method }) => `
      <div class="cart-item-row">
        <div class="grow">
          <strong>${esc(assetDisplayName(asset))}</strong> ${statusBadge(asset.status)}
          <div class="small muted"><span class="mono">${esc(asset.serial_number)}</span> · ${esc(asset.location || 'No location')} · via ${esc(methodLabel(method))}</div>
        </div>
        <button type="button" class="icon-btn" data-cart-remove="${esc(asset.id)}" title="Remove">${icon('x', 14)}</button>
      </div>
    `).join('');
    qsa('[data-cart-remove]', listEl).forEach((btn) => {
      btn.addEventListener('click', () => {
        items.delete(btn.dataset.cartRemove);
        renderCartList(root);
      });
    });
  };

  const renderFeedback = (root, html) => {
    const el = qs('#batch-cart-feedback', root);
    if (el) el.innerHTML = html;
  };

  const modal = openModal({
    title: 'Batch Check Out / Check In Cart',
    size: 'xl',
    body: `
      <div class="stack" id="batch-cart-root">
        <div class="flex items-center justify-between gap-2 wrap">
          <div class="segmented" role="tablist">
            <button type="button" class="${cartAction === 'CHECK_OUT' ? 'active' : ''}" data-cart-mode="CHECK_OUT">${icon('logout', 14)} Check Out</button>
            <button type="button" class="${cartAction === 'CHECK_IN' ? 'active' : ''}" data-cart-mode="CHECK_IN">${icon('verify', 14)} Check In</button>
          </div>
          <span class="badge badge-primary"><span id="batch-cart-count">0</span> item(s) in cart</span>
        </div>
        <div id="batch-cart-scanner"></div>
        <div id="batch-cart-feedback"></div>
        <div class="panel">
          <div class="panel-head">
            <span class="panel-title">Queued Items</span>
            <button type="button" class="btn btn-ghost btn-sm" id="batch-cart-clear">${icon('trash', 13)} Clear</button>
          </div>
          <div class="panel-body" id="batch-cart-list" style="max-height:220px;overflow:auto;padding:8px"></div>
        </div>
        <form id="batch-cart-form">
          <div class="form-row">
            <div class="form-group">
              <label class="form-label" for="batch-cart-code">Authorized User Code *</label>
              <input class="form-input mono" id="batch-cart-code" placeholder="Enter user code once for all items" autocomplete="off" required>
            </div>
            <div class="form-group" id="batch-cart-due-group" ${cartAction === 'CHECK_OUT' ? '' : 'hidden'}>
              <label class="form-label" for="batch-cart-due">Return due date (optional)</label>
              <input class="form-input" id="batch-cart-due" type="date">
            </div>
          </div>
          <div id="batch-cart-result"></div>
        </form>
      </div>
    `,
    footer: `
      <button type="button" class="btn btn-ghost" data-action="close-modal">Close</button>
      <button type="submit" form="batch-cart-form" class="btn btn-success" id="batch-cart-submit" disabled>${icon('check', 15)} Submit (0)</button>
    `,
    onClose: () => {
      try { scanner?.cleanup(); } catch { /* ignore */ }
      cleanupActiveScanner();
      if (lastResult && typeof onCompleted === 'function') onCompleted(lastResult);
    }
  });

  const root = modal.body;
  renderCartList(root);

  qsa('[data-cart-mode]', root).forEach((btn) => {
    btn.addEventListener('click', () => {
      cartAction = btn.dataset.cartMode;
      qsa('[data-cart-mode]', root).forEach((b) => b.classList.toggle('active', b.dataset.cartMode === cartAction));
      renderFeedback(root, '');
      renderCartList(root);
    });
  });

  qs('#batch-cart-clear', root)?.addEventListener('click', () => {
    items.clear();
    renderCartList(root);
    renderFeedback(root, '');
  });

  scanner = mountScanner(qs('#batch-cart-scanner', root), {
    initialTab: isNfcSupported() ? 'nfc' : 'manual',
    continuous: true,
    onResult: async (res) => {
      const parsed = parseTagPayload(res.payloadText || res.raw);
      const located = await locateAssetForScan(parsed, res);
      if (!located.asset) {
        playFeedback('mismatch', { enabled: state.settings.soundFeedback !== false });
        renderFeedback(root, `<div class="scan-banner danger">${icon('warning', 16)} <span>No asset matches <span class="mono">${esc(located.matchedIdentifier || res.raw)}</span>.</span></div>`);
        return;
      }
      const asset = located.asset;
      if (cartAction === 'CHECK_OUT' && asset.status !== 'AVAILABLE') {
        playFeedback('mismatch', { enabled: state.settings.soundFeedback !== false });
        renderFeedback(root, `<div class="scan-banner warning">${icon('warning', 16)} <span><strong>${esc(asset.serial_number)}</strong> is currently ${esc(asset.status)} and cannot be checked out.</span></div>`);
        return;
      }
      if (cartAction === 'CHECK_IN' && asset.status !== 'SIGNED_OUT') {
        playFeedback('mismatch', { enabled: state.settings.soundFeedback !== false });
        renderFeedback(root, `<div class="scan-banner warning">${icon('warning', 16)} <span><strong>${esc(asset.serial_number)}</strong> is not signed out.</span></div>`);
        return;
      }
      items.set(asset.id, { asset, method: res.method || 'MANUAL', identifier: located.matchedIdentifier || asset.serial_number });
      playFeedback('verified', { enabled: state.settings.soundFeedback !== false });
      renderFeedback(root, `<div class="scan-banner">${icon('check', 16)} <span>Added <strong>${esc(asset.serial_number)}</strong> (${esc(assetDisplayName(asset))})</span></div>`);
      renderCartList(root);
    }
  });

  qs('#batch-cart-form', root)?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!items.size) return;
    const userCode = qs('#batch-cart-code', root)?.value.trim() || '';
    const dueDate = cartAction === 'CHECK_OUT' ? (qs('#batch-cart-due', root)?.value.trim() || null) : null;
    if (!userCode) { toast('Enter an authorized user code.', 'warning'); return; }
    const submitBtn = qs('#batch-cart-submit', modal.root);
    const resultEl = qs('#batch-cart-result', root);
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await state.store.batchCompleteActions({
        action: cartAction,
        userCode,
        dueDate,
        items: Array.from(items.values()).map(({ asset, method, identifier }) => ({
          assetId: asset.id,
          method,
          identifier
        }))
      });
      lastResult = res;
      playFeedback('action', { enabled: state.settings.soundFeedback !== false });
      await refreshAssets();
      const succeededIds = new Set((res.succeeded || []).map((s) => s.asset?.id).filter(Boolean));
      for (const sid of succeededIds) items.delete(sid);
      renderCartList(root);
      const failHtml = res.failed?.length
        ? `<div class="scan-banner warning mt-2">${icon('warning', 16)} <span>${res.failed.length} failed: ${res.failed.map((f) => `${esc(f.serial_number || f.assetId)} (${esc(f.error)})`).join('; ')}</span></div>`
        : '';
      if (resultEl) {
        resultEl.innerHTML = `<div class="scan-banner">${icon('check', 16)} <span>Processed <strong>${res.succeeded.length}</strong> of ${res.total} item(s) as <strong>${esc(res.user?.name || '')}</strong>.</span></div>${failHtml}`;
      }
      toast(`Batch ${cartAction === 'CHECK_OUT' ? 'check-out' : 'check-in'} complete (${res.succeeded.length}/${res.total}).`, 'success');
      if (typeof onCompleted === 'function') onCompleted(res);
    } catch (error) {
      playFeedback(error?.status === 401 ? 'unauthorized' : 'mismatch', { enabled: state.settings.soundFeedback !== false });
      if (resultEl) {
        const failList = Array.isArray(error?.failed) && error.failed.length
          ? `<div class="small mt-1">${error.failed.map((f) => `${esc(f.serial_number || f.assetId)}: ${esc(f.error)}`).join(' · ')}</div>`
          : '';
        resultEl.innerHTML = `<div class="scan-banner danger">${icon('warning', 16)} <span>${esc(error.message || 'Batch action failed.')}${failList}</span></div>`;
      }
    } finally {
      if (submitBtn) submitBtn.disabled = items.size === 0;
    }
  });
}
