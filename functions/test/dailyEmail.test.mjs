// Runs against the real Firestore emulator (npm run test:emulator); the mail
// sender and the clock are stand-ins.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { makeDailyEmail, parseEmails } from "../dailyEmail.js";

let db, sent, fail, clock;
const KEY = "RESTO-REPORT-1", DAY = "2027-01-02";
const AT_0005 = Date.parse("2027-01-02T21:05:00Z"); // 00:05 on 3 January in Riyadh
const mailer = () => makeDailyEmail({
  db, now: () => clock, pause: async () => {},
  send: async (m) => { if (fail) throw new Error("mail down"); sent.push(m); },
});
const bill = (id, total, date = DAY, extra = {}) => ({
  id, date, total, vat: Math.round((total * 15 / 115) * 100) / 100, payMethod: "Cash", status: "completed",
  createdAt: `${date}T10:00:00.000Z`, items: [{ name: "Milk", qty: 1, price: total, category: "Dairy" }], ...extra,
});
const addBill = (b, doc = b.id) => db.doc(`client_data/${KEY}/invoices/${doc}`).set(b);
const log = async (day = DAY) => (await db.doc(`report_log/${KEY}_${day}`).get()).data();

before(() => {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "run under emulators:exec");
  if (!getApps().length) initializeApp({ projectId: process.env.GCLOUD_PROJECT || "restopos-db" });
  db = getFirestore();
});
beforeEach(async () => {
  sent = []; fail = false; clock = AT_0005;
  for (const c of ["report_settings", "report_log", "zatca_phase2_invoices", "zatca_phase2_invoices_prod", "error_logs"]) {
    for (const d of await db.collection(c).listDocuments()) await d.delete();
  }
  await db.recursiveDelete(db.doc(`client_data/${KEY}`));
  await db.doc(`pending_activations/${KEY}`).set({ businessName: "A&B <Mart>", vatNumber: "300", isActive: true });
  await db.doc(`report_settings/${KEY}`).set({ emails: ["owner@shop.com", "two@shop.com"], enabled: true });
});

