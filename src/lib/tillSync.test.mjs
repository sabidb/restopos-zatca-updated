// Two tills, one catalogue — and the invoice history that no longer fills localStorage.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCloudChanges, mergeMissingFromCloud, compareCatalogues, sameProduct, watchCatalogueChanges, initCatalogueCloud } from "./catalogueCloud.js";
import { mergeInvoices, INVOICE_LIMIT, LS, __setStorageBackend } from "./storage.js";

const milk = { id: 1, name: "Milk", price: 5 }, rice = { id: 2, name: "Rice", price: 20 };

test("a price changed on another till replaces the old price even though the product count is equal", () => {
  const out = applyCloudChanges([milk, rice], [{ ...milk, price: 6, isDeleted: false }]);
  assert.equal(out[0].price, 6);
  assert.equal(out[1], rice);
});
test("an edit this till has not uploaded yet is not overwritten", () => {
  const mine = [{ ...milk, price: 7 }];
  assert.equal(applyCloudChanges(mine, [{ ...milk, price: 6 }], new Set(["1"])), mine);
});
test("deletes and new products arrive; an echo of our own data changes nothing", () => {
  assert.deepEqual(applyCloudChanges([milk, rice], [{ id: 1, isDeleted: true }, { id: 3, name: "Tea" }]).map(i => i.id), [2, 3]);
  const list = [milk];
  assert.equal(applyCloudChanges(list, [{ price: 5, name: "Milk", id: 1, isDeleted: false, updatedAt: "x" }]), list);
});
test("pulling missing products never rolls back local prices; an emptied till takes the cloud", () => {
  const cloud = [{ ...milk, price: 4 }, rice, { id: 3, name: "Tea" }];
  const out = mergeMissingFromCloud([{ ...milk, price: 6 }, rice], cloud);
  assert.deepEqual(out.map(i => [i.id, i.price]), [[1, 6], [2, 20], [3, undefined]]);
  assert.equal(mergeMissingFromCloud([], cloud), cloud);
});
test("compare lists real differences only, prices first", () => {
  const d = compareCatalogues([{ ...milk, nameAr: "x" }, { ...rice, price: 21 }, { id: 9 }], [milk, rice, { id: 3 }]);
  assert.deepEqual(d.different.map(x => [x.local.id, x.price]), [[2, true], [1, false]]);
  assert.deepEqual([d.onlyLocal[0].id, d.onlyCloud[0].id], [9, 3]);
  assert.ok(sameProduct({ ...milk, updatedAt: "a" }, { ...milk, updatedAt: "b", isDeleted: false }));
});
test("the watcher skips this till's unconfirmed echo and reports the newest server time", async () => {
  let fire; const got = [];
  class Timestamp { constructor(s, n) { this.seconds = s; this.nanoseconds = n; } }
  initCatalogueCloud({ db: {}, Timestamp, collection: () => ({}), where: (...a) => a, query: (_c, w) => w,
    onSnapshot: (q, cb) => { fire = cb; assert.equal(q[2].seconds, 880); return () => {}; },
    outbox: { all: async () => [] } });
  const stop = watchCatalogueChanges("LK", { s: 1000, n: 0 }, { onChanges: (c, cur) => got.push([c, cur]) });
  const ch = (d, pending) => ({ type: "modified", doc: { id: String(d.id), metadata: { hasPendingWrites: pending }, data: () => d } });
  fire({ docChanges: () => [ch({ ...milk, _syncedAt: null }, true), ch({ ...rice, _syncedAt: new Timestamp(1005, 7) }, false)] });
  await new Promise(r => setTimeout(r, 5));
  stop();
  assert.equal(got.length, 1);
  assert.deepEqual(got[0], [[rice], { s: 1005, n: 7 }]);
});
test("merging invoice copies keeps every invoice and never un-reports one", () => {
  const a = { invoice_number: "A", timestamp: "2027-01-01T00:00:00Z", zatca_reported: true };
  const b = { invoice_number: "B", timestamp: "2027-01-02T00:00:00Z" };
  const out = mergeInvoices([a], [{ ...a, zatca_reported: false }, b]);
  assert.deepEqual(out.map(i => [i.invoice_number, !!i.zatca_reported]), [["B", false], ["A", true]]);
  const many = Array.from({ length: INVOICE_LIMIT + 3 }, (_, i) => ({ invoice_number: "N" + i, timestamp: new Date(i * 1000).toISOString() }));
  const kept = mergeInvoices([], many);
  assert.equal(kept.length, INVOICE_LIMIT);
  assert.ok(!kept.some(i => i.invoice_number === "N0"));
});
test("a full till still remembers that ZATCA is activated, but does not pretend a sale was saved", () => {
  __setStorageBackend({ setItem() { const e = new Error("quota"); e.name = "QuotaExceededError"; throw e; } });
  assert.equal(LS.set("restopos_zatca_phase2_status", { productionReady: true }), false);
  assert.equal(LS.get("restopos_zatca_phase2_status").productionReady, true);
  LS.set("restopos_sales", [{ id: 1 }]);
  assert.equal(LS.get("restopos_sales"), null);
  __setStorageBackend(null);
});

test("big storage behaves like localStorage but keeps growing data out of it", async () => {
  const { makeBigStorage, joinCopies } = await import("./bigStorage.js");
  const m = new Map([["restopos_vno", "7"]]);
  const real = { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: k => m.delete(k), key: i => [...m.keys()][i] ?? null, get length() { return m.size; }, clear: () => m.clear() };
  const disk = new Map(), ls = makeBigStorage(real, new Map(), (k, v) => (v === null ? disk.delete(k) : disk.set(k, v)));
  ls.setItem("restopos_sales_2026-12", "[1]"); ls.setItem("restopos_sales", "[2]");
  assert.deepEqual([m.has("restopos_sales_2026-12"), m.get("restopos_sales"), disk.get("restopos_sales_2026-12")], [false, "[2]", "[1]"]);
  assert.deepEqual(Array.from({ length: ls.length }, (_, i) => ls.key(i)).sort(), ["restopos_sales", "restopos_sales_2026-12", "restopos_vno"]);
  ls.removeItem("restopos_sales_2026-12");
  assert.equal(ls.getItem("restopos_sales_2026-12"), null);
  assert.equal(disk.size, 0);
  const j = JSON.parse(joinCopies('[{"id":1,"updatedAt":"2"},{"id":2}]', '[{"id":1,"updatedAt":"1","old":1},{"id":3}]'));
  assert.deepEqual(j, [{ id: 1, updatedAt: "2" }, { id: 2 }, { id: 3 }]);
  assert.equal(joinCopies(null, "[9]"), "[9]");
});
