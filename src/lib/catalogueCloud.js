// CATALOGUE CLOUD — per-product Firestore persistence with a durable IndexedDB outbox.
// Product writes must be queued locally BEFORE attempting the network. A failed
// request remains retryable across reloads and is never reported as synced.
// Firestore handles and the outbox are injectable so tests never touch production.
import { productBarcodes } from "./barcode.js";

export const CATALOGUE_COLL = "catalogue";
const OUTBOX_DB = "restopos-reliability";
const OUTBOX_STORE = "catalogue_outbox";

let fb = null;
let _lk = null;
let _outbox = null;
let _outboxDbPromise = null;
const _inFlight = new Map();

function openOutboxDb() {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB unavailable; catalogue changes cannot be queued safely"));
  }
  if (_outboxDbPromise) return _outboxDbPromise;
  _outboxDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(OUTBOX_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OUTBOX_STORE)) db.createObjectStore(OUTBOX_STORE, { keyPath: "opId" });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); _outboxDbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { _outboxDbPromise = null; reject(req.error || new Error("Could not open catalogue outbox")); };
    req.onblocked = () => { _outboxDbPromise = null; reject(new Error("Catalogue outbox upgrade is blocked by another open tab")); };
  });
  return _outboxDbPromise;
}

function idbRequest(mode, action) {
  return openOutboxDb().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(OUTBOX_STORE, mode);
    const store = tx.objectStore(OUTBOX_STORE);
    let req, result;
    try { req = action(store); } catch (e) { reject(e); return; }
    req.onsuccess = () => { result = req.result; };
    req.onerror = () => reject(req.error || new Error("Catalogue outbox operation failed"));
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error("Catalogue outbox transaction failed"));
    tx.onabort = () => reject(tx.error || new Error("Catalogue outbox transaction aborted"));
  }));
}

const indexedDbOutbox = {
  put: op => idbRequest("readwrite", store => store.put(op)),
  get: opId => idbRequest("readonly", store => store.get(opId)),
  all: () => idbRequest("readonly", store => store.getAll()),
  delete: opId => idbRequest("readwrite", store => store.delete(opId)),
};

export function initCatalogueCloud(deps) {
  fb = deps;
  _outbox = deps.outbox || indexedDbOutbox;
}
export function setCatalogueLicense(key) { _lk = key || null; }
function ready() { return !!(fb && _lk); }
function operationId(license, itemId) { return String(license) + "::" + String(itemId); }
function emitOutboxStatus() {
  try { if (typeof window !== "undefined") window.dispatchEvent(new Event("restopos-catalogue-outbox-status")); } catch (_) {}
}

async function enqueue(type, itemId, item) {
  if (!_lk) throw new Error("Catalogue licence is not set");
  const op = {
    opId: operationId(_lk, itemId),
    licenseKey: _lk,
    itemId: String(itemId),
    type,
    item: item || null,
    revision: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2),
    queuedAt: new Date().toISOString(),
  };
  await _outbox.put(op);
  emitOutboxStatus();
  return op.opId;
}

async function flushOperation(opId) {
  if (_inFlight.has(opId)) return _inFlight.get(opId);
  const task = (async () => {
    let attempts = 0;
    while (attempts++ < 20) {
      const op = await _outbox.get(opId);
      if (!op) return true;
      if (!fb || !fb.db || !op.licenseKey) return false;
      try {
        const ref = fb.doc(fb.db, "client_data", op.licenseKey, CATALOGUE_COLL, op.itemId);
        if (op.type === "delete") {
          // Keep a tombstone instead of permanently deleting the cloud record.
          // This preserves a recovery trail and prevents an accidental delete
          // from erasing the only cloud copy of a product.
          await fb.setDoc(ref, { isDeleted: true, deletedAt: op.queuedAt }, { merge: true });
        } else {
          await fb.setDoc(ref, { ...op.item, isDeleted: false, updatedAt: op.item.updatedAt || new Date().toISOString() });
        }
        const latest = await _outbox.get(opId);
        if (!latest || latest.revision === op.revision) {
          await _outbox.delete(opId);
          emitOutboxStatus();
          return true;
        }
        // A newer edit arrived while this request was in flight. Apply it next.
      } catch (e) {
        console.error("[Catalogue] cloud write remains queued:", e?.message || e);
        return false;
      }
    }
    return false;
  })().finally(() => _inFlight.delete(opId));
  _inFlight.set(opId, task);
  return task;
}

