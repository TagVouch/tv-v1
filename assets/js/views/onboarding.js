import { formatBytes } from '../core/backup.js';
import { RemoteStore } from '../core/remote-store.js';
import { isInsecureRemoteUrl, localConfig, remoteConfig, saveConfig } from '../core/storage-manager.js';
import { setLocalSecretsKey } from '../core/secrets.js';
import { esc, qs, toast } from '../ui/dom.js';
import { icon, logoSvg } from '../ui/icons.js';
import {
  state, getRememberedRole, setRememberedRole, themeToggleHtml, infoTip,
  navigate, clearPhotoCache
} from './state.js';

function ensureRoleRoot() {
  let root = qs('#role-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'role-root';
    document.body.appendChild(root);
  }
  return root;
}

export function hideRoleScreen() {
  const root = qs('#role-root');
  if (root) root.remove();
}

export function showRoleScreen() {
  const root = ensureRoleRoot();
  root.className = 'onboarding-overlay role-overlay';
  const info = state.store?.getState?.() || {};
  const storageHint = info.mode === 'remote'
    ? 'Option 2 – Remote TagVouch Server'
    : (info.linked ? `Option 1 – Linked to ${info.fileName}` : 'Option 1 – Standalone Local SQLite');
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
          <p>Focused check-in / check-out station – scan an item, enter the user code, and confirm. No catalog browsing or admin tools.</p>
        </button>
        <button type="button" class="choice-card" data-action="enter-role" data-role="admin">
          <div class="choice-icon">${icon('shield', 22)}</div>
          <h3>Admin View</h3>
          <p>Manage inventory &amp; photos, print labels, write/lock NFC tags, manage authorized users, audit logs, and SQLite backups.</p>
        </button>
      </div>
      <div class="role-remember">
        <label class="check-row"><input type="checkbox" id="remember-role" ${remembered ? 'checked' : ''}> Remember my role on this device</label>
      </div>
    </div>`;
}

export function enterRole(role, fallbackRender = null) {
  if (role !== 'client' && role !== 'admin' && role !== 'scan') return;
  const checkbox = qs('#remember-role');
  setRememberedRole(checkbox?.checked ? role : null);
  hideRoleScreen();
  if (role === 'admin') {
    const tab = ['catalog', 'provision', 'users', 'activity'].includes(state.adminTab) ? state.adminTab : 'catalog';
    navigate(`#/admin/${tab}`, fallbackRender);
  } else if (role === 'scan') {
    navigate('#/scan', fallbackRender);
  } else {
    navigate('#/client/catalog', fallbackRender);
  }
}

