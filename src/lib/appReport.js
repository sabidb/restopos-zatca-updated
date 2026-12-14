// App Integration branch report helpers (pure — no React, no network).
// The figures themselves come from the ZATCA service (POST /integration/transactions),
// computed from the ZATCA archive over Riyadh business days.

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function shiftDay(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Preset → { from, to } (inclusive Riyadh days). "month" = 1st of the month to today.
export function presetRange(preset, today) {
  if (!DAY_RE.test(today || "")) throw new Error("today must be YYYY-MM-DD");
  switch (preset) {
    case "today": return { from: today, to: today };
    case "yesterday": { const y = shiftDay(today, -1); return { from: y, to: y }; }
    case "7d": return { from: shiftDay(today, -6), to: today };
    case "month": return { from: `${today.slice(0, 8)}01`, to: today };
    case "30d": return { from: shiftDay(today, -29), to: today };
    default: return null;
  }
}

// Mirrors the service's 92-day cap so the screen can explain instead of erroring.
export function rangeProblem(from, to, maxDays = 92) {
  if (!DAY_RE.test(from || "") || !DAY_RE.test(to || "")) return "Choose both dates.";
  if (from > to) return "The start date is after the end date.";
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  if (days > maxDays) return `Choose ${maxDays} days or fewer.`;
  return null;
}

// Spreadsheet-safe CSV cell: quotes when needed and neutralises formula
// injection (=, +, -, @ …) — except plain numbers, which must stay numeric.
export function csvCell(v) {
  let t = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(t) && !/^-?\d+(\.\d+)?$/.test(t)) t = `'${t}`;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

const money = (n) => (Number.isFinite(n) ? n.toFixed(2) : "");

// Signed amounts: credit notes (refunds) count negative.
export function signedTotals(row) {
  if (!row?.totals) return null;
  const k = row.documentType === "credit_note" ? -1 : 1;
  return { net: k * Number(row.totals.net || 0), vat: k * Number(row.totals.vat || 0), total: k * Number(row.totals.total || 0) };
}

export function transactionsCsv(transactions) {
  const head = ["Created (UTC)", "Serial number", "Type", "Branch", "Till", "Order ref", "Payment", "Net", "VAT", "Total", "ZATCA status", "Customer invoice"];
  const rows = (transactions || []).map((r) => {
    const t = signedTotals(r);
    return [r.createdAt, r.serialNumber, r.documentType === "credit_note" ? "Refund" : "Invoice", r.branchId || "", r.tillId || "",
      r.orderReference || "", r.payMethod || "", t ? money(t.net) : "", t ? money(t.vat) : "", t ? money(t.total) : "",
      r.submissionStatus || "", r.invoiceUrl || ""];
  });
  return "﻿" + [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\n");
}

export function branchCsv(rows) {
  const head = ["Branch", "Documents", "Sales", "Refunds", "Net (excl. VAT)", "VAT", "Total incl. VAT"];
  return "﻿" + [head, ...(rows || []).map((b) => [b.key, b.documents, b.sales, b.refunds, money(b.net), money(b.vat), money(b.total)])]
    .map((r) => r.map(csvCell).join(",")).join("\n");
}

// ZATCA problems worth surfacing to the owner.
export function statusAlerts(byStatus) {
  const s = byStatus || {};
  let failed = 0, waiting = 0;
  for (const [k, v] of Object.entries(s)) {
    if (/failed|rejected/.test(k)) failed += v;
    else if (k === "pending" || /queued/.test(k)) waiting += v;
  }
  return { failed, waiting };
}
