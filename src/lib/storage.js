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

// Quota-aware localStorage write. Same key, same JSON format as a plain
// setItem — on success it is byte-identical to the old code path. On failure
// it emits a visible warning instead of silently dropping the data.
// Returns true on success, false on failure.
export function safeSet(key, value){
  const str = (typeof value==="string") ? value : JSON.stringify(value);
  try{
    if(!_backend) throw new Error("no storage backend");
    _backend.setItem(key, str);
    return true;
  }catch(e){
    const quota = isQuotaError(e);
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
export async function hydrateLargeStorage(){
 const key=keyFor("restopos_items");
 try{const saved=await readLarge(key);if(saved!==null){memory.set(key,saved);try{localStorage.removeItem("restopos_items");localStorage.setItem("restopos_items__idb","1");}catch{}return {source:"indexeddb",count:saved.length||0};}}catch(e){console.warn("[Storage] IndexedDB read failed:",e?.message||e);}
 let legacy=null;try{const raw=localStorage.getItem("restopos_items");legacy=raw?JSON.parse(raw):null;}catch{}
 if(Array.isArray(legacy)){memory.set(key,legacy);try{await writeLarge(key,legacy);localStorage.removeItem("restopos_items");localStorage.setItem("restopos_items__idb","1");return {source:"migrated",count:legacy.length};}catch(e){console.warn("[Storage] Catalogue migration remains on localStorage:",e?.message||e);return {source:"localStorage",count:legacy.length,warning:true};}}
 memory.set(key,[]);return {source:"empty",count:0};
}
export const LS={
 get:(k)=>{if(k==="restopos_items"){const key=keyFor(k);if(memory.has(key))return memory.get(key);}try{return JSON.parse(localStorage.getItem(k));}catch{return null;}},
 set:(k,v)=>{if(k==="restopos_items"){const key=keyFor(k);memory.set(key,v);writeLarge(key,v).then(()=>{try{localStorage.removeItem(k);localStorage.setItem(k+"__idb","1");}catch{}}).catch(e=>{console.error("[Storage] Catalogue IndexedDB write failed:",e?.message||e);try{localStorage.setItem(k,JSON.stringify(v));}catch(err){console.error("[Storage] No durable catalogue write succeeded:",err?.message||err);}});return true;}return safeSet(k,v);},
 del:(k)=>{try{localStorage.removeItem(k);localStorage.removeItem(k+"__idb");}catch{}if(k==="restopos_items"){const key=keyFor(k);memory.delete(key);deleteLarge(key).catch(e=>console.warn("[Storage] Catalogue delete failed:",e?.message||e));}}
};
