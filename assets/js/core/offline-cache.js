const STATE_DB_NAME = 'tagvouch-remote-state';
const STATE_STORE = 'kv';

function openStateDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available in this browser.'));
      return;
    }
    const request = indexedDB.open(STATE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STATE_STORE)) {
        request.result.createObjectStore(STATE_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open offline state storage.'));
  });
}

async function stateGet(key) {
  const db = await openStateDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STATE_STORE, 'readonly');
      const req = tx.objectStore(STATE_STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function stateSet(key, value) {
  const db = await openStateDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STATE_STORE, 'readwrite');
      tx.objectStore(STATE_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function hashScope(value) {
  const text = String(value || '').trim().toLowerCase().replace(/\/+$/, '');
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function mirrorDbName(baseUrl) {
  return `tagvouch-remote-${hashScope(baseUrl)}`;
}

export function outboxKey(baseUrl) {
  return `outbox:${hashScope(baseUrl)}`;
}

export function metaKey(baseUrl) {
  return `meta:${hashScope(baseUrl)}`;
}

export async function loadOutbox(baseUrl) {
  try {
    const value = await stateGet(outboxKey(baseUrl));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export async function saveOutbox(baseUrl, queue) {
  try {
    await stateSet(outboxKey(baseUrl), Array.isArray(queue) ? queue : []);
  } catch { /* offline state is best-effort when IndexedDB is unavailable */ }
}

export async function loadRemoteMeta(baseUrl) {
  try {
    const value = await stateGet(metaKey(baseUrl));
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

export async function saveRemoteMeta(baseUrl, meta) {
  try {
    await stateSet(metaKey(baseUrl), meta && typeof meta === 'object' ? meta : {});
  } catch { /* best-effort */ }
}

export function appendOutboxOp(queue, op) {
  let next = Array.isArray(queue) ? queue.slice() : [];
  const last = next[next.length - 1];
  if (op?.type === 'settings.update' && last?.type === 'settings.update') {
    next[next.length - 1] = {
      ...last,
      payload: {
        ...last.payload,
        patch: { ...(last.payload?.patch || {}), ...(op.payload?.patch || {}) }
      }
    };
    return next;
  }
  if (
    op?.type === 'asset.update'
    && last?.type === 'asset.update'
    && op.payload?.id
    && last.payload?.id === op.payload.id
  ) {
    next[next.length - 1] = {
      ...last,
      payload: {
        ...last.payload,
        patch: { ...(last.payload?.patch || {}), ...(op.payload?.patch || {}) }
      }
    };
    return next;
  }
  if (
    (op?.type === 'asset.photo.set' || op?.type === 'asset.photo.remove')
    && op.payload?.id
  ) {
    const targetId = op.payload.id;
    next = next.filter((existing) => !(
      (existing?.type === 'asset.photo.set' || existing?.type === 'asset.photo.remove')
      && existing.payload?.id === targetId
    ));
  }
  next.push(op);
  return next;
}

export function isRetryableSyncError(error) {
  if (!error) return false;
  if (error.code === 'NETWORK' || error.status === 0) return true;
  if (error.status === 401 && error.code === 'ADMIN_LOCKED') return true;
  if (error.status === 423) return true;
  if (error.status === 503) return true;
  return false;
}
