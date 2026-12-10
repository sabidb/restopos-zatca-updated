// Golden tests for src/lib/importPlan.js — run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyImport, mergeUpdate } from "./importPlan.js";

const existing = [
  { id: 1, name: "Pepsi Can", category: "Drinks", price: 5, cost: 2, stock: 120, barcode: "6281000", active: true },
  { id: 2, name: "Water 500ml", category: "Drinks", price: 2, cost: 1, stock: 50, barcode: "", active: true },
];

test("new rows are created; matches are skipped by default (idempotent)", () => {
  const rows = [
    { name: "Pepsi Can", category: "Drinks", price: "6", barcode: "6281000" }, // matches by barcode
    { name: "Water 500ml", category: "Drinks", price: "3" },                   // matches by name+category
    { name: "Juice", category: "Drinks", price: "7", barcode: "9999" },        // new
  ];
  const plan = classifyImport(rows, existing);
  assert.equal(plan.summary.create, 1);
  assert.equal(plan.summary.existingSkipped, 2);
  assert.equal(plan.summary.update, 0);
  assert.equal(plan.create[0].row.name, "Juice");
});

test("re-running the SAME import twice creates nothing the second time", () => {
  const rows = [{ name: "Juice", category: "Drinks", price: "7", barcode: "9999" }];
  const first = classifyImport(rows, existing);
  assert.equal(first.summary.create, 1);
  // simulate the catalogue after applying the first run:
  const after = [...existing, { id: 3, name: "Juice", category: "Drinks", price: 7, barcode: "9999", stock: 0 }];
  const second = classifyImport(rows, after);
  assert.equal(second.summary.create, 0);
  assert.equal(second.summary.existingSkipped, 1);
});

test("updateExisting=true turns matches into updates", () => {
  const rows = [{ name: "Pepsi Can", category: "Drinks", price: "6", barcode: "6281000" }];
  const plan = classifyImport(rows, existing, { updateExisting: true });
  assert.equal(plan.summary.update, 1);
  assert.equal(plan.summary.create, 0);
  assert.equal(plan.update[0].existing.id, 1);
});

test("in-file duplicates are detected and skipped", () => {
  const rows = [
    { name: "New A", category: "X", price: "1", barcode: "111" },
    { name: "New A again", category: "X", price: "1", barcode: "111" }, // same barcode in file
    { name: "No Barcode", category: "X", price: "1" },
    { name: "No Barcode", category: "X", price: "9" },                   // same name+cat, no barcode
  ];
  const plan = classifyImport(rows, []);
  assert.equal(plan.summary.duplicateInFile, 2);
  assert.equal(plan.summary.create, 2);
});

test("mergeUpdate never touches stock/id/active and blanks don't erase", () => {
  const merged = mergeUpdate(existing[0], { name: "", price: "7", cost: "", barcode: "6281000" });
  assert.equal(merged.id, 1);
  assert.equal(merged.stock, 120);     // untouched
  assert.equal(merged.active, true);   // untouched
  assert.equal(merged.name, "Pepsi Can"); // blank kept existing
  assert.equal(merged.cost, 2);         // blank kept existing
  assert.equal(merged.price, 7);        // updated
});

test("requireItemId skips rows with a blank itemId (count in summary.missingItemId)", () => {
  const rows = [
    { itemId: "A-1", name: "Juice", category: "Drinks", price: "7", barcode: "9991" },
    { itemId: "",    name: "No ID", category: "Drinks", price: "3", barcode: "9992" }, // skipped
    { itemId: "A-2", name: "Chips", category: "Snacks", price: "4", barcode: "9993" },
  ];
  const plan = classifyImport(rows, [], { requireItemId: true });
  assert.equal(plan.summary.create, 2);
  assert.equal(plan.summary.missingItemId, 1);
  assert.deepEqual(plan.create.map((e) => e.row.name), ["Juice", "Chips"]);
  assert.equal(plan.skip.find((s) => s.reason === "missing-item-id").row.name, "No ID");
});

test("without requireItemId, blank itemId rows are NOT skipped (unchanged behaviour)", () => {
  const rows = [{ itemId: "", name: "No ID", category: "Drinks", price: "3", barcode: "9992" }];
  const plan = classifyImport(rows, []); // no requireItemId
  assert.equal(plan.summary.create, 1);
  assert.equal(plan.summary.missingItemId, 0);
});

test("mergeUpdate carries itemId and a blank cell never erases an existing itemId", () => {
  const existing = { id: 1, name: "Pepsi", category: "Drinks", price: 5, cost: 2, stock: 120, barcode: "6281000", itemId: "A-100", active: true };
  const merged = mergeUpdate(existing, { name: "Pepsi", price: "6", itemId: "A-999" });
  assert.equal(merged.itemId, "A-999"); // updated
  const merged2 = mergeUpdate(existing, { name: "Pepsi", price: "6", itemId: "" });
  assert.equal(merged2.itemId, "A-100"); // blank does not erase
  assert.equal(merged2.stock, 120);      // stock still untouched
});

test("with requireItemId, two DIFFERENT items sharing a barcode are both kept (dedup by itemId)", () => {
  const rows = [
    { itemId: "A", name: "Jawaher 625g", category: "x", price: "60", barcode: "6294001814153" },
    { itemId: "B", name: "Jawaher 200g", category: "x", price: "26", barcode: "6294001814153" }, // same barcode, different item
  ];
  const plan = classifyImport(rows, [], { requireItemId: true });
  assert.equal(plan.summary.create, 2);           // both kept
  assert.equal(plan.summary.duplicateInFile, 0);
});

test("without requireItemId, a repeated barcode is still deduped in-file (unchanged)", () => {
  const rows = [
    { name: "A", category: "x", price: "1", barcode: "999" },
    { name: "B", category: "x", price: "2", barcode: "999" },
  ];
  const plan = classifyImport(rows, []);
  assert.equal(plan.summary.create, 1);
  assert.equal(plan.summary.duplicateInFile, 1);
});

test("mergeUpdate parses a multi-code barcode cell into barcode + barcodes[]", () => {
  const existing = { id: 1, name: "P", category: "x", price: 5, barcode: "111", active: true };
  const merged = mergeUpdate(existing, { name: "P", price: "5", barcode: "111, 222, 333" });
  assert.equal(merged.barcode, "111");
  assert.deepEqual(merged.barcodes, ["222", "333"]);
  // a blank barcode cell leaves codes untouched
  const merged2 = mergeUpdate({ ...existing, barcodes: ["222"] }, { name: "P", price: "6", barcode: "" });
  assert.equal(merged2.barcode, "111");
  assert.deepEqual(merged2.barcodes, ["222"]);
});

test("mergeUpdate keeps a usable name when only Arabic is provided", () => {
  const existing = { id: 1, name: "", nameAr: "", category: "x", price: 5, active: true };
  const merged = mergeUpdate(existing, { nameAr: "ماء", price: "2" });
  assert.equal(merged.nameAr, "ماء");
  assert.equal(merged.name, "ماء"); // falls back so the POS always has a display name
});