export function openOnboarding(initial = {}) {
  hideRoleScreen();
  state.onboarding = {
    step: initial.step || 1,
    choice: initial.choice || null,
    newData: {
      adminPin: '', pinConfirm: '', userCode: '', userName: '',
      secretsKey: '', secretsSessionOnly: false, sampleData: true, linkFileName: ''
    },
    existingMode: 'file',
    file: null,
    remoteUrl: '',
    remoteKey: '',
    remoteSessionOnly: false,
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

export function closeOnboarding() {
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

export function renderOnboarding() {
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
            <p>Option 1 – Standalone Local SQLite. Best for starting fresh on this device with optional local <code>.sqlite</code> file auto-sync.</p>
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
          <div class="form-group"><label class="form-label" for="ob-user-code">User Code (6+ alphanumeric recommended) *</label><input class="form-input mono" id="ob-user-code" value="${esc(d.userCode)}" placeholder="e.g. AR-4829" autocomplete="off"></div>
        </div>
        <div class="form-row">
          <div class="form-group"><label class="form-label" for="ob-pin">Optional Admin PIN, 4–8 digits (leave blank to disable)</label><input class="form-input mono" id="ob-pin" type="password" inputmode="numeric" minlength="4" maxlength="8" value="${esc(d.adminPin)}" placeholder="e.g. 1234" autocomplete="off"></div>
          <div class="form-group"><label class="form-label" for="ob-pin-confirm">Confirm Admin PIN</label><input class="form-input mono" id="ob-pin-confirm" type="password" inputmode="numeric" minlength="4" maxlength="8" value="${esc(d.pinConfirm)}" placeholder="Repeat PIN" autocomplete="off"></div>
        </div>
        <div class="form-group">
          <label class="form-label" for="ob-secrets-key">Optional Secrets Key (enables encrypted password &amp; user-code storage) ${infoTip('When set, the Admin PIN hash and authorized user codes are encrypted at rest with AES-256-GCM (PBKDF2 600k iterations). The key is stored on this device, not in the SQLite database.')}</label>
          <input class="form-input" id="ob-secrets-key" type="password" value="${esc(d.secretsKey)}" placeholder="Leave blank to keep credentials unencrypted" autocomplete="new-password">
          <label class="check-row mt-2"><input type="checkbox" id="ob-secrets-session-only" ${d.secretsSessionOnly ? 'checked' : ''}> Keep secrets key for this browser tab only (clears when closed)</label>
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
          <div class="link-status">${d.linkFileName ? `✓ Linked to ${esc(d.linkFileName)}` : (canLink ? 'No local file linked yet.' : 'File System Access API is not available in this browser – IndexedDB and backup downloads still work.')}</div>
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
    const insecure = isInsecureRemoteUrl(ob.remoteUrl);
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
          ${ob.file ? `<div class="scan-banner">${icon('check', 16)} <span>Selected: <strong>${esc(ob.file.name)}</strong> (${esc(formatBytes(ob.file.size))}) – validated before loading.</span></div>` : ''}
        ` : `
          <div class="form-group"><label class="form-label" for="ob-remote-url">TagVouch Server URL *</label><input class="form-input" id="ob-remote-url" type="url" value="${esc(ob.remoteUrl)}" placeholder="https://inventory.example.com or http://localhost:5055"></div>
          <div id="ob-remote-http-warning" class="insecure-url-warning" ${insecure ? '' : 'hidden'}>${icon('warning', 16)} <span>This URL uses unencrypted <strong>HTTP</strong>. Your API key and inventory data will be sent in cleartext. Use <strong>HTTPS</strong> outside localhost.</span></div>
          <div class="form-group">
            <label class="form-label" for="ob-remote-key">API Key *</label>
            <input class="form-input mono" id="ob-remote-key" type="password" value="${esc(ob.remoteKey)}" placeholder="TAGVOUCH_API_KEY">
            <label class="check-row mt-2"><input type="checkbox" id="ob-remote-session-only" ${ob.remoteSessionOnly ? 'checked' : ''}> Keep API key for this browser tab only (clears when closed)</label>
          </div>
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

export function syncOnboardingInputsFromDom() {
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
    const sessionSecrets = qs('#ob-secrets-session-only');
    if (sessionSecrets) ob.newData.secretsSessionOnly = sessionSecrets.checked;
  } else if (ob.step === 2 && ob.choice === 'existing') {
    ob.remoteUrl = val('ob-remote-url') ?? ob.remoteUrl;
    ob.remoteKey = val('ob-remote-key') ?? ob.remoteKey;
    const sessionRemote = qs('#ob-remote-session-only');
    if (sessionRemote) ob.remoteSessionOnly = sessionRemote.checked;
  }
}

export async function onboardingNext() {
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

export async function onboardingTestRemote() {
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

export async function onboardingFinish({ attachStore }) {
  const ob = state.onboarding;
  if (!ob || !state.store) return;
  syncOnboardingInputsFromDom();
  ob.error = '';
  try {
    if (ob.choice === 'new') {
      const d = ob.newData;
      if (!d.userCode || !d.userName) throw new Error('First authorized user code and name are required.');
      if (d.secretsKey && d.secretsKey.trim()) {
        setLocalSecretsKey(d.secretsKey.trim(), { sessionOnly: Boolean(d.secretsSessionOnly) });
        await state.store.applySecretsKey(d.secretsKey.trim());
        state.settings = state.store.getSettings();
      }
      if (d.adminPin) await state.store.setAdminPin(d.adminPin);
      await state.store.createUser({ user_code: d.userCode.trim(), name: d.userName.trim(), active: true });
      if (d.sampleData) {
        const samples = (await import('../core/schema.js')).sampleAssets();
        await state.store.batchCreateAssets(samples);
        const susers = (await import('../core/schema.js')).sampleUsers();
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
    saveConfig(remoteConfig(ob.remoteUrl, ob.remoteKey, { sessionOnly: Boolean(ob.remoteSessionOnly) }));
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
