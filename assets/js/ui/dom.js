export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function qs(selector, root = document) {
  return root.querySelector(selector);
}

export function qsa(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

export function debounce(fn, delay = 180) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(...args); }, delay);
  };
}

export function formatDateTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatDate(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function timeAgo(iso) {
  if (!iso) return 'Never';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Never';
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 86400 * 30) return `${Math.floor(seconds / 86400)}d ago`;
  return formatDate(iso);
}

export function toast(message, type = 'info', timeout = 3800) {
  const root = qs('#toast-root');
  if (!root) return;
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.setAttribute('role', type === 'error' ? 'alert' : 'status');
  const dot = document.createElement('span');
  dot.textContent = type === 'success' ? '✓' : type === 'error' ? '✕' : type === 'warning' ? '!' : 'i';
  dot.style.cssText = 'font-weight:800;opacity:.9';
  const text = document.createElement('span');
  text.textContent = message;
  node.append(dot, text);
  root.appendChild(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transform = 'translateY(4px)';
    node.style.transition = 'opacity 160ms ease, transform 160ms ease';
    setTimeout(() => node.remove(), 180);
  }, timeout);
}

let modalState = null;

export function closeModal() {
  if (!modalState) return;
  const state = modalState;
  modalState = null;
  document.removeEventListener('keydown', state.onKeyDown);
  state.root.remove();
  try { state.onClose?.(); } catch { /* ignore */ }
}

export function openModal({ title = '', body = '', footer = '', size = '', dismissible = true, onClose = null } = {}) {
  closeModal();
  const root = qs('#modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const modal = document.createElement('div');
  modal.className = `modal ${size ? `modal-${size}` : ''}`.trim();
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.innerHTML = `
    <div class="modal-header">
      <div class="modal-title"></div>
      <button type="button" class="modal-close" aria-label="Close">×</button>
    </div>
    <div class="modal-body"></div>
    ${footer ? '<div class="modal-footer"></div>' : ''}
  `;
  qs('.modal-title', modal).textContent = title;
  const bodyEl = qs('.modal-body', modal);
  if (body instanceof Node) bodyEl.appendChild(body);
  else bodyEl.innerHTML = body;
  const footerEl = qs('.modal-footer', modal);
  if (footerEl) {
    if (footer instanceof Node) footerEl.appendChild(footer);
    else footerEl.innerHTML = footer;
  }
  backdrop.appendChild(modal);
  root.appendChild(backdrop);
  const onKeyDown = (event) => {
    if (event.key === 'Escape' && dismissible) closeModal();
  };
  document.addEventListener('keydown', onKeyDown);

  const tryClose = () => {
    if (!dismissible) return;
    closeModal();
  };
  qs('.modal-close', modal).addEventListener('click', tryClose);
  backdrop.addEventListener('mousedown', (event) => {
    if (event.target === backdrop) tryClose();
  });
  modalState = { root: backdrop, modal, bodyEl, footerEl, onClose, onKeyDown, dismissible };
  return {
    root: backdrop,
    modal,
    body: bodyEl,
    footer: footerEl,
    close: closeModal,
    setTitle: (value) => { const el = qs('.modal-title', modal); if (el) el.textContent = value; },
    setDismissible: (value) => { if (modalState) modalState.dismissible = Boolean(value); }
  };
}

export function confirmDialog({
  title = 'Confirm',
  message = '',
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false
} = {}) {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = (value) => {
      if (resolved) return;
      resolved = true;
      resolve(value);
    };
    const modal = openModal({
      title,
      size: 'sm',
      body: `<p style="color:var(--color-text-secondary);line-height:1.6">${esc(message)}</p>`,
      footer: `
        <button type="button" class="btn btn-ghost" data-act="cancel">${esc(cancelLabel)}</button>
        <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-act="confirm">${esc(confirmLabel)}</button>
      `,
      onClose: () => finish(false)
    });
    qs('[data-act="cancel"]', modal.footer).addEventListener('click', () => { finish(false); modal.close(); });
    qs('[data-act="confirm"]', modal.footer).addEventListener('click', () => { finish(true); modal.close(); });
    qs('[data-act="confirm"]', modal.footer).focus();
  });
}

export function downloadText(text, filename, mime = 'text/plain') {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
