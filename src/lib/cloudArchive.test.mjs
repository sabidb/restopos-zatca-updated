// Failure-injection tests for src/cloudArchive.js (sale persistence) — npm test.
// Mocks the injected Firestore deps and a localStorage shim, then exercises the
// idempotency and failure/retry guarantees that keep sales from being lost or
// duplicated. Uses flushArchive() to persist synchronously (no debounce timer).
import { test } from "node:test";
import assert from "node:assert/strict";
import { initCloudArchive, archiveSalesDay, flushArchive, summariseSales } from "../cloudArchive.js";

// ── localStorage shim (fingerprint cache lives here) ──────────────
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
  clear: () => mem.clear(),
  get length() { return mem.size; },
  key: (i) => [...mem.keys()][i],
};

// ── in-memory Firestore mock ──────────────────────────────────────
const keyOf = (ref) => `${ref.collPath}/${ref.id}`;
function makeFb(store, opts = {}) {
  let commits = 0;
  return {
    db: {},
    collection: (_db, ...path) => ({ collPath: path.join("/") }),
    doc: (coll, id) => ({ collPath: coll.collPath, id }),
    setDoc: async (ref, body) => { store[keyOf(ref)] = { ...(store[keyOf(ref)] || {}), ...body }; },
    writeBatch: () => {
      const ops = [];
      return {
        set(ref, body) { ops.push([ref, body]); },
        async commit() {
          commits++;
          if (opts.failTimes && commits <= opts.failTimes) throw new Error("network down");
          for (const [ref, body] of ops) store[keyOf(ref)] = { ...(store[keyOf(ref)] || {}), ...body };
        },
      };
    },
  };
}
const invoiceDocs = (store, lic) => Object.keys(store).filter((k) => k.startsWith(`client_data/${lic}/invoices/`));
const sale = (id, total, vat) => ({ id, invoice_number: id, total, vat, items: [], date: "2026-11-22" });

test("re-archiving the same sales creates no duplicate invoice documents", async () => {
  mem.clear(); const store = {};
  initCloudArchive(makeFb(store));
  const sales = [sale("INV-1", 35, 4.57), sale("INV-2", 10, 1.3)];
  archiveSalesDay("LICA", "2026-11-22", sales); await flushArchive();
  assert.equal(invoiceDocs(store, "LICA").length, 2);
  // second identical run — fingerprint cache skips them, and merge-by-id means
  // even a write would hit the same two docs.
  archiveSalesDay("LICA", "2026-11-22", sales); await flushArchive();
  assert.equal(invoiceDocs(store, "LICA").length, 2);
});

test("a sale re-sent under the same id updates one document, never two", async () => {
  mem.clear(); const store = {};
  initCloudArchive(makeFb(store));
  archiveSalesDay("LICB", "2026-11-22", [sale("DUP", 35, 4.57)]); await flushArchive();
  archiveSalesDay("LICB", "2026-11-22", [sale("DUP", 50, 6.52)]); await flushArchive();
  const docs = invoiceDocs(store, "LICB");
  assert.equal(docs.length, 1);
  assert.equal(store[docs[0]].total, 50); // updated in place
});

test("a commit failure is contained (no throw, no partial write) and a retry completes it", async () => {
  mem.clear(); const store = {};
  initCloudArchive(makeFb(store, { failTimes: 1 }));
  // first attempt: the batch commit throws — flushArchive must not throw, and
  // nothing may be written for the sale.
  archiveSalesDay("LICC", "2026-11-22", [sale("X", 5, 0.65)]);
  await assert.doesNotReject(flushArchive());
  assert.equal(invoiceDocs(store, "LICC").length, 0);
  // retry: the next cycle succeeds and the sale lands — not lost.
  archiveSalesDay("LICC", "2026-11-22", [sale("X", 5, 0.65)]);
  await flushArchive();
  assert.equal(invoiceDocs(store, "LICC").length, 1);
});


test("archive summary is status-aware and deduplicates IDs",()=>{
  const rows=[
    sale("A",20,2.61),
    {...sale("A",50,6.52),updatedAt:"2026-11-22T12:00:00Z"},
    {...sale("D",100,13.04),isDraft:true},
    {...sale("R",75,9.78),status:"refunded"},
    {...sale("V",40,5.22),status:"voided"},
    {...sale("P",10,1.30),status:"pending"},
  ];
  const s=summariseSales(rows);
  assert.equal(s.n,1);
  assert.equal(s.total,50);
  assert.equal(s.vat,6.52);
  assert.ok(s.fingerprint);
});
test("archive fingerprint detects same-count same-total content edits",async()=>{
  mem.clear();const store={};initCloudArchive(makeFb(store));
  const first=[{...sale("SAME",100,13),items:[{name:"A",qty:1,price:100}],updatedAt:"2026-11-22T10:00:00Z"}];
  archiveSalesDay("LICD","2026-11-22",first);await flushArchive();
  const indexKey="client_data/LICD/sales_index/index";
  const before=store[indexKey].days["2026-11-22"].fingerprint;
  const second=[{...sale("SAME",100,13),items:[{name:"B",qty:1,price:100}],updatedAt:"2026-11-22T11:00:00Z"}];
  archiveSalesDay("LICD","2026-11-22",second);await flushArchive();
  const after=store[indexKey].days["2026-11-22"].fingerprint;
  assert.notEqual(after,before,"archive index changes even when count and totals do not");
  const docs=invoiceDocs(store,"LICD");
  assert.equal(docs.length,1);
  assert.equal(store[docs[0]].items[0].name,"B");
});

