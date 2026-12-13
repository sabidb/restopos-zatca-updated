// Golden tests for src/lib/barcode.js — run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { normCode, productBarcodes, matchesBarcode, findByBarcode, findAllByBarcode, matchesItemId, findByScan, findAllByScan, parseBarcodeInput, barcodeOwners, conflictingBarcodes } from "./barcode.js";

const items = [
  { id: 1, name: "Pepsi Can", barcode: "6281000", barcodes: ["12345678", "6281000"] },
  { id: 2, name: "Water 500ml", barcode: "  6299777  " }, // untrimmed primary, no array
  { id: 3, name: "Loose apples", barcode: "" },            // no barcode (weighed/lookup by name)
];

test("normCode trims and stringifies", () => {
  assert.equal(normCode("  99 "), "99");
  assert.equal(normCode(42), "42");
  assert.equal(normCode(null), "");
});

test("productBarcodes lists primary then extras, de-duped", () => {
  assert.deepEqual(productBarcodes(items[0]), ["6281000", "12345678"]); // dup collapsed
  assert.deepEqual(productBarcodes(items[1]), ["6299777"]);             // trimmed
  assert.deepEqual(productBarcodes(items[2]), []);
});

test("matchesBarcode matches primary OR any secondary; empty never matches", () => {
  assert.ok(matchesBarcode(items[0], "6281000"));   // primary
  assert.ok(matchesBarcode(items[0], "12345678"));  // secondary
  assert.ok(matchesBarcode(items[1], "6299777"));   // trimmed primary
  assert.equal(matchesBarcode(items[0], "000"), false);
  assert.equal(matchesBarcode(items[2], ""), false);
});

test("findByBarcode returns the product (primary or secondary), else null", () => {
  assert.equal(findByBarcode(items, "12345678")?.id, 1); // via secondary
  assert.equal(findByBarcode(items, "6299777")?.id, 2);
  assert.equal(findByBarcode(items, "nope"), null);
  assert.equal(findByBarcode(items, ""), null);
  assert.equal(findByBarcode([], "6281000"), null);
});

test("findByBarcode preserves old single-barcode behaviour", () => {
  const legacy = [{ id: 9, barcode: "111" }, { id: 10, barcode: "222" }];
  assert.equal(findByBarcode(legacy, "222")?.id, 10);
});

test("findAllByBarcode returns every matching product (for ambiguity detection)", () => {
  const dup = [
    { id: 1, name: "Milk A", barcode: "777" },
    { id: 2, name: "Milk B", barcode: "777", active: false },
    { id: 3, name: "Juice", barcode: "888" },
  ];
  assert.deepEqual(findAllByBarcode(dup, "777").map((i) => i.id), [1, 2]); // both, incl. inactive
  assert.deepEqual(findAllByBarcode(dup, "888").map((i) => i.id), [3]);
  assert.deepEqual(findAllByBarcode(dup, "000"), []);
  assert.deepEqual(findAllByBarcode(dup, ""), []);
});

test("parseBarcodeInput splits on comma/space/semicolon/newline, de-dupes, first = primary", () => {
  assert.deepEqual(parseBarcodeInput("6281000, 12345678 999"), { primary: "6281000", extra: ["12345678", "999"] });
  assert.deepEqual(parseBarcodeInput("abc\nabc; def"), { primary: "abc", extra: ["def"] });
  assert.deepEqual(parseBarcodeInput("   "), { primary: "", extra: [] });
  assert.deepEqual(parseBarcodeInput("solo"), { primary: "solo", extra: [] });
});

const scanItems = [
  { id: 1, name: "Pepsi Can", itemId: "A-100", barcode: "6281000" },
  { id: 2, name: "Water 500ml", itemId: "A-200", barcode: "6299777" },
  { id: 3, name: "Loose apples", itemId: "", barcode: "" }, // no id, no barcode
  { id: 4, name: "Legacy item", barcode: "7000000" },       // itemId absent entirely
];

test("matchesItemId compares the itemId field, trimmed; blank/absent never match", () => {
  assert.equal(matchesItemId(scanItems[0], "A-100"), true);
  assert.equal(matchesItemId(scanItems[0], " A-100 "), true); // code is trimmed
  assert.equal(matchesItemId(scanItems[0], "A-200"), false);
  assert.equal(matchesItemId(scanItems[2], ""), false);       // blank itemId, blank code
  assert.equal(matchesItemId(scanItems[3], ""), false);       // absent itemId
});