test("adds both tills for yesterday, and only what counts", async () => {
  await addBill(bill("INV-772SZC-1", 100));
  await addBill(bill("INV-CRSAAE-1", 50, DAY, { payMethod: "Card" }));
  await addBill(bill("INV-CRSAAE-2", 30, DAY, { status: "refunded" }));
  await addBill(bill("INV-CRSAAE-3", 70, "2027-01-03")); // rung after midnight
  await addBill(bill("D-CRSAAE-4A", 999, DAY, { isDraft: true }));
  await db.doc(`client_data/${KEY}/purchase_docs/p1`).set({ id: "p1", invoiceDate: DAY, total: 23, subtotal: 20, vatAmount: 3 });
  await db.doc(`client_data/${KEY}`).set({
    restopos_expenses: JSON.stringify([{ date: DAY, amount: 12.5 }, { date: "2027-01-01", amount: 9 }]),
    device_prefixes: { "772SZC": { owner: "x", heartbeat: `${DAY}T18:30:00.000Z` } },
  });
  const tally = await mailer().runAll();
  assert.deepEqual(tally, { day: DAY, sent: 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "owner@shop.com,two@shop.com");
  const { html, subject } = sent[0];
  assert.match(subject, /SAR 150\.00 on 2027-01-02/);
  for (const s of ["SAR 150.00", "2 bills", "Till 772SZC, 1 bills, last online 2027-01-02 21:30", "Till CRSAAE", "SAR 23.00", "SAR 12.50", "1, SAR 30.00"]) assert.ok(html.includes(s), s);
  assert.ok(html.includes("A&amp;B &lt;Mart&gt;") && !html.includes("<Mart>"), "names are escaped");
  assert.deepEqual((await log()).totals, { revenue: 150, count: 2 });
});

test("the later runs never send a second copy, and two at once send one", async () => {
  await addBill(bill("INV-772SZC-1", 100));
  await Promise.all([mailer().runAll(), mailer().runAll()]);
  await mailer().runAll();
  assert.equal(sent.length, 1);
});

test("a failed send is retried, then given up after three tries", async () => {
  fail = true;
  assert.equal((await mailer().runAll()).failed, 1);
  assert.equal((await db.doc(`report_settings/${KEY}`).get()).data().last.error, "mail down");
  fail = false;
  assert.equal((await mailer().runAll()).sent, 1);
  await db.doc(`report_log/${KEY}_${DAY}`).set({ status: "failed", attempts: 3 });
  assert.equal((await mailer().runAll()).skipped, 1);
});

test("switched-off and deactivated clients get nothing", async () => {
  await db.doc(`pending_activations/${KEY}`).update({ isActive: false });
  assert.equal((await mailer().runAll()).inactive, 1);
  await db.doc(`report_settings/${KEY}`).update({ enabled: false });
  assert.deepEqual(await mailer().runAll(), { day: DAY });
  assert.equal(sent.length, 0);
});

test("bills that arrive late are corrected once in the next report", async () => {
  await addBill(bill("INV-772SZC-1", 100));
  await mailer().runAll();
  await addBill(bill("INV-CRSAAE-9", 40)); // the offline till comes back
  clock += 86400000; await mailer().runAll();
  assert.match(sent[1].html, /Correction for 2027-01-02: sales are now SAR 140\.00 \(2 bills\)\. The report already sent said SAR 100\.00 \(1 bills\)/);
  assert.match(sent[1].html, /No sales were recorded/);
  clock += 86400000; await mailer().runAll();
  assert.doesNotMatch(sent[2].html, /Correction/);
});

test("ZATCA counts come from whichever store holds this client, never a guess", async () => {
  await addBill(bill("INV-772SZC-1", 100));
  await mailer().sendTest(KEY, DAY, ["a@b.com"]);
  assert.match(sent[0].html, /ZATCA status could not be checked/);
  const put = (c, id, submissionStatus) => db.doc(`${c}/${id}`).set({ licenseKey: KEY, submissionStatus });
  await put("zatca_phase2_invoices_prod", "a", "reported");
  await put("zatca_phase2_invoices_prod", "b", "reporting_queued");
  await put("zatca_phase2_invoices_prod", "c", "reporting_failed");
  await mailer().sendTest(KEY, DAY, ["a@b.com"]);
  assert.match(sent[1].html, /1 invoice\(s\) were rejected or failed/);
  assert.match(sent[1].html, /1 invoice\(s\) are still waiting/);
  await put("zatca_phase2_invoices", "z", "reported");
  await mailer().sendTest(KEY, DAY, ["a@b.com"]);
  assert.match(sent[2].html, /ZATCA status could not be checked/);
});

test("app errors of that day are listed; a test does not use up the nightly report", async () => {
  await addBill(bill("INV-772SZC-1", 100));
  await db.collection("error_logs").add({ licenseKey: KEY, message: "boom", createdAt: new Date("2027-01-02T09:00:00Z") });
  await db.collection("error_logs").add({ licenseKey: KEY, message: "old", createdAt: new Date("2027-01-01T09:00:00Z") });
  await mailer().sendTest(KEY, DAY, ["a@b.com"]);
  assert.match(sent[0].subject, /^Test: /);
  assert.match(sent[0].html, /recorded 1 error\(s\): boom/);
  assert.equal(await log(), undefined);
  assert.equal((await mailer().runAll()).sent, 1);
});

test("addresses are cleaned and checked", () => {
  assert.deepEqual(parseEmails(" A@b.com, a@b.com;c@d.sa "), ["a@b.com", "c@d.sa"]);
  assert.deepEqual(parseEmails(""), []);
  for (const bad of ["abc", "a@b", "a@b.com>x"]) assert.throws(() => parseEmails(bad), /not a valid/);
  assert.throws(() => parseEmails("a@b.co,b@b.co,c@b.co,d@b.co,e@b.co,f@b.co"), /5 email/);
});

test("only the admin can call the settings function", async () => {
  const r = await fetch(`http://127.0.0.1:5001/${process.env.GCLOUD_PROJECT || "restopos-db"}/us-central1/adminDailyReport`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: { action: "list" } }),
  });
  assert.equal(r.status, 401);
});
