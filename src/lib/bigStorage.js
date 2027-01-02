// ═══════════════════════════════════════════════════════════════════
// BIG STORAGE — everything that GROWS lives outside localStorage.
//
// The browser gives localStorage ~5 MB for the whole app, whatever the disk
// size. Sales history, purchases, stock movements and logs grow every day, so a
// busy till always filled it eventually and then any save could fail. These keys
// are held in memory and persisted in IndexedDB (gigabytes). The shim answers for
// them exactly like localStorage — get, set, remove and key enumeration — so the
// screens that read them did not have to change. Small settings stay where they are.
// ═══════════════════════════════════════════════════════════════════
const GROWING = new Set([
  "restopos_archived_sales", "restopos_purchase_invoices", "restopos_purchase_orders",
  "restopos_stock_movements", "restopos_activity_log", "restopos_closed_days", "restopos_daylog",
  "zatca_archived_numbers", "zatca_archive_pending",
]);
export const isBigKey = k => GROWING.has(k) || /^restopos_sales_(\d{4}-\d{2}|unknown)$/.test(String(k));
export const idOf = r => (r && typeof r === "object" ? r.id ?? r.invoice_number ?? r.n : typeof r === "string" ? r : undefined);
const stampOf = r => String(r?.syncUpdatedAt || r?.updatedAt || "");

/**
 * Join the copy already in IndexedDB with one found in localStorage (first run of
 * this version, or writes made while IndexedDB was unavailable). Lists are
 * unioned by id, the newer record winning, so no sale or purchase can be dropped.
 */
export function joinCopies(stored, legacy) {
  if (stored == null) return legacy;
  if (legacy == null) return stored;
  let a, b;
  try { a = JSON.parse(stored); } catch { return legacy; }
  try { b = JSON.parse(legacy); } catch { return stored; }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (![...a, ...b].every(r => idOf(r) != null)) return b.length >= a.length ? legacy : stored;
    const out = new Map(a.map(r => [String(idOf(r)), r]));
    for (const r of b) { const k = String(idOf(r)), o = out.get(k); if (!o || stampOf(r) >= stampOf(o)) out.set(k, r); }
    return JSON.stringify([...out.values()]);
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) return JSON.stringify({ ...a, ...b });
  return legacy;
}

/** A localStorage look-alike: big keys from `big`, everything else from `real`. */
export function makeBigStorage(real, big, persist) {
  const names = () => {
    const out = [];
    for (let i = 0; i < real.length; i++) { const k = real.key(i); if (k != null && !big.has(k)) out.push(k); }
    return [...out, ...big.keys()];
  };
  return {
    getItem: k => (isBigKey(k) ? big.get(String(k)) ?? null : real.getItem(k)),
    setItem(k, v) {
      if (!isBigKey(k)) { real.setItem(k, v); return; }
      const s = String(v);
      if (big.get(k) === s) return;
      big.set(String(k), s); persist(String(k), s);
    },
    removeItem(k) {
      real.removeItem(k);
      if (big.delete(String(k))) persist(String(k), null);
    },
    clear() { real.clear(); for (const k of [...big.keys()]) this.removeItem(k); },
    key: i => names()[i] ?? null,
    get length() { return names().length; },
  };
}
