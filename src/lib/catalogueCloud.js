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
let _usingDefaultOutbox = true;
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
  _usingDefaultOutbox = !deps.outbox;
  _outbox = deps.outbox || indexedDbOutbox;
}

// True only when the real IndexedDB-backed outbox is in use but IndexedDB is
// not available in this runtime (e.g. private-mode Safari, some embedded
// webviews). Tests inject their own outbox, so they never take this path.
function outboxUnavailable() {
  return _usingDefaultOutbox && typeof indexedDB === "undefined";
}

// Best-effort direct Firestore write, used only as a fallback when the durable
// outbox cannot be opened at all. It is NOT durable across reloads — a failure
// here is lost — but it is strictly better than silently refusing to persist a
// product change on a till that has no IndexedDB.
async function directWrite(type, itemId, item) {
  if (!fb || !fb.db || !_lk) return false;
  try {
    const ref = fb.doc(fb.db, "client_data", _lk, CATALOGUE_COLL, String(itemId));
    if (type === "delete") {
      await fb.setDoc(ref, { isDeleted: true, deletedAt: new Date().toISOString(), ...stamp() }, { merge: true });
    } else {
      await fb.setDoc(ref, { ...item, isDeleted: false, updatedAt: (item && item.updatedAt) || new Date().toISOString(), ...stamp() });
    }
    return true;
  } catch (e) {
    console.error("[Catalogue] direct write (no durable outbox) failed:", e?.message || e);
    return false;
  }
}

// Every cloud write carries the SERVER's time, so other tills can ask for "what
// changed since I last looked" without reading the whole catalogue and without
// trusting any till's clock.
export const SYNC_STAMP = "_syncedAt";
function stamp() {
  return fb && typeof fb.serverTimestamp === "function" ? { [SYNC_STAMP]: fb.serverTimestamp() } : {};
}
function unstamp(item) {
  const { [SYNC_STAMP]: _drop, ...rest } = item;
  return rest;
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
          await fb.setDoc(ref, { isDeleted: true, deletedAt: op.queuedAt, ...stamp() }, { merge: true });
        } else {
          await fb.setDoc(ref, { ...op.item, isDeleted: false, updatedAt: op.item.updatedAt || new Date().toISOString(), ...stamp() });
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
  if (outboxUnavailable()) return directWrite("upsert", item.id, item);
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
  if (outboxUnavailable()) return directWrite("delete", id, null);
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
  if (!_lk) return []; // No tenant selected yet is a safe empty state, not a cloud failure.
  if (!fb || !fb.db) throw new Error("Catalogue cloud is not initialized");
  try {
    const snap = await fb.getDocs(fb.collection(fb.db, "client_data", _lk, CATALOGUE_COLL));
    const out = [];
    snap.forEach(d => {
      const item = d.data();
      if (item && item.isDeleted !== true) out.push(unstamp(item));
    });
    return out;
  } catch (e) {
    console.error("[Catalogue] load failed:", e?.message || e);
    throw e; // Never turn a cloud outage into a believable empty catalogue.
  }
}

// Cheap LIVE document count of the cloud catalogue via Firestore's count()
// aggregation (~1 read per 1000 docs, versus one read per document for a full
// load). loadAllItems() returns live items only (isDeleted !== true), so to be
// comparable this subtracts the tombstone count from the total — two tiny
// aggregations instead of pulling every document. Returns null when counting is
// unavailable (handle not injected, old client, or an error) so callers fall
// back to their previous full-read path and behaviour is unchanged.
export async function getCatalogueCount(license = _lk) {
  if (!fb || !fb.db || !license) return null;
  if (typeof fb.getCountFromServer !== "function") return null; // older injection → caller falls back
  try {
    const coll = fb.collection(fb.db, "client_data", license, CATALOGUE_COLL);
    const total = (await fb.getCountFromServer(coll)).data().count;
    let deleted = 0;
    // Tombstones carry isDeleted === true; live items have it false or absent.
    if (typeof fb.query === "function" && typeof fb.where === "function") {
      deleted = (await fb.getCountFromServer(fb.query(coll, fb.where("isDeleted", "==", true)))).data().count;
    }
    const live = Math.max(0, total - deleted);
    return typeof live === "number" ? live : null;
  } catch (e) {
    console.warn("[Catalogue] count failed:", e?.message || e);
    return null; // never block on a count; the caller reads fully instead
  }
}

