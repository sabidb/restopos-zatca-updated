// ═══════════════════════════════════════════════════════════════════
// COLLISION AUDIT & RECOVERY (read-only forensic tool).
//
// Before the device-prefix lease existed, a till cloned from another device
// shared its invoice prefix + vno counter, so two DIFFERENT sales could get the
// same id (INV-<prefix>-<vno>). The id-keyed merge then kept one and dropped the
// other — a silently lost sale. The cloud cannot recover these (every id-keyed
// store overwrote the loser); only the individual tills' own raw data can, and
// only if each still holds its un-merged copy.
//
// This module is PURE (no Firestore/DOM). You feed it the sales arrays from each
// source (cloud export + each till's localStorage/backup). It:
//   • detectCollisions  — same id, DIFFERENT financial content across sources
//                         → distinct real sales that overwrote each other.
//   • detectSequenceGaps— missing invoice numbers in a prefix's run → sales not
//                         present in ANY provided source (suspected lost).
//   • reconcile         — union everything, preserve BOTH sides of a collision by
//                         re-id'ing the extra copies, with a full audit trail and
//                         NO recalculation of any stored total/VAT.
//
// IMPORTANT: the reconciled output is a RECORD/RECONCILIATION aid for the owner/
// accountant. It does NOT re-file ZATCA: a reinstated sale may never have been
// reported and its invoice number may duplicate another — correcting that is a
// business/accountant decision, not an automatic rewrite.
// ═══════════════════════════════════════════════════════════════════

const c = (v) => Math.round((Number(v) || 0) * 100); // cents
const norm = (v) => (v == null ? "" : String(v));

/** Parse INV-<prefix>-<vno> / D-<prefix>-<vno><letter>. Returns {kind,prefix,vno} or null. */
export function parseInvoiceId(id) {
  const s = norm(id);
  let m = /^INV-([A-Z0-9]{1,8})-(\d+)$/.exec(s);
  if (m) return { kind: "sale", prefix: m[1], vno: Number(m[2]) };
  m = /^D-([A-Z0-9]{1,8})-(\d+)[A-Z]?$/.exec(s);
  if (m) return { kind: "draft", prefix: m[1], vno: Number(m[2]) };
  return null;
}

/** Stable fingerprint of a sale's identity-defining financial content. Two sales
 *  with the same id but different fingerprints are DIFFERENT sales (a collision). */
export function financialFingerprint(sale = {}) {
  const items = (Array.isArray(sale.items) ? sale.items : [])
    .map((it) => [norm(it.name), c(it.price ?? it.unitPrice), Number(it.qty ?? it.quantity) || 0])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  return JSON.stringify({
    total: c(sale.total), vat: c(sale.vat), subtotal: c(sale.subtotal), discount: c(sale.discount),
    date: norm(sale.date), time: norm(sale.time), pay: norm(sale.payMethod), items,
  });
}

const recTime = (r) => {
  const t = Date.parse(r?.syncUpdatedAt || r?.lastModifiedAt || r?.updatedAt || r?.createdAt || (r?.date ? r.date + " " + (r.time || "") : "") || "");
  return Number.isFinite(t) ? t : 0;
};

/** Normalise `sources` to [{name, sales:[...]}], tolerating a bare array. */
function normSources(sources) {
  if (Array.isArray(sources) && sources.length && Array.isArray(sources[0]?.sales)) return sources;
  if (Array.isArray(sources) && sources.length && sources[0]?.name && Array.isArray(sources[0]?.sales)) return sources;
  if (Array.isArray(sources)) return [{ name: "source", sales: sources }];
  return [];
}

/**
 * Find ids that carry MORE THAN ONE distinct financial fingerprint across the
 * provided sources — i.e. real collisions where different sales shared an id.
 * @returns [{ id, versions:[{ fingerprint, sources:[names], sample }], prefix, vno }]
 */
