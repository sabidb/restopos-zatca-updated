// ═══════════════════════════════════════════════════════════════════════════
// DAILY REPORT EMAIL — at 00:05 Riyadh time each client's finished day is
// totalled from the cloud archive (every till's bills) and emailed to the
// address set in the admin panel.
//
// The address is NOT kept on pending_activations: any signed-in device may edit
// that document, so a stranger could point a shop's figures at themselves.
// These collections are closed to every client by the default-deny rule and are
// reached only through the adminDailyReport function:
//   report_settings/{licenceKey}   who gets the report, and the last outcome
//   report_log/{licenceKey}_{day}  one per report: stops a second copy going out
//                                  and remembers the totals that were sent
//   report_config/main             the EmailJS template id
//
// Firestore and the mail sender are passed in, so all of it is testable.
// ═══════════════════════════════════════════════════════════════════════════
import { buildDailyReport, uniqueSalesById, isCountableSale } from "./reportEngine.gen.js";

const RIYADH_MS = 3 * 3600 * 1000;          // UTC+3, no daylight saving
const LOOK_BACK_DAYS = 3;                   // re-check recent reports for bills that arrived late
const CLAIM_MS = 10 * 60 * 1000;            // an attempt older than this died half-way
const MAX_ATTEMPTS = 3;
const MAX_EMAILS = 5;
const MAX_BILLS = 40000;
const INVOICES = "zatca_phase2_invoices";   // production adds a suffix

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => (Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const riyadhDay = (ms) => new Date(ms + RIYADH_MS).toISOString().slice(0, 10);
export const shiftDay = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const riyadhStamp = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t + RIYADH_MS).toISOString().slice(0, 16).replace("T", " ") : "";
};
const niceDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** "a@x.com, b@y.com" or an array → clean list. Throws a readable message. */
export function parseEmails(input) {
  const list = (Array.isArray(input) ? input : String(input || "").split(/[,;\s]+/)).map((e) => String(e).trim().toLowerCase()).filter(Boolean);
  const out = [...new Set(list)];
  const bad = out.find((e) => e.length > 254 || !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[a-z]{2,}$/.test(e));
  if (bad) throw new Error(`"${bad.slice(0, 80)}" is not a valid email address.`);
  if (out.length > MAX_EMAILS) throw new Error(`Use ${MAX_EMAILS} email addresses or fewer.`);
  return out;
}

/** The till a bill was rung on: INV-CRSAAE-003173 → CRSAAE. */
const tillOf = (s) => /(?:^|-)([A-Z0-9]{4,8})-\d+$/i.exec(String(s?.id || ""))?.[1]?.toUpperCase() || "Other";
const parseList = (v) => { try { const x = typeof v === "string" ? JSON.parse(v) : v; return Array.isArray(x) ? x : []; } catch { return []; } };

/** Everything the email shows, from raw records. Pure. */
export function summarise({ bills, purchases, account, day }) {
  const report = buildDailyReport(bills, purchases, day);
  const ofDay = uniqueSalesById(bills).filter((s) => s && s.date === day && !s.isDraft);
  const sold = ofDay.filter(isCountableSale);
  const reversed = ofDay.filter((s) => !isCountableSale(s));
  const tills = {}, items = {};
  for (const s of sold) {
    const t = tills[tillOf(s)] || (tills[tillOf(s)] = { count: 0, total: 0 });
    t.count++; t.total = r2(t.total + (Number(s.total) || 0));
    for (const i of s.items || []) {
      const k = String(i.name || i.nameAr || "Item");
      const o = items[k] || (items[k] = { name: k, qty: 0, total: 0 });
      o.qty = r2(o.qty + (Number(i.qty) || 0));
      o.total = r2(o.total + (Number(i.qty) || 0) * (Number(i.price) || 0));
    }
  }
  const beats = account?.device_prefixes || {};
  return {
    ...report,
    reversed: { count: reversed.length, total: r2(reversed.reduce((n, s) => n + (Number(s.total) || 0), 0)) },
    expenses: r2(parseList(account?.restopos_expenses).filter((e) => e && e.date === day).reduce((n, e) => n + (Number(e.amount) || 0), 0)),
    tills: Object.entries(tills).map(([id, t]) => ({ id, ...t, seen: riyadhStamp(beats[id]?.heartbeat) })).sort((a, b) => b.total - a.total),
    topItems: Object.values(items).sort((a, b) => b.total - a.total).slice(0, 10),
  };
}

