import { newId } from '../core/schema.js';
import { matchesIdentifier } from '../core/store.js';
import { isNfcSupported, NfcScanner, parseNfcEvent, friendlyNfcError } from '../core/nfc.js';
import { isCameraScanSupported, BarcodeScanner, friendlyCameraError } from '../core/barcode.js';
import { WedgeListener } from '../core/wedge.js';
import { qs, qsa } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { state } from './state.js';

let activeModalCleanup = null;

export function makeScanSession() {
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

export function hasActiveScannerCleanup() {
  return typeof activeModalCleanup === 'function';
}

export function cleanupActiveScanner() {
  if (typeof activeModalCleanup === 'function') {
    try { activeModalCleanup(); } catch { /* ignore */ }
  }
  activeModalCleanup = null;
  state.activeScanner = null;
}

export function mountScanner(container, {
  onResult,
  allowedTabs = ['nfc', 'camera', 'wedge', 'manual'],
  initialTab = 'manual',
  continuous = false
} = {}) {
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
  let lastEmitAt = 0;
  let lastEmitVal = '';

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
          <p>Works with USB or Bluetooth barcode/UHF readers that type an identifier and press Enter. Keep this panel open – no need to click into a text field.</p>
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
            <button type="button" class="btn btn-primary" id="scan-manual-btn">${continuous ? 'Add' : 'Lookup'}</button>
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
    if (continuous) {
      const val = String(result.uid || result.raw || '').trim().toLowerCase();
      const now = Date.now();
      if (val && val === lastEmitVal && now - lastEmitAt < 1200) return;
      lastEmitVal = val;
      lastEmitAt = now;
      onResult(result);
      return;
    }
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

  const manualInput = qs('#scan-manual-input', container);
  const manualBtn = qs('#scan-manual-btn', container);

  function handleManual(value) {
    const clean = String(value || '').trim();
    if (!clean) return;
    const st = statusEl('manual-scan-status');
    if (st) st.textContent = continuous ? `Added ${clean}` : `Looking up ${clean}…`;
    if (continuous && manualInput) {
      manualInput.value = '';
      manualInput.focus?.();
    }
    emit({ raw: clean, method: 'MANUAL', payloadText: clean });
  }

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
  state.activeScanner = { ...scannerApi, id: scannerId };
  activeModalCleanup = () => scannerApi.cleanup();
  selectTab(initialTab);
  return scannerApi;
}

export function scanCandidates(parsed, res) {
  return [...new Set([parsed?.serial, res?.uid, res?.raw].map((v) => String(v || '').trim()).filter(Boolean))];
}

export async function locateAssetForScan(parsed, res) {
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