export function detectCollisions(sources) {
  const srcs = normSources(sources);
  const byId = new Map(); // id -> Map(fingerprint -> { sources:Set, sample })
  for (const { name, sales } of srcs) {
    for (const s of sales || []) {
      if (!s || s.id == null || s.id === "") continue;
      const id = String(s.id);
      const fp = financialFingerprint(s);
      if (!byId.has(id)) byId.set(id, new Map());
      const fps = byId.get(id);
      if (!fps.has(fp)) fps.set(fp, { sources: new Set(), sample: s });
      fps.get(fp).sources.add(name || "source");
    }
  }
  const out = [];
  for (const [id, fps] of byId) {
    if (fps.size < 2) continue; // only ids with divergent content are collisions
    const parsed = parseInvoiceId(id);
    out.push({
      id,
      prefix: parsed?.prefix ?? null,
      vno: parsed?.vno ?? null,
      versions: [...fps.entries()].map(([fingerprint, v]) => ({
        fingerprint, sources: [...v.sources].sort(),
        total: (Number(v.sample.total) || 0), vat: (Number(v.sample.vat) || 0),
        date: v.sample.date || "", time: v.sample.time || "", sample: v.sample,
      })),
    });
  }
  return out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

/**
 * Suspected-missing invoice numbers: per prefix, the integers between the lowest
 * and highest vno seen that appear in NO source. A gap is a sale that is not in
 * the data provided (it may survive on a till not yet exported, or be truly lost).
 * @returns [{ prefix, min, max, present, missing:[vno], missingCount }]
 */
export function detectSequenceGaps(sources, { kind = "sale" } = {}) {
  const srcs = normSources(sources);
  const byPrefix = new Map(); // prefix -> Set(vno)
  for (const { sales } of srcs) {
    for (const s of sales || []) {
      if (!s || s.id == null) continue;
      if (s.isDraft || (s.status && s.status !== "completed")) continue; // sequence = completed invoices
      const p = parseInvoiceId(s.id);
      if (!p || p.kind !== kind) continue;
      if (!byPrefix.has(p.prefix)) byPrefix.set(p.prefix, new Set());
      byPrefix.get(p.prefix).add(p.vno);
    }
  }
  const out = [];
  for (const [prefix, set] of byPrefix) {
    const vnos = [...set].sort((a, b) => a - b);
    const min = vnos[0], max = vnos[vnos.length - 1];
    const missing = [];
    for (let n = min; n <= max; n++) if (!set.has(n)) missing.push(n);
    out.push({ prefix, min, max, present: vnos.length, missing, missingCount: missing.length });
  }
  return out.sort((a, b) => b.missingCount - a.missingCount);
}

/**
 * Union all sources by id and PRESERVE both sides of every collision: the newest
 * version keeps the original id; each other distinct version is reinstated under
 * a fresh unique id ("<id>-REC2", "-REC3", …) carrying provenance. No stored
 * total/VAT is recalculated. Records with no id are kept verbatim (deduped by fp).
 * @returns { sales, audit:{ collisions, reinstated, gaps, counts } }
 */
export function reconcile(sources, { tagField = "_recovery" } = {}) {
  const srcs = normSources(sources);
  const byId = new Map();  // id -> Map(fp -> { sample, sources:Set })
  const loose = []; const looseSeen = new Set();
  for (const { name, sales } of srcs) {
    for (const s of sales || []) {
      if (!s || s.id == null || s.id === "") {
        let k; try { k = financialFingerprint(s); } catch { k = null; }
        if (k == null || !looseSeen.has(k)) { looseSeen.add(k); loose.push(s); }
        continue;
      }
      const id = String(s.id), fp = financialFingerprint(s);
      if (!byId.has(id)) byId.set(id, new Map());
      const fps = byId.get(id);
      if (!fps.has(fp)) fps.set(fp, { sample: s, sources: new Set() });
      else if (recTime(s) > recTime(fps.get(fp).sample)) fps.get(fp).sample = s; // newest copy of this version
      fps.get(fp).sources.add(name || "source");
    }
  }
  const unified = []; const reinstated = []; const collisions = [];
  for (const [id, fps] of byId) {
    const versions = [...fps.values()].sort((a, b) => recTime(b.sample) - recTime(a.sample));
    unified.push(versions[0].sample); // newest version keeps the original id
    if (versions.length > 1) {
      collisions.push({ id, versionCount: versions.length });
      versions.slice(1).forEach((v, i) => {
        const newId = `${id}-REC${i + 2}`;
        const rec = {
          ...v.sample, id: newId,
          [tagField]: { recoveredFrom: id, reason: "id-collision", sources: [...v.sources].sort(), reinstatedAt: new Date().toISOString() },
        };
        unified.push(rec);
        reinstated.push({ originalId: id, newId, total: Number(v.sample.total) || 0, vat: Number(v.sample.vat) || 0, date: v.sample.date || "", sources: [...v.sources].sort() });
      });
    }
  }
  const gaps = detectSequenceGaps(srcs);
  return {
    sales: [...unified, ...loose],
    audit: {
      collisions, reinstated, gaps,
      counts: {
        sources: srcs.length,
        uniqueIds: byId.size,
        collidedIds: collisions.length,
        salesReinstated: reinstated.length,
        suspectedMissingFromGaps: gaps.reduce((n, g) => n + g.missingCount, 0),
        unifiedTotal: unified.length + loose.length,
      },
    },
  };
}
