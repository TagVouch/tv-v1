import { ASSET_STATUSES, STATUS_LABELS } from '../core/schema.js';
import { assetDisplayName, assetMatchesSearch, isAssetOverdue, isVerifiedToday } from '../core/store.js';
import { esc, qs, formatDateTime } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  state, infoTip, actionLabel, statusBadge, checkedOutByHtml, duplicateBannerHtml,
  duplicateBadgesHtml, assetItemClass, assetInitials, assetPhotoPlaceholder,
  verifiedBadgeHtml, hydratePhotos
} from './state.js';

export function renderScanStationView() {
  const last = state.lastStationResult;
  return `
    <div class="view stack">
      <section class="panel hero-scan station-hero">
        <div class="hero-head">
          <div>
            <h2>Scan Station – Check In / Check Out ${infoTip("Focused scanning for signing items in and out. After a scan, TagVouch checks the item out when available or checks it in when signed out – then asks for the user code.")}</h2>
          </div>
        </div>
        <div class="hero-actions">
          <button type="button" class="btn btn-primary btn-lg station-scan-btn" data-action="open-scanner" data-scan-tab="nfc">${icon('nfc', 38)} <span>Sense NFC / RFID Tag</span></button>
          <button type="button" class="btn btn-success btn-lg station-scan-btn" data-action="open-scanner" data-scan-tab="camera">${icon('camera', 38)} <span>Scan Barcode / QR</span></button>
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
            <div class="station-result-title">${esc(actionLabel(last.action))} complete – <span class="mono">${esc(last.serial)}</span></div>
            <div class="small muted">${last.name ? `Authorized by ${esc(last.name)}` : 'Completed'}${last.at ? ` · ${esc(formatDateTime(last.at))}` : ''}${last.dueDate ? ` · Due ${esc(last.dueDate)}` : ''}${last.uid ? ` · NFC UID <span class="mono">${esc(last.uid)}</span>` : ''}</div>
          </div>
          <button type="button" class="btn btn-primary" data-action="open-scanner">${icon('scan', 15)} Scan Next Item</button>
        </div>
      </section>` : ''}
    </div>
  `;
}

export function renderClientView() {
  return `
    <div class="view stack">
      <section class="panel hero-scan">
        <div class="hero-head">
          <div>
            <h2>Physical Scan – Prove Presence, Sign Out, or Return ${infoTip("Direct scans immediately verify physical presence. Clicking an item below requires scanning it to prove it's there.")}</h2>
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

export function getFilteredAssets() {
  const f = state.filters;
  const filtered = state.assets.filter((asset) => {
    if (f.signedOutOnly && asset.status !== 'SIGNED_OUT') return false;
    if (f.verifiedToday && !isVerifiedToday(asset)) return false;
    if (f.overdueOnly && !isAssetOverdue(asset)) return false;
    if (f.status && asset.status !== f.status) return false;
    if (f.category && asset.category !== f.category) return false;
    if (f.search && !assetMatchesSearch(asset, f.search)) return false;
    return true;
  });
  const sort = f.sort || 'serial_asc';
  return filtered.sort((a, b) => {
    if (sort === 'serial_desc') return String(b.serial_number || '').localeCompare(String(a.serial_number || ''), undefined, { numeric: true });
    if (sort === 'updated_desc') return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    if (sort === 'name_asc') return assetDisplayName(a).localeCompare(assetDisplayName(b));
    if (sort === 'location_asc') return String(a.location || '').localeCompare(String(b.location || '')) || String(a.serial_number || '').localeCompare(String(b.serial_number || ''), undefined, { numeric: true });
    if (sort === 'due_asc') {
      const da = a.due_date || '9999-99-99';
      const db = b.due_date || '9999-99-99';
      return da.localeCompare(db) || String(a.serial_number || '').localeCompare(String(b.serial_number || ''), undefined, { numeric: true });
    }
    return String(a.serial_number || '').localeCompare(String(b.serial_number || ''), undefined, { numeric: true });
  });
}

function kitMetaForAssets() {
  const byId = new Map(state.assets.map((a) => [a.id, a]));
  const childCounts = new Map();
  for (const a of state.assets) {
    if (a.parent_asset_id && byId.has(a.parent_asset_id)) {
      childCounts.set(a.parent_asset_id, (childCounts.get(a.parent_asset_id) || 0) + 1);
    }
  }
  return { byId, childCounts };
}

function kitBadgeHtml(asset, meta) {
  const badges = [];
  const count = meta.childCounts.get(asset.id) || 0;
  if (count > 0) {
    badges.push(`<span class="badge kit-badge">${icon('layers', 11)} Kit · ${count} item${count === 1 ? '' : 's'}</span>`);
  }
  if (asset.parent_asset_id) {
    const parent = meta.byId.get(asset.parent_asset_id);
    if (parent) {
      badges.push(`<span class="badge badge-muted kit-member-badge" title="Inside kit ${esc(assetDisplayName(parent))}">${icon('layers', 11)} In kit ${esc(parent.serial_number)}</span>`);
    }
  }
  return badges.join(' ');
}

