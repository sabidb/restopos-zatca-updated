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
const _inFlight = new Map();

function openOutboxDb() {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB unavailable; catalogue changes cannot be queued safely"));
  }
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(OUTBOX_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OUTBOX_STORE)) db.createObjectStore(OUTBOX_STORE, { keyPath: "opId" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Could not open catalogue outbox"));
    req.onblocked = () => reject(new Error("Catalogue outbox upgrade is blocked by another open tab"));
  });
}

function idbRequest(mode, action) {
  return openOutboxDb().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(OUTBOX_STORE, mode);
    const store = tx.objectStore(OUTBOX_STORE);
    let req;
    try { req = action(store); } catch (e) { reject(e); return; }
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Catalogue outbox operation failed"));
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
        if (op.type === "delete") await fb.deleteDoc(ref);
        else await fb.setDoc(ref, op.item);
        const latest = await _outbox.get(opId);
        if (!latest || latest.revision === op.revision) {
          await _outbox.delete(opId);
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
    snap.forEach(d => out.push(d.data()));
    return out;
  } catch (e) {
    console.error("[Catalogue] load failed:", e?.message || e);
    throw e; // Never turn a cloud outage into a believable empty catalogue.
  }
}

export async function backfillCatalogue(items = []) {
  if (!ready()) throw new Error("Catalogue cloud is not initialized");
  const list = (items || []).filter(i => i && i.id != null);
  const batchLimit = 400;
  let written = 0, batches = 0;
  for (let i = 0; i < list.length; i += batchLimit) {
    const chunk = list.slice(i, i + batchLimit);
    const batch = fb.writeBatch(fb.db);
    for (const item of chunk) {
      batch.set(fb.doc(fb.db, "client_data", _lk, CATALOGUE_COLL, String(item.id)), item);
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
