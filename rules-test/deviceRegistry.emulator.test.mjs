// ═══════════════════════════════════════════════════════════════════
// EMULATOR TEST — cloned-till anti-collision (device-prefix lease).
//
// Proves end-to-end against the Firestore emulator: when a second till is a
// byte-copy of the first (same stored invoice prefix), the cloud claim forces
// it onto a DIFFERENT prefix, so their sale IDs diverge and the id-keyed merge
// keeps BOTH sales instead of silently dropping one.
//
//   cd rules-test && npm install && npx firebase emulators:exec --only firestore \
//     --project demo-restopos --config ../firebase.emulator.json \
//     "node --test deviceRegistry.emulator.test.mjs"
//
// Runs with security rules disabled (this validates claim/merge LOGIC; the real
// rules have their own suite in rules.test.mjs).
// ═══════════════════════════════════════════════════════════════════
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, runTransaction, getDoc } from "firebase/firestore";
import fs from "fs";
import { initDeviceRegistry, claimDevicePrefix, newOwnerNonce } from "../src/lib/deviceRegistry.js";
import { mergeRecordsById } from "../src/lib/syncMerge.js";
import { buildSaleInvoiceId } from "../src/lib/saleId.js";

const env = await initializeTestEnvironment({
  projectId: "demo-restopos",
  firestore: { rules: fs.readFileSync("../firestore.rules", "utf8"), host: "127.0.0.1", port: 8080 },
});
after(async () => { await env.cleanup(); });

test("cloned till is forced onto a different prefix; no sale is lost", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    initDeviceRegistry({ db, doc, runTransaction });

    const lic = "EMU-DEV-" + Date.now();
    const SHARED = "ABC123";                       // prefix both tills inherited from the clone
    const ownerA = newOwnerNonce(), ownerB = newOwnerNonce();

    // Till A online → claims the shared prefix.
    const a = await claimDevicePrefix(lic, SHARED, ownerA);
    assert.equal(a.prefix, SHARED);
    assert.ok(a.action === "kept" || a.action === "reclaimed", `A action=${a.action}`);

    // Till B (byte-copy of A, same stored prefix) online while A is live.
    const b = await claimDevicePrefix(lic, SHARED, ownerB);
    assert.equal(b.action, "rerolled");
    assert.notEqual(b.prefix, SHARED);

    // Each till rings ONE sale at vno=1 using its claimed prefix.
    const saleA = { id: buildSaleInvoiceId(1, a.prefix), total: 115, vat: 15, date: "2026-11-28" };
    const saleB = { id: buildSaleInvoiceId(1, b.prefix), total: 23, vat: 3, date: "2026-11-28" };
    assert.notEqual(saleA.id, saleB.id);

    // The id-keyed cloud merge (what sync does) keeps BOTH.
    assert.equal(mergeRecordsById([saleA], [saleB]).length, 2);

    // Counterfactual: WITHOUT the fix both keep SHARED → identical IDs → one lost.
    const n1 = { id: buildSaleInvoiceId(1, SHARED), total: 115, vat: 15, date: "2026-11-28" };
    const n2 = { id: buildSaleInvoiceId(1, SHARED), total: 23, vat: 3, date: "2026-11-28" };
    assert.equal(n1.id, n2.id);
    assert.equal(mergeRecordsById([n1], [n2]).length, 1); // demonstrates the pre-fix data loss

    // Cloud registry holds two distinct live prefixes for this tenant.
    const snap = await getDoc(doc(db, "client_data", lic));
    const reg = snap.data().device_prefixes;
    assert.deepEqual(new Set(Object.keys(reg)), new Set([a.prefix, b.prefix]));
    assert.equal(reg[a.prefix].owner, ownerA);
    assert.equal(reg[b.prefix].owner, ownerB);
  });
});

test("same till re-opening keeps its prefix (heartbeat, no needless re-roll)", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    initDeviceRegistry({ db, doc, runTransaction });
    const lic = "EMU-DEV-HB-" + Date.now();
    const owner = newOwnerNonce();
    const first = await claimDevicePrefix(lic, "XYZ789", owner);
    assert.equal(first.prefix, "XYZ789");
    const again = await claimDevicePrefix(lic, "XYZ789", owner, Date.now() + 60000);
    assert.equal(again.prefix, "XYZ789");
    assert.equal(again.action, "kept");
  });
});

test("three cloned tills all diverge (no shared prefix survives)", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    initDeviceRegistry({ db, doc, runTransaction });
    const lic = "EMU-DEV-3-" + Date.now();
    const prefixes = [];
    for (const owner of [newOwnerNonce(), newOwnerNonce(), newOwnerNonce()]) {
      const r = await claimDevicePrefix(lic, "SAME00", owner);
      prefixes.push(r.prefix);
    }
    assert.equal(new Set(prefixes).size, 3, "all three tills must end on distinct prefixes");
  });
});
