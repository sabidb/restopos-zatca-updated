// Golden tests for src/lib/sync.js status tracking — run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { initSync, syncKeyToFirestore, getSyncStatus, getPendingSyncQueue, retryPendingSync, SYNC_FIELD_BUDGET_BYTES, slimSaleForSync, fitRecordsToBudget } from "./sync.js";

test("slimSaleForSync strips heavy ZATCA artefacts but keeps financial fields", () => {
  const sale = { id:"INV-1", total:100, vat:15, items:[{n:"x"}], status:"completed",
    qr_string:"Q".repeat(600), signed_xml:"<x>".repeat(500), signed_qr_string:"z", invoice_hash:"h" };
  const slim = slimSaleForSync(sale);
  assert.equal(slim.qr_string, undefined);
  assert.equal(slim.signed_xml, undefined);
  assert.equal(slim.signed_qr_string, undefined);
  assert.equal(slim.invoice_hash, undefined);
  assert.equal(slim.total, 100);
  assert.equal(slim.vat, 15);
  assert.equal(slim.status, "completed");
  assert.deepEqual(slim.items, [{n:"x"}]);
  assert.equal(sale.qr_string.length, 600, "original object is not mutated");
});

test("fitRecordsToBudget keeps the most recent records within budget", () => {
  const recs = Array.from({length:50},(_,i)=>({ id:"s"+i, blob:"y".repeat(1000),
    createdAt:new Date(2026,10,1,0,0,i).toISOString() }));
  const kept = fitRecordsToBudget(recs, 5000);
  assert.ok(JSON.stringify(kept).length <= 5000, "fits budget");
  assert.ok(kept.length>0 && kept.length<50, "dropped some, kept some");
  const keptIds = new Set(kept.map(r=>r.id));
  assert.ok(keptIds.has("s49"), "newest kept");
  assert.ok(!keptIds.has("s0"), "oldest dropped");
});

test("an oversized SALES key is slimmed/trimmed and still written (not refused)", async () => {
  let written=null;
  const txHandles={ db:{}, doc:()=>({}), setDoc:async()=>{},
    runTransaction:async(_db,cb)=>cb({ get:async()=>({exists:()=>false,data:()=>({})}),
      set:(_ref,payload)=>{written=payload;} }) };
  initSync(txHandles);
  // ~300 fat sales (heavy qr_string each) — far over the field budget.
  const fat=Array.from({length:300},(_,i)=>({ id:"INV-"+i, total:10, vat:1.3,
    createdAt:new Date(2026,10,1,0,0,i).toISOString(), qr_string:"Q".repeat(1500) }));
  await syncKeyToFirestore("LK","restopos_sales",fat);
  assert.equal(getSyncStatus().restopos_sales.ok, true, "sales sync is not refused");
  assert.ok(written && written.restopos_sales, "something was written");
  const arr=JSON.parse(written.restopos_sales);
  assert.ok(new TextEncoder().encode(written.restopos_sales).length <= SYNC_FIELD_BUDGET_BYTES, "within budget");
  assert.ok(arr.every(s=>s.qr_string===undefined), "heavy fields stripped from cloud copy");
  assert.ok(arr.length>0, "kept the most recent sales that fit");
});

// Minimal Firestore handle mocks (same shape initSync expects).
const okHandles = { db: {}, doc: () => ({}), setDoc: async () => {} };
const failHandles = { db: {}, doc: () => ({}), setDoc: async () => { throw new Error("network down"); } };

test("a successful sync records ok + byte size", async () => {
  initSync(okHandles);
  await syncKeyToFirestore("LK", "restopos_items", [{ a: 1 }]);
  const s = getSyncStatus().restopos_items;
  assert.equal(s.ok, true);
  assert.ok(s.sizeBytes > 0);
  assert.ok(s.at);
});

test("an oversized key is refused and recorded with reason 'oversize'", async () => {
  initSync(okHandles);
  const huge = "x".repeat(SYNC_FIELD_BUDGET_BYTES + 1000);
  await syncKeyToFirestore("LK", "restopos_oversized_test_key", huge);
  const s = getSyncStatus().restopos_oversized_test_key;
  assert.equal(s.ok, false);
  assert.equal(s.reason, "oversize");
  assert.equal(s.budgetBytes, SYNC_FIELD_BUDGET_BYTES);
  assert.ok(s.sizeBytes > SYNC_FIELD_BUDGET_BYTES);
});

