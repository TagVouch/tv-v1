import {
  ACTION_LABELS, ASSET_STATUSES, SCAN_STATUS_LABELS, STATUS_LABELS, capacityOptions
} from '../core/schema.js';
import { assetDisplayName, formatSeriesSerial, incrementSerial } from '../core/store.js';
import { buildTagPayload } from '../core/payload.js';
import { evaluateCapacity, NDEF_CAPACITIES } from '../core/ndef.js';
import { isNfcSupported } from '../core/nfc.js';
import { formatBytes } from '../core/backup.js';
import { isSessionOnlySecretsKey } from '../core/secrets.js';
import { isInsecureRemoteUrl, loadConfig } from '../core/storage-manager.js';
import { esc, qs, qsa, formatDateTime } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  state, infoTip, amazonTagSearchUrl, actionLabel, methodLabel, scanStatusBadge,
  customRowHtml, peekNextSeriesSerial
} from './state.js';
import { renderCatalog } from './catalog.js';
import { renderAdminLabelsPanel } from './admin-labels.js';

let pinLockTimer = null;
let pinLockUntil = 0;

export function pinLockRemaining() {
  return Math.max(0, Math.ceil((pinLockUntil - Date.now()) / 1000));
}

export function stopPinLockTimer() {
  if (pinLockTimer) clearInterval(pinLockTimer);
  pinLockTimer = null;
  pinLockUntil = 0;
}