// ── Pruning confirmed history off a full device ────────────────────
import { selectPrunableDates, pruneConfirmedLocalHistory } from "../cloudArchive.js";

// A day's local sales and the cloud-index summary that confirms them.
const daySale = (id, date) => ({ id, invoice_number: id, total: 10, vat: 1.3, items: [], date });
function cloudIndexFor(localByDay) {
  const days = {};
  for (const [date, list] of Object.entries(localByDay)) days[date] = summariseSales(list);
  return days;
}

test("selectPrunableDates keeps recent days, prunes only confirmed older ones", () => {
  const localByDay = {};
  // 40 days of one sale each, oldest→newest.
  for (let d = 1; d <= 40; d++) localByDay[`2026-01-${String(d).padStart(2,"0")}`] = [daySale(`INV-${d}`, `2026-01-${String(d).padStart(2,"0")}`)];
  const index = cloudIndexFor(localByDay);
  // Tiny budget so only the keepRecentDays window survives on size grounds.
  const { prune, keep } = selectPrunableDates({ index, localByDay, budgetBytes: 1, keepRecentDays: 14 });
  assert.equal(keep.size, 14, "the newest 14 days are always kept");
  assert.equal(prune.size, 26, "the older 26 confirmed days are pruned");
  assert.ok(keep.has("2026-01-40") && keep.has("2026-01-27"), "newest window kept");
  assert.ok(prune.has("2026-01-01") && !keep.has("2026-01-01"), "oldest pruned");
});

test("selectPrunableDates never prunes a day the cloud cannot confirm", () => {
  const localByDay = {};
  for (let d = 1; d <= 20; d++) localByDay[`2026-02-${String(d).padStart(2,"0")}`] = [daySale(`INV-${d}`, `2026-02-${String(d).padStart(2,"0")}`)];
  const index = cloudIndexFor(localByDay);
  delete index["2026-02-02"];                       // missing from cloud entirely
  index["2026-02-03"] = { n: 9, total: 9, vat: 9, fingerprint: "zzz" }; // mismatch
  const { prune } = selectPrunableDates({ index, localByDay, budgetBytes: 1, keepRecentDays: 2 });
  assert.ok(!prune.has("2026-02-02"), "a day missing from the cloud is never pruned");
  assert.ok(!prune.has("2026-02-03"), "a day whose fingerprint disagrees is never pruned");
  assert.ok(prune.has("2026-02-01"), "a confirmed older day is still pruned");
});

// fb mock that also answers loadArchiveIndex's getDoc with a supplied index.
function makeFbWithIndex(store, indexDays) {
  const base = makeFb(store);
  return { ...base, getDoc: async () => ({ exists: () => true, data: () => ({ days: indexDays }) }) };
}

test("pruneConfirmedLocalHistory frees confirmed history but keeps unconfirmed + live set", async () => {
  mem.clear();
  const old1 = daySale("OLD-1", "2026-03-01");
  const old2 = daySale("OLD-2", "2026-03-02");
  const unconfirmed = daySale("NEW-X", "2026-03-03");
  // Two monthly buckets + archived_sales hold the history; restopos_sales is live.
  mem.set("restopos_sales_2026-03", JSON.stringify([old1, old2, unconfirmed]));
  mem.set("restopos_archived_sales", JSON.stringify([old1, old2]));
  mem.set("restopos_sales", JSON.stringify([daySale("LIVE-1", "2026-03-10")]));
  // Cloud confirms the two OLD days only (not NEW-X).
  const index = cloudIndexFor({ "2026-03-01": [old1], "2026-03-02": [old2] });
  initCloudArchive(makeFbWithIndex({}, index));

  const r = await pruneConfirmedLocalHistory("LICP", { budgetBytes: 1, keepRecentDays: 0 });
  assert.equal(r.reason, "ok");
  assert.ok(r.pruned >= 2, "removed the confirmed sales");

  const bucket = JSON.parse(mem.get("restopos_sales_2026-03"));
  assert.deepEqual(bucket.map(s => s.id), ["NEW-X"], "unconfirmed day survives in the bucket");
  const arch = JSON.parse(mem.get("restopos_archived_sales"));
  assert.equal(arch.length, 0, "confirmed archived sales removed");
  const live = JSON.parse(mem.get("restopos_sales"));
  assert.deepEqual(live.map(s => s.id), ["LIVE-1"], "the live working set is never touched");
});

test("pruneConfirmedLocalHistory prunes nothing without a cloud handle or index", async () => {
  mem.clear();
  mem.set("restopos_sales_2026-04", JSON.stringify([daySale("A", "2026-04-01")]));
  initCloudArchive(null);
  const r1 = await pruneConfirmedLocalHistory("LICQ", { budgetBytes: 1, keepRecentDays: 0 });
  assert.equal(r1.reason, "no-cloud");
  // Empty cloud index → nothing confirmed → nothing pruned.
  initCloudArchive(makeFbWithIndex({}, {}));
  const r2 = await pruneConfirmedLocalHistory("LICQ", { budgetBytes: 1, keepRecentDays: 0 });
  assert.equal(r2.reason, "empty-index");
  assert.equal(JSON.parse(mem.get("restopos_sales_2026-04")).length, 1, "history untouched");
});