/** Plain sentences the owner should act on. */
export function findProblems({ report, zatca, errors = [], corrections = [], truncated }) {
  const out = [];
  if (truncated) out.push("There were too many bills to read in one go, so these totals are incomplete.");
  if (!report.orderCount) out.push("No sales were recorded in the cloud for this day. If the shop was open, check that its tills are online.");
  for (const c of corrections) {
    out.push(`Correction for ${c.day}: sales are now SAR ${money(c.now)} (${c.nowCount} bills). The report already sent said SAR ${money(c.was)} (${c.wasCount} bills).`);
  }
  if (!zatca) out.push("ZATCA status could not be checked.");
  else {
    if (zatca.failed) out.push(`${zatca.failed} invoice(s) were rejected or failed at ZATCA and need attention.`);
    if (zatca.pending) out.push(`${zatca.pending} invoice(s) are still waiting to be reported to ZATCA. The limit is 24 hours.`);
  }
  if (errors.length) {
    const by = {};
    for (const e of errors) { const m = String(e || "Unknown").slice(0, 120); by[m] = (by[m] || 0) + 1; }
    const top = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([m, n]) => (n > 1 ? `${m} (${n} times)` : m));
    out.push(`The app recorded ${errors.length} error(s): ${top.join("; ")}`);
  }
  return out;
}