test("a write failure is recorded with reason 'error' and the message", async () => {
  initSync(failHandles);
  await syncKeyToFirestore("LK", "restopos_customers", [{ b: 2 }]);
  const s = getSyncStatus().restopos_customers;
  assert.equal(s.ok, false);
  assert.equal(s.reason, "error");
  assert.equal(s.message, "network down");
});

test("getSyncStatus returns a copy (callers can't mutate internals)", async () => {
  initSync(okHandles);
  await syncKeyToFirestore("LK", "restopos_users", [{ c: 3 }]);
  const snap = getSyncStatus();
  snap.restopos_users.ok = "tampered";
  assert.equal(getSyncStatus().restopos_users.ok, true);
});

test("no license key is a no-op (nothing recorded)", async () => {
  initSync(okHandles);
  await syncKeyToFirestore("", "restopos_should_not_appear", [{ d: 4 }]);
  assert.equal(getSyncStatus().restopos_should_not_appear, undefined);
});


test("transactional sync unions cloud and local sales before writing", async () => {
  let written = null;
  const cloud = [{id:"sale-cloud",total:80,updatedAt:"2026-11-28T01:00:00Z"}];
  const txHandles = {
    db: {},
    doc: () => ({}),
    setDoc: async () => {},
    runTransaction: async (_db, callback) => callback({
      get: async () => ({exists:()=>true,data:()=>({restopos_sales:JSON.stringify(cloud)})}),
      set: (_ref, payload) => { written = payload; }
    })
  };
  initSync(txHandles);
  await syncKeyToFirestore("LK", "restopos_sales", [{id:"sale-local",total:50,updatedAt:"2026-11-28T02:00:00Z"}]);
  const merged = JSON.parse(written.restopos_sales);
  assert.equal(merged.length,2);
  assert.deepEqual(new Set(merged.map(s=>s.id)),new Set(["sale-cloud","sale-local"]));
  assert.equal(getSyncStatus().restopos_sales.ok,true);
});


test("failed sync is durably queued and retries from the current local value", async () => {
  const original=globalThis.localStorage;
  const store=new Map();
  globalThis.localStorage={
    getItem:(k)=>store.has(k)?store.get(k):null,
    setItem:(k,v)=>store.set(k,String(v)),
    removeItem:(k)=>store.delete(k),
  };
  try{
    const key="restopos_sync_queue_test";
    const value={v:42,updatedAt:"2026-11-28T01:00:00Z"};
    localStorage.setItem(key,JSON.stringify(value));
    initSync(failHandles);
    await syncKeyToFirestore("QUEUE-LK",key,value);
    const queued=getPendingSyncQueue().find(q=>q.licenseKey==="QUEUE-LK"&&q.key===key);
    assert.ok(queued,"failed write remains in the local pending queue");
    assert.equal(getSyncStatus()[key].ok,false);
    initSync(okHandles);
    const r=await retryPendingSync("QUEUE-LK");
    assert.equal(r.remaining,0);
    assert.equal(getPendingSyncQueue().some(q=>q.licenseKey==="QUEUE-LK"&&q.key===key),false);
    assert.equal(getSyncStatus()[key].ok,true);
  }finally{
    if(original===undefined)delete globalThis.localStorage;else globalThis.localStorage=original;
  }
});


test("legacy archived-sales blob is skipped because invoices archive separately", async () => {
  let writes=0;
  initSync({db:{},doc:()=>({}),setDoc:async()=>{writes++;}});
  await syncKeyToFirestore("LK","restopos_archived_sales",[{id:"sale-1"}]);
  const s=getSyncStatus().restopos_archived_sales;
  assert.equal(s.ok,true);
  assert.equal(s.reason,"archived-separately");
  assert.equal(writes,0);
  assert.equal(getPendingSyncQueue().some(q=>q.licenseKey==="LK"&&q.key==="restopos_archived_sales"),false);
});
