import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeRecordsById, isRecordArrayKey, resolveKeyOnRestore, collapseKey, isLocalFirstArrayKey } from "./syncMerge.js";

test("cloned-till collision: two DISTINCT sales sharing an id both survive", () => {
  // Two tills cloned from one device mint the same id for different sales. They
  // differ by createdAt (rung up at different instants). The old id-only union
  // dropped one (the lost-sale + decreasing-total bug); both must now survive.
  const tillA = [{ id: "INV-AB12-1", total: 100, createdAt: "2026-11-28T09:00:00.000Z" }];
  const tillB = [{ id: "INV-AB12-1", total: 40, createdAt: "2026-11-28T14:30:00.000Z" }];
  const m = mergeRecordsById(tillA, tillB);
  assert.equal(m.length, 2, "both distinct sales kept");
  assert.equal(m.reduce((s, r) => s + r.total, 0), 140, "total counts both, does not shrink to 40");
});

test("true duplicate copy (same id + createdAt) still collapses to newest", () => {
  const born = "2026-11-28T09:00:00.000Z";
  const local = [{ id: "INV-AB12-1", total: 100, createdAt: born, status: "completed", syncUpdatedAt: "2026-11-28T09:00:00.000Z" }];
  const cloud = [{ id: "INV-AB12-1", total: 100, createdAt: born, status: "voided", syncUpdatedAt: "2026-11-28T10:00:00.000Z" }];
  const m = mergeRecordsById(local, cloud);
  assert.equal(m.length, 1, "same sale, one row");
  assert.equal(m[0].status, "voided", "latest version wins");
});

test("collision fix is idempotent/stable across re-merges", () => {
  const a = { id: "X", total: 100, createdAt: "2026-11-28T09:00:00.000Z" };
  const b = { id: "X", total: 40, createdAt: "2026-11-28T14:30:00.000Z" };
  const once = mergeRecordsById([a], [b]);
  const twice = mergeRecordsById(once, once);
  assert.equal(twice.length, 2, "re-merging the merged array does not drop the loser");
});

test("collapseKey separates distinct createdAt, groups legacy no-createdAt by id", () => {
  assert.notEqual(collapseKey({ id: "X", createdAt: "a" }), collapseKey({ id: "X", createdAt: "b" }));
  assert.equal(collapseKey({ id: "X" }), collapseKey({ id: "X" }));
});

test("union keeps records unique to each side (no data loss)", () => {
  const local = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const cloud = [{ id: 4 }, { id: 5 }, { id: 6 }, { id: 7 }];
  const m = mergeRecordsById(local, cloud);
  assert.deepEqual(m.map((r) => r.id).sort(), [1, 2, 3, 4, 5, 6, 7]);
});

test("the old data-loss case: cloud longer no longer overwrites local", () => {
  // Regression guard for the bug this module fixes.
  const local = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const cloud = [{ id: "x" }, { id: "y" }, { id: "z" }, { id: "w" }];
  const m = mergeRecordsById(local, cloud);
  for (const id of ["a", "b", "c"]) assert.ok(m.some((r) => r.id === id), `${id} kept`);
  assert.equal(m.length, 7);
});

test("same id on both sides collapses to the newer (by updatedAt)", () => {
  const local = [{ id: 1, v: "old", updatedAt: "2026-01-01T00:00:00Z" }];
  const cloud = [{ id: 1, v: "new", updatedAt: "2026-02-01T00:00:00Z" }];
  assert.equal(mergeRecordsById(local, cloud)[0].v, "new");
  // and the reverse
  assert.equal(mergeRecordsById(cloud, local)[0].v, "new");
});

test("sales conflict uses date+time when no updatedAt", () => {
  const local = [{ id: 9, total: 10, date: "2026-11-01", time: "09:00" }];
  const cloud = [{ id: 9, total: 12, date: "2026-11-01", time: "17:00" }];
  assert.equal(mergeRecordsById(local, cloud)[0].total, 12);
});

test("records without id are all kept and de-duped", () => {
  const local = [{ name: "x" }];
  const cloud = [{ name: "x" }, { name: "y" }];
  const m = mergeRecordsById(local, cloud);
  assert.equal(m.filter((r) => r.name === "x").length, 1);
  assert.ok(m.some((r) => r.name === "y"));
});

test("empty / non-array inputs are safe", () => {
  assert.deepEqual(mergeRecordsById(null, null), []);
  assert.deepEqual(mergeRecordsById([{ id: 1 }], undefined).map((r) => r.id), [1]);
});

