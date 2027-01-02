// GENERATED from src/lib/dailyReport.js — do not edit. Run: npm run build:report-engine

// src/lib/tax.js
var VAT_RATE = 0.15;
var VAT_INCLUSIVE_FACTOR = 15 / 115;
var zatcaRound = (v, dp = 2) => {
  const f = Math.pow(10, dp);
  return Math.floor((Number(v) || 0) * f + 0.5) / f;
};
var zr2 = (v) => zatcaRound(v, 2);
var vatFromInclusiveRaw = (inclusive) => (Number(inclusive) || 0) * VAT_INCLUSIVE_FACTOR;

// src/lib/purchases.js
var num = (v, fallback = 0) => {
  const n = parseFloat(String(v ?? "").trim());
  return Number.isFinite(n) ? n : fallback;
};
function normInvoiceNo(v) {
  return String(v ?? "").trim().toUpperCase().replace(/[\s\-/\\.]+/g, "");
}
function normDocType(v) {
  return v === "credit_note" ? "credit_note" : "invoice";
}
function computeLine(line = {}) {
  const qty = num(line.qty, 0);
  const unitCost = num(line.unitCost, 0);
  const rate = line.rate === 0 || line.rate === "0" ? 0 : num(line.rate, VAT_RATE);
  const net = zr2(qty * unitCost);
  const vat = zr2(net * rate);
  const gross = zr2(net + vat);
  return { ...line, qty, unitCost, rate, net, vat, gross };
}
function computePurchaseInvoice(inv = {}) {
  const lines = (Array.isArray(inv.lines) ? inv.lines : []).map(computeLine);
  const hasLines = lines.some((l) => l.qty > 0 || l.net > 0 || l.vat > 0);
  const amount = num(inv.totalAmount, 0);
  const amountRate = inv.amountRate === 0 || inv.amountRate === "0" ? 0 : num(inv.amountRate, VAT_RATE);
  let subtotal, vatAmount, total;
  if (!hasLines && amount > 0) {
    if (inv.amountInclVat === false) {
      subtotal = zr2(amount);
      vatAmount = zr2(amount * amountRate);
      total = zr2(subtotal + vatAmount);
    } else {
      total = zr2(amount);
      vatAmount = zr2(total * amountRate / (1 + amountRate));
      subtotal = zr2(total - vatAmount);
    }
  } else {
    subtotal = zr2(lines.reduce((s, l) => s + l.net, 0));
    vatAmount = zr2(lines.reduce((s, l) => s + l.vat, 0));
    total = zr2(subtotal + vatAmount);
  }
  return {
    ...inv,
    docType: normDocType(inv.docType),
    // Amount-only quick-entry fields (null/defaults when a line-item invoice).
    totalAmount: amount > 0 ? zr2(amount) : null,
    amountInclVat: inv.amountInclVat !== false,
    amountRate,
    supplierId: inv.supplierId ?? null,
    supplierName: String(inv.supplierName ?? "").trim(),
    // Supplier tax identity captured at entry time — kept on the document so the
    // input-VAT record carries the supplier's VAT/CR even if the supplier is
    // later edited or deleted.
    supplierVatNumber: String(inv.supplierVatNumber ?? "").trim(),
    supplierCrNumber: String(inv.supplierCrNumber ?? "").trim(),
    supplierInvoiceNo: String(inv.supplierInvoiceNo ?? "").trim(),
    supplierInvoiceNoNorm: normInvoiceNo(inv.supplierInvoiceNo),
    invoiceDate: inv.invoiceDate ?? null,
    hasValidEInvoice: !!inv.hasValidEInvoice,
    // Optional accountant apportionment (0..1). null/undefined ⇒ fully recoverable.
    recoverablePortion: inv.recoverablePortion == null || inv.recoverablePortion === "" ? null : Math.max(0, Math.min(1, Number(inv.recoverablePortion) || 0)),
    lines,
    subtotal,
    vatAmount,
    total
  };
}
function signedAmounts(doc = {}) {
  const t = typeof doc.total === "number" && typeof doc.vatAmount === "number" && typeof doc.subtotal === "number" ? { subtotal: doc.subtotal, vatAmount: doc.vatAmount, total: doc.total } : computePurchaseInvoice(doc);
  const sign = normDocType(doc.docType) === "credit_note" ? -1 : 1;
  return { subtotal: sign * t.subtotal, vatAmount: sign * t.vatAmount, total: sign * t.total, sign };
}
function isValidSaudiVatNumber(v) {
  const s = String(v ?? "").replace(/\s+/g, "");
  return /^3\d{13}3$/.test(s);
}
function inputVatEligibility(doc) {
  const reasons = [];
  if (!doc || !doc.hasValidEInvoice) reasons.push("not-marked-valid-einvoice");
  if (!isValidSaudiVatNumber(doc && doc.supplierVatNumber)) reasons.push("invalid-supplier-vat-number");
  if (!String((doc && doc.supplierInvoiceNo) ?? "").trim()) reasons.push("missing-invoice-number");
  if (!String((doc && doc.invoiceDate) ?? "").trim()) reasons.push("missing-invoice-date");
  return { recoverable: reasons.length === 0, reasons };
}
function isInputVatRecoverable(doc) {
  return inputVatEligibility(doc).recoverable;
}
function recoverablePortion(doc) {
  if (!isInputVatRecoverable(doc)) return 0;
  const raw = doc && doc.recoverablePortion;
  if (raw == null || raw === "") return 1;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.max(0, Math.min(1, n));
}