export function startPinLockCountdown(seconds) {
  const sec = Math.max(1, Math.ceil(Number(seconds) || 1));
  pinLockUntil = Date.now() + sec * 1000;
  if (pinLockTimer) clearInterval(pinLockTimer);
  const sync = () => {
    const left = pinLockRemaining();
    const input = qs('#admin-pin-input');
    const btn = qs('#unlock-admin-btn');
    const err = qs('#admin-pin-error');
    if (left <= 0) {
      stopPinLockTimer();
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

export function renderAdminLock() {
  const left = pinLockRemaining();
  const askActor = Boolean(state.settings?.hasActiveUsers);
  return `
    <div class="view" style="max-width:460px;margin:40px auto">
      <div class="panel">
        <div class="panel-body" style="text-align:center;padding:28px">
          <div class="empty-icon" style="width:54px;height:54px;margin:0 auto 12px;border-radius:15px;background:var(--color-primary-soft);color:var(--color-primary-light);display:flex;align-items:center;justify-content:center">${icon('lock', 26)}</div>
          <h2>Admin View Locked ${infoTip('Enter the Admin PIN (4–8 digits) to open inventory management, provisioning, users, logs, and database tools. 5 incorrect attempts trigger a temporary timeout that escalates on repeat lockouts.')}</h2>
          <p class="small mt-2">Enter the Admin PIN (4–8 digits) to unlock.</p>
          <form id="unlock-admin-form" data-form="unlock-admin-form" class="mt-3">
            <input class="form-input" id="admin-pin-input" type="password" inputmode="numeric" minlength="4" maxlength="8" placeholder="4–8 digit PIN" autocomplete="off" style="text-align:center;letter-spacing:0.5em;font-size:18px" required ${left > 0 ? 'disabled' : ''}>
            ${askActor ? `
              <div class="form-group mt-3" style="text-align:left">
                <label class="form-label" for="admin-actor-code">Your Authorized User Code (optional) ${infoTip('Records your name on admin audit logs for accountability.')}</label>
                <input class="form-input mono" id="admin-actor-code" type="password" placeholder="e.g. 1001" autocomplete="off" ${left > 0 ? 'disabled' : ''}>
              </div>
            ` : ''}
            <div id="admin-pin-error" class="form-error">${left > 0 ? `Too many incorrect attempts. Try again in ${left}s.` : ''}</div>
            <button type="submit" id="unlock-admin-btn" class="btn btn-primary btn-lg btn-block mt-3" ${left > 0 ? 'disabled' : ''}>${icon('unlock', 17)} Unlock Admin</button>
          </form>
          <button type="button" class="btn btn-ghost mt-3" data-action="open-role-screen">${icon('users', 15)} Switch Role</button>
        </div>
      </div>
    </div>
  `;
}

export function renderAdminTabs(active) {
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

export function renderAdminKpis(stats) {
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
    <button type="button" class="kpi-card kpi-overdue" data-action="kpi-filter" data-kpi="overdue">
      <div class="kpi-label">Overdue</div>
      <div class="kpi-value">${stats.overdue || 0}</div>
      <div class="kpi-sub">Past return date</div>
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

export async function renderAdminView() {
  if (state.settings.adminPinSet && !state.adminUnlocked) return renderAdminLock();
  const tab = state.adminTab;
  const stats = await state.store.getDashboardStats();
  state.dashboard = stats;
  let body = '';
  if (tab === 'catalog') body = renderCatalog('admin');
  else if (tab === 'provision') {
    body = `<div class="stack">${await renderAdminProvision()}${await renderAdminWriter()}${renderAdminLabelsPanel()}</div>`;
  } else if (tab === 'users') {
    state.users = await state.store.listUsers();
    body = renderAdminUsers();
  } else {
    body = await renderAdminActivity();
  }
  return `<div class="view stack">${renderAdminKpis(stats)}${renderAdminTabs(tab)}${body}</div>`;
}

async function renderAdminActivity() {
  const logs = await renderAdminLogs();
  const database = await renderAdminDatabase();
  const debug = renderAdminRfidDebug();
  return `<div class="stack">${debug}${logs}${database}</div>`;
}

export function renderAdminRfidDebug() {
  const latest = state.debugTag;
  return `
    <details class="collapsible-panel" open>
      <summary class="section-head"><h2>RFID / NFC Expert Debug ${infoTip('Shows raw browser NFC scan data and TagVouch associations. Standard Web NFC data is limited; low-level fields such as ATQA/SAK may be unavailable.')}</h2></summary>
      <div class="panel" style="margin:12px">
      <div class="panel-body">
        ${latest ? `
          <dl class="kv-list mb-3">
            <dt>Hardware UID</dt><dd class="mono">${esc(latest.inspection.browserApi.uidRaw || '–')}</dd>
            <dt>Normalized UID</dt><dd class="mono">${esc(latest.inspection.browserApi.uidNormalized || '–')}</dd>
            <dt>NDEF records</dt><dd>${latest.inspection.browserApi.ndefRecordCount}</dd>
            <dt>Payload text</dt><dd class="mono">${esc(latest.inspection.browserApi.payloadText || '–')}</dd>
            <dt>Tag empty</dt><dd>${latest.inspection.hardwareMetadata.tagEmpty ? 'Yes' : 'No / unknown'}</dd>
          </dl>
          ${latest.associations.length ? `
            <div class="mb-3">
              <strong>Associations</strong>
              ${latest.associations.map((association) => `<div class="small mt-1"><span class="badge badge-primary">${esc(association.matchType)}</span> <span class="mono">${esc(association.value)}</span> → <strong>${esc(assetDisplayName(association.asset))}</strong> <span class="mono">(${esc(association.asset.serial_number)})</span></div>`).join('')}
            </div>
          ` : '<div class="scan-banner warning mb-3"><span>No TagVouch asset is associated with this UID or payload.</span></div>'}
          <details class="panel mb-3">
            <summary class="panel-head" style="cursor:pointer"><span class="panel-title">Raw data as scanned – expert view</span></summary>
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

export function renderAdminRfidDebugResult(debugTag) {
  const inspection = debugTag.inspection;
  return `
    <dl class="kv-list">
      <dt>Raw serial number</dt><dd class="mono">${esc(inspection.raw.serialNumber || 'Not exposed')}</dd>
      <dt>Normalized UID</dt><dd class="mono">${esc(inspection.browserApi.uidNormalized || '–')}</dd>
      <dt>Payload text</dt><dd class="mono">${esc(inspection.browserApi.payloadText || '–')}</dd>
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
      <summary class="panel-head" style="cursor:pointer"><span class="panel-title">Raw data as scanned – expert view</span></summary>
      <div class="panel-body">
        <pre class="mono" style="max-height:420px;overflow:auto;white-space:pre-wrap;word-break:break-word">${esc(JSON.stringify(debugTag.inspection, null, 2))}</pre>
      </div>
    </details>
  `;
}

async function renderAdminProvision() {
  const templates = await state.store.listTemplates();
  const nextSeries = peekNextSeriesSerial();
  return `
    <details class="collapsible-panel" open>
      <summary class="section-head"><h2>Batch Provisioning ${infoTip('Create a range of new assets from one template and serial sequence. Leave First serial blank to auto-assign from your customizable Default Asset Series (Admin → Activity & DB Manager).')}</h2></summary>
    <div class="panel">
      <div class="panel-body">
        <form id="provision-form" data-form="provision-form">
          <div id="provision-error"></div>
          <div class="form-row-3">
            <div class="form-group"><label class="form-label" for="provision-first">First serial (optional)</label><input class="form-input mono" id="provision-first" name="first_serial" value="" placeholder="Auto: ${esc(nextSeries)}"></div>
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
            <div class="form-group"><label class="form-label" for="provision-template">Apply template</label><select class="form-select" id="provision-template"><option value="">– Choose a template –</option>${templates.map((tpl) => `<option value="${esc(tpl.id)}">${esc(tpl.name)}</option>`).join('')}</select></div>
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

export function updateProvisionPreview() {
  const firstInput = qs('#provision-first');
  const countInput = qs('#provision-count');
  const preview = qs('#provision-preview');
  if (!firstInput || !countInput || !preview) return;
  const first = firstInput.value.trim();
  const count = Math.max(1, Math.min(100, Number(countInput.value) || 1));
  const serials = [];
  let cur = first || peekNextSeriesSerial();
  for (let i = 0; i < Math.min(count, 8); i += 1) {
    serials.push(cur);
    cur = incrementSerial(cur);
  }
  const sourceNote = first ? '' : ' · auto from default series';
  preview.innerHTML = `<div class="meter-labels"><span>Serial preview (${count} asset${count === 1 ? '' : 's'}${sourceNote})</span><span class="mono">${esc(serials[0] || '–')}${count > 1 ? ` → ${esc(serials[serials.length - 1])}` : ''}</span></div><div class="meter-detail">${esc(serials.join(', '))}${count > 8 ? `, … +${count - 8} more` : ''}</div>`;
}

export function evaluateWriterFromDom() {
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
    <div class="meter-detail ${usage.overflow ? 'over' : ''}">${usage.overflow ? `Over by ${usage.totalBytes - usage.capacity} bytes – reduce payload or choose a larger tag.` : `${usage.remaining} bytes remaining (${usage.percent}% of ${esc(usage.capacity)} B safe NDEF capacity) · ${esc(format.toUpperCase())} payload`}</div>
  `;
}

export function updateWriterPreview() {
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
            <select class="form-select" id="writer-prefill"><option value="">– Choose an asset (optional) –</option>${selected.map((a) => `<option value="${esc(a.id)}">${esc(a.serial_number)} – ${esc(assetDisplayName(a))}</option>`).join('')}</select>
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
              <select class="form-select" id="writer-capacity">${capacityOptions().map((c) => `<option value="${esc(c.id)}" ${state.writer.capacity === c.id ? 'selected' : ''}>${esc(c.label)} – ${c.bytes} B NDEF</option>`).join('')}</select>
              <a class="btn btn-amber btn-sm mt-2 writer-buy-link" id="writer-buy-link" href="${esc(amazonTagSearchUrl(state.writer.capacity))}" target="_blank" rel="sponsored noopener noreferrer" title="Buy matching NFC tags on Amazon (affiliate link)">${icon('cart', 14)} Buy Now on Amazon</a>
            </div>
          </div>
          <div class="form-group">
            <label class="check-row" for="writer-autolink-uid">
              <input type="checkbox" id="writer-autolink-uid" checked>
              <span>Auto-link scanned tag UID to matching asset after writing</span>
            </label>
          </div>
          <div class="form-group">
            <label class="check-row lock-tag-row" for="writer-readonly">
              <input type="checkbox" id="writer-readonly">
              <span>${icon('warning', 15)} <strong>Lock tag permanently after writing</strong> <span class="small">(makeReadOnly – irreversible)</span></span>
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
          <div class="panel-head"><span class="panel-title">Payload Preview ${infoTip('JSON carries serial, brand, model, description, and custom fields – best for TagVouch-written tags. Pipe writes SN|Brand|Model|Description – compact and readable by simple readers. The byte meter includes UTF-8 text plus NDEF record and TLV overhead, so the remaining count reflects what actually fits on the tag.')}</span></div>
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

function renderAdminUsers() {
  return `
    <details class="collapsible-panel" open>
      <summary class="section-head">
      <h2>Authorized Users ${infoTip("Every check in, check out, and catalog verify requires one of these user codes. We recommend 6+ alphanumeric characters for stronger security.")}</h2>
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

export function renderLogsTableHtml() {
  if (state.logsTab === 'scans') {
    const rows = state.logData.scans || [];
    if (!rows.length) return `<div class="empty-state"><div class="empty-icon">${icon('scan', 24)}</div><h3>No scan events</h3><p>Scan an item to start building the scan log.</p></div>`;
    return `<div class="table-scroll"><table class="log-table"><thead><tr><th>Time</th><th>Status</th><th>Action</th><th>Identifier</th><th>Method</th><th>User</th><th>Detail</th></tr></thead><tbody>
      ${rows.map((scan) => `<tr><td style="white-space:nowrap">${esc(formatDateTime(scan.created_at))}</td><td>${scanStatusBadge(scan.status)}</td><td>${esc(actionLabel(scan.action))}</td><td class="mono">${esc(scan.identifier || '–')}</td><td>${esc(methodLabel(scan.method))}</td><td>${esc(scan.user_name || scan.user_code || '–')}</td><td class="small muted">${esc(scan.failure_reason || (scan.details?.status_after ? `${scan.details.status_before || '–'} → ${scan.details.status_after}` : ''))}</td></tr>`).join('')}
    </tbody></table></div>`;
  }
  const rows = state.logData.audits || [];
  if (!rows.length) return `<div class="empty-state"><div class="empty-icon">${icon('list', 24)}</div><h3>No audit logs</h3><p>Completed transactions, verification, mismatches, and admin changes appear here.</p></div>`;
  return `<div class="table-scroll"><table class="log-table"><thead><tr><th>Time</th><th>Action</th><th>Asset</th><th>User</th><th>Method</th><th>Details</th></tr></thead><tbody>
    ${rows.map((row) => `<tr><td style="white-space:nowrap">${esc(formatDateTime(row.created_at))}</td><td><span class="badge ${row.action === 'VERIFIED_PRESENT' ? 'badge-verified' : row.action.includes('UNAUTHORIZED') || row.action.includes('MISMATCH') ? 'badge-danger' : 'badge-primary'}">${esc(actionLabel(row.action))}</span></td><td>${row.asset_snapshot?.serial_number ? `<span class="mono">${esc(row.asset_snapshot.serial_number)}</span><br><span class="small muted">${esc(assetDisplayName(row.asset_snapshot))}</span>${row.asset_snapshot?.nfc_uid ? `<br><span class="small muted">UID <span class="mono">${esc(row.asset_snapshot.nfc_uid)}</span></span>` : ''}` : '–'}</td><td>${esc(row.user_name || row.user_code || '–')}</td><td>${esc(methodLabel(row.method))}</td><td class="small muted" style="max-width:340px;word-break:break-word">${esc(JSON.stringify(row.details || {}))}</td></tr>`).join('')}
  </tbody></table></div>`;
}

export async function refreshLogsTable() {
  const data = await state.store.listScans({ limit: 300, status: state.logsFilter.status, search: state.logsFilter.search, action: '' });
  const audit = await state.store.listAudit({ limit: 300, action: state.logsTab === 'audit' ? state.logsFilter.action : '', search: state.logsFilter.search });
  state.logData = { scans: data, audits: audit };
  const root = qs('#logs-table-container');
  if (root) root.innerHTML = renderLogsTableHtml();
}

export function updateSeriesPreview() {
  const prefix = qs('#db-series-prefix')?.value ?? 'TV-';
  const digits = Math.max(1, Math.min(10, Number(qs('#db-series-digits')?.value) || 4));
  const next = Math.max(1, Math.min(9999999999, Number(qs('#db-series-next')?.value) || 1));
  const el = qs('#db-series-preview');
  if (el) el.textContent = formatSeriesSerial(prefix, digits, next);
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
  const remoteUrlValue = cfg.baseUrl || info.baseUrl || '';
  const insecureRemote = isRemote && isInsecureRemoteUrl(remoteUrlValue);
  const seriesPrefix = state.settings.defaultSeriesPrefix ?? 'TV-';
  const seriesDigits = Number(state.settings.defaultSeriesDigits) || 4;
  const seriesNext = Number(state.settings.defaultSeriesNext) || 1;
  const storageModeTip = isRemote
    ? 'Connected to the TagVouch server. Multiple phones and desktops share this database. Inventory, recent logs, active user verification hashes, and viewed photos are cached in this browser for offline use; queued changes sync automatically when the server is reachable.'
    : `Local mode stores SQLite inside this browser and persists automatically to IndexedDB.${supportsFileLink ? '' : ' File System Access API is not available in this browser; IndexedDB auto-save and .sqlite backups still work.'}`;
  const secretsTip = isRemote
    ? (state.settings.secretsEnabled ? 'The server has TAGVOUCH_SECRETS_KEY set, so stored credentials are encrypted at rest.' : 'Set TAGVOUCH_SECRETS_KEY on the server environment to enable encrypted credential storage.')
    : 'Optional at-rest encryption for passwords/PINs and authorized user codes using AES-256-GCM (PBKDF2 600k iterations). Only enabled when a secrets key exists. The key is stored on this device separately from the SQLite file.';
  return `
    <details class="collapsible-panel" open>
      <summary class="section-head"><h2>Database &amp; Storage ${infoTip('Plain-English storage tools for backups, log cleanup, imports, default serial series, and local/remote SQLite.')}</h2></summary>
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
            <div class="form-group"><label class="form-label" for="db-remote-url">Server URL</label><input class="form-input" id="db-remote-url" value="${esc(remoteUrlValue)}" placeholder="https://inventory.example.com"></div>
            <div id="db-remote-http-warning" class="insecure-url-warning mb-2" ${insecureRemote ? '' : 'hidden'}>${icon('warning', 16)} <span>This URL uses unencrypted <strong>HTTP</strong>. Use <strong>HTTPS</strong> outside localhost to protect your API key and inventory data.</span></div>
            <div class="form-group">
              <label class="form-label" for="db-remote-key">API Key</label>
              <input class="form-input mono" id="db-remote-key" type="password" value="${esc(cfg.apiKey || '')}" placeholder="TAGVOUCH_API_KEY">
              <label class="check-row mt-2"><input type="checkbox" id="db-remote-session-only" ${cfg.sessionOnlyApiKey ? 'checked' : ''}> Keep API key for this browser tab only (clears when closed)</label>
            </div>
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
        <div class="panel-head"><span class="panel-title">Default Asset Series ${infoTip('When creating an asset (single or batch) without a serial number, barcode, or RFID UID, TagVouch automatically assigns the next unused number from this series so it immediately works in printable QR/Barcode label sheets.')}</span><span class="series-preview" id="db-series-preview">${esc(formatSeriesSerial(seriesPrefix, seriesDigits, seriesNext))}</span></div>
        <div class="panel-body">
          <form id="db-series-form" data-form="db-series-form">
            <div class="form-row-3">
              <div class="form-group"><label class="form-label" for="db-series-prefix">Prefix</label><input class="form-input mono" id="db-series-prefix" maxlength="24" value="${esc(seriesPrefix)}" placeholder="TV-"></div>
              <div class="form-group"><label class="form-label" for="db-series-digits">Digits (1–10)</label><input class="form-input" id="db-series-digits" type="number" min="1" max="10" value="${seriesDigits}"></div>
              <div class="form-group"><label class="form-label" for="db-series-next">Next #</label><input class="form-input mono" id="db-series-next" type="number" min="1" max="9999999999" value="${seriesNext}"></div>
            </div>
            <p class="small muted mb-2">Next unused auto-assigned serial: <strong class="mono">${esc(peekNextSeriesSerial())}</strong></p>
            <button type="submit" class="btn btn-primary btn-sm">${icon('check', 14)} Save Series</button>
          </form>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><span class="panel-title">Backup &amp; Restore (.sqlite) ${infoTip('Download a complete copy of the database, or restore a previously downloaded .sqlite file. Restoring replaces current data and verifies integrity with PRAGMA quick_check.')}</span></div>
        <div class="panel-body">
          <div class="detail-actions">
            <button type="button" class="btn btn-primary" data-action="db-backup">${icon('download', 15)} Download .sqlite Backup</button>
            <label class="btn btn-secondary" for="db-restore-input" style="margin:0">${icon('upload', 15)} Restore from .sqlite<input type="file" id="db-restore-input" accept=".sqlite,.db,application/vnd.sqlite3,application/octet-stream" hidden></label>
          </div>
          <hr class="hr">
          <div class="form-group"><label class="form-label" for="db-log-retention">Archive &amp; clear logs older than</label><select class="form-select" id="db-log-retention"><option value="7">7 days</option><option value="30" selected>30 days</option><option value="90">90 days</option><option value="365">1 year</option><option value="all">All logs</option></select></div>
          <button type="button" class="btn btn-danger btn-sm" data-action="db-clear-logs">${icon('archive', 15)} Download Log Archive &amp; Clear</button>
        </div>
      </div>
    </div>
    <div class="card-grid mt-3">
      <div class="panel">
        <div class="panel-head"><span class="panel-title">Import &amp; Export ${infoTip('Flattened export keeps core columns (including due_date) and custom.<key> columns. JSON import/export supports the same fields.')}</span></div>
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
            <div class="form-group"><label class="form-label" for="db-public-url">Public App URL (for QR deep links) ${infoTip('Optional base URL used when printing App Deep-Link QR labels (e.g. https://inventory.example.com).')}</label><input class="form-input" id="db-public-url" type="url" maxlength="256" value="${esc(state.settings.appPublicUrl || '')}" placeholder="https://inventory.example.com"></div>
            <label class="check-row mb-2"><input type="checkbox" id="db-sound-feedback" ${state.settings.soundFeedback !== false ? 'checked' : ''}> ${icon('volume', 14)} Audio &amp; vibration feedback on scans</label>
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
              <label class="check-row mt-2"><input type="checkbox" id="db-secrets-session-only" ${isSessionOnlySecretsKey() ? 'checked' : ''}> Keep secrets key for this browser tab only (clears when closed)</label>
              ${state.settings.secretsEnabled ? `<div class="detail-actions"><button type="button" class="btn btn-ghost btn-sm" data-action="db-remove-secrets-key">Remove Key &amp; Decrypt</button></div>` : ''}
            </form>
          `}
        </div>
      </div>
    </div>
    ${isRemote ? `<div id="admin-ops-card" class="mt-3"><div class="panel"><div class="panel-head"><span class="panel-title">${icon('bell', 15)} Server Operations (Webhooks &amp; Rotating Backups)</span></div><div class="panel-body"><p class="small muted">Loading server operations…</p></div></div></div>` : ''}
    ${templates.length ? `<div class="panel mt-3"><div class="panel-head"><span class="panel-title">Reusable Templates</span></div><div class="panel-body"><div class="flex gap-2 wrap">${templates.map((tpl) => `<span class="pill">${esc(tpl.name)} <span class="pill-count">${tpl.fields?.length || 0}</span><button type="button" class="btn btn-ghost btn-sm" data-action="delete-template" data-id="${esc(tpl.id)}" title="Delete template">${icon('x', 12)}</button></span>`).join('')}</div></div></div>` : ''}
    </div>
    </details>
  `;
}
