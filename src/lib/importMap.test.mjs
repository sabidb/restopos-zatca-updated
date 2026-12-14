// Golden tests for src/lib/importMap.js — run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { suggestMapping, applyMapping, mappingComplete, validateRows, IMPORT_FIELDS, norm } from "./importMap.js";

test("suggestMapping auto-maps common headers (exact + fuzzy), no double-use", () => {
  const m = suggestMapping(["Product Name", "Selling Price", "Cost Price", "EAN", "Dept"]);
  assert.equal(m.name, 0);
  assert.equal(m.price, 1);
  assert.equal(m.cost, 2);
  assert.equal(m.barcode, 3);
  assert.equal(m.category, 4); // "dept" alias
  assert.equal(m.nameAr, -1);  // no Arabic column
});

test("applyMapping builds product-field objects from raw rows", () => {
  const mapping = { name: 0, price: 1, barcode: 2, nameAr: -1, category: -1, cost: -1 };
  const rows = applyMapping([["Pepsi", "5", "6281000"], ["Water", "2", ""]], mapping);
  assert.deepEqual(rows[0], { itemId: "", name: "Pepsi", nameAr: "", category: "", price: "5", cost: "", barcode: "6281000", unit: "" });
  assert.equal(rows[1].name, "Water");
});

test("unit column maps from unit / uom / Arabic header, and stays optional", () => {
  const m = suggestMapping(["Name", "Price", "UOM"]);
  assert.equal(m.unit, 2);
  const m2 = suggestMapping(["Name", "Price", "وحدة"]);
  assert.equal(m2.unit, 2);
  // unit is not required, so a sheet without it is still complete
  assert.equal(mappingComplete({ name: 0, price: 1 }), true);
});

test("mappingComplete requires all required fields mapped", () => {
  assert.equal(mappingComplete({ name: 0, price: 1 }), true);
  assert.equal(mappingComplete({ name: 0, price: -1 }), false);
  assert.equal(mappingComplete({ name: -1, price: 1 }), false);
});

test("validateRows flags missing name, missing/invalid price and invalid cost", () => {
  const { valid, errors } = validateRows([
    { name: "Pepsi", price: "5", cost: "2" },
    { name: "", price: "5" },
    { name: "X", price: "abc" },
    { name: "Y", price: "9", cost: "notnum" },
  ]);
  assert.equal(valid.length, 1);
  assert.equal(errors.length, 3);
  assert.deepEqual(errors[0].messages, ["Missing name"]);
  assert.match(errors[1].messages[0], /Invalid price/);
  assert.match(errors[2].messages[0], /Invalid cost/);
});

test("every required field exists in IMPORT_FIELDS", () => {
  const req = IMPORT_FIELDS.filter((f) => f.required).map((f) => f.key);
  assert.deepEqual(req, ["name", "price"]);
});

test("itemId maps from item_id / Item ID, and a plain 'Item' column stays the name", () => {
  // item_id → itemId (norm collapses the underscore to a space → "item id")
  const m1 = suggestMapping(["item_id", "Name", "Price"]);
  assert.equal(m1.itemId, 0);
  assert.equal(m1.name, 1);
  assert.equal(m1.price, 2);
  // A column literally called "Item" is the product name, not the Item ID —
  // exact-match-first must stop the itemId field's contains test from stealing it.
  const m2 = suggestMapping(["Item", "Price"]);
  assert.equal(m2.name, 0);
  assert.equal(m2.itemId, -1);
  // "Item ID" + "Item" together: ID claims the exact one, name claims the plain one.
  const m3 = suggestMapping(["Item", "Item ID", "Price"]);
  assert.equal(m3.name, 0);
  assert.equal(m3.itemId, 1);
  assert.equal(m3.price, 2);
});

test("applyMapping reads the itemId column", () => {
  const rows = applyMapping([["A-100", "Pepsi", "5"], ["", "Water", "2"]], { itemId: 0, name: 1, price: 2 });
  assert.equal(rows[0].itemId, "A-100");
  assert.equal(rows[1].itemId, ""); // blank cell → blank itemId
});

test("norm collapses underscores/hyphens so item_id and item-id both match 'item id'", () => {
  assert.equal(norm("item_id"), "item id");
  assert.equal(norm("Item-ID"), "item id");
});

test("name requirement is satisfied by EITHER English name or Arabic nameAr", () => {
  assert.equal(mappingComplete({ name: 0, price: 1 }), true);   // English only
  assert.equal(mappingComplete({ nameAr: 0, price: 1 }), true); // Arabic only
  assert.equal(mappingComplete({ price: 1 }), false);           // no name at all
  assert.equal(mappingComplete({ name: 0, nameAr: 2, price: 1 }), true); // both
});

test("validateRows accepts a row with only an Arabic name", () => {
  const { valid, errors } = validateRows([
    { name: "", nameAr: "ماء", price: "2" },   // Arabic only → valid
    { name: "", nameAr: "", price: "2" },        // no name → error
  ]);
  assert.equal(valid.length, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0].messages[0], /Missing name/);
});
