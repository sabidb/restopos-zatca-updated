import { isBigKey, joinCopies, makeBigStorage } from "./bigStorage.js";
const DB="restopos-large-storage", STORE="large_values";
const memory=new Map(); let dbPromise=null;

// ═══════════════════════════════════════════════════════════════════
// STORAGE DURABILITY GUARDS
// localStorage is ~5 MiB, synchronous, and can be evicted by the browser.
// When a write fails (quota full) the old code swallowed the error, so a
// till could silently stop saving. These helpers make a failure VISIBLE —
// to the operator (banner) and to the console — without changing any key or
// value format, so no existing client data moves or is lost.
// ═══════════════════════════════════════════════════════════════════

// Injectable so the node test-runner can simulate a full / throwing store.
let _backend = (typeof localStorage!=="undefined") ? localStorage : null;
// Test-only hook. Pass null to restore the real localStorage.
export function __setStorageBackend(b){ _backend = (b===undefined) ? _backend : b; }

const _warnListeners = new Set();
// Subscribe to storage-pressure / write-failure warnings. Returns an
// unsubscribe function. Detail: {type:'quota'|'pressure', key?, pct?, message}.
export function onStorageWarning(fn){
  if(typeof fn!=="function") return ()=>{};
  _warnListeners.add(fn);
  return ()=>_warnListeners.delete(fn);
}
export function emitStorageWarning(detail){
  for(const fn of _warnListeners){ try{ fn(detail); }catch(_){ } }
  // Also surface for the DOM-level banner (App.jsx mounts a listener) when in a browser.
  try{ if(typeof window!=="undefined" && window.dispatchEvent){ window.dispatchEvent(new CustomEvent("restopos:storage-warning",{detail})); } }catch(_){ }
}

export function isQuotaError(e){
  if(!e) return false;
  // Covers Chrome/Firefox/Safari quota error names and legacy codes (22, 1014).
  return e.name==="QuotaExceededError" || e.name==="NS_ERROR_DOM_QUOTA_REACHED"
      || e.code===22 || e.code===1014;
}

const _failed = new Set();
// Quota-aware localStorage write. Same key, same JSON format as a plain
// setItem — on success it is byte-identical to the old code path. On failure
// it emits a visible warning instead of silently dropping the data.
// Returns true on success, false on failure.
export function safeSet(key, value){
  const str = (typeof value==="string") ? value : JSON.stringify(value);
  try{
    if(!_backend) throw new Error("no storage backend");
    _backend.setItem(key, str);
    // The save that failed has now worked: take the warning down by itself.
    if(_failed.delete(key) && !_failed.size) emitStorageWarning({ type:"cleared" });
    return true;
  }catch(e){
    const quota = isQuotaError(e);
    _failed.add(key);
    console.error("[Storage] Could not persist", key, e?.message||e);
    emitStorageWarning({ type: quota?"quota":"error", key, message: e?.message||String(e) });
    return false;
  }
}

// Best-effort estimate of how full the origin's storage is.
// Returns {usage,quota,pct} (pct 0..1) or null when the API is unavailable.
export async function estimateUsage(){
  try{
    if(typeof navigator==="undefined" || !navigator.storage || !navigator.storage.estimate) return null;
    const { usage=0, quota=0 } = await navigator.storage.estimate();
    if(!quota) return null;
    return { usage, quota, pct: usage/quota };
  }catch(_){ return null; }
}

