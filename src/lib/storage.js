const DB="restopos-large-storage", STORE="large_values";
const memory=new Map(); let dbPromise=null;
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
 set:(k,v)=>{if(k==="restopos_items"){const key=keyFor(k);memory.set(key,v);writeLarge(key,v).then(()=>{try{localStorage.removeItem(k);localStorage.setItem(k+"__idb","1");}catch{}}).catch(e=>{console.error("[Storage] Catalogue IndexedDB write failed:",e?.message||e);try{localStorage.setItem(k,JSON.stringify(v));}catch(err){console.error("[Storage] No durable catalogue write succeeded:",err?.message||err);}});return true;}try{localStorage.setItem(k,JSON.stringify(v));return true;}catch(e){console.error("[Storage] Could not persist",k,e?.message||e);return false;}},
 del:(k)=>{try{localStorage.removeItem(k);localStorage.removeItem(k+"__idb");}catch{}if(k==="restopos_items"){const key=keyFor(k);memory.delete(key);deleteLarge(key).catch(e=>console.warn("[Storage] Catalogue delete failed:",e?.message||e));}}
};
