// Firestore-EMULATOR test: two tills sharing one catalogue. Run like the other
// emulator tests (npm run test:emulator). Skips when the emulator isn't reachable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { initializeApp, deleteApp } from "firebase/app";
import * as F from "firebase/firestore";

const reachable = await fetch("http://127.0.0.1:8080/").then(() => true, () => false);
const memOutbox = () => { const m = new Map(); return { put: async o => m.set(o.opId, o), get: async i => m.get(i), all: async () => [...m.values()], delete: async i => m.delete(i) }; };
async function till(name, lk) {
  const mod = await import("../../src/lib/catalogueCloud.js?till=" + name); // own module state, like a separate device
  const app = initializeApp({ projectId: "demo-restopos" }, name);
  const db = F.getFirestore(app); F.connectFirestoreEmulator(db, "127.0.0.1", 8080);
  mod.initCatalogueCloud({ ...F, db, outbox: memOutbox() }); mod.setCatalogueLicense(lk);
  return { ...mod, app };
}
const until = async (f) => { for (let i = 0; i < 100; i++) { if (f()) return true; await new Promise(r => setTimeout(r, 50)); } return false; };

test("price edit, delete and restart between two tills", { skip: !reachable }, async () => {
  const lk = "EMU-SYNC-" + Date.now();
  const A = await till("A" + lk, lk), B = await till("B" + lk, lk);
  const start = [{ id: 1, name: "Milk", price: 5 }, { id: 2, name: "Rice", price: 20 }];
  await A.backfillCatalogue(start);
  let items = start, cursor = null, reads = 0;
  const watch = () => B.watchCatalogueChanges(lk, cursor, { onChanges: (c, cur, p) => { reads += c.length; items = B.applyCloudChanges(items, c, p); cursor = cur; } });
  let stop = watch();
  await A.persistItem({ id: 1, name: "Milk", price: 6.5 });
  assert.ok(await until(() => items.find(i => i.id === 1)?.price === 6.5), "price reached the other till");
  assert.ok(!("_syncedAt" in items.find(i => i.id === 1)));
  await A.removeItem(2);
  assert.ok(await until(() => items.length === 1), "delete reached the other till");
  // Till B closes; A edits; B reopens from its cursor.
  stop(); await A.persistItem({ id: 1, name: "Milk", price: 7 });
  stop = watch();
  assert.ok(await until(() => items[0].price === 7), "edit made while closed is picked up");
  await B.overwriteCloudProducts([{ id: 1, name: "Milk", price: 8 }]);
  assert.equal((await A.loadAllItems())[0].price, 8);
  stop(); await Promise.all([deleteApp(A.app), deleteApp(B.app)]);
});
