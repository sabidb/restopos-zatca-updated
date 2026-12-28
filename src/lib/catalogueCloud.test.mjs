// Golden tests for src/lib/catalogueCloud.js — run with: npm test
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  initCatalogueCloud, setCatalogueLicense,
  persistItem, removeItem, loadAllItems, backfillCatalogue,
  catalogueCloud, buildBarcodeIndex, CATALOGUE_COLL, retryPendingCatalogueWrites,
  getPendingCatalogueWrites, getCatalogueIdSets, purgeOldTombstones, getCatalogueCount,
} from "./catalogueCloud.js";

function mockFb() {
  const store = new Map();
  const join = segs => segs.join("/");
  return {
    db: {},
    doc: (_db, ...segs) => ({ __path: join(segs) }),
    collection: (_db, ...segs) => ({ __coll: join(segs) }),
    setDoc: async (ref, data) => { store.set(ref.__path, data); },
    deleteDoc: async ref => { store.delete(ref.__path); },
    getDocs: async collRef => {
      const prefix = collRef.__coll + "/";
      const docs = [...store.entries()]
        .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
        .map(([path, data]) => ({ id: path.split("/").pop(), data }));
      return { forEach: cb => docs.forEach(d => cb({ id: d.id, data: () => d.data })) };
    },
    writeBatch: () => {
      const ops = [];
      return {
        set: (ref, data) => ops.push([ref.__path, data]),
        commit: async () => { for (const [p, d] of ops) store.set(p, d); },
      };
    },
    where: (field, op, val) => ({ __where: [field, op, val] }),
    query: (collRef, ...conds) => ({ __coll: collRef.__coll, __conds: conds }),
    getCountFromServer: async ref => {
      const coll = ref.__coll;
      const conds = ref.__conds || [];
      const prefix = coll + "/";
      const rows = [...store.entries()]
        .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
        .map(([, data]) => data);
      const matched = rows.filter(d => conds.every(c => {
        const [f, op, v] = c.__where;
        return op === "==" ? d[f] === v : true;
      }));
      return { data: () => ({ count: matched.length }) };
    },
    _store: store,
  };
}

function mockOutbox() {
  const store = new Map();
  const copy = x => x == null ? x : JSON.parse(JSON.stringify(x));
  return {
    put: async op => store.set(op.opId, copy(op)),
    get: async id => copy(store.get(id)),
    all: async () => [...store.values()].map(copy),
    delete: async id => store.delete(id),
    _store: store,
  };
}

let fb, outbox;
beforeEach(() => {
  fb = mockFb();
  outbox = mockOutbox();
  initCatalogueCloud({ ...fb, outbox });
  setCatalogueLicense("LK1");
});

test("persist writes one document per product and clears its durable outbox entry", async () => {
  assert.equal(await persistItem({ id: 7, name: "Milk" }), true);
  assert.ok(fb._store.has(`client_data/LK1/${CATALOGUE_COLL}/7`));
  assert.equal((await getPendingCatalogueWrites()).length, 0);
});

test("loadAllItems returns active products and remove leaves a recoverable tombstone", async () => {
  await persistItem({ id: 1, name: "A" });
  await persistItem({ id: 2, name: "B" });
  assert.equal((await loadAllItems()).length, 2);
  await removeItem(1);
  assert.deepEqual((await loadAllItems()).map(i => i.id).sort(), [2]);
  assert.equal(fb._store.get(`client_data/LK1/${CATALOGUE_COLL}/1`).isDeleted, true);
});

test("backfill writes everything in batches of <=400 and is idempotent", async () => {
  const items = Array.from({ length: 401 }, (_, i) => ({ id: i + 1, name: "p" + i }));
  const r = await backfillCatalogue(items);
  assert.equal(r.written, 401);
  assert.equal(r.batches, 2);
  assert.equal((await loadAllItems()).length, 401);
  await backfillCatalogue(items);
  assert.equal((await loadAllItems()).length, 401);
});

test("backfill does not resurrect a cloud tombstone from a stale till", async () => {
  const path = `client_data/LK1/${CATALOGUE_COLL}/9`;
  fb._store.set(path, { id: 9, isDeleted: true, deletedAt: "2026-12-10T00:00:00.000Z" });
  const result = await backfillCatalogue([{ id: 9, name: "Deleted item" }, { id: 10, name: "Active item" }]);
  assert.equal(result.written, 1);
  assert.deepEqual((await loadAllItems()).map(x => x.id), [10]);
  assert.equal(fb._store.get(path).isDeleted, true);
});

test("no license → safe no-ops", async () => {
  setCatalogueLicense(null);
  assert.equal(await persistItem({ id: 9, name: "X" }), false);
  assert.equal(fb._store.size, 0);
  assert.deepEqual(await backfillCatalogue([]), { written: 0, batches: 0 });
});

test("catalogueCloud adapter proxies persist/remove/loadAll", async () => {
  assert.equal(await catalogueCloud.persist({ id: 5, name: "Z" }), true);
  assert.ok(fb._store.has(`client_data/LK1/${CATALOGUE_COLL}/5`));
  assert.equal(await catalogueCloud.remove(5), true);
  assert.equal((await catalogueCloud.loadAll()).length, 0);
});

test("buildBarcodeIndex maps every barcode to its product (incl. multi-barcode)", () => {
  const items = [
    { id: 1, name: "Milk", barcode: "111" },
    { id: 2, name: "Bread", barcodes: ["222", "333"] },
  ];
  const idx = buildBarcodeIndex(items);
  assert.equal(idx.get("111").id, 1);
  assert.equal(idx.get("222").id, 2);
  assert.equal(idx.get("333").id, 2);
});

