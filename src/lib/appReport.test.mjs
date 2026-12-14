import { test } from "node:test";
import assert from "node:assert/strict";
import { presetRange, rangeProblem, csvCell, transactionsCsv, branchCsv, statusAlerts, signedTotals, shiftDay } from "./appReport.js";

test("presets are inclusive Riyadh days", () => {
  assert.deepEqual(presetRange("today", "2026-12-14"), { from: "2026-12-14", to: "2026-12-14" });
  assert.deepEqual(presetRange("yesterday", "2026-03-01"), { from: "2026-02-28", to: "2026-02-28" });
  assert.deepEqual(presetRange("7d", "2026-12-14"), { from: "2026-12-08", to: "2026-12-14" });
  assert.deepEqual(presetRange("month", "2026-12-14"), { from: "2026-12-01", to: "2026-12-14" });
  assert.deepEqual(presetRange("30d", "2026-01-10"), { from: "2025-12-12", to: "2026-01-10" });
  assert.equal(presetRange("custom", "2026-12-14"), null);
  assert.equal(shiftDay("2024-03-01", -1), "2024-02-29");
});

test("range problems match the service limits", () => {
  assert.equal(rangeProblem("2026-12-01", "2026-12-14"), null);
  assert.match(rangeProblem("2026-12-15", "2026-12-14"), /after/);
  assert.match(rangeProblem("", "2026-12-14"), /both/);
  assert.equal(rangeProblem("2026-01-01", "2026-04-02"), null); // 92 days
  assert.match(rangeProblem("2026-01-01", "2026-04-03"), /92/);
});

test("csv cells neutralise formulas but keep negative numbers numeric", () => {
  assert.equal(csvCell("=HYPERLINK(\"x\")"), "\"'=HYPERLINK(\"\"x\"\")\"");
  assert.equal(csvCell("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(csvCell("-10.00"), "-10.00");
  assert.equal(csvCell("-5"), "-5");
  assert.equal(csvCell("-cmd"), "'-cmd");
  assert.equal(csvCell("a,b"), "\"a,b\"");
  assert.equal(csvCell(null), "");
});

test("refunds export as negative amounts", () => {
  const csv = transactionsCsv([
    { createdAt: "2026-12-14T08:00:00Z", serialNumber: "INV-1", documentType: "invoice", branchId: "RUH01", tillId: "T1", totals: { net: 100, vat: 15, total: 115 }, payMethod: "Card", submissionStatus: "reported", invoiceUrl: "https://x/i/a" },
    { createdAt: "2026-12-14T09:00:00Z", serialNumber: "CN-1", documentType: "credit_note", branchId: "RUH01", tillId: "T1", totals: { net: 10, vat: 1.5, total: 11.5 } },
    { createdAt: "2026-12-14T10:00:00Z", serialNumber: "OLD-1", documentType: "invoice" },
  ]);
  const lines = csv.replace(/^﻿/, "").split("\n");
  assert.equal(lines.length, 4);
  assert.equal(lines[1], "2026-12-14T08:00:00Z,INV-1,Invoice,RUH01,T1,,Card,100.00,15.00,115.00,reported,https://x/i/a");
  assert.equal(lines[2], "2026-12-14T09:00:00Z,CN-1,Refund,RUH01,T1,,,-10.00,-1.50,-11.50,,");
  assert.equal(lines[3], "2026-12-14T10:00:00Z,OLD-1,Invoice,,,,,,,,,");
  assert.equal(signedTotals({ documentType: "invoice" }), null);
});

test("branch csv and status alerts", () => {
  const csv = branchCsv([{ key: "RUH01", documents: 3, sales: 2, refunds: 1, net: 290, vat: 43.5, total: 333.5 }]);
  assert.equal(csv.split("\n")[1], "RUH01,3,2,1,290.00,43.50,333.50");
  assert.deepEqual(statusAlerts({ reported: 4, reporting_failed: 1, clearance_rejected: 2, reporting_queued: 3, pending: 1 }), { failed: 3, waiting: 4 });
  assert.deepEqual(statusAlerts(undefined), { failed: 0, waiting: 0 });
});
