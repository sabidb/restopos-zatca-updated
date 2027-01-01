// ═══════════════════════════════════════════════════════════════════
// DAILY REPORT SNAPSHOT — assembles the read-only data packet the backend
// renders, signs and emails as the signed daily business + purchase report.
//
// CRITICAL: this reuses the SAME canonical services the POS screens use
// (buildDailyReport / buildPeriodReport for sales+VAT, purchaseRegister /
// supplierBalances / purchaseExceptions for purchases) so the PDF's figures
// are identical to what the merchant sees on screen. It does NOT invent a
// second calculation — it packages existing results. Pure: no DOM, no network.
// ═══════════════════════════════════════════════════════════════════
import { buildDailyReport, buildPeriodReport } from "./dailyReport.js";
import { purchaseRegister, supplierBalances, purchaseExceptions } from "./purchaseReports.js";
import { signedAmounts, normDocType } from "./purchases.js";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Inclusive yyyy-mm-dd range test. */
function inRange(dateStr, from, to) {
  const d = String(dateStr || "").slice(0, 10);
  if (!d) return false;
  if (from && d < from) return false;
  if (to && d > to) return false;
  return true;
}

/** Group expenses in [from,to] into a total, count and per-category totals. */
function expenseSummary(expenses = [], from, to) {
  const inPeriod = (expenses || []).filter((e) => inRange(e.date, from, to));
  const byCat = {};
  let total = 0;
  for (const e of inPeriod) {
    const amt = Number(e.amount) || 0;
    total += amt;
    const c = String(e.category || "Other").trim() || "Other";
    byCat[c] = (byCat[c] || 0) + amt;
  }
  return {
    total: r2(total),
    count: inPeriod.length,
    byCategory: Object.entries(byCat)
      .map(([category, amount]) => ({ category, amount: r2(amount) }))
      .sort((a, b) => b.amount - a.amount),
  };
}

/**
 * Build the snapshot.
 *
 * @param {object} data    { sales, purchaseDocs, expenses, license }
 * @param {object} opts    { from, to, timezone, appVersion, businessDayStart, businessDayEnd }
 * @returns a plain object ready to POST as `snapshot`.
 */
export function buildReportSnapshot(data = {}, opts = {}) {
  const sales = data.sales || [];
  const purchaseDocs = data.purchaseDocs || [];
  const expenses = data.expenses || [];
  const license = data.license || {};

  const from = String(opts.from || "").slice(0, 10);
  const to = String(opts.to || from || "").slice(0, 10) || from;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw new Error("A valid business date (YYYY-MM-DD) is required.");
  }
  const single = from === to;

  // Sales + VAT via the canonical engine (single day or aggregated period).
  const rep = single
    ? buildDailyReport(sales, purchaseDocs, from)
    : buildPeriodReport(sales, purchaseDocs, from, to);

  // Purchases — the detailed register and its derived views.
  const reg = purchaseRegister(purchaseDocs, { from, to });
  const bals = supplierBalances(purchaseDocs, { from, to });
  const exc = purchaseExceptions(purchaseDocs).filter((e) => inRange(e.invoiceDate, from, to));

  const purchaseRows = reg.rows.map((d) => {
    const s = signedAmounts(d); // signed: credit notes are negative
    return {
      invoiceDate: String(d.invoiceDate || "").slice(0, 10) || null,
      docType: normDocType(d.docType),
      supplierName: d.supplierName || null,
      supplierInvoiceNo: d.supplierInvoiceNo || null,
      supplierVatNumber: d.supplierVatNumber || null,
      net: r2(s.subtotal),
      vat: r2(s.vatAmount),
      gross: r2(s.total),
      hasValidEInvoice: !!d.hasValidEInvoice,
    };
  });

  const exp = expenseSummary(expenses, from, to);

  const catList = (rep.catList || []).map((c) => ({
    cat: c.cat, qty: c.qty, revenue: r2(c.revenue), vat: r2(c.vat),
  }));

  return {
    meta: {
      reportType: "daily",
      businessDate: single ? from : "",
      period: { from, to },
      timezone: opts.timezone || license.timezone || "Asia/Riyadh",
      currency: opts.currency || license.currency || "SAR",
      generatedAt: new Date().toISOString(),
      businessDayStart: opts.businessDayStart || "00:00",
      businessDayEnd: opts.businessDayEnd || "23:59",
      appVersion: opts.appVersion || null,
    },
    identity: {
      businessName: license.businessName || license.companyName || "RestoPOS",
      branchName: license.branchName || null,
      branchCode: license.branchCode || null,
      vatNumber: license.vatNumber || null,
      crNumber: license.crNumber || license.crn || null,
      address: license.address || null,
      city: license.city || null,
      phone: license.phone || null,
    },
    sales: {
      orderCount: rep.orderCount || 0,
      qty: rep.qty || 0,
      revenue: r2(rep.revenue),
      net: r2(rep.net),
      vat: r2(rep.vat),
      discount: r2(rep.discount),
      payBreakdown: rep.payBreakdown || {},
      catList,
    },
    vat: {
      taxableSales: r2(rep.net),
      outputVat: r2(rep.vat),
      inputVatRecorded: r2(reg.totals.vat),
      recoverableVat: r2(reg.totals.recoverableVat),
      nonRecoverableVat: r2(reg.totals.nonRecoverableVat),
      netVat: r2(rep.netVat),
    },
    expenses: exp,
    purchases: {
      rows: purchaseRows,
      rowCount: purchaseRows.length,
      truncated: false,
      totals: {
        net: r2(reg.totals.net),
        vat: r2(reg.totals.vat),
        gross: r2(reg.totals.gross),
        invoices: reg.totals.invoices,
        creditNotes: reg.totals.creditNotes,
        recoverableVat: r2(reg.totals.recoverableVat),
        nonRecoverableVat: r2(reg.totals.nonRecoverableVat),
      },
      supplierBalances: bals.map((b) => ({
        supplierName: b.supplierName || null,
        invoiceTotal: r2(b.invoiceTotal),
        creditTotal: r2(b.creditTotal),
        balance: r2(b.balance),
        docCount: b.docCount,
        lastDate: b.lastDate || null,
      })),
      exceptions: exc.map((e) => ({
        supplierName: e.supplierName || null,
        supplierInvoiceNo: e.supplierInvoiceNo || null,
        invoiceDate: e.invoiceDate || null,
        vatAmount: r2(e.vatAmount),
        category: e.category || null,
        reasons: e.reasons || [],
      })),
    },
  };
}
