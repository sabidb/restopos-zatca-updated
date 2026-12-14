// ═══════════════════════════════════════════════════════════════════
// APP ORDERS — summaries for the App Integration screen.
//
// Orders, invoices and refunds issued through the integration API are copied
// by the ZATCA service into client_data/{license}/invoices with
// source "external_api" (see the service's integration/mirror.js). A refund is
// its own record with NEGATIVE total/vat, so plain sums give net figures for
// partial and full refunds alike. Pure — no Firebase.
// ═══════════════════════════════════════════════════════════════════

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const isAppRecord = (r) => !!r && r.source === "external_api";
export const isAppRefund = (r) => isAppRecord(r) && (r.type === "refund" || Number(r.total) < 0);

/** "RUH01 / T2", or "Main" for an account without branches. */
export function branchLabel(r) {
  if (!r || !r.branchId) return "Main";
  return `${r.branchId} / ${r.tillId || "T1"}`;
}

/** App records, newest first, optionally for one branch ("Main" = no branch). */
export function appOrderRows(records, { branchId = "all", date = null } = {}) {
  return (records || [])
    .filter(isAppRecord)
    .filter((r) => !date || r.date === date)
    .filter((r) => branchId === "all" || (r.branchId || "Main") === branchId)
    .sort((a, b) => `${b.date || ""}T${b.time || ""}`.localeCompare(`${a.date || ""}T${a.time || ""}`));
}

/** Branch ids present in the records ("Main" for unbranched), sorted. */
export function appBranches(records) {
  const set = new Set((records || []).filter(isAppRecord).map((r) => r.branchId || "Main"));
  return [...set].sort((a, b) => (a === "Main" ? -1 : b === "Main" ? 1 : a.localeCompare(b)));
}

/** Totals for a set of app records (already filtered to the period wanted). */
export function summariseAppOrders(records) {
  const rows = (records || []).filter(isAppRecord);
  const sales = rows.filter((r) => !isAppRefund(r));
  const refunds = rows.filter(isAppRefund);
  const sum = (arr, f) => r2(arr.reduce((s, x) => s + (Number(f(x)) || 0), 0));
  const byBranch = new Map();
  for (const r of rows) {
    const k = r.branchId || "Main";
    const b = byBranch.get(k) || { branchId: k, orders: 0, net: 0 };
    if (!isAppRefund(r)) b.orders += 1;
    b.net = r2(b.net + (Number(r.total) || 0));
    byBranch.set(k, b);
  }
  return {
    orders: sales.length,
    refunds: refunds.length,
    gross: sum(sales, (r) => r.total),
    refunded: r2(-sum(refunds, (r) => r.total)),
    net: sum(rows, (r) => r.total),
    vat: sum(rows, (r) => r.vat),
    byBranch: [...byBranch.values()].sort((a, b) => b.net - a.net),
  };
}

/** Plain-language state of one ZATCA till (from POST /integration/status). */
export function tillState(u) {
  if (!u) return { label: "Unknown", tone: "muted" };
  if (u.productionReady) return { label: "Live", tone: "ok" };
  if (u.onboardingInProgress) return { label: "Setting up", tone: "warn" };
  if (u.complianceFailed) return { label: "Setup failed", tone: "bad" };
  return { label: "Not set up", tone: "muted" };
}