// Proactive check — warns BEFORE a write fails so the operator can free space
// or sync while everything still saves. Returns the estimate (or null).
export async function checkStoragePressure(threshold=0.85){
  const est = await estimateUsage();
  if(est && est.pct>=threshold){
    emitStorageWarning({ type:"pressure", pct:est.pct, usage:est.usage, quota:est.quota });
  }
  return est;
}
function workspace(){try{return String(JSON.parse(localStorage.getItem("restopos_license_v2")||"null")?.licenseKey||"default").trim().toUpperCase()||"default";}catch{return "default";}}
function keyFor(k){return workspace()+"::"+k;}
function openDB(){
 if(typeof indexedDB==="undefined")return Promise.reject(new Error("IndexedDB unavailable"));
 if(dbPromise)return dbPromise;
 dbPromise=new Promise((resolve,reject)=>{
  const req=indexedDB.open(DB,1);
  req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains(STORE))req.result.createObjectStore(STORE,{keyPath:"key"});};
  req.onsuccess=()=>{const d=req.result;d.onversionchange=()=>{d.close();dbPromise=null;};resolve(d);};
  req.onerror=()=>{dbPromise=null;reject(req.error||new Error("IndexedDB open failed"));};
  req.onblocked=()=>{dbPromise=null;reject(new Error("IndexedDB upgrade blocked"));};
 });
 return dbPromise;
}
async function readLarge(k){const d=await openDB();return new Promise((resolve,reject)=>{const tx=d.transaction(STORE,"readonly"),r=tx.objectStore(STORE).get(k);r.onsuccess=()=>resolve(r.result?.value??null);r.onerror=()=>reject(r.error);});}
async function writeLarge(k,v){const d=await openDB();return new Promise((resolve,reject)=>{const tx=d.transaction(STORE,"readwrite");tx.objectStore(STORE).put({key:k,value:v,updatedAt:Date.now()});tx.oncomplete=()=>resolve(true);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});}
async function deleteLarge(k){const d=await openDB();return new Promise((resolve,reject)=>{const tx=d.transaction(STORE,"readwrite");tx.objectStore(STORE).delete(k);tx.oncomplete=()=>resolve(true);tx.onerror=()=>reject(tx.error);});}
// ── Growing data → IndexedDB (see bigStorage.js) ───────────────────
const BIG="ls::";
async function installBigStorage(){
 if(!invoicesInIdb())return; // trials: see below
 const real=localStorage,legacy=[];
 for(let i=0;i<real.length;i++){const k=real.key(i);if(isBigKey(k))legacy.push([k,real.getItem(k)]);}
 const big=new Map();
 const d=await openDB();
 await new Promise((resolve,reject)=>{
  const tx=d.transaction(STORE,"readwrite"),st=tx.objectStore(STORE),q=st.getAll(IDBKeyRange.bound(BIG,BIG+"\uffff"));
  q.onsuccess=()=>{
   for(const row of q.result)big.set(row.key.slice(BIG.length),row.value);
   for(const [k,v] of legacy){const joined=joinCopies(big.get(k)??null,v);big.set(k,joined);st.put({key:BIG+k,value:joined,updatedAt:Date.now()});}
  };
  tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
 });
 // Two windows of the same till each hold a copy in memory; keep them in step.
 const channel=typeof BroadcastChannel==="undefined"?null:new BroadcastChannel("restopos-big-storage");
 if(channel)channel.onmessage=({data})=>{if(data.v===null)big.delete(data.k);else big.set(data.k,data.v);};
 const persist=(k,v)=>{
  try{channel?.postMessage({k,v});}catch{}
  (v===null?deleteLarge(BIG+k):writeLarge(BIG+k,v)).catch(e=>{
   console.error("[Storage] Could not persist",k,e?.message||e);
   if(v===null)return;
   // Last resort; picked up and joined again on the next start.
   try{real.setItem(k,v);}catch(err){emitStorageWarning({type:isQuotaError(err)?"quota":"error",key:k,message:err?.message||String(err)});}
  });
 };
 const shim=makeBigStorage(real,big,persist);
 Object.defineProperty(window,"localStorage",{value:shim,configurable:true,writable:false});
 _backend=shim;
 // Freed only now: IndexedDB has confirmed every one of them and the shim serves them.
 for(const [k] of legacy)real.removeItem(k);
}
export async function hydrateLargeStorage(){
 try{await installBigStorage();}catch(e){console.warn("[Storage] Growing data stays in localStorage:",e?.message||e);}
 await hydrateInvoices();
 const key=keyFor("restopos_items");
 try{const saved=await readLarge(key);if(saved!==null){memory.set(key,saved);try{localStorage.removeItem("restopos_items");localStorage.setItem("restopos_items__idb","1");}catch{}return {source:"indexeddb",count:saved.length||0};}}catch(e){console.warn("[Storage] IndexedDB read failed:",e?.message||e);}
 let legacy=null;try{const raw=localStorage.getItem("restopos_items");legacy=raw?JSON.parse(raw):null;}catch{}
 if(Array.isArray(legacy)){memory.set(key,legacy);try{await writeLarge(key,legacy);localStorage.removeItem("restopos_items");localStorage.setItem("restopos_items__idb","1");return {source:"migrated",count:legacy.length};}catch(e){console.warn("[Storage] Catalogue migration remains on localStorage:",e?.message||e);return {source:"localStorage",count:legacy.length,warning:true};}}
 memory.set(key,[]);return {source:"empty",count:0};
}

