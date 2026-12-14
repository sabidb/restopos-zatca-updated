import { test } from "node:test";
import assert from "node:assert/strict";
import { isAppRefund, branchLabel, appOrderRows, appBranches, summariseAppOrders, tillState } from "./appOrders.js";

const recs = [
  { id: "A1", source: "external_api", type: "sale", date: "2026-12-14", time: "10:00:00", total: 57.5, vat: 7.5, branchId: "RUH01", tillId: "T1" },
  { id: "A2", source: "external_api", type: "sale", date: "2026-12-14", time: "12:30:00", total: 115, vat: 15, branchId: "JED01", tillId: "T2" },
  { id: "C1", source: "external_api", type: "refund", date: "2026-12-14", time: "13:00:00", total: -23, vat: -3, branchId: "RUH01", tillId: "T1" },
  { id: "A3", source: "external_api", type: "sale", date: "2026-12-13", time: "23:00:00", total: 46, vat: 6 },
  { id: "P1", type: "sale", date: "2026-12-14", time: "11:00:00", total: 999, vat: 130 }, // a till sale, not an app order
];

test("refund detection and branch labels", () => {
  assert.equal(isAppRefund(recs[2]), true);
  assert.equal(isAppRefund(recs[0]), false);
  assert.equal(isAppRefund(recs[4]), false);
  assert.equal(branchLabel(recs[1]), "JED01 / T2");
  assert.equal(branchLabel(recs[3]), "Main");
  assert.equal(branchLabel({ branchId: "X" }), "X / T1");
});

test("rows: app records only, newest first, filterable by day and branch", () => {
  assert.deepEqual(appOrderRows(recs).map((r) => r.id), ["C1", "A2", "A1", "A3"]);
  assert.deepEqual(appOrderRows(recs, { date: "2026-12-14", branchId: "RUH01" }).map((r) => r.id), ["C1", "A1"]);
  assert.deepEqual(appOrderRows(recs, { branchId: "Main" }).map((r) => r.id), ["A3"]);
  assert.deepEqual(appBranches(recs), ["Main", "JED01", "RUH01"]);
});

test("summary nets refunds out and never counts till sales", () => {
  const s = summariseAppOrders(appOrderRows(recs, { date: "2026-12-14" }));
  assert.equal(s.orders, 2);
  assert.equal(s.refunds, 1);
  assert.equal(s.gross, 172.5);
  assert.equal(s.refunded, 23);
  assert.equal(s.net, 149.5);
  assert.equal(s.vat, 19.5);
  assert.deepEqual(s.byBranch, [{ branchId: "JED01", orders: 1, net: 115 }, { branchId: "RUH01", orders: 1, net: 34.5 }]);
  assert.equal(summariseAppOrders(recs).gross, 218.5, "P1 (a till sale) is excluded");
});

test("till state labels", () => {
  assert.equal(tillState({ productionReady: true }).label, "Live");
  assert.equal(tillState({ onboardingInProgress: true }).label, "Setting up");
  assert.equal(tillState({ complianceFailed: true }).label, "Setup failed");
  assert.equal(tillState({}).label, "Not set up");
});
