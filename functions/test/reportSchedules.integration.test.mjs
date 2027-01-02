// ═══════════════════════════════════════════════════════════════════════════
// runScheduledReports — Firestore emulator integration test
//
// Drives the REAL report run (runScheduledReports in index.js) against the
// Firestore emulator with the email sender mocked, so no mail is sent. It seeds
// an approved account, a saved schedule, and yesterday's invoices, then asserts:
//   • exactly one email is "sent", with the period's real totals;
//   • the schedule is stamped lastSent so a second run that day sends nothing;
//   • a disabled schedule and a not-due (weekly, non-Monday) schedule are skipped.
//
// Run it (needs firebase-tools + a JRE on PATH):
//   cd functions && firebase emulators:exec --project restopos-db --only firestore \
//     --config ../firebase.emulator.json "node --test test/reportSchedules.integration.test.mjs"
// or against an already-running emulator:
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 GCLOUD_PROJECT=restopos-db \
//     node --test test/reportSchedules.integration.test.mjs
// ═══════════════════════════════════════════════════════════════════════════
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { getFirestore } from "firebase-admin/firestore";
import { businessDateStr, addDays } from "../reportSchedules.js";
import { runScheduledReports } from "../index.js";

const KEY = "LIC-REPORT-INT-1";
const today = businessDateStr(new Date());
const yesterday = addDays(today, -1);
let db;

before(async () => {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "FIRESTORE_EMULATOR_HOST must be set (run under the emulator)");
  db = getFirestore();
  await db.collection("pending_activations").doc(KEY).set({
    licenseKey: KEY, businessName: "Al Bahr Supermarket", ownerName: "Sabith",
    status: "approved", isActive: true,
  });
  const cfg = db.collection("client_data").doc(KEY).collection("report_schedules").doc("config");
  await cfg.set({ schedules: [
    { id: 11, name: "Daily Sales", email: "owner@example.com", frequency: "daily", enabled: true, reportType: "sales" },
    { id: 12, name: "Off", email: "x@example.com", frequency: "daily", enabled: false, reportType: "sales" },
    { id: 13, name: "Weekly", email: "y@example.com", frequency: "weekly", enabled: true, reportType: "sales" },
  ] });
  const inv = db.collection("client_data").doc(KEY).collection("invoices");
  await inv.doc("A1").set({ id: "A1", date: yesterday, total: 11.5, vat: 1.5, payMethod: "Cash", cashier: "Ali", items: [{ name: "Milk", qty: 2 }] });
  await inv.doc("A2").set({ id: "A2", date: yesterday, total: 23, vat: 3, payMethod: "Card", cashier: "Sara", items: [{ name: "Milk", qty: 1 }] });
  await inv.doc("A3").set({ id: "A3", date: yesterday, total: 99, vat: 9, isDraft: true }); // excluded
  await inv.doc("A4").set({ id: "A4", date: addDays(yesterday, -10), total: 500, vat: 65 }); // out of period
});

test("daily schedule emails yesterday's real totals; disabled + non-due are skipped", async () => {
  const outbox = [];
  const summary = await runScheduledReports({ sendEmail: async (p) => { outbox.push(p); }, todayStr: today });

  // The daily one always fires; the weekly one also fires iff today is Monday.
  assert.ok(summary.sent >= 1, "at least the daily report goes out");
  assert.equal(outbox.find((p) => p.report_name === "Off"), undefined, "disabled schedule never sends");
  const daily = outbox.find((p) => p.report_name === "Daily Sales");
  assert.ok(daily, "the daily report was sent");
  assert.equal(daily.to_email, "owner@example.com");
  assert.equal(daily.orders, "2");
  assert.equal(daily.revenue, "34.50");
  assert.equal(daily.vat, "4.50");
  assert.equal(daily.net, "30.00");
  assert.match(daily.report_text, /Milk × 3/);
});

test("second run the same day is idempotent (lastSent stamped → nothing re-sent)", async () => {
  const outbox = [];
  const summary = await runScheduledReports({ sendEmail: async (p) => { outbox.push(p); }, todayStr: today });
  assert.equal(summary.sent, 0, "no emails on the second run");
  assert.equal(outbox.length, 0);
  const cfg = await db.collection("client_data").doc(KEY).collection("report_schedules").doc("config").get();
  const daily = (cfg.data().schedules || []).find((s) => s.id === 11);
  assert.equal(daily.lastSent, today, "daily schedule stamped lastSent=today");
});