// ── ZATCA invoice history ──────────────────────────────────────────
// Up to 5,000 invoices at 1.5–3.5 KB each do not fit in localStorage (~5 MB for
// the WHOLE app). A busy till filled it, and then every other write failed:
// activation status, purchases, sales history. The history lives in IndexedDB
// with an in-memory copy, so reads stay synchronous.
export const INVOICES_KEY="zatca_invoices_v2";
export const INVOICE_LIMIT=5000;
const numberOf=(i)=>i&&i.invoice_number;
// Union by invoice number; `next` wins, except that a stale copy can never turn
// an accepted invoice back into an unreported one. Nothing is dropped but the
// oldest beyond the limit.
export function mergeInvoices(prev,next){
 const out=new Map();
 for(const i of (Array.isArray(next)?next:[]))if(numberOf(i))out.set(i.invoice_number,i);
 for(const i of (Array.isArray(prev)?prev:[])){
  if(!numberOf(i))continue;
  const n=out.get(i.invoice_number);
  if(!n||(i.zatca_reported&&!n.zatca_reported))out.set(i.invoice_number,i);
 }
 return [...out.values()].sort((a,b)=>(Date.parse(b.timestamp)||0)-(Date.parse(a.timestamp)||0)).slice(0,INVOICE_LIMIT);
}
// Read-merge-write in ONE transaction: a second open window cannot erase
// invoices this one saved.
async function writeInvoices(key,list){
 const d=await openDB();
 return new Promise((resolve,reject)=>{
  const tx=d.transaction(STORE,"readwrite"),st=tx.objectStore(STORE),r=st.get(key);
  let merged=list;
  r.onsuccess=()=>{merged=mergeInvoices(r.result?.value,list);st.put({key,value:merged,updatedAt:Date.now()});};
  tx.oncomplete=()=>resolve(merged);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
 });
}
function legacyInvoices(){try{const v=JSON.parse(localStorage.getItem(INVOICES_KEY)||"[]");return Array.isArray(v)?v:[];}catch{return [];}}
// A trial's workspace is copied, reset and promoted by moving localStorage keys,
// and 14 days of invoices fit there, so trials keep the old place.
const invoicesInIdb=()=>!workspace().startsWith("TRIAL-");
async function hydrateInvoices(){
 if(!invoicesInIdb())return;
 const key=keyFor(INVOICES_KEY),legacy=legacyInvoices();
 try{
  const merged=await writeInvoices(key,legacy);
  memory.set(key,merged);
  // Only removed once IndexedDB has confirmed it holds every one of them.
  localStorage.removeItem(INVOICES_KEY);
 }catch(e){console.warn("[Storage] Invoice history stays in localStorage:",e?.message||e);}
}
function setInvoices(list){
 if(!invoicesInIdb())return safeSet(INVOICES_KEY,list);
 const key=keyFor(INVOICES_KEY);
 memory.set(key,list);
 writeInvoices(key,list)
  // Disk may hold more than we knew (signed in after start-up, or a second window).
  .then(merged=>{if(memory.get(key)===list)memory.set(key,merged);})
  .catch(e=>{console.error("[Storage] Invoice history write failed:",e?.message||e);safeSet(INVOICES_KEY,list);});
 return true;
}
// Small switches the till must not forget mid-session just because the disk
// write failed. Deliberately NOT used for sales: those must report a failure.
const STICKY=new Set(["restopos_zatca_phase2_status","restopos_catalogue_subcollection","restopos_catalogue_cursor"]);
const sticky=new Map();

export const LS={
 get:(k)=>{
  if(k==="restopos_items"||k===INVOICES_KEY){const key=keyFor(k);if(memory.has(key))return memory.get(key);}
  if(sticky.has(k))return sticky.get(k);
  try{return JSON.parse(localStorage.getItem(k));}catch{return null;}
 },
 set:(k,v)=>{
  if(k===INVOICES_KEY)return setInvoices(v);
  if(k==="restopos_items"){const key=keyFor(k);memory.set(key,v);writeLarge(key,v).then(()=>{try{localStorage.removeItem(k);localStorage.setItem(k+"__idb","1");}catch{}}).catch(e=>{console.error("[Storage] Catalogue IndexedDB write failed:",e?.message||e);try{localStorage.setItem(k,JSON.stringify(v));}catch(err){console.error("[Storage] No durable catalogue write succeeded:",err?.message||err);}});return true;}
  const ok=safeSet(k,v);
  if(STICKY.has(k)){if(ok)sticky.delete(k);else sticky.set(k,v);}
  return ok;
 },
 del:(k)=>{sticky.delete(k);try{localStorage.removeItem(k);localStorage.removeItem(k+"__idb");}catch{}if(k==="restopos_items"){const key=keyFor(k);memory.delete(key);deleteLarge(key).catch(e=>console.warn("[Storage] Catalogue delete failed:",e?.message||e));}}
};
