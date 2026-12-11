// ═══════════════════════════════════════════════════════════════════
// SYNC MERGE — union two devices' record lists without losing anything.
//
// The cloud backup keeps one JSON blob per key in client_data/{licenseKey}.
// The old restore rule for arrays was "whichever list is LONGER wins, replace
// the other" — which silently DESTROYS records: if till A rang sales [1,2,3]
// and the cloud (from till B) holds [4,5,6,7], A's restore replaced its three
// sales with B's four and A's sales were gone. That is the "sync doesn't work
// between devices" symptom: records don't accumulate, they overwrite.
//
// This module merges by `id` instead, so every device ends up with the UNION
// of all records. On a genuine conflict (same id on both sides) the newer one
// wins, judged by updatedAt / createdAt / date. Pure + testable: no DOM, no
// Firestore.
// ═══════════════════════════════════════════════════════════════════

// Keys whose value is an array of records keyed by `id` — these get unioned.
// Everything else (config objects, small scalars) keeps newer-wins behaviour.
export const RECORD_ARRAY_KEYS = new Set([
  "restopos_sales",
  "restopos_customers",
  "restopos_stock_movements",
  "restopos_suppliers",
  "restopos_draft_invoices",
  "restopos_saved_invoices",
  "restopos_quotations",
  "restopos_gift_cards",
  "restopos_expenses",
]);

/** True for the record-array keys above, plus monthly sales buckets. */
export function isRecordArrayKey(key) {
  return RECORD_ARRAY_KEYS.has(key) || /^restopos_sales_\d{4}-\d{2}$/.test(String(key || ""));
}

// ───────────────────────────────────────────────────────────────────
// LOCAL-FIRST ARRAY KEYS — the product catalogue.
//
// The catalogue is authored locally and, for a large (supermarket) shop,
// exceeds the 350 KB client_data blob cap, so sync.js REFUSES to blob-sync it.
// That leaves a STALE or EMPTY `restopos_items` sitting in the cloud blob while
// the full, live catalogue lives both in localStorage and in the per-product
// `catalogue` subcollection (the real cross-device restore path).
//
// Treating `restopos_items` as an ordinary "cloud wins when newer" key wiped the
// catalogue on every boot: the restore call passes localUpdatedAt=null, so local
// always timestamp-loses, and the stale/empty blob overwrote a full local list —
// the "products vanish after logout/restart, re-import every login" bug. A union
// (like record keys) is also wrong here: it would resurrect intentionally deleted
// products. So the catalogue is LOCAL-FIRST on restore — a cloud blob may SEED an
// empty device but must never shrink or wipe a device that already holds products.
// Genuine cross-device catalogue sync is handled separately by the no-shrink
// subcollection pull in App.jsx.
export const LOCAL_FIRST_ARRAY_KEYS = new Set([
  "restopos_items",
]);

/** True for keys whose local array is authoritative and must never be shrunk by a restore. */
export function isLocalFirstArrayKey(key) {
  return LOCAL_FIRST_ARRAY_KEYS.has(key);
}

/** Epoch ms of a record's most recent edit. */
export function recordEditTime(r) {
  const t = Date.parse(r?.syncUpdatedAt || r?.lastModifiedAt || r?.modifiedAt || r?.updatedAt || r?.createdAt || (r?.date ? r.date + " " + (r.time || "") : "") || "");
  return Number.isFinite(t) ? t : 0;
}
const recTime = recordEditTime;

/**
 * A stable collapse key for de-duplicating records by identity.
 *
 * Keying on `id` ALONE loses data when two cloned tills (a second device set up
 * by copying the first) inherit the same invoice prefix+counter and mint the
 * SAME id for DIFFERENT records: an id-only union keeps "newest wins" and
 * silently DROPS one real record, then persists the collapsed array back — "the
 * cloud overwrote the loser everywhere". `createdAt` is stamped once at creation
 * and never changes on later edits, so two DISTINCT records that collide on id
 * have different createdAt and BOTH survive, while true duplicate copies /
 * versions of the SAME record (same id + createdAt) still collapse to newest.
 * Records without createdAt fall back to id-only grouping (legacy behaviour).
 */
