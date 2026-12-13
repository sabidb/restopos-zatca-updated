// ═══════════════════════════════════════════════════════════════════
// IMPORT MAP — map arbitrary spreadsheet columns onto the product fields the
// catalogue understands, auto-suggesting a mapping from the header row and
// validating the mapped rows. Pure + testable; the UI drives it and the
// resulting row objects feed classifyImport()/mergeUpdate() unchanged.
// ═══════════════════════════════════════════════════════════════════

/** Target product fields and the header names we auto-match them to. */
export const IMPORT_FIELDS = [
  { key: "itemId",   label: "Item ID",                required: false, aliases: ["item id", "itemid", "product id", "prod id", "article id", "article number"] },
  { key: "name",     label: "Product name (English)", required: true,  aliases: ["name", "product", "item", "english name", "name en", "product name", "item name", "description"] },
  { key: "nameAr",   label: "Arabic name",            required: false, aliases: ["namear", "name ar", "arabic", "arabic name", "name arabic", "الاسم", "اسم", "الاسم بالعربي"] },
  { key: "category", label: "Category",               required: false, aliases: ["category", "cat", "group", "department", "dept", "type"] },
  { key: "price",    label: "Selling price",          required: true,  aliases: ["price", "sell price", "selling price", "sale price", "retail", "retail price", "mrp", "unit price"] },
  { key: "cost",     label: "Cost",                   required: false, aliases: ["cost", "purchase price", "buy price", "cost price", "buying price", "wholesale"] },
  { key: "barcode",  label: "Barcode",                required: false, aliases: ["barcode", "bar code", "ean", "ean13", "upc", "sku", "code", "item code"] },
  { key: "unit",     label: "Unit (piece/box)",       required: false, aliases: ["unit", "uom", "unit type", "unit name", "pack", "pack type", "packaging", "وحدة", "الوحدة", "نوع الوحدة"] },
];

export const norm = (s) =>
  String(s ?? "").trim().toLowerCase().replace(/[_\-]+/g, " ").replace(/\s+/g, " ");

/**
 * Suggest a mapping from a header row: field key -> column index (or -1 if no
 * match). Prefers an exact alias match, then a contains-match.
 */
export function suggestMapping(headers = []) {
  const nh = headers.map(norm);
  const used = new Set();
  const mapping = {};
  for (const f of IMPORT_FIELDS) mapping[f.key] = -1;
  const pick = (test) => {
    for (let i = 0; i < nh.length; i++) if (!used.has(i) && test(nh[i])) return i;
    return -1;
  };
  // Pass 1 — exact alias matches for EVERY field first, so an exact match always
  // beats another field's loose contains match (e.g. an "Item" column is the
  // product name, and must not be stolen by the "Item ID" field's contains test).
  for (const f of IMPORT_FIELDS) {
    const idx = pick((h) => f.aliases.includes(h));
    if (idx >= 0) { mapping[f.key] = idx; used.add(idx); }
  }
  // Pass 2 — fill still-unmapped fields with a contains match on leftover columns.
  for (const f of IMPORT_FIELDS) {
    if (mapping[f.key] >= 0) continue;
    const idx = pick((h) => h !== "" && f.aliases.some((a) => h.includes(a) || a.includes(h)));
    if (idx >= 0) { mapping[f.key] = idx; used.add(idx); }
  }
  return mapping;
}

/** Turn raw data rows (arrays of cells) into product-field objects via the mapping. */
export function applyMapping(dataRows = [], mapping = {}) {
  return dataRows.map((cells) => {
    const obj = {};
    for (const f of IMPORT_FIELDS) {
      const ci = mapping[f.key];
      obj[f.key] = ci != null && ci >= 0 ? String(cells[ci] ?? "").trim() : "";
    }
    return obj;
  });
}

/**
 * True when every required field has a column mapped. The product name may be
 * supplied in EITHER language: mapping the English `name` OR the Arabic
 * `nameAr` column satisfies the name requirement (a catalogue of Arabic-only
 * items needs no English column, and vice versa).
 */
export function mappingComplete(mapping = {}) {
  const mapped = (k) => mapping[k] != null && mapping[k] >= 0;
  return IMPORT_FIELDS.filter((f) => f.required).every((f) =>
    f.key === "name" ? (mapped("name") || mapped("nameAr")) : mapped(f.key)
  );
}

/** Validate mapped rows. Returns { valid:[], errors:[{index,row,messages[]}] }. */
export function validateRows(rows = []) {
  const valid = [];
  const errors = [];
  rows.forEach((r, index) => {
    const messages = [];
    const nm = String(r.name ?? "").trim();
    const nmAr = String(r.nameAr ?? r.namear ?? "").trim();
    if (!nm && !nmAr) messages.push("Missing name"); // a name in either language is enough
    const p = String(r.price ?? "").trim();
    if (!p) messages.push("Missing price");
    else if (Number.isNaN(parseFloat(p))) messages.push(`Invalid price "${p}"`);
    const c = String(r.cost ?? "").trim();
    if (c !== "" && Number.isNaN(parseFloat(c))) messages.push(`Invalid cost "${c}"`);
    if (messages.length) errors.push({ index, row: r, messages });
    else valid.push(r);
  });
  return { valid, errors };
}