test("failed product write remains in durable outbox and retries successfully", async () => {
  fb.setDoc = async () => { throw new Error("network down"); };
  initCatalogueCloud({ ...fb, outbox });
  assert.equal(await persistItem({ id: 44, name: "Rice" }), false);
  assert.equal((await getPendingCatalogueWrites()).length, 1);
  fb.setDoc = async (ref, data) => { fb._store.set(ref.__path, data); };
  initCatalogueCloud({ ...fb, outbox });
  const result = await retryPendingCatalogueWrites("LK1");
  assert.deepEqual(result, { attempted: 1, succeeded: 1, remaining: 0 });
  assert.equal((await loadAllItems())[0].name, "Rice");
});

test("failed product deletion remains queued and is retried", async () => {
  await persistItem({ id: 55, name: "Sugar" });
  fb.setDoc = async (ref, data) => {
    if (data.isDeleted) throw new Error("network down");
    fb._store.set(ref.__path, data);
  };
  initCatalogueCloud({ ...fb, outbox });
  assert.equal(await removeItem(55), false);
  assert.equal((await getPendingCatalogueWrites()).length, 1);
  fb.setDoc = async (ref, data) => { fb._store.set(ref.__path, data); };
  initCatalogueCloud({ ...fb, outbox });
  const result = await retryPendingCatalogueWrites("LK1");
  assert.equal(result.remaining, 0);
  assert.equal((await loadAllItems()).length, 0);
  assert.equal(fb._store.get(`client_data/LK1/${CATALOGUE_COLL}/55`).isDeleted, true);
});

test("catalogue read failure rejects instead of masquerading as an empty catalogue", async () => {
  fb.getDocs = async () => { throw new Error("permission-denied"); };
  initCatalogueCloud({ ...fb, outbox });
  await assert.rejects(loadAllItems(), /permission-denied/);
});

test("without a durable outbox and no IndexedDB, writes fall back to a direct cloud write", async () => {
  // No injected outbox → the module uses its default IndexedDB outbox, which is
  // unavailable under node. A till in this state must still reach the cloud
  // rather than silently dropping the change.
  initCatalogueCloud({ ...fb });
  assert.equal(typeof indexedDB, "undefined");
  assert.equal(await persistItem({ id: 88, name: "Fallback" }), true);
  const path = `client_data/LK1/${CATALOGUE_COLL}/88`;
  assert.ok(fb._store.has(path));
  assert.equal(fb._store.get(path).isDeleted, false);
  assert.equal(await removeItem(88), true);
  assert.equal(fb._store.get(path).isDeleted, true);
});

test("getCatalogueIdSets separates live product ids from tombstoned ids", async () => {
  await persistItem({ id: 1, name: "A" });
  await persistItem({ id: 2, name: "B" });
  await removeItem(2);
  const { liveIds, deletedIds } = await getCatalogueIdSets("LK1");
  assert.deepEqual([...liveIds].sort(), ["1"]);
  assert.deepEqual([...deletedIds].sort(), ["2"]);
});

test("purgeOldTombstones removes only tombstones older than the window", async () => {
  const coll = `client_data/LK1/${CATALOGUE_COLL}`;
  const old = new Date(Date.now() - 100 * 86400000).toISOString();
  const recent = new Date(Date.now() - 1 * 86400000).toISOString();
  fb._store.set(`${coll}/1`, { id: 1, name: "live" });
  fb._store.set(`${coll}/2`, { id: 2, isDeleted: true, deletedAt: old });
  fb._store.set(`${coll}/3`, { id: 3, isDeleted: true, deletedAt: recent });
  fb._store.set(`${coll}/4`, { id: 4, isDeleted: true }); // no deletedAt → kept
  const r = await purgeOldTombstones("LK1", 90);
  assert.equal(r.purged, 1);
  assert.ok(!fb._store.has(`${coll}/2`), "stale tombstone purged");
  assert.ok(fb._store.has(`${coll}/3`), "recent tombstone kept");
  assert.ok(fb._store.has(`${coll}/4`), "undated tombstone kept");
  assert.ok(fb._store.has(`${coll}/1`), "live product kept");
});

test("a newer product edit queued during an in-flight write is applied last", async () => {
  let release;
  let first = true;
  fb.setDoc = async (ref, data) => {
    if (first) {
      first = false;
      await new Promise(resolve => { release = resolve; });
    }
    fb._store.set(ref.__path, data);
  };
  initCatalogueCloud({ ...fb, outbox });
  const firstWrite = persistItem({ id: 77, name: "Old" });
  await new Promise(resolve => setImmediate(resolve));
  const secondWrite = persistItem({ id: 77, name: "New" });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([firstWrite, secondWrite]);
  assert.equal((await loadAllItems())[0].name, "New");
  assert.equal((await getPendingCatalogueWrites()).length, 0);
});

test("getCatalogueCount returns the live item count (total minus tombstones) without a full read", async () => {
  await persistItem({ id: 1, name: "A" });
  await persistItem({ id: 2, name: "B" });
  await persistItem({ id: 3, name: "C" });
  // Seed a tombstone directly (isDeleted) — removeItem goes through the outbox.
  fb._store.set(`client_data/LK1/${CATALOGUE_COLL}/3`, { id: 3, isDeleted: true });
  assert.equal(await getCatalogueCount("LK1"), 2); // 3 docs, 1 tombstone => 2 live
  // Must match what loadAllItems actually returns (live only).
  assert.equal((await loadAllItems()).length, 2);
});

test("getCatalogueCount returns null when count() is not available, so callers fall back to a full read", async () => {
  const noCount = mockFb();
  delete noCount.getCountFromServer;
  initCatalogueCloud({ ...noCount, outbox });
  setCatalogueLicense("LK1");
  assert.equal(await getCatalogueCount("LK1"), null);
});
