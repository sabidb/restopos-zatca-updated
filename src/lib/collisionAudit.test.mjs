import test from "node:test";
import assert from "node:assert/strict";
import { parseInvoiceId, financialFingerprint, detectCollisions, detectSequenceGaps, reconcile } from "./collisionAudit.js";

const sale = (id, total, vat, extra = {}) => ({ id, total, vat, date: "2026-11-20", status: "completed", ...extra });

test("parseInvoiceId reads sale and draft ids", () => {
  assert.deepEqual(parseInvoiceId("INV-ABC123-5"), { kind: "sale", prefix: "ABC123", vno: 5 });
  assert.deepEqual(parseInvoiceId("D-ABC123-5A"), { kind: "draft", prefix: "ABC123", vno: 5 });
  assert.equal(parseInvoiceId("garbage"), null);
});

test("fingerprint differs on different money, matches on identical content", () => {
  assert.notEqual(financialFingerprint(sale("x", 115, 15)), financialFingerprint(sale("x", 23, 3)));
  assert.equal(financialFingerprint(sale("x", 115, 15)), financialFingerprint(sale("x", 115, 15)));
});

test("detectCollisions finds same-id different-content across tills, ignores identical copies", () => {
  const tillA = { name: "tillA", sales: [sale("INV-ABC-5", 115, 15), sale("INV-ABC-6", 20, 2.61)] };
  const tillB = { name: "tillB", sales: [sale("INV-ABC-5", 23, 3), sale("INV-ABC-6", 20, 2.61)] }; // INV-ABC-5 is a DIFFERENT sale
  const cols = detectCollisions([tillA, tillB]);
  assert.equal(cols.length, 1);
  assert.equal(cols[0].id, "INV-ABC-5");
  assert.equal(cols[0].versions.length, 2);
  assert.deepEqual(cols[0].versions.map(v => v.total).sort((a,b)=>a-b), [23, 115]);
  // INV-ABC-6 identical on both tills → NOT a collision
});

test("no false collision when the cloud holds the merge-winner and a till holds the same winner", () => {
  const cloud = { name: "cloud", sales: [sale("INV-ABC-5", 115, 15)] };
  const till = { name: "till", sales: [sale("INV-ABC-5", 115, 15)] };
  assert.equal(detectCollisions([cloud, till]).length, 0);
});

test("detectSequenceGaps flags missing invoice numbers per prefix", () => {
  const sales = [sale("INV-ABC-1", 10, 1.3), sale("INV-ABC-2", 10, 1.3), sale("INV-ABC-4", 10, 1.3), sale("INV-XYZ-1", 5, 0.65)];
  const gaps = detectSequenceGaps([{ name: "cloud", sales }]);
  const abc = gaps.find(g => g.prefix === "ABC");
  assert.deepEqual(abc.missing, [3]);
  assert.equal(abc.missingCount, 1);
});

test("reconcile preserves BOTH collided sales, re-id'ing the loser, no recalculation", () => {
  const tillA = { name: "tillA", sales: [sale("INV-ABC-5", 115, 15, { items: [{ name: "Burger", price: 115, qty: 1 }] })] };
  const tillB = { name: "tillB", sales: [sale("INV-ABC-5", 23, 3, { items: [{ name: "Juice", price: 23, qty: 1 }], syncUpdatedAt: "2026-11-21T00:00:00Z" })] };
  const { sales, audit } = reconcile([tillA, tillB]);
  // both survive
  assert.equal(sales.length, 2);
  const original = sales.find(s => s.id === "INV-ABC-5");
  const rec = sales.find(s => s.id === "INV-ABC-5-REC2");
  assert.ok(original && rec);
  // newest version (tillB, has syncUpdatedAt) keeps original id; older reinstated
  assert.equal(original.total, 23);
  assert.equal(rec.total, 115);
  // totals/vat preserved verbatim — nothing recalculated
  assert.equal(rec.vat, 15);
  assert.equal(rec._recovery.recoveredFrom, "INV-ABC-5");
  assert.equal(audit.counts.collidedIds, 1);
  assert.equal(audit.counts.salesReinstated, 1);
  assert.deepEqual(audit.reinstated[0].sources, ["tillA"]);
});

test("reconcile is a plain union when there are no collisions", () => {
  const a = { name: "a", sales: [sale("INV-ABC-1", 10, 1.3), sale("INV-ABC-2", 20, 2.61)] };
  const b = { name: "b", sales: [sale("INV-ABC-2", 20, 2.61), sale("INV-ABC-3", 30, 3.91)] };
  const { sales, audit } = reconcile([a, b]);
  assert.equal(sales.length, 3); // 1,2,3 — 2 deduped
  assert.equal(audit.counts.collidedIds, 0);
  assert.equal(audit.counts.salesReinstated, 0);
});

test("records with no id are kept (never dropped), deduped by content", () => {
  const a = { name: "a", sales: [{ total: 5, vat: 0.65, date: "2026-11-20" }, { total: 5, vat: 0.65, date: "2026-11-20" }] };
  const { sales } = reconcile([a]);
  assert.equal(sales.length, 1); // identical no-id rows collapse
});
