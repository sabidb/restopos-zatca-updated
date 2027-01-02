// ═══════════════════════════════════════════════════════════════════
// SCHEDULED REPORTS — pure helpers (no Firestore, no network, no DOM).
//
// The till saves a report schedule in Settings → Reports → Scheduled Reports.
// The schedule is mirrored to Firestore at
//   client_data/{licenseKey}/report_schedules/config   → { schedules:[…] }
// and this module is the brain the nightly Cloud Function (sendScheduledReports
// in index.js) uses to decide, for one run:
//   • which schedules are DUE today (isDue)
//   • which dates a due schedule covers (periodFor)
//   • the numbers to put in the email (summariseInvoices)
//   • the EmailJS template params (reportTemplateParams)
//
// Everything here is pure so it can be unit-tested without the emulator
// (test/reportSchedules.test.mjs). Dates follow Asia/Riyadh — the same business
// calendar the app uses (src/lib/date.js) — so a report's period lines up
// exactly with the `date` stamped on each archived invoice.
// ═══════════════════════════════════════════════════════════════════

/** "YYYY-MM-DD" for an instant, in the Riyadh business timezone. */
export function businessDateStr(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Add `n` days to a "YYYY-MM-DD" string, returning a "YYYY-MM-DD" string. */
export function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 0=Sun … 1=Mon … 6=Sat, for a "YYYY-MM-DD" string. */
export function dayOfWeek(dateStr) {
  return new Date(`${dateStr}T00:00:00Z`).getUTCDay();
}

/**
 * Is a schedule of this frequency due to run on `todayStr`?
 *   daily   → every day (covers yesterday)
 *   weekly  → Mondays     (covers the previous Mon–Sun)
 *   monthly → the 1st     (covers the whole previous calendar month)
 * An unknown frequency is treated as daily so a typo still delivers something.
 */
export function isDue(frequency, todayStr) {
  switch (frequency) {
    case "weekly": return dayOfWeek(todayStr) === 1;
    case "monthly": return todayStr.slice(8, 10) === "01";
    case "daily":
    default: return true;
  }
}

/**
 * The inclusive date range a due schedule covers, relative to `todayStr`, plus
 * a human label for the email. Always a past, completed period — never today,
 * whose sales are still coming in.
 */
export function periodFor(frequency, todayStr) {
  if (frequency === "weekly") {
    const to = addDays(todayStr, -1);       // yesterday (Sun when run on Mon)
    const from = addDays(todayStr, -7);     // last Monday
    return { from, to, label: `${from} to ${to}` };
  }
  if (frequency === "monthly") {
    const d = new Date(`${todayStr}T00:00:00Z`);
    const lastOfPrevMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0));
    const firstOfPrevMonth = new Date(Date.UTC(lastOfPrevMonth.getUTCFullYear(), lastOfPrevMonth.getUTCMonth(), 1));
    const from = firstOfPrevMonth.toISOString().slice(0, 10);
    const to = lastOfPrevMonth.toISOString().slice(0, 10);
    const month = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" }).format(firstOfPrevMonth);
    return { from, to, label: month };
  }
  const y = addDays(todayStr, -1);          // daily → yesterday
  return { from: y, to: y, label: y };
}

/** A sale that counts toward revenue — matches the app (src/cloudArchive.js). */
export function isCountable(s) {
  return !!s && (!s.status || s.status === "completed") && !s.isDraft;
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Totals for a list of archived invoices. Pure and defensive: missing fields
 * count as zero, drafts/voided bills are excluded, and every amount is rounded
 * to two places so the email never shows 12.000000001.
 */
export function summariseInvoices(invoices = []) {
  let orders = 0, revenue = 0, vat = 0;
  const byPay = {};
  const itemQty = {};
  const byStaff = {};
  for (const s of invoices) {
    if (!isCountable(s)) continue;
    orders += 1;
    const total = Number(s.total) || 0;
    revenue += total;
    vat += Number(s.vat) || 0;
    const pay = s.payMethod || s.payment || "Other";
    byPay[pay] = round2((byPay[pay] || 0) + total);
    const staff = s.cashier || s.staff || s.user || "—";
    byStaff[staff] = round2((byStaff[staff] || 0) + total);
    for (const it of (Array.isArray(s.items) ? s.items : [])) {
      const name = (it && (it.name || it.nameAr)) || "Item";
      const q = Number(it && it.qty) || 0;
      itemQty[name] = (itemQty[name] || 0) + q;
    }
  }
  const topItems = Object.entries(itemQty)
    .sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([name, qty]) => ({ name, qty: round2(qty) }));
  return {
    orders,
    revenue: round2(revenue),
    vat: round2(vat),
    net: round2(revenue - vat),
    avg: round2(orders ? revenue / orders : 0),
    byPay, topItems, byStaff,
  };
}

