// ═══════════════════════════════════════════════════════════════════
// IMPORT PLAN — decide create / update / skip for a product import, and make
// re-running an import idempotent (no duplicate products on a second run).
//
// Matching: by barcode first (any of a product's barcodes), else by
// name + category (case-insensitive, trimmed). A row that matches an existing
// product is UPDATED only when the caller opts in; otherwise it is skipped, so
// the default behaviour is safe and repeatable. Rows that repeat an earlier row
// in the same file are flagged as in-file duplicates and skipped.
//
// Pure + testable: no React, no Firestore. The UI renders the summary and the
// apply step turns create/update entries into catalogue writes (never touching
// stock — opening stock is a separate workflow).
// ═══════════════════════════════════════════════════════════════════
import { normCode, productBarcodes, parseBarcodeInput } from "./barcode.js";

const nameKey = (name, category) =>
  `${String(name ?? "").trim().toLowerCase()}|${String(category ?? "").trim().toLowerCase()}`;

/**
 * @param rows parsed import rows (objects with name/price/category/barcode/…)
 * @param existingItems current catalogue
 * @param opts.updateExisting when true, matched rows become updates; else skipped
 * @param opts.requireItemId when true, rows with a blank itemId are skipped
 *        (reason "missing-item-id"). Set only when an Item ID column is mapped,
 *        so imports without that column are unaffected.
 * @returns { create[], update[], skip[], summary } — entries carry { row, index, existing?, reason }
 */
export function classifyImport(rows = [], existingItems = [], opts = {}) {
  const updateExisting = !!opts.updateExisting;
  const requireItemId = !!opts.requireItemId;

  const byBarcode = new Map();
  const byName = new Map();
  for (const it of existingItems || []) {
    for (const b of productBarcodes(it)) if (!byBarcode.has(b)) byBarcode.set(b, it);
    const nk = nameKey(it.name, it.category);
    if (!byName.has(nk)) byName.set(nk, it);
  }

  const seenBarcode = new Set();
  const seenName = new Set();
  const seenItemId = new Set();
  const create = [], update = [], skip = [];

  (rows || []).forEach((row, index) => {
    // 0) when an Item ID column is mapped, a row with a blank itemId is skipped.
    if (requireItemId && normCode(row.itemId) === "") {
      skip.push({ row, index, reason: "missing-item-id" });
      return;
    }

    const bc = normCode(row.barcode);
    const nk = nameKey(row.name, row.category);

    // 1) duplicate of an earlier row in this same file? When an Item ID column is
    //    mapped, itemId is the identity, so dedup by it — two DIFFERENT products
    //    that happen to share a barcode (a data error in the source) are both
    //    kept. Otherwise fall back to barcode, then name+category.
    if (requireItemId) {
      const idk = normCode(row.itemId);
      if (seenItemId.has(idk)) { skip.push({ row, index, reason: "duplicate-in-file" }); return; }
      seenItemId.add(idk);
    } else {
      const dupInFile = bc ? seenBarcode.has(bc) : seenName.has(nk);
      if (dupInFile) { skip.push({ row, index, reason: "duplicate-in-file" }); return; }
      if (bc) seenBarcode.add(bc); else seenName.add(nk);
    }

    // 2) matches a product already in the catalogue? Barcode wins; else name+category.
    const match = (bc ? byBarcode.get(bc) : null) || byName.get(nk) || null;
    if (match) {
      if (updateExisting) update.push({ row, index, existing: match, reason: "update-existing" });
      else skip.push({ row, index, existing: match, reason: "exists-skipped" });
    } else {
      create.push({ row, index, reason: "new" });
    }
  });

  return {
    create, update, skip,
    summary: {
      total: (rows || []).length,
      create: create.length,
      update: update.length,
      skip: skip.length,
      duplicateInFile: skip.filter((s) => s.reason === "duplicate-in-file").length,
      existingSkipped: skip.filter((s) => s.reason === "exists-skipped").length,
      missingItemId: skip.filter((s) => s.reason === "missing-item-id").length,
    },
  };
}

/**
 * Merge an import row onto an existing product for an UPDATE. Never changes
 * stock, id, or active, and a blank cell never erases an existing value.
 */
export function mergeUpdate(existing, row) {
  const num = (v, fallback) => {
    const s = String(v ?? "").trim();
    if (s === "") return fallback;
    const n = parseFloat(s);
    return Number.isNaN(n) ? fallback : n;
  };
  const str = (v, fallback) => {
    const s = String(v ?? "").trim();
    return s === "" ? fallback : s;
  };
  const nmAr = str(row.namear ?? row.nameAr, existing.nameAr);
  const bcCell = String(row.barcode ?? "").trim();
  const parsed = bcCell ? parseBarcodeInput(bcCell) : null; // a cell may hold several codes
  const merged = {
    ...existing,
    name: str(row.name, existing.name) || nmAr, // keep a usable name if only Arabic is given
    nameAr: nmAr,
    category: str(row.category, existing.category),
    price: num(row.price, existing.price),
    cost: num(row.cost, existing.cost),
    itemId: str(row.itemId, existing.itemId),
    unit: str(row.unit, existing.unit),
    // deliberately NOT touched: stock, id, active
  };
  // A provided barcode cell defines the item's codes; a blank cell changes neither.
  if (parsed) {
    merged.barcode = parsed.primary;
    if (parsed.extra.length) merged.barcodes = parsed.extra;
    else delete merged.barcodes;
  }
  return merged;
}