export async function persistItem(item) {
  if (!ready() || !item || item.id == null) return false;
  try {
    const opId = await enqueue("upsert", item.id, item);
    return await flushOperation(opId);
  } catch (e) {
    console.error("[Catalogue] could not durably queue product write:", e?.message || e);
    return false;
  }
}

export async function removeItem(id) {
  if (!ready() || id == null) return false;
  try {
    const opId = await enqueue("delete", id, null);
    return await flushOperation(opId);
  } catch (e) {
    console.error("[Catalogue] could not durably queue product deletion:", e?.message || e);
    return false;
  }
}

export async function retryPendingCatalogueWrites(licenseKey = _lk) {
  if (!licenseKey || !_outbox) return { attempted: 0, succeeded: 0, remaining: 0 };
  const pending = await _outbox.all();
  const matching = pending.filter(op => op.licenseKey === licenseKey);
  let succeeded = 0;
  for (const op of matching) {
    if (await flushOperation(op.opId)) succeeded++;
  }
  const after = (await _outbox.all()).filter(op => op.licenseKey === licenseKey);
  return { attempted: matching.length, succeeded, remaining: after.length };
}

export async function getPendingCatalogueWrites(licenseKey = _lk) {
  if (!licenseKey || !_outbox) return [];
  return (await _outbox.all()).filter(op => op.licenseKey === licenseKey);
}

export async function loadAllItems() {
  if (!ready()) throw new Error("Catalogue cloud is not initialized");
  try {
    const snap = await fb.getDocs(fb.collection(fb.db, "client_data", _lk, CATALOGUE_COLL));
    const out = [];
    snap.forEach(d => {
      const item = d.data();
      if (item && item.isDeleted !== true) out.push(item);
    });
    return out;
  } catch (e) {
    console.error("[Catalogue] load failed:", e?.message || e);
    throw e; // Never turn a cloud outage into a believable empty catalogue.
  }
}

export async function backfillCatalogue(items = []) {
  if (!ready()) return { written: 0, batches: 0 };
  // Read existing tombstones first. A stale till must never resurrect a
  // product another till has intentionally deleted during a later backfill.
  const existing = await fb.getDocs(fb.collection(fb.db, "client_data", _lk, CATALOGUE_COLL));
  const deletedIds = new Set();
  const existingIds = new Set();
  existing.forEach(d => {
    const data = d.data();
    const id = String(data?.id ?? d.id);
    existingIds.add(id);
    if (data && data.isDeleted === true) deletedIds.add(id);
  });
  // Backfill only fills missing cloud documents. It must not overwrite an
  // already-present cloud product with a possibly stale snapshot from another
  // till. Normal edits flow through persistItem's per-product outbox.
  const list = (items || []).filter(i => i && i.id != null &&
    !deletedIds.has(String(i.id)) && !existingIds.has(String(i.id)));
  const batchLimit = 400;
  let written = 0, batches = 0;
  for (let i = 0; i < list.length; i += batchLimit) {
    const chunk = list.slice(i, i + batchLimit);
    const batch = fb.writeBatch(fb.db);
    for (const item of chunk) {
      batch.set(fb.doc(fb.db, "client_data", _lk, CATALOGUE_COLL, String(item.id)), { ...item, isDeleted: false });
    }
    await batch.commit();
    written += chunk.length;
    batches++;
  }
  return { written, batches };
}

export const catalogueCloud = {
  persist: item => persistItem(item),
  remove: id => removeItem(id),
  loadAll: () => loadAllItems(),
};

export function buildBarcodeIndex(items = []) {
  const index = new Map();
  for (const item of items || []) {
    for (const barcode of productBarcodes(item)) if (!index.has(barcode)) index.set(barcode, item);
  }
  return index;
}