/** A plain-text report body, used as a single EmailJS param so the template can
 *  render it even before it is given individual placeholders. */
export function reportText({ schedule, account, period, summary }) {
  const cur = "SAR";
  const L = [];
  L.push(`${schedule.name || "Report"} — ${account.businessName || ""}`.trim());
  L.push(`Period: ${period.label}`);
  L.push("");
  L.push(`Orders:   ${summary.orders}`);
  L.push(`Revenue:  ${cur} ${summary.revenue.toFixed(2)}`);
  L.push(`VAT:      ${cur} ${summary.vat.toFixed(2)}`);
  L.push(`Net:      ${cur} ${summary.net.toFixed(2)}`);
  L.push(`Avg sale: ${cur} ${summary.avg.toFixed(2)}`);
  const pays = Object.entries(summary.byPay);
  if (pays.length) {
    L.push("");
    L.push("Payments:");
    for (const [m, v] of pays) L.push(`  ${m}: ${cur} ${Number(v).toFixed(2)}`);
  }
  if ((schedule.reportType === "items" || schedule.reportType === "sales") && summary.topItems.length) {
    L.push("");
    L.push("Top items:");
    for (const it of summary.topItems) L.push(`  ${it.name} × ${it.qty}`);
  }
  if (schedule.reportType === "staff") {
    const staff = Object.entries(summary.byStaff);
    if (staff.length) {
      L.push("");
      L.push("By staff:");
      for (const [s, v] of staff) L.push(`  ${s}: ${cur} ${Number(v).toFixed(2)}`);
    }
  }
  return L.join("\n");
}

/** The EmailJS template_params for one report email. Individual fields let the
 *  template lay the email out; report_text is a ready-made fallback body. */
export function reportTemplateParams({ schedule, account, period, summary, generatedAt = new Date() }) {
  return {
    to_email: schedule.email,
    to_name: account.ownerName || account.businessName || "",
    business_name: account.businessName || "",
    report_name: schedule.name || "Sales Report",
    report_type: schedule.reportType || "sales",
    frequency: schedule.frequency || "daily",
    period_label: period.label,
    date_generated: businessDateStr(generatedAt),
    currency: "SAR",
    orders: String(summary.orders),
    revenue: summary.revenue.toFixed(2),
    vat: summary.vat.toFixed(2),
    net: summary.net.toFixed(2),
    avg_sale: summary.avg.toFixed(2),
    report_text: reportText({ schedule, account, period, summary }),
  };
}

/**
 * Decide, for one account on one run, exactly what to send. Pure: the caller
 * supplies today's date, the account's schedules, and a loader for a date
 * range's invoices; this returns the list of { schedule, period, params } to
 * email and the new lastSent stamp per schedule — so a second run the same day
 * sends nothing (idempotent).
 */
export async function planAccountSends({ account, schedules, todayStr, loadRange, generatedAt = new Date() }) {
  const out = [];
  for (const schedule of (Array.isArray(schedules) ? schedules : [])) {
    if (!schedule || schedule.enabled === false) continue;
    if (!schedule.email) continue;
    if (!isDue(schedule.frequency, todayStr)) continue;
    if (schedule.lastSent === todayStr) continue;          // already sent today
    const period = periodFor(schedule.frequency, todayStr);
    const invoices = await loadRange(period.from, period.to);
    const summary = summariseInvoices(invoices);
    const params = reportTemplateParams({ schedule, account, period, summary, generatedAt });
    out.push({ schedule, period, summary, params });
  }
  return out;
}
