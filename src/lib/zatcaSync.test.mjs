import { test } from "node:test";
import assert from "node:assert/strict";
import { outcomeOf, mergeDeviceStatus, statusFromPreflight, unconfirmedInvoices, reconcile, pruneQueue, isSignedQR, setupReminder, withinMs, zatcaLine, zatcaLineTax, zatcaIssueTime } from "./zatcaSync.js";

const inv = (n, extra = {}) => ({ invoice_number: `INV-AAAAAA-${n}`, timestamp: "2026-12-20T10:00:00.000Z", icv: 1000 + n, ...extra });
const ctx = { activatedAt: "2026-12-01T00:00:00.000Z", devicePrefix: "AAAAAA" };

test("a till that never did the setup learns it from the service", () => {
  const s = mergeDeviceStatus(null, { productionReady: true, environment: "production", setupStep: "done", activatedAt: ctx.activatedAt });
  assert.equal(s.productionReady, true);
  assert.equal(s.activatedAt, ctx.activatedAt);
  assert.equal(setupReminder(s), null);
});

test("a till that wrongly believes it is active is corrected, keeping its own fields", () => {
  const s = mergeDeviceStatus({ productionReady: true, activatedAt: "x", branchName: "Main" }, { productionReady: false, environment: "production", setupStep: "otp" });
  assert.equal(s.productionReady, false);
  assert.equal(s.activatedAt, null);
  assert.equal(s.branchName, "Main");
  assert.match(setupReminder(s), /OTP/);
  assert.match(setupReminder(s, "ar"), /OTP/);
});

test("only this device's own, post-activation, unreported invoices are asked about", () => {
  const list = [
    inv(1), inv(2, { zatca_reported: true }), inv(3, { timestamp: "2026-11-01T00:00:00.000Z" }),
    { ...inv(4), invoice_number: "INV-BBBBBB-4" }, inv(5, { trial_simulated: true }),
  ];
  assert.deepEqual(unconfirmedInvoices(list, ctx).map((i) => i.icv), [1001]);
  assert.deepEqual(unconfirmedInvoices(list, { ...ctx, activatedAt: null }), []);
});

test("the service's answers are applied; what it never saw is queued from issue time", () => {
  const invoices = [inv(1), inv(2), inv(3), inv(4), inv(5, { is_b2b: true })];
  const queue = [{ invoice_number: invoices[0].invoice_number, status: "failed", queued_at: "q" }];
  const r = reconcile({
    invoices, queue, asked: invoices,
    answers: {
      [invoices[0].invoice_number]: { status: "reported", icv: 7, qr: "QR7" },
      [invoices[1].invoice_number]: { status: "reporting_failed", icv: 8, qr: "QR8", error: "BR-KSA-1" },
      [invoices[2].invoice_number]: { status: "reporting_queued", icv: 9, qr: "QR9" },
      [invoices[4].invoice_number]: { status: "clearance_failed", icv: 10 },
    },
  });
  assert.equal(r.invoices[0].zatca_reported, true);
  assert.equal(r.invoices[0].icv, 7);
  assert.equal(r.invoices[0].signed_qr_string, "QR7");
  assert.equal(r.invoices[1].zatca_rejected, true);
  assert.equal(r.invoices[1].zatca_error, "BR-KSA-1");
  assert.equal(r.invoices[2].zatca_pending_report, true);
  assert.equal(r.queue[0].status, "reported");
  assert.deepEqual(r.queue.slice(1).map((q) => [q.invoice_number, q.status, q.queued_at]), [
    [invoices[1].invoice_number, "rejected", invoices[1].timestamp],
    [invoices[3].invoice_number, "pending", invoices[3].timestamp],
    [invoices[4].invoice_number, "pending", invoices[4].timestamp],
  ]);
  assert.equal(r.backfilled, 2);
});

test("an older answer never undoes a report that landed meanwhile", () => {
  const stale = inv(1);
  const r = reconcile({ invoices: [{ ...stale, zatca_reported: true }], queue: [], asked: [stale], answers: { [stale.invoice_number]: { status: "pending", icv: 5 } } });
  assert.equal(r.invoices[0].zatca_reported, true);
});