export function renderCatalog(mode) {
  const f = state.filters;
  const isAdmin = mode === 'admin';
  const categories = Array.from(new Set(state.assets.map((a) => a.category).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  const signedOutCount = state.assets.filter((a) => a.status === 'SIGNED_OUT').length;
  const verifiedCount = state.assets.filter((a) => isVerifiedToday(a)).length;
  const overdueCount = state.assets.filter((a) => isAssetOverdue(a)).length;
  const hasFilters = f.search || f.category || f.status || f.signedOutOnly || f.verifiedToday || f.overdueOnly;
  return `
    <div class="catalog-controls">
      <div class="catalog-top-row">
        <div class="filter-pills">
          <button type="button" class="pill ${!f.signedOutOnly && !f.verifiedToday && !f.overdueOnly ? 'active' : ''}" data-action="filter-pill" data-filter="all"><span>All</span><span class="pill-count">${state.assets.length}</span></button>
          <button type="button" class="pill pill-alert ${f.signedOutOnly ? 'active' : ''}" data-action="filter-pill" data-filter="signed_out">${icon('logout', 14)} <span>Signed Out</span><span class="pill-count">${signedOutCount}</span></button>
          <button type="button" class="pill pill-overdue ${f.overdueOnly ? 'active' : ''}" data-action="filter-pill" data-filter="overdue">${icon('calendar', 14)} <span>Overdue</span><span class="pill-count">${overdueCount}</span></button>
          <button type="button" class="pill pill-verify ${f.verifiedToday ? 'active' : ''}" data-action="filter-pill" data-filter="verified_today">${icon('verify', 14)} <span>Verified Today</span><span class="pill-count">${verifiedCount}</span></button>
          ${hasFilters ? `<button type="button" class="btn btn-ghost btn-sm" data-action="clear-filters">Clear filters</button>` : ''}
        </div>
        <div class="catalog-actions">
          <button type="button" class="btn btn-sm btn-outline" data-action="open-batch-cart">${icon('cart', 14)} Batch Cart</button>
          <button type="button" class="btn btn-sm btn-outline" data-action="open-cycle-count">${icon('checkSquare', 14)} Cycle Count</button>
          <button type="button" class="btn btn-sm ${f.view === 'grid' ? 'btn-primary' : 'btn-outline'}" data-action="set-catalog-view" data-view="grid">${icon('grid', 14)} Grid</button>
          <button type="button" class="btn btn-sm ${f.view === 'list' ? 'btn-primary' : 'btn-outline'}" data-action="set-catalog-view" data-view="list">${icon('list', 14)} List</button>
          ${isAdmin ? `<button type="button" class="btn btn-sm btn-outline" data-action="open-label-sheet">${icon('printer', 14)} Print Labels</button>` : ''}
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
        <select class="form-select" id="catalog-sort" aria-label="Sort order">
          <option value="serial_asc" ${(f.sort || 'serial_asc') === 'serial_asc' ? 'selected' : ''}>Serial (A–Z)</option>
          <option value="serial_desc" ${f.sort === 'serial_desc' ? 'selected' : ''}>Serial (Z–A)</option>
          <option value="updated_desc" ${f.sort === 'updated_desc' ? 'selected' : ''}>Recently Updated</option>
          <option value="name_asc" ${f.sort === 'name_asc' ? 'selected' : ''}>Name (A–Z)</option>
          <option value="location_asc" ${f.sort === 'location_asc' ? 'selected' : ''}>Location</option>
          <option value="due_asc" ${f.sort === 'due_asc' ? 'selected' : ''}>Due Date</option>
        </select>
      </div>
    </div>
    <div id="bulk-action-bar"></div>
    <div id="catalog-results"></div>
  `;
}

export function assetQuickActionsHtml(asset, isAdmin) {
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

export function renderBulkBar() {
  const bar = qs('#bulk-action-bar');
  if (!bar) return;
  const isAdmin = state.view === 'admin';
  const count = (state.selectedIds || []).length;
  if (!isAdmin || !count) {
    bar.innerHTML = '';
    return;
  }
  bar.innerHTML = `
    <div class="bulk-action-bar">
      <strong>${count} selected</strong>
      <div class="flex gap-2 wrap">
        <button type="button" class="btn btn-sm btn-outline" data-action="bulk-select-filtered">Select Filtered</button>
        <button type="button" class="btn btn-sm btn-outline" data-action="bulk-edit-open">${icon('edit', 13)} Bulk Edit</button>
        <button type="button" class="btn btn-sm btn-outline" data-action="bulk-kit-open">${icon('layers', 13)} Assign Kit</button>
        <button type="button" class="btn btn-sm btn-outline" data-action="bulk-print-labels">${icon('printer', 13)} Print Labels</button>
        <button type="button" class="btn btn-sm btn-rose-soft" data-action="bulk-delete">${icon('trash', 13)} Delete</button>
        <button type="button" class="btn btn-sm btn-ghost" data-action="bulk-clear">Clear</button>
      </div>
    </div>
  `;
}

export function renderCatalogResultsHtml() {
  const filtered = getFilteredAssets();
  const isAdmin = state.view === 'admin';
  const banner = duplicateBannerHtml();
  const kitMeta = kitMetaForAssets();
  const selected = new Set(state.selectedIds || []);
  if (!filtered.length) {
    return `${banner}<div class="empty-state"><div class="empty-icon">${icon('tag', 24)}</div><h3>No assets match</h3><p>${state.assets.length ? 'Try clearing filters or searching a different serial number.' : 'Add your first asset from Admin → Inventory Manager or Provision & Write Tag.'}</p>${(state.filters.search || state.filters.category || state.filters.status || state.filters.signedOutOnly || state.filters.verifiedToday || state.filters.overdueOnly) ? `<button type="button" class="btn btn-secondary" data-action="clear-filters">Clear filters</button>` : ''}</div>`;
  }
  if (state.filters.view === 'list') {
    return `${banner}<div class="asset-list">${filtered.map((asset) => `
        <div class="${assetItemClass(asset, 'asset-row')}${selected.has(asset.id) ? ' is-selected' : ''}" data-action="open-item" data-id="${esc(asset.id)}" role="button" tabindex="0">
          ${isAdmin ? `<label class="bulk-select-wrap" data-stop-card="1" onclick="event.stopPropagation()"><input type="checkbox" data-select-asset-id="${esc(asset.id)}" ${selected.has(asset.id) ? 'checked' : ''} aria-label="Select ${esc(asset.serial_number)}"></label>` : ''}
          <div class="asset-row-photo" ${asset.has_photo ? `data-photo-asset="${esc(asset.id)}" data-photo-key="${esc(asset.updated_at || '')}"` : ''}>${asset.has_photo ? '' : assetInitials(asset)}</div>
          <div class="asset-row-main">
            <div class="asset-row-title"><strong>${esc(assetDisplayName(asset))}</strong> ${statusBadge(asset.status)} ${kitBadgeHtml(asset, kitMeta)} ${checkedOutByHtml(asset)} ${duplicateBadgesHtml(asset)} ${verifiedBadgeHtml(asset)}</div>
            <div class="asset-row-sub"><span class="mono">${esc(asset.serial_number)}</span>${asset.category ? ` · ${esc(asset.category)}` : ''}${asset.location ? ` · ${esc(asset.location)}` : ''}${asset.brand || asset.model ? ` · ${esc([asset.brand, asset.model].filter(Boolean).join(' '))}` : ''}</div>
              <div class="asset-row-sub"><span class="muted">NFC UID</span> <span class="mono">${esc(asset.nfc_uid || 'Not associated')}</span></div>
          </div>
          <div class="asset-row-actions">
            <div class="asset-card-actions">${assetQuickActionsHtml(asset, isAdmin)}</div>
          </div>
        </div>`).join('')}</div>`;
  }
  return `${banner}<div class="asset-grid">${filtered.map((asset) => `
    <div class="${assetItemClass(asset, 'asset-card')}${selected.has(asset.id) ? ' is-selected' : ''}" data-action="open-item" data-id="${esc(asset.id)}" role="button" tabindex="0">
      <div class="asset-photo" ${asset.has_photo ? `data-photo-asset="${esc(asset.id)}" data-photo-key="${esc(asset.updated_at || '')}"` : ''}>
        ${asset.has_photo ? '' : assetPhotoPlaceholder(asset)}
        ${isAdmin ? `<label class="bulk-select-overlay" onclick="event.stopPropagation()"><input type="checkbox" data-select-asset-id="${esc(asset.id)}" ${selected.has(asset.id) ? 'checked' : ''} aria-label="Select ${esc(asset.serial_number)}"></label>` : ''}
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
        <div class="flex items-center gap-2 wrap">${kitBadgeHtml(asset, kitMeta)} ${verifiedBadgeHtml(asset)} ${duplicateBadgesHtml(asset)}</div>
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

export function renderCatalogResultsOnly() {
  const root = qs('#catalog-results');
  if (!root) return;
  root.innerHTML = renderCatalogResultsHtml();
  renderBulkBar();
  hydratePhotos(root);
}