/** Inline styles and tables only: mail programs drop almost everything else. */
export function emailHTML({ report: r, shop = {}, problems, zatca, madeAt }) {
  const row = (l, v, b) => `<tr><td style="padding:6px 0;border-bottom:1px solid #eee${b ? ";font-weight:bold" : ""}">${esc(l)}</td><td align="right" style="padding:6px 0;border-bottom:1px solid #eee;white-space:nowrap${b ? ";font-weight:bold" : ""}">${esc(v)}</td></tr>`;
  const sar = (n) => `SAR ${money(n)}`;
  const box = (title, rows) => (rows ? `<h3 style="font-size:15px;margin:22px 0 4px;color:#1A3A5C">${title}</h3><table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;border-collapse:collapse">${rows}</table>` : "");
  const cats = r.catList || [];
  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#111;max-width:620px;margin:0 auto;padding:8px">
<h2 style="margin:0;font-size:20px">${esc(shop.businessName || "RestoPOS")}</h2>
<div style="color:#555;font-size:13px">Daily report for ${esc(niceDay(r.date))}, midnight to midnight${shop.vatNumber ? `<br>VAT ${esc(shop.vatNumber)}` : ""}</div>
<div style="background:#1A6B4A;color:#fff;border-radius:8px;padding:14px 16px;margin:14px 0"><div style="font-size:13px">Total sales, including VAT</div><div style="font-size:26px;font-weight:bold">${sar(r.revenue)}</div><div style="font-size:13px">${r.orderCount} bills</div></div>
${problems.length
    ? `<div style="background:#FFF4E5;border:1px solid #F0B45A;border-radius:8px;padding:10px 14px;font-size:14px"><b>Please check</b><ul style="margin:6px 0 0;padding-left:18px">${problems.map((p) => `<li style="margin-bottom:4px">${esc(p)}</li>`).join("")}</ul></div>`
    : `<div style="background:#EAF7F0;border:1px solid #9AD3B5;border-radius:8px;padding:10px 14px;font-size:14px">No problems found.</div>`}
${box("Sales", row("Sales before VAT", sar(r.net)) + row("VAT on sales", sar(r.vat)) + (r.discount ? row("Discounts given", sar(r.discount)) : "") + row("Refunded or cancelled bills (not in the total)", r.reversed.count ? `${r.reversed.count}, ${sar(r.reversed.total)}` : "0"))}
${box("How customers paid", Object.entries(r.payBreakdown || {}).map(([k, v]) => row(k === "Both" ? "Cash and card on one bill" : k, sar(v))).join(""))}
${box("By till", r.tills.map((t) => row(`Till ${t.id}, ${t.count} bills${t.seen ? `, last online ${t.seen}` : ""}`, sar(t.total))).join(""))}
${box("Purchases, expenses and VAT", row(`Purchases, ${r.purchasesCount} bills`, sar(r.purchasesTotal)) + row("Expenses", sar(r.expenses)) + row("VAT you can reclaim on purchases", sar(r.recoverableVat)) + row("Net VAT for the day", sar(r.netVat), true))}
${box("Top items", r.topItems.map((i) => row(`${i.name}, ${i.qty} sold`, sar(i.total))).join(""))}
${box("By category", cats.slice(0, 15).map((c) => row(c.cat, sar(c.revenue))).join("") + (cats.length > 15 ? row(`${cats.length - 15} more`, sar(cats.slice(15).reduce((n, c) => n + c.revenue, 0))) : ""))}
${zatca ? box("ZATCA invoices, all days so far", row("Accepted", String(zatca.ok)) + row("Waiting", String(zatca.pending)) + row("Failed", String(zatca.failed))) : ""}
<p style="color:#777;font-size:12px;margin-top:22px">Made by RestoPOS on ${esc(madeAt)} (Riyadh time) from bills that had reached the cloud. If a till was offline, its bills arrive later and the next report shows the correction. Item and category amounts are before bill discounts.</p></div>`;
}

export function makeDailyEmail({ db, send, now = () => Date.now(), pause = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const settings = (key) => db.collection("report_settings").doc(key);

  // The ZATCA service may store under a suffixed name this code is not told.
  // If a licence has invoices in more than one place (test and live), guessing
  // could report the wrong one, so the report says "could not be checked".
  let collections;
  async function zatcaStatus(key) {
    try {
      collections ||= (await db.listCollections()).map((c) => c.id).filter((id) => id.startsWith(INVOICES));
      const found = [];
      for (const id of collections) {
        const q = db.collection(id).where("licenseKey", "==", key);
        if (!(await q.limit(1).get()).empty) found.push(q);
      }
      if (found.length !== 1) return null;
      const count = async (st) => (await found[0].where("submissionStatus", "in", st).count().get()).data().count;
      const [ok, pending, failed] = await Promise.all([
        count(["reported", "cleared"]), count(["pending", "reporting_queued"]),
        count(["reporting_failed", "clearance_failed", "clearance_rejected", "failed", "rejected"]),
      ]);
      return { ok, pending, failed };
    } catch (e) { console.warn("[daily report] ZATCA status", key, e.message); return null; }
  }

  const errorDays = {};
  async function appErrors(key, day) {
    errorDays[day] ||= (async () => {
      const from = Date.parse(`${day}T00:00:00Z`) - RIYADH_MS;
      const snap = await db.collection("error_logs").where("createdAt", ">=", new Date(from)).where("createdAt", "<", new Date(from + 86400000)).limit(3000).get();
      const by = {};
      snap.forEach((d) => { const e = d.data(); (by[e.licenseKey] ||= []).push(e.message); });
      return by;
    })().catch((e) => { console.warn("[daily report] error log", e.message); return {}; });
    return (await errorDays[day])[key] || [];
  }

  /** Build one client's report. Reads only. */
  async function build(key, day) {
    const from = shiftDay(day, -LOOK_BACK_DAYS);
    const root = db.collection("client_data").doc(key);
    const days = Array.from({ length: LOOK_BACK_DAYS }, (_, i) => shiftDay(from, i));
    const [act, acc, billSnap, purSnap, zatca, errors, ...logs] = await Promise.all([
      db.collection("pending_activations").doc(key).get(), root.get(),
      root.collection("invoices").where("date", ">=", from).where("date", "<=", day).limit(MAX_BILLS).get(),
      root.collection("purchase_docs").where("invoiceDate", ">=", day).where("invoiceDate", "<", shiftDay(day, 1)).get(),
      zatcaStatus(key), appErrors(key, day),
      ...days.map((d) => db.collection("report_log").doc(`${key}_${d}`).get()),
    ]);
    const bills = billSnap.docs.map((d) => d.data());
    const report = summarise({ bills, purchases: purSnap.docs.map((d) => d.data()), account: acc.data(), day });
    const corrections = [];
    logs.forEach((l, i) => {
      const sent = l.exists && l.data().status === "sent" ? l.data() : null;
      if (!sent) return;
      const was = sent.latest || sent.totals;
      const x = buildDailyReport(bills, [], days[i]);
      if (x.revenue !== was.revenue || x.orderCount !== was.count) {
        corrections.push({ day: days[i], was: was.revenue, wasCount: was.count, now: x.revenue, nowCount: x.orderCount });
      }
    });
    const problems = findProblems({ report, zatca, errors, corrections, truncated: billSnap.size >= MAX_BILLS });
    const shop = act.data() || {};
    return {
      shop, report, corrections, problems,
      subject: `${shop.businessName || "RestoPOS"}: SAR ${money(report.revenue)} on ${day}${problems.length ? " (please check)" : ""}`,
      html: emailHTML({ report, shop, problems, zatca, madeAt: riyadhStamp(new Date(now()).toISOString()) }),
    };
  }

  /** The admin panel's "Send test": a real report, now, without using up the nightly one. */
  async function sendTest(key, day, emails) {
    const r = await build(key, day);
    await send({ to: emails.join(","), subject: `Test: ${r.subject}`, html: r.html });
    return { day, revenue: r.report.revenue, count: r.report.orderCount, problems: r.problems };
  }

  // One attempt at a time, and never a second copy of a report that went out.
  const claim = (ref) => db.runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data() || {};
    if (d.status === "sent" || (d.attempts || 0) >= MAX_ATTEMPTS) return false;
    if (d.status === "sending" && now() - d.claimedAt < CLAIM_MS) return false;
    tx.set(ref, { status: "sending", claimedAt: now(), attempts: (d.attempts || 0) + 1 }, { merge: true });
    return true;
  });

  async function runOne(key, emails, day) {
    const ref = db.collection("report_log").doc(`${key}_${day}`);
    const act = (await db.collection("pending_activations").doc(key).get()).data();
    if (!act || act.isActive === false) return "inactive";
    if (!(await claim(ref))) return "skipped";
    const at = new Date(now()).toISOString();
    try {
      const r = await build(key, day);
      await send({ to: emails.join(","), subject: r.subject, html: r.html });
      const batch = db.batch();
      batch.set(ref, { status: "sent", sentAt: at, error: "", totals: { revenue: r.report.revenue, count: r.report.orderCount } }, { merge: true });
      // A correction is told once, not every night for three nights.
      for (const c of r.corrections) batch.set(db.collection("report_log").doc(`${key}_${c.day}`), { latest: { revenue: c.now, count: c.nowCount } }, { merge: true });
      batch.set(settings(key), { last: { day, at, ok: true, error: "" } }, { merge: true });
      await batch.commit();
      return "sent";
    } catch (e) {
      const error = String(e?.message || e).slice(0, 300);
      console.error("[daily report]", key, day, error);
      await ref.set({ status: "failed", error }, { merge: true }).catch(() => {});
      await settings(key).set({ last: { day, at, ok: false, error } }, { merge: true }).catch(() => {});
      return "failed";
    }
  }

  /** Everyone who is switched on, for the day that has just ended. */
  async function runAll() {
    const day = shiftDay(riyadhDay(now()), -1);
    const snap = await db.collection("report_settings").where("enabled", "==", true).get();
    const tally = { day };
    for (const d of snap.docs) {
      const emails = d.data().emails || [];
      const res = emails.length ? await runOne(d.id, emails, day).catch((e) => { console.error("[daily report]", d.id, e.message); return "failed"; }) : "no address";
      tally[res] = (tally[res] || 0) + 1;
      if (res === "sent" || res === "failed") await pause(1200); // EmailJS takes one message a second
    }
    console.log("[daily report]", JSON.stringify(tally));
    return tally;
  }

  return { build, sendTest, runAll };
}
