// ═══════════════════════════════════════════════════════════════════
// BARCODE — product barcode matching for the scan till.
//
// A product has a primary `barcode` (string, as before) and MAY also carry
// `barcodes` (string[]) of additional codes — a supermarket item often has
// several (manufacturer EAN, a store-printed label, a case code…). This module
// is the single place that knows how to match a scanned code to a product, so
// the POS scan handler and the global scan popup stay in sync.
//
// Backward-compatible: products with only `barcode` work exactly as before;
// `barcodes` is optional and absent on restaurant items, which never scan.
// ═══════════════════════════════════════════════════════════════════

/** Normalise a scanned or typed code for comparison. */
export const normCode = (c) => String(c ?? "").trim();

/** All barcodes for a product: primary `barcode` first, then `barcodes[]`, de-duped. */
export function productBarcodes(item) {
  const list = [];
  const primary = normCode(item?.barcode);
  if (primary) list.push(primary);
  if (Array.isArray(item?.barcodes)) {
    for (const b of item.barcodes) {
      const n = normCode(b);
      if (n && !list.includes(n)) list.push(n);
    }
  }
  return list;
}

/** Does this product match a scanned code (any of its barcodes)? */
export function matchesBarcode(item, code) {
  const c = normCode(code);
  return c !== "" && productBarcodes(item).includes(c);
}

/**
 * Find the product in `items` whose barcode matches `code`, else null.
 * Returns the FIRST match (same behaviour as the old `items.find`); resolving
 * genuinely duplicate barcodes across products is a separate, larger feature.
 */
export function findByBarcode(items, code) {
  const c = normCode(code);
  if (c === "") return null;
  return (items || []).find((i) => matchesBarcode(i, c)) || null;
}

/** All products in `items` matching `code` — used to detect duplicate/ambiguous barcodes. */
export function findAllByBarcode(items, code) {
  const c = normCode(code);
  if (c === "") return [];
  return (items || []).filter((i) => matchesBarcode(i, c));
}

/**
 * Does this product match a scanned/typed `code` by its business `itemId`?
 * `itemId` is a separate field from the internal row `id` and from barcodes;
 * it is absent on older/restaurant items, which simply never match here.
 */
export function matchesItemId(item, code) {
  const c = normCode(code);
  return c !== "" && normCode(item?.itemId) === c;
}

/**
 * Till scan match: a product matches when the code is one of its barcodes OR
 * its itemId. Used by the scan-to-cart and scan-popup paths so a cashier can
 * scan a barcode or key in the item's ID interchangeably. Barcode semantics are
 * unchanged; this only widens matching to also accept itemId.
 */
export function findByScan(items, code) {
  const c = normCode(code);
  if (c === "") return null;
  return (items || []).find((i) => matchesBarcode(i, c) || matchesItemId(i, c)) || null;
}

/** All products matching `code` by barcode OR itemId. */
export function findAllByScan(items, code) {
  const c = normCode(code);
  if (c === "") return [];
  return (items || []).filter((i) => matchesBarcode(i, c) || matchesItemId(i, c));
}

/**
 * Codes from `codes` that ALREADY belong to a DIFFERENT product in `items`.
 * Use this to guard an assignment: before putting codes on product `selfId`
 * (manual Barcode screen, or an import create/update), check that none of them
 * is another product's code — otherwise the scan till can't tell the two apart
 * (e.g. a piece's barcode landing on the box row, so scanning the piece sells
 * the box). `selfId` is excluded so re-saving a product's own codes is never a
 * conflict; pass null/undefined when creating a brand-new product.
 *
 * Returns [{ code, owner }] — one entry per offending code, `owner` the other
 * product. Inactive products count as owners by default (a dormant row still
 * reserves its codes); pass { includeInactive:false } to ignore them.
 */
export function barcodeOwners(items, codes, selfId = null, opts = {}) {
  const includeInactive = opts.includeInactive !== false;
  const wanted = [...new Set((codes || []).map(normCode).filter(Boolean))];
  if (wanted.length === 0) return [];
  const out = [];
  for (const code of wanted) {
    const owner = (items || []).find(
      (i) =>
        i &&
        i.id !== selfId &&
        (includeInactive || i.active !== false) &&
        matchesBarcode(i, code)
    );
    if (owner) out.push({ code, owner });
  }
  return out;
}

/**
 * Every barcode shared by more than one product in `items` — the catalogue-wide
 * "cross-wired barcode" detector. A single physical barcode must resolve to ONE
 * product (and so one price); when two products carry it, the scan till silently
 * picks one and may sell the wrong item. This finds all such clashes so they can
 * be shown and repaired.
 *
 * Returns [{ code, items: Product[] }] sorted by code, each group holding the 2+
 * products that share that code (order preserved from `items`). Inactive
 * products are included by default so a dormant duplicate is still surfaced;
 * pass { includeInactive:false } to only flag clashes between active products.
 */
export function conflictingBarcodes(items, opts = {}) {
  const includeInactive = opts.includeInactive !== false;
  const byCode = new Map(); // code -> product[]
  for (const it of items || []) {
    if (!it || (!includeInactive && it.active === false)) continue;
    for (const code of productBarcodes(it)) {
      if (!byCode.has(code)) byCode.set(code, []);
      const list = byCode.get(code);
      if (!list.includes(it)) list.push(it);
    }
  }
  const out = [];
  for (const [code, list] of byCode) if (list.length > 1) out.push({ code, items: list });
  out.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  return out;
}

/**
 * Parse a user-entered multi-barcode string (comma / space / semicolon / newline
 * separated) into { primary, extra[] }. The first code becomes the primary
 * `barcode`; the rest go to `barcodes[]`. De-duped, order preserved.
 */
export function parseBarcodeInput(raw) {
  const codes = String(raw ?? "")
    .split(/[\s,;]+/)
    .map(normCode)
    .filter(Boolean);
  const unique = [...new Set(codes)];
  return { primary: unique[0] || "", extra: unique.slice(1) };
}
