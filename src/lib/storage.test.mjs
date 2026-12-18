import { test } from "node:test";
import assert from "node:assert/strict";
import {
  safeSet, onStorageWarning, emitStorageWarning, isQuotaError,
  estimateUsage, checkStoragePressure, __setStorageBackend,
} from "./storage.js";

// A minimal localStorage-shaped backend for the node test runner.
function makeStore({ throwOnSet=false, quota=false }={}){
  const map=new Map();
  return {
    map,
    getItem:(k)=>map.has(k)?map.get(k):null,
    removeItem:(k)=>map.delete(k),
    setItem:(k,v)=>{
      if(throwOnSet){
        const e=new Error("quota"); if(quota){ e.name="QuotaExceededError"; e.code=22; }
        throw e;
      }
      map.set(k,String(v));
    },
  };
}

test("safeSet writes JSON-identical value on success", ()=>{
  const store=makeStore();
  __setStorageBackend(store);
  const ok=safeSet("restopos_gift_cards",[{id:1,bal:50}]);
  assert.equal(ok,true);
  assert.equal(store.getItem("restopos_gift_cards"), JSON.stringify([{id:1,bal:50}]));
  __setStorageBackend(null);
});

test("safeSet passes a string value through unchanged (no double-encode)", ()=>{
  const store=makeStore();
  __setStorageBackend(store);
  safeSet("k","already-a-string");
  assert.equal(store.getItem("k"),"already-a-string");
  __setStorageBackend(null);
});

test("safeSet returns false and emits a quota warning on a full store", ()=>{
  const store=makeStore({throwOnSet:true,quota:true});
  __setStorageBackend(store);
  const seen=[];
  const off=onStorageWarning((d)=>seen.push(d));
  const ok=safeSet("zatca_invoices_v2",[{n:1}]);
  off();
  __setStorageBackend(null);
  assert.equal(ok,false);
  assert.equal(seen.length,1);
  assert.equal(seen[0].type,"quota");
  assert.equal(seen[0].key,"zatca_invoices_v2");
});

test("non-quota write failure emits type 'error', not 'quota'", ()=>{
  const store=makeStore({throwOnSet:true,quota:false});
  __setStorageBackend(store);
  const seen=[];
  const off=onStorageWarning((d)=>seen.push(d));
  safeSet("restopos_kds_orders",[]);
  off();
  __setStorageBackend(null);
  assert.equal(seen[0].type,"error");
});

test("onStorageWarning unsubscribe stops delivery", ()=>{
  let count=0;
  const off=onStorageWarning(()=>count++);
  emitStorageWarning({type:"pressure",pct:0.9});
  off();
  emitStorageWarning({type:"pressure",pct:0.95});
  assert.equal(count,1);
});

test("a throwing listener does not break the emit loop", ()=>{
  let reached=false;
  const off1=onStorageWarning(()=>{throw new Error("boom");});
  const off2=onStorageWarning(()=>{reached=true;});
  emitStorageWarning({type:"error",key:"x"});
  off1(); off2();
  assert.equal(reached,true);
});

test("isQuotaError recognises known quota signals", ()=>{
  assert.equal(isQuotaError({name:"QuotaExceededError"}),true);
  assert.equal(isQuotaError({name:"NS_ERROR_DOM_QUOTA_REACHED"}),true);
  assert.equal(isQuotaError({code:22}),true);
  assert.equal(isQuotaError({code:1014}),true);
  assert.equal(isQuotaError(new Error("random")),false);
  assert.equal(isQuotaError(null),false);
});

test("estimateUsage returns null when the API is unavailable (node)", async ()=>{
  // node has no navigator.storage.estimate — must degrade gracefully, not throw.
  const est=await estimateUsage();
  assert.equal(est,null);
});

test("checkStoragePressure is safe with no estimate API and returns null", async ()=>{
  const seen=[];
  const off=onStorageWarning((d)=>seen.push(d));
  const est=await checkStoragePressure(0.5);
  off();
  assert.equal(est,null);
  assert.equal(seen.length,0); // can't warn without an estimate
});
