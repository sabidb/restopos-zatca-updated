// Unit tests for the scheduled-reports pure helpers — `npm test` in functions/.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  businessDateStr, addDays, dayOfWeek, isDue, periodFor,
  isCountable, summariseInvoices, reportTemplateParams, planAccountSends,
} from "../reportSchedules.js";

test("businessDateStr uses Asia/Riyadh (UTC+3): just-after-midnight Riyadh is the new day", () => {
  // 2026-11-21 21:30 UTC === 2026-11-22 00:30 Riyadh
  assert.equal(businessDateStr(new Date("2026-11-21T21:30:00Z")), "2026-11-22");
  // 2026-11-21 20:30 UTC === 2026-11-21 23:30 Riyadh (still the 21st)
  assert.equal(businessDateStr(new Date("2026-11-21T20:30:00Z")), "2026-11-21");
});

test("addDays / dayOfWeek", () => {
  assert.equal(addDays("2026-03-10", 1), "2026-03-11");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(dayOfWeek("2026-11-23"), 1); // a Monday
  assert.equal(dayOfWeek("2026-11-22"), 0); // a Sunday
});

test("isDue: daily always; weekly only Monday; monthly only the 1st", () => {
  assert.equal(isDue("daily", "2026-11-24"), true);
  assert.equal(isDue("weekly", "2026-11-23"), true);  // Monday
  assert.equal(isDue("weekly", "2026-11-24"), false); // Tuesday
  assert.equal(isDue("monthly", "2026-12-01"), true);
  assert.equal(isDue("monthly", "2026-12-02"), false);
  assert.equal(isDue("garbage", "2026-12-02"), true); // unknown → daily
});

test("periodFor daily = yesterday", () => {
  assert.deepEqual(periodFor("daily", "2026-11-24"), { from: "2026-11-23", to: "2026-11-23", label: "2026-11-23" });
});

test("periodFor weekly = the previous Mon–Sun", () => {
  const p = periodFor("weekly", "2026-11-23"); // run on Monday
  assert.equal(p.from, "2026-11-16"); // previous Monday
  assert.equal(p.to, "2026-11-22");   // previous Sunday
});

test("periodFor monthly = the whole previous calendar month", () => {
  const p = periodFor("monthly", "2026-12-01");
  assert.equal(p.from, "2026-11-01");
  assert.equal(p.to, "2026-11-30");
  assert.match(p.label, /November 2026/);
  // January → previous December of the prior year
  const j = periodFor("monthly", "2027-01-01");
  assert.equal(j.from, "2026-12-01");
  assert.equal(j.to, "2026-12-31");
});

test("isCountable excludes drafts and voided bills", () => {
  assert.equal(isCountable({ total: 10 }), true);
  assert.equal(isCountable({ total: 10, status: "completed" }), true);
  assert.equal(isCountable({ total: 10, isDraft: true }), false);
  assert.equal(isCountable({ total: 10, status: "void" }), false);
  assert.equal(isCountable(null), false);
});

test("summariseInvoices totals, payment split, top items, per-staff", () => {
  const inv = [
    { total: 11.5, vat: 1.5, payMethod: "Cash", cashier: "Ali", items: [{ name: "Milk", qty: 2 }, { name: "Bread", qty: 1 }] },
    { total: 23, vat: 3, payMethod: "Card", cashier: "Sara", items: [{ name: "Milk", qty: 1 }] },
    { total: 99, vat: 9, isDraft: true }, // ignored
    { total: 50, status: "void" },        // ignored
  ];
  const s = summariseInvoices(inv);
  assert.equal(s.orders, 2);
  assert.equal(s.revenue, 34.5);
  assert.equal(s.vat, 4.5);
  assert.equal(s.net, 30);
  assert.equal(s.avg, 17.25);
  assert.deepEqual(s.byPay, { Cash: 11.5, Card: 23 });
  assert.deepEqual(s.byStaff, { Ali: 11.5, Sara: 23 });
  assert.equal(s.topItems[0].name, "Milk");
  assert.equal(s.topItems[0].qty, 3);
});

test("summariseInvoices is safe on empty / missing fields", () => {
  const s = summariseInvoices([{}, null, { total: "oops" }]);
  assert.equal(s.orders, 2); // {} and {total:"oops"} both countable; total→0
  assert.equal(s.revenue, 0);
  assert.equal(s.avg, 0);
});

test("reportTemplateParams carries the fields an EmailJS template needs", () => {
  const p = reportTemplateParams({
    schedule: { name: "Daily Sales", email: "m@x.com", reportType: "sales", frequency: "daily" },
    account: { businessName: "Al Bahr", ownerName: "Sabith" },
    period: { from: "2026-11-23", to: "2026-11-23", label: "2026-11-23" },
    summary: summariseInvoices([{ total: 11.5, vat: 1.5, payMethod: "Cash", items: [] }]),
    generatedAt: new Date("2026-11-24T06:00:00Z"),
  });
  assert.equal(p.to_email, "m@x.com");
  assert.equal(p.business_name, "Al Bahr");
  assert.equal(p.revenue, "11.50");
  assert.equal(p.vat, "1.50");
  assert.equal(p.period_label, "2026-11-23");
  assert.match(p.report_text, /Revenue:\s+SAR 11\.50/);
});

test("planAccountSends: only due, enabled, not-already-sent schedules; idempotent", async () => {
  const loadRange = async () => [{ total: 10, vat: 1, payMethod: "Cash", items: [] }];
  const account = { businessName: "Al Bahr" };
  const schedules = [
    { id: 1, name: "Daily", email: "a@x.com", frequency: "daily", enabled: true },
    { id: 2, name: "Weekly", email: "b@x.com", frequency: "weekly", enabled: true }, // not Monday → skip
    { id: 3, name: "Off", email: "c@x.com", frequency: "daily", enabled: false },    // disabled → skip
    { id: 4, name: "NoEmail", frequency: "daily", enabled: true },                    // no email → skip
    { id: 5, name: "AlreadySent", email: "d@x.com", frequency: "daily", enabled: true, lastSent: "2026-11-24" },
  ];
  const plan = await planAccountSends({ account, schedules, todayStr: "2026-11-24", loadRange });
  assert.equal(plan.length, 1);
  assert.equal(plan[0].schedule.id, 1);
  assert.equal(plan[0].params.to_email, "a@x.com");
  assert.equal(plan[0].summary.revenue, 10);
});