// src/lib/syncMerge.js
function recordEditTime(r) {
  const t = Date.parse(r?.syncUpdatedAt || r?.lastModifiedAt || r?.modifiedAt || r?.updatedAt || r?.createdAt || (r?.date ? r.date + " " + (r.time || "") : "") || "");
  return Number.isFinite(t) ? t : 0;
}
function collapseKey(r) {
  const id = r == null || r.id == null ? "" : String(r.id);
  const born = r && r.createdAt != null ? String(r.createdAt) : "";
  return id + "\0" + born;
}

// src/lib/dailyReport.js
var r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
var sum = (arr, f) => (arr || []).reduce((s, x) => s + (Number(f(x)) || 0), 0);
function isCountableSale(s) {
  return !!s && !s.isDraft && (!s.status || s.status === "completed");
}
function uniqueSalesById(sales = []) {
  const byKey = /* @__PURE__ */ new Map();
  const noId = [];
  for (const sale of sales || []) {
    if (!sale || sale.id == null || sale.id === "") {
      noId.push(sale);
      continue;
    }
    const key = collapseKey(sale), prev = byKey.get(key);
    if (!prev || recordEditTime(sale) > recordEditTime(prev)) byKey.set(key, sale);
  }
  return [...byKey.values(), ...noId];
}
function isDaySale(s, dateStr) {
  return s && s.date === dateStr && isCountableSale(s);
}
function buildDailyReport(sales = [], purchaseDocs = [], dateStr) {
  const daySales = uniqueSalesById(sales).filter((s) => isDaySale(s, dateStr));
  const revenue = r2(sum(daySales, (s) => s.total));
  const vat = r2(sum(daySales, (s) => s.vat));
  const net = r2(revenue - vat);
  const discount = r2(sum(daySales, (s) => s.discount));
  const qty = sum(daySales, (s) => (s.items || []).reduce((a, i) => a + (Number(i.qty) || 0), 0));
  const payBreakdown = {};
  daySales.forEach((s) => {
    const m = s.payMethod || "Other";
    payBreakdown[m] = r2((payBreakdown[m] || 0) + (Number(s.total) || 0));
  });
  const catMap = {};
  daySales.forEach((s) => (s.items || []).forEach((it) => {
    const c = it.category || "Items";
    const lt = (Number(it.qty) || 0) * (Number(it.price) || 0);
    const o = catMap[c] || (catMap[c] = { cat: c, qty: 0, revenue: 0, vat: 0 });
    o.qty += Number(it.qty) || 0;
    o.revenue += lt;
    o.vat += vatFromInclusiveRaw(lt);
  }));
  const catList = Object.values(catMap).map((c) => ({ ...c, revenue: r2(c.revenue), vat: r2(c.vat) })).sort((a, b) => b.revenue - a.revenue);
  let purchasesTotal = 0, purchasesVat = 0, purchasesNet = 0, purchasesCount = 0;
  let recoverableVat = 0, nonRecoverableVat = 0;
  (purchaseDocs || []).forEach((d) => {
    if (String(d && d.invoiceDate || "").slice(0, 10) !== dateStr) return;
    const a = signedAmounts(d);
    purchasesTotal += a.total;
    purchasesVat += a.vatAmount;
    purchasesNet += a.subtotal;
    purchasesCount++;
    const p = recoverablePortion(d);
    recoverableVat += a.vatAmount * p;
    nonRecoverableVat += a.vatAmount * (1 - p);
  });
  return {
    date: dateStr,
    orderCount: daySales.length,
    qty,
    revenue,
    vat,
    net,
    discount,
    payBreakdown,
    catList,
    purchasesTotal: r2(purchasesTotal),
    purchasesVat: r2(purchasesVat),
    recoverableVat: r2(recoverableVat),
    nonRecoverableVat: r2(nonRecoverableVat),
    purchasesNet: r2(purchasesNet),
    purchasesCount,
    netVat: r2(vat - recoverableVat)
    // VAT payable = output − RECOVERABLE input
  };
}
export {
  buildDailyReport,
  isCountableSale,
  uniqueSalesById
};