export function collapseKey(r) {
  const id = r == null || r.id == null ? "" : String(r.id);
  const born = r && r.createdAt != null ? String(r.createdAt) : "";
  return id + "\u0000" + born;
}

/**
 * Union two record arrays by `id`. Records present on only one side are kept;
 * records on both sides collapse to the newer one (updatedAt/createdAt/date).
 * Records with no usable id are all kept (never dropped), so nothing is lost.
 * @returns {Array} merged list
 */
export function mergeRecordsById(localArr, cloudArr) {
  const local = Array.isArray(localArr) ? localArr : [];
  const cloud = Array.isArray(cloudArr) ? cloudArr : [];
  const byId = new Map();
  const loose = []; // records without an id — kept verbatim, de-duped by JSON
  const looseSeen = new Set();

  const take = (r) => {
    if (r && r.id != null && r.id !== "") {
      // Composite key (id + createdAt) so two distinct records that collided on a
      // cloned-till id are both kept, instead of one silently overwriting the other.
      const k = collapseKey(r);
      const prev = byId.get(k);
      // Preserve local on timestamp ties: a cloud copy with no reliable edit timestamp
      // must not overwrite a local edit merely because it was processed second.
      if (!prev || recTime(r) > recTime(prev)) byId.set(k, r);
    } else {
      let s; try { s = JSON.stringify(r); } catch (_) { s = null; }
      if (s == null || !looseSeen.has(s)) { looseSeen.add(s); loose.push(r); }
    }
  };
  // Seed with local first so a tie keeps local order; cloud fills gaps / wins newer.
  for (const r of local) take(r);
  for (const r of cloud) take(r);
  return [...byId.values(), ...loose];
}

/**
 * Decide the value to keep for one key when restoring from cloud.
 * - record-array keys  → union by id (never lose a record)
 * - everything else    → the cloud value only when it is strictly newer
 *                        (localUpdatedAt / cloudUpdatedAt are ISO strings or null)
 * Returns { value, changed } where value is the parsed JS value to store, or
 * null when nothing should change locally.
 */
export function resolveKeyOnRestore(key, localParsed, cloudParsed, localUpdatedAt, cloudUpdatedAt) {
  if (isLocalFirstArrayKey(key)) {
    // Local-first catalogue: keep whatever this device already holds. Seed from
    // the cloud blob ONLY when the device has no products yet, so a stale/empty
    // blob can never shrink or wipe a live local catalogue.
    const local = Array.isArray(localParsed) ? localParsed : [];
    const cloud = Array.isArray(cloudParsed) ? cloudParsed : [];
    if (local.length > 0) return { value: local, changed: false };
    if (cloud.length > 0) return { value: cloud, changed: true };
    return { value: local, changed: false };
  }
  if (isRecordArrayKey(key)) {
    const merged = mergeRecordsById(localParsed, cloudParsed);
    const local = Array.isArray(localParsed) ? localParsed : [];
    // Length-only comparison misses same-count updates, such as a sale total
    // edited on another till. Persist the union whenever record content differs.
    let changed = merged.length !== local.length;
    if (!changed) {
      for (let i = 0; i < merged.length; i++) {
        try {
          if (JSON.stringify(merged[i]) !== JSON.stringify(local[i])) { changed = true; break; }
        } catch (_) { changed = true; break; }
      }
    }
    return { value: merged, changed };
  }
  // Non-record key: prefer cloud only if it is newer than local.
  if (localParsed == null) return { value: cloudParsed, changed: cloudParsed != null };
  const lt = Date.parse(localUpdatedAt || "") || 0;
  const ct = Date.parse(cloudUpdatedAt || "") || 0;
  if (ct > lt) return { value: cloudParsed, changed: true };
  return { value: localParsed, changed: false };
}
