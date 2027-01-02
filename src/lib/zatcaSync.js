// Keeping this till in step with the ZATCA service. Pure logic, no storage.
//
// "Has this shop finished ZATCA setup?" used to be remembered only by the
// browser that did it, so a second till, or the same till after its browser
// data was cleared, silently stopped reporting. The service is the authority
// now; these functions fold its answer into what the till has stored.

import { normTaxCategory, exemptionReasonText } from "./taxCategories.js";

const DAY = 24 * 60 * 60 * 1000;
const KEEP_REPORTED_MS = 7 * DAY;

// Service status → what the till should believe about an invoice.
//   reported  accepted by ZATCA
//   pending   signed; the service is retrying it, nothing for the till to do
//   rejected  ZATCA refused it; retrying cannot help
//   null      not finished, and still this till's job to send
export function outcomeOf(status, isB2B = false) {
  if (status === "reported" || status === "cleared") return "reported";
  if (isB2B) return null; // clearance is never retried by the service
  if (status === "reporting_failed") return "rejected";
  if (status === "reporting_queued" || status === "pending") return "pending";
  return null;
}

export function mergeDeviceStatus(saved, res) {
  return {
    ...(saved || {}),
    productionReady: res.productionReady === true,
    activated: res.productionReady === true,
    environment: res.environment,
    setupStep: res.setupStep,
    activatedAt: res.activatedAt || (res.productionReady ? saved?.activatedAt || null : null),
    certificateLevel: res.certificateLevel || null,
    certificateDaysLeft: res.certificateDaysLeft ?? null,
  };
}

// A ZATCA server that predates /zatca/device-status answers it with 404, and a
// till that did not do the activation itself then stayed on Phase 1 for good.
// /zatca/preflight exists on every version and reports the same certificate.
// It can only switch reporting ON: anything short of a clear yes is null.
// It does not say when activation happened, so a till learning it here starts
// from now; older sales are picked up once the server can give the real time.
export function statusFromPreflight(saved, pre, now = new Date().toISOString()) {
  if (pre?.egs?.productionReady !== true || !pre.environment) return null;
  return {
    productionReady: true,
    environment: pre.environment,
    setupStep: "done",
    activatedAt: (saved?.productionReady === true && saved.activatedAt) || now,
    certificateLevel: pre.egs.certificateLevel || null,
    certificateDaysLeft: pre.egs.certificateDaysLeft ?? null,
  };
}

// Invoices whose fate should be asked about: issued by this device since
// activation and not confirmed. Only this device's own — another till's copies
// arrive through the cloud archive, and that till reports them itself.
export function unconfirmedInvoices(invoices, { activatedAt, devicePrefix }) {
  if (!activatedAt || !devicePrefix) return [];
  const since = Date.parse(activatedAt);
  return (invoices || []).filter((i) =>
    i && !i.zatca_reported && !i.trial_simulated &&
    String(i.invoice_number || "").startsWith(`INV-${devicePrefix}-`) &&
    Date.parse(i.timestamp) >= since);
}

// Applies the service's answers for `asked` invoices. An invoice it has never
// seen is queued, so whatever was issued while the till did not know it was
// activated still gets reported.
export function reconcile({ invoices, queue, asked, answers, now = new Date().toISOString() }) {
  const patches = new Map();
  const states = new Map();
  for (const inv of asked) {
    const n = inv.invoice_number;
    const a = answers[n];
    const outcome = a ? outcomeOf(a.status, inv.is_b2b) : null;
    if (!outcome) { states.set(n, "unsent"); continue; }
    states.set(n, outcome);
    patches.set(n, {
      zatca_reported: outcome === "reported",
      zatca_pending_report: outcome === "pending",
      zatca_rejected: outcome === "rejected",
      zatca_error: outcome === "rejected" ? a.error || null : null,
      ...(inv.is_b2b ? { zatca_cleared: outcome === "reported" } : {}),
      phase: 2,
      icv: a.icv ?? inv.icv,
      signed_qr_string: a.qr || inv.signed_qr_string || null,
    });
  }

  const queued = new Set(queue.map((q) => q.invoice_number));
  const nextQueue = queue.map((q) => {
    const s = states.get(q.invoice_number);
    if (s === "rejected") return { ...q, status: "rejected" };
    if (s === "reported" || s === "pending") return { ...q, status: "reported", sent_at: q.sent_at || now };
    return q;
  });
  let backfilled = 0;
  for (const inv of asked) {
    const state = states.get(inv.invoice_number);
    if (queued.has(inv.invoice_number) || (state !== "unsent" && state !== "rejected")) continue;
    // Queued at issue time, not now: the 24-hour clock started then.
    nextQueue.push({ invoice_number: inv.invoice_number, queued_at: inv.timestamp, attempts: 0, status: state === "rejected" ? "rejected" : "pending" });
    if (state === "unsent") backfilled += 1;
  }
  return {
    invoices: patches.size ? invoices.map((i) => (patches.has(i?.invoice_number) && !i.zatca_reported ? { ...i, ...patches.get(i.invoice_number) } : i)) : invoices,
    queue: nextQueue,
    changed: patches.size + backfilled,
    backfilled,
  };
}