test("isRecordArrayKey covers sales, customers and monthly buckets", () => {
  assert.ok(isRecordArrayKey("restopos_sales"));
  assert.ok(isRecordArrayKey("restopos_customers"));
  assert.ok(isRecordArrayKey("restopos_sales_2026-11"));
  assert.ok(!isRecordArrayKey("restopos_company"));
  assert.ok(!isRecordArrayKey("restopos_invoice_format"));
});

test("resolveKeyOnRestore unions record keys and reports change", () => {
  const r = resolveKeyOnRestore("restopos_sales", [{ id: 1 }], [{ id: 2 }]);
  assert.equal(r.changed, true);
  assert.deepEqual(r.value.map((x) => x.id).sort(), [1, 2]);
  // no new records → no change
  const r2 = resolveKeyOnRestore("restopos_sales", [{ id: 1 }], [{ id: 1 }]);
  assert.equal(r2.changed, false);
});

test("resolveKeyOnRestore keeps local config unless cloud is newer", () => {
  const local = { a: 1 }, cloud = { a: 2 };
  assert.deepEqual(resolveKeyOnRestore("restopos_company", local, cloud, "2026-02-01T00:00:00Z", "2026-01-01T00:00:00Z").value, local);
  assert.deepEqual(resolveKeyOnRestore("restopos_company", local, cloud, "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z").value, cloud);
});


test("same-count sales merge detects updated totals and requests local persistence", () => {
  const local = [{ id: "sale-1", total: 100, updatedAt: "2026-11-27T10:00:00Z" }];
  const cloud = [{ id: "sale-1", total: 125, updatedAt: "2026-11-27T11:00:00Z" }];
  const result = resolveKeyOnRestore("restopos_sales", local, cloud);
  assert.equal(result.changed, true);
  assert.equal(result.value.length, 1);
  assert.equal(result.value[0].total, 125);
});

test("local wins when same-id records have equal or missing timestamps", () => {
  const local = [{ id: "sale-1", total: 120, date: "2026-11-27", time: "10:00" }];
  const cloud = [{ id: "sale-1", total: 100, date: "2026-11-27", time: "10:00" }];
  assert.equal(mergeRecordsById(local, cloud)[0].total, 120);
});

test("restopos_items is a local-first array key, not a record-union key", () => {
  assert.ok(isLocalFirstArrayKey("restopos_items"));
  assert.ok(!isRecordArrayKey("restopos_items"));
  assert.ok(!isLocalFirstArrayKey("restopos_sales"));
});

test("catalogue restore: a stale/empty cloud blob never wipes a live local catalogue", () => {
  // The reported bug: large (supermarket) catalogue can't blob-sync (>350KB), so
  // the cloud blob is empty/stale. On every boot the restore must KEEP local.
  const local = [{ id: "p1" }, { id: "p2" }, { id: "p3" }];
  const emptyCloud = [];
  const r = resolveKeyOnRestore("restopos_items", local, emptyCloud, null, "2026-12-11T00:00:00Z");
  assert.equal(r.changed, false);
  assert.deepEqual(r.value, local);

  // Even a smaller NON-empty stale cloud blob must not shrink the live local list.
  const staleCloud = [{ id: "p1" }];
  const r2 = resolveKeyOnRestore("restopos_items", local, staleCloud, null, "2026-12-11T00:00:00Z");
  assert.equal(r2.changed, false);
  assert.equal(r2.value.length, 3);
});

test("catalogue restore: a fresh/empty device is still seeded from the cloud blob", () => {
  const cloud = [{ id: "p1" }, { id: "p2" }];
  const r = resolveKeyOnRestore("restopos_items", [], cloud, null, "2026-12-11T00:00:00Z");
  assert.equal(r.changed, true);
  assert.deepEqual(r.value, cloud);
  // Nothing anywhere → no change.
  const r2 = resolveKeyOnRestore("restopos_items", [], [], null, null);
  assert.equal(r2.changed, false);
  assert.deepEqual(r2.value, []);
});

test("catalogue restore: deleted products are NOT resurrected (no union)", () => {
  // Union would bring p2 back from the cloud after the user deleted it locally.
  const localAfterDelete = [{ id: "p1" }];
  const cloudWithDeleted = [{ id: "p1" }, { id: "p2" }];
  const r = resolveKeyOnRestore("restopos_items", localAfterDelete, cloudWithDeleted, null, "2026-12-11T00:00:00Z");
  assert.equal(r.value.length, 1);
  assert.equal(r.value[0].id, "p1");
});
