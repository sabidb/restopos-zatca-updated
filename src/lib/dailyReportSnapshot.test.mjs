// Tests for src/lib/dailyReportSnapshot.js — run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReportSnapshot } from "./dailyReportSnapshot.js";

const license = { businessName: "Test Mart", vatNumber: "300000000000003", crNumber: "1010", address: "Riyadh", branchName: "Main" };

// A completed sale on the target day (VAT-inclusive totals, as the POS stores).
const sale = (id, total, vat, payMethod = "Cash", date = "2026-12-31") => ({
  id, date, total, vat, discount: 0, payMethod, status: "completed",
  items: [{ category: "Grocery", qty: 1, price: total, name: "x" }],
});

// A purchase document (VAT-exclusive lines; computePurchaseInvoice totals it).
const purchase = (id, net, { docType = "invoice", date = "2026-12-31", eInvoice = true, invNo = "INV-1" } = {}) => ({
  id, docType, invoiceDate: date, supplierName: "ACME", supplierInvoiceNo: invNo,
  supplierVatNumber: "300000000000003", hasValidEInvoice: eInvoice,
  lines: [{ name: "stuff", qty: 1, unitCost: net, rate: 0.15 }],
});

test("requires a valid date", () => {
  assert.throws(() => buildReportSnapshot({}, {}), /valid business date/);
  assert.throws(() => buildReportSnapshot({}, { from: "bad" }), /valid business date/);
});

test("single-day snapshot carries sales, VAT and a line-level purchase register", () => {
  const sales = [sale("s1", 115, 15), sale("s2", 230, 30, "Card")];
  const purchaseDocs = [purchase("p1", 100, { invNo: "INV-100" }), purchase("p2", 200, { invNo: "INV-200", eInvoice: false })];
  const snap = buildReportSnapshot({ sales, purchaseDocs, expenses: [], license }, { from: "2026-12-31", to: "2026-12-31", appVersion: "v29.25.0" });

  assert.equal(snap.meta.businessDate, "2026-12-31");
  assert.equal(snap.meta.currency, "SAR");
  assert.equal(snap.identity.businessName, "Test Mart");

  // Sales
  assert.equal(snap.sales.orderCount, 2);
  assert.equal(snap.sales.revenue, 345);
  assert.equal(snap.sales.vat, 45);
  assert.equal(snap.sales.payBreakdown.Cash, 115);
  assert.equal(snap.sales.payBreakdown.Card, 230);

  // Purchase register: one row per document, with invoice number + amounts.
  assert.equal(snap.purchases.rows.length, 2);
  const byNo = Object.fromEntries(snap.purchases.rows.map((r) => [r.supplierInvoiceNo, r]));
  assert.equal(byNo["INV-100"].net, 100);
  assert.equal(byNo["INV-100"].vat, 15);
  assert.equal(byNo["INV-100"].gross, 115);
  assert.equal(snap.purchases.totals.invoices, 2);
  assert.equal(snap.purchases.totals.net, 300);

  // Recoverable split: only the e-invoice-backed bill (INV-100) is recoverable.
  assert.equal(snap.vat.recoverableVat, 15);
  assert.equal(snap.vat.nonRecoverableVat, 30);
  // Net VAT = output 45 − recoverable 15 = 30.
  assert.equal(snap.vat.netVat, 30);
});

test("credit notes subtract (signed) in the register rows and totals", () => {
  const purchaseDocs = [
    purchase("p1", 100, { invNo: "INV-1" }),
    purchase("p2", 40, { docType: "credit_note", invNo: "CN-1" }),
  ];
  const snap = buildReportSnapshot({ sales: [], purchaseDocs, expenses: [], license }, { from: "2026-12-31", to: "2026-12-31" });
  const cn = snap.purchases.rows.find((r) => r.docType === "credit_note");
  assert.ok(cn.net < 0, "credit note net should be negative");
  assert.equal(snap.purchases.totals.creditNotes, 1);
  assert.equal(snap.purchases.totals.invoices, 1);
  // net payable = 100 − 40 = 60
  assert.equal(snap.purchases.totals.net, 60);
});

test("only in-period data is included", () => {
  const sales = [sale("s1", 115, 15, "Cash", "2026-12-31"), sale("s2", 999, 130, "Cash", "2026-12-30")];
  const purchaseDocs = [purchase("p1", 100, { date: "2026-12-31" }), purchase("p2", 500, { date: "2026-12-29", invNo: "OLD" })];
  const expenses = [{ date: "2026-12-31", amount: 50, category: "Misc" }, { date: "2026-12-01", amount: 999, category: "Old" }];
  const snap = buildReportSnapshot({ sales, purchaseDocs, expenses, license }, { from: "2026-12-31", to: "2026-12-31" });
  assert.equal(snap.sales.orderCount, 1);
  assert.equal(snap.sales.revenue, 115);
  assert.equal(snap.purchases.rows.length, 1);
  assert.equal(snap.expenses.total, 50);
  assert.equal(snap.expenses.count, 1);
});

test("expense categories are grouped and summed", () => {
  const expenses = [
    { date: "2026-12-31", amount: 30, category: "Utilities" },
    { date: "2026-12-31", amount: 20, category: "Utilities" },
    { date: "2026-12-31", amount: 10, category: "Misc" },
  ];
  const snap = buildReportSnapshot({ sales: [], purchaseDocs: [], expenses, license }, { from: "2026-12-31", to: "2026-12-31" });
  assert.equal(snap.expenses.total, 60);
  const util = snap.expenses.byCategory.find((c) => c.category === "Utilities");
  assert.equal(util.amount, 50);
});

test("a range uses the period aggregation", () => {
  const sales = [sale("s1", 115, 15, "Cash", "2026-12-30"), sale("s2", 115, 15, "Cash", "2026-12-31")];
  const snap = buildReportSnapshot({ sales, purchaseDocs: [], expenses: [], license }, { from: "2026-12-30", to: "2026-12-31" });
  assert.equal(snap.meta.businessDate, ""); // range => no single date
  assert.equal(snap.sales.orderCount, 2);
  assert.equal(snap.sales.revenue, 230);
});