test("findByScan matches by barcode OR itemId", () => {
  assert.equal(findByScan(scanItems, "6281000")?.id, 1); // by barcode
  assert.equal(findByScan(scanItems, "A-200")?.id, 2);   // by itemId
  assert.equal(findByScan(scanItems, "nope"), null);
  assert.equal(findByScan(scanItems, ""), null);
});

test("findAllByScan returns every product matching the code by barcode or itemId", () => {
  assert.deepEqual(findAllByScan(scanItems, "A-100").map((i) => i.id), [1]);
  assert.deepEqual(findAllByScan(scanItems, "7000000").map((i) => i.id), [4]);
  assert.deepEqual(findAllByScan(scanItems, "").map((i) => i.id), []);
});

// ── Cross-wired barcode guard + detector (piece-vs-box problem) ──────────────
const unitRows = [
  { id: 1, name: "Cake Bar", barcode: "BOX-CODE", barcodes: ["PCS-CODE"], price: 9.5 }, // box wrongly carries the piece code
  { id: 2, name: "Cake Bar", barcode: "PCS-CODE", price: 0.87 },                         // piece row, same code
  { id: 3, name: "Water", barcode: "WATER-1", price: 1 },
  { id: 4, name: "Old Milk", barcode: "WATER-1", price: 2, active: false },              // inactive clash
];

test("barcodeOwners flags codes that belong to a different product", () => {
  // Assigning PCS-CODE to the piece row (id 2) clashes with the box row (id 1).
  const clash = barcodeOwners(unitRows, ["PCS-CODE"], 2);
  assert.equal(clash.length, 1);
  assert.equal(clash[0].code, "PCS-CODE");
  assert.equal(clash[0].owner.id, 1);
});

test("barcodeOwners excludes the product's own id (re-saving is never a clash)", () => {
  // The box (id 1) re-saving its own two codes: BOX-CODE is only its own; PCS-CODE
  // is also on id 2, so that one is still reported.
  const clash = barcodeOwners(unitRows, ["BOX-CODE", "PCS-CODE"], 1).map((c) => c.code);
  assert.deepEqual(clash, ["PCS-CODE"]);
});

test("barcodeOwners: new product (selfId null) sees all existing owners; empty/blank → none", () => {
  assert.equal(barcodeOwners(unitRows, ["WATER-1"], null)[0].owner.id, 3); // first active/any owner
  assert.deepEqual(barcodeOwners(unitRows, [], null), []);
  assert.deepEqual(barcodeOwners(unitRows, ["", "  "], null), []);
  assert.deepEqual(barcodeOwners(unitRows, ["UNIQUE"], null), []);
});

test("barcodeOwners can ignore inactive owners", () => {
  assert.deepEqual(barcodeOwners([unitRows[3]], ["WATER-1"], null, { includeInactive: false }), []);
  assert.equal(barcodeOwners([unitRows[3]], ["WATER-1"], null).length, 1); // default counts inactive
});

test("conflictingBarcodes finds every code shared by 2+ products, sorted by code", () => {
  const clashes = conflictingBarcodes(unitRows);
  assert.deepEqual(clashes.map((c) => c.code), ["PCS-CODE", "WATER-1"]);
  assert.deepEqual(clashes[0].items.map((i) => i.id), [1, 2]); // PCS-CODE on box + piece
  assert.deepEqual(clashes[1].items.map((i) => i.id), [3, 4]); // WATER-1 on active + inactive
});

test("conflictingBarcodes: includeInactive:false ignores inactive-only clashes; clean catalogue → []", () => {
  const clashes = conflictingBarcodes(unitRows, { includeInactive: false }).map((c) => c.code);
  assert.deepEqual(clashes, ["PCS-CODE"]); // WATER-1 clash was with an inactive row, now ignored
  assert.deepEqual(conflictingBarcodes([{ id: 1, barcode: "A" }, { id: 2, barcode: "B" }]), []);
  assert.deepEqual(conflictingBarcodes([]), []);
});