// Sent entries were kept forever, growing the queue with every sale.
export function pruneQueue(queue, now = Date.now()) {
  return queue.filter((q) => q.status !== "reported" || !(now - Date.parse(q.sent_at || q.queued_at) > KEEP_REPORTED_MS));
}

// Still owed to ZATCA and worth sending again.
export const isUnsent = (q) => q.status === "pending" || q.status === "failed";

// A Phase 2 QR carries the signature (tags 6 onwards); a Phase 1 QR stops at 5.
// Read from the code itself, so a receipt can never claim a stamp it lacks.
export function isSignedQR(qr) {
  try {
    const bin = atob(String(qr || ""));
    const tags = new Set();
    for (let i = 0; i + 2 <= bin.length; ) {
      tags.add(bin.charCodeAt(i));
      i += 2 + bin.charCodeAt(i + 1);
    }
    return [1, 2, 3, 4, 5, 6, 7].every((t) => tags.has(t));
  } catch { return false; }
}

const REMINDERS = {
  registration: {
    en: "ZATCA setup is not finished: enter your VAT, CR and address details.",
    ar: "لم يكتمل إعداد هيئة الزكاة والضريبة: أدخل بيانات الضريبة والسجل التجاري والعنوان.",
  },
  approval: {
    en: "ZATCA setup: your details are submitted and waiting for RestoPOS to approve them.",
    ar: "إعداد هيئة الزكاة والضريبة: تم إرسال بياناتك وهي بانتظار موافقة RestoPOS.",
  },
  otp: {
    en: "Last ZATCA step: log in to Fatoora once, get the OTP and enter it here.",
    ar: "الخطوة الأخيرة: سجّل الدخول إلى فاتورة مرة واحدة، واحصل على رمز OTP وأدخله هنا.",
  },
  unknown: {
    en: "ZATCA setup is not finished. Your invoices are not being reported to ZATCA.",
    ar: "لم يكتمل إعداد هيئة الزكاة والضريبة. لا يتم إرسال فواتيرك إلى الهيئة.",
  },
};

export function setupReminder(status, lang = "en") {
  if (status?.productionReady === true) return null;
  const r = REMINDERS[status?.setupStep] || REMINDERS.unknown;
  return lang === "ar" ? r.ar : r.en;
}

// Resolves with the promise's value, or null if it fails or takes too long.
// The work itself carries on in the background.
export function withinMs(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((r) => { timer = setTimeout(() => r(null), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// ── What a sale line tells ZATCA ─────────────────────────────────────────

/** The parts of a cart line an invoice keeps, tax category included. */
export function zatcaLine(c) {
  const line = { name: c.name, price: c.price, qty: c.qty };
  const cat = normTaxCategory(c.taxCategory);
  if (cat === "S") return line;
  return { ...line, taxCategory: cat, taxExemptionReasonCode: c.taxExemptionReasonCode || (cat === "O" ? "VATEX-SA-OOS" : ""), taxExemptionReason: c.taxExemptionReason || "" };
}

/**
 * Price and VAT of one line as the signing service expects them. The net price
 * is deliberately not rounded: the service rounds once, on the whole invoice.
 */
export function zatcaLineTax(it, fallbackReason = "") {
  const cat = normTaxCategory(it.taxCategory);
  if (cat === "S") return { tax_exclusive_price: it.price / 1.15, VAT_percent: 0.15 };
  return {
    tax_exclusive_price: it.price,
    VAT_percent: 0,
    tax_category: cat,
    tax_exemption_code: it.taxExemptionReasonCode || "",
    tax_exemption_reason: exemptionReasonText(it.taxExemptionReasonCode) || it.taxExemptionReason || fallbackReason || (cat === "O" ? "Not subject to VAT" : ""),
  };
}

/** Issue date and time in Saudi Arabia (UTC+3, no daylight saving). */
export function zatcaIssueTime(iso) {
  const local = new Date(new Date(iso).getTime() + 3 * 3600000).toISOString();
  return { issue_date: local.slice(0, 10), issue_time: local.slice(11, 19) };
}