test("an uncleared B2B invoice is never treated as handled", () => {
  assert.equal(outcomeOf("pending", true), null);
  assert.equal(outcomeOf("clearance_failed", true), null);
  assert.equal(outcomeOf("cleared", true), "reported");
});

test("old sent entries are pruned; anything unsent is kept however old", () => {
  const now = Date.parse("2026-12-20T00:00:00Z");
  const old = "2026-11-01T00:00:00Z", recent = "2026-12-19T00:00:00Z";
  const kept = pruneQueue([
    { invoice_number: 1, status: "reported", sent_at: old }, { invoice_number: 2, status: "reported", sent_at: recent },
    { invoice_number: 3, status: "failed", queued_at: old }, { invoice_number: 4, status: "rejected", queued_at: old },
  ], now);
  assert.deepEqual(kept.map((q) => q.invoice_number), [2, 3, 4]);
});

test("a receipt may only say Phase 2 when the QR carries the signature", () => {
  const tlv = (n) => Buffer.concat(Array.from({ length: n }, (_, i) => Buffer.from([i + 1, 3, 65, 66, 67]))).toString("base64");
  assert.equal(isSignedQR(tlv(5)), false);
  assert.equal(isSignedQR(tlv(9)), true);
  for (const bad of ["", null, "not base64!!", "AAAA"]) assert.equal(isSignedQR(bad), false);
});

test("the wait for a signed QR is bounded and never throws", async () => {
  assert.equal(await withinMs(Promise.resolve(5), 50), 5);
  assert.equal(await withinMs(Promise.reject(new Error("offline")), 50), null);
  const t = Date.now();
  assert.equal(await withinMs(new Promise(() => {}), 30), null);
  assert.ok(Date.now() - t < 500);
});

test("a zero-rated product reaches ZATCA as zero-rated, with its reason", () => {
  const line = zatcaLine({ id: 1, name: "Panadol", price: 20, qty: 2, stock: 5, taxCategory: "Z", taxExemptionReasonCode: "VATEX-SA-35" });
  assert.deepEqual(zatcaLineTax(line), { tax_exclusive_price: 20, VAT_percent: 0, tax_category: "Z", tax_exemption_code: "VATEX-SA-35", tax_exemption_reason: "Medicines and medical equipment" });
  assert.equal(zatcaLineTax(zatcaLine({ name: "x", price: 1, qty: 1, taxCategory: "O" })).tax_exemption_code, "VATEX-SA-OOS");
});
test("an ordinary line is unchanged", () => {
  assert.deepEqual(zatcaLine({ id: 1, name: "Milk", price: 11.5, qty: 1, taxCategory: "S" }), { name: "Milk", price: 11.5, qty: 1 });
  assert.equal(zatcaLineTax({ price: 11.5 }).VAT_percent, 0.15);
});
test("a sale after midnight in Riyadh is dated that day", () => {
  assert.deepEqual(zatcaIssueTime("2026-12-31T22:30:05.000Z"), { issue_date: "2027-01-01", issue_time: "01:30:05" });
});

test("a server without device-status: preflight switches a second till on, never off", () => {
  const now = "2027-01-02T02:00:00.000Z";
  const old = { environment: "production", ready: true, egs: { onboarded: true, productionReady: true } };
  const s = mergeDeviceStatus(null, statusFromPreflight(null, old, now));
  assert.equal(s.productionReady, true);
  assert.equal(s.activatedAt, now);
  assert.equal(setupReminder(s), null);
  // The till that did the activation keeps its own, earlier time.
  assert.equal(statusFromPreflight({ productionReady: true, activatedAt: "2027-01-02T01:00:00.000Z" }, old, now).activatedAt, "2027-01-02T01:00:00.000Z");
  // A failed attempt's timestamp is not an activation time.
  assert.equal(statusFromPreflight({ productionReady: false, activatedAt: "2026-01-01T00:00:00.000Z" }, old, now).activatedAt, now);
  for (const bad of [null, {}, { error: "Not authorized for this license." }, { environment: "production", egs: { productionReady: false } }])
    assert.equal(statusFromPreflight(null, bad, now), null);
  // Once the server is updated its real activation time replaces ours.
  assert.equal(mergeDeviceStatus(s, { productionReady: true, environment: "production", activatedAt: "2027-01-02T00:30:00.000Z" }).activatedAt, "2027-01-02T00:30:00.000Z");
});
