// Golden tests for src/lib/catalogueCloud.js — run with: npm test
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  initCatalogueCloud, setCatalogueLicense,
  persistItem, removeItem, loadAllItems, backfillCatalogue,
  catalogueCloud, buildBarcodeIndex, CATALOGUE_COLL, retryPendingCatalogueWrites,
  getPendingCatalogueWrites,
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