// Return the live and tombstoned product ids currently in the cloud
// subcollection, in a single read. Callers that need to verify "is my local
// catalogue backed up?" must treat a tombstoned id as accounted-for: a product
// deleted on another till is intentionally absent from the live set, and must
// not be reported as an unconfirmed/missing backup.
export async function getCatalogueIdSets(license = _lk) {
  const liveIds = new Set();
  const deletedIds = new Set();
  if (!fb || !fb.db || !license) return { liveIds, deletedIds };
  const snap = await fb.getDocs(fb.collection(fb.db, "client_data", license, CATALOGUE_COLL));
  snap.forEach(d => {
    const data = d.data();
    const id = String(data?.id ?? d.id);
    if (data && data.isDeleted === true) deletedIds.add(id);
    else liveIds.add(id);
  });
  return { liveIds, deletedIds };
}

// Permanently remove tombstones older than maxAgeDays. Tombstones exist to give
// a recovery window after a delete and to stop a stale till from resurrecting a
// deleted product; past that window they only add read cost to every
// loadAllItems. Best-effort and idempotent — safe to run periodically.
export async function purgeOldTombstones(license = _lk, maxAgeDays = 90) {
  if (!fb || !fb.db || !license) return { purged: 0 };
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  let snap;
  try {
    snap = await fb.getDocs(fb.collection(fb.db, "client_data", license, CATALOGUE_COLL));
  } catch (e) {
    console.error("[Catalogue] tombstone purge read failed:", e?.message || e);
    return { purged: 0 };
  }
  const stale = [];
  snap.forEach(d => {
    const data = d.data();
    if (data && data.isDeleted === true) {
      const ts = Date.parse(data.deletedAt || "");
      // Only purge tombstones with a parseable age past the cutoff. A tombstone
      // with no/unreadable deletedAt is kept rather than risk erasing a recent
      // delete whose timestamp we cannot trust.
      if (Number.isFinite(ts) && ts < cutoff) stale.push(String(data?.id ?? d.id));
    }
  });
  let purged = 0;
  for (const id of stale) {
    try {
      await fb.deleteDoc(fb.doc(fb.db, "client_data", license, CATALOGUE_COLL, id));
      purged++;
    } catch (e) {
      console.error("[Catalogue] tombstone purge delete failed:", e?.message || e);
    }
  }
  return { purged };
}

// ── LIVE PRODUCT SYNC BETWEEN TILLS ─────────────────────────────────────────
/**
 * Fold other tills' changes into this till's product list. The cloud wins,
 * except for a product this till has itself edited and not yet uploaded
 * (`pendingIds`): that edit is on its way up and will be the newer one.
 * Returns the SAME array when nothing changed.
 */
export function applyCloudChanges(items, changes, pendingIds = new Set()) {
  const list = Array.isArray(items) ? items : [];
  const byId = new Map();
  for (const c of changes || []) {
    const id = String(c?.id ?? "");
    if (id && !pendingIds.has(id)) byId.set(id, c);
  }
  if (!byId.size) return list;
  let changed = false;
  const out = [];
  for (const it of list) {
    const c = byId.get(String(it?.id));
    if (!c) { out.push(it); continue; }
    byId.delete(String(it.id));
    if (c.isDeleted === true) { changed = true; continue; }
    if (sameProduct(it, c)) { out.push(it); continue; }
    out.push(c); changed = true;
  }
  for (const c of byId.values()) if (c.isDeleted !== true) { out.push(c); changed = true; }
  return changed ? out : list;
}

/**
 * Products for a till whose cloud copy holds MORE than it does. A till that is
 * empty or has lost most of its list takes the cloud's. Otherwise only the
 * missing products are added: replacing the whole list silently put back old
 * prices for any edit that had not reached the cloud.
 */
export function mergeMissingFromCloud(local, cloud) {
  const mine = Array.isArray(local) ? local : [];
  const theirs = Array.isArray(cloud) ? cloud : [];
  if (mine.length * 2 < theirs.length) return theirs;
  const have = new Set(mine.map(i => String(i?.id)));
  return [...mine, ...theirs.filter(i => !have.has(String(i?.id)))];
}

// Bookkeeping fields differ between copies of an identical product.
const META = new Set(["isDeleted", "updatedAt", "deletedAt", SYNC_STAMP]);
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k, canon(v[k])]));
  return v;
}
export function sameProduct(a, b) {
  const clean = o => JSON.stringify(canon(Object.fromEntries(Object.entries(o || {}).filter(([k]) => !META.has(k)))));
  return clean(a) === clean(b);
}

/** Products that differ between this till and the cloud, price changes first. */
export function compareCatalogues(local, cloud) {
  const theirs = new Map((cloud || []).map(i => [String(i?.id), i]));
  const different = [];
  const onlyLocal = [];
  for (const it of local || []) {
    const c = theirs.get(String(it?.id));
    if (!c) { onlyLocal.push(it); continue; }
    theirs.delete(String(it.id));
    if (!sameProduct(it, c)) different.push({ local: it, cloud: c, price: Number(it.price) !== Number(c.price) });
  }
  different.sort((a, b) => Number(b.price) - Number(a.price));
  return { different, onlyLocal, onlyCloud: [...theirs.values()] };
}

/**
 * Listen for product changes made by other tills. Reads only documents changed
 * after `cursor` ({s,n}, a server time), so an idle shop costs nothing.
 * onChanges(changes, cursor, pendingIds). Returns an unsubscribe function, or
 * null when live updates are unavailable.
 */
export function watchCatalogueChanges(license, cursor, { onChanges, onError } = {}) {
  if (!fb || !fb.db || !license || typeof fb.onSnapshot !== "function" || typeof fb.Timestamp !== "function") return null;
  // Look back two minutes: near-simultaneous writes can land slightly out of
  // order, and re-reading a few products is cheaper than missing a price.
  const since = new fb.Timestamp(Math.max(0, (cursor?.s || 0) - 120), 0);
  const q = fb.query(fb.collection(fb.db, "client_data", license, CATALOGUE_COLL), fb.where(SYNC_STAMP, ">", since));
  let last = { s: cursor?.s || 0, n: cursor?.n || 0 };
  let chain = Promise.resolve();
  let stopped = false;
  const unsub = fb.onSnapshot(q, snap => {
    const changes = [];
    let top = last;
    for (const ch of snap.docChanges()) {
      // This till's own unsent write echoes back first; it has no server time yet.
      if (ch.type === "removed" || ch.doc.metadata?.hasPendingWrites) continue;
      const d = ch.doc.data();
      const t = d[SYNC_STAMP];
      if (!t) continue;
      if (t.seconds > top.s || (t.seconds === top.s && t.nanoseconds > top.n)) top = { s: t.seconds, n: t.nanoseconds };
      const { [SYNC_STAMP]: _drop, ...item } = d;
      changes.push({ ...item, id: item.id ?? ch.doc.id });
    }
    if (!changes.length) return;
    last = top;
    // In order, one at a time, so an older batch can never land after a newer one.
    chain = chain.then(async () => {
      let pending = [];
      try { pending = await getPendingCatalogueWrites(license); } catch (_) {}
      if (!stopped) onChanges(changes, top, new Set(pending.map(op => String(op.itemId))));
    }).catch(e => console.error("[Catalogue] could not apply changes:", e?.message || e));
  }, err => { stopped = true; if (onError) onError(err); });
  return () => { stopped = true; unsub(); };
}

/** Make the cloud match these products (operator chose this till as correct). */
export async function overwriteCloudProducts(items) {
  if (!ready()) throw new Error("Catalogue cloud is not ready");
  const list = (items || []).filter(i => i && i.id != null);
  const now = new Date().toISOString();
  for (let i = 0; i < list.length; i += 400) {
    const batch = fb.writeBatch(fb.db);
    for (const item of list.slice(i, i + 400)) {
      batch.set(fb.doc(fb.db, "client_data", _lk, CATALOGUE_COLL, String(item.id)), { ...item, isDeleted: false, updatedAt: now, ...stamp() });
    }
    await batch.commit();
  }
  return list.length;
}

const _backfillSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function backfillCatalogue(items = [], opts = {}) {
  if (!ready()) return { written: 0, batches: 0 };
  const retries = Number.isInteger(opts.retries) ? Math.max(0, opts.retries) : 3;
  const backoffMs = Number.isFinite(opts.backoffMs) ? Math.max(0, opts.backoffMs) : 500;
  const sleep = opts.sleep || _backfillSleep;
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
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const batch = fb.writeBatch(fb.db);
        for (const item of chunk) {
          batch.set(fb.doc(fb.db, "client_data", _lk, CATALOGUE_COLL, String(item.id)), { ...item, isDeleted: false, ...stamp() });
        }
        await batch.commit();
        lastError = null;
        break;
      } catch (e) {
        lastError = e;
        if (attempt < retries) await sleep(backoffMs * Math.pow(2, attempt));
      }
    }
    if (lastError) throw lastError;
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
