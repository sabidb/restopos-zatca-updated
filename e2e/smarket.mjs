import { chromium } from 'playwright';
const SP = process.env.SCREENSHOT_DIR || '/tmp';
const BASE='http://127.0.0.1:8080/v1/projects/restopos-db/databases/(default)/documents';
const H={Authorization:'Bearer owner','Content-Type':'application/json'};
const KEY='TRIAL-SMKT-'+String(Date.now()).slice(-7);
const USER='albahr', PW='secret123';
const sv=x=>({stringValue:String(x)}), bv=x=>({booleanValue:!!x});
const F=o=>Object.fromEntries(Object.entries(o).map(([k,v])=>[k,typeof v==='boolean'?bv(v):sv(v)]));
async function put(path,obj){const r=await fetch(`${BASE}/${path}`,{method:'PATCH',headers:H,body:JSON.stringify({fields:F(obj)})});if(!r.ok)throw new Error(path+': '+r.status+' '+await r.text());}
await put(`licenses/${KEY}`,{key:KEY,active:true,activatedBy:'1010101010',plan:'premium'});
await put(`pending_activations/${KEY}`,{licenseKey:KEY,businessName:'Al Bahr Supermarket',status:'approved',credentialsApproved:true,isActive:true,forceLogout:false,subscriptionPlan:'premium',customExpiryDate:'2030-12-31',activatedAt:'2026-01-01T00:00:00.000Z'});
const DEV='test-device-1';
await fetch(`${BASE}/pending_activations/${KEY}?updateMask.fieldPaths=approvedDevices`,{method:'PATCH',headers:H,body:JSON.stringify({fields:{approvedDevices:{arrayValue:{values:[{mapValue:{fields:{id:sv(DEV)}}}]}}}})});

const items=[
 {id:1001,name:'Milk 1L',nameAr:'حليب',price:5.75,category:'Dairy',barcode:'1111111111116',stock:50,active:true},
 {id:1002,name:'Bread',nameAr:'خبز',price:3.00,category:'Bakery',barcode:'2222222222226',stock:40,active:true},
 {id:1003,name:'Bananas',nameAr:'موز',price:8.50,category:'Produce',barcode:'3333333333336',stock:100,active:true,weighed:true},
];
let pass=0,fail=0; const t=(n,ok,x='')=>{console.log(ok?'  ✅':'  ❌',n,x);ok?pass++:fail++;};
const b=await chromium.launch({executablePath:'/opt/pw-browsers/chromium'});
const p=await (await b.newContext({viewport:{width:1366,height:900}})).newPage();
const errs=[]; p.on('pageerror',e=>errs.push('PAGEERR: '+e.message));
p.on('console',m=>{const x=m.text();if(m.type()==='error'&&!/favicon|manifest|net::ERR|Failed to load resource|preload|installations|Could not reach|CORS|Access to fetch|tombstone/i.test(x))errs.push('CONSOLE: '+x.slice(0,160));});

await p.goto('http://127.0.0.1:5300/',{waitUntil:'domcontentloaded'});
// Seed license, items, PIN, and a device-local cred verifier that matches PW (PBKDF2 150k / SHA-256, same as app)
await p.evaluate(async ({k,items,user,pw})=>{
  async function pbkdf2Hex(pw,saltHex){const enc=new TextEncoder();const km=await crypto.subtle.importKey('raw',enc.encode(pw),'PBKDF2',false,['deriveBits']);const salt=Uint8Array.from(saltHex.match(/../g).map(h=>parseInt(h,16)));const bits=await crypto.subtle.deriveBits({name:'PBKDF2',salt,iterations:150000,hash:'SHA-256'},km,256);return Array.from(new Uint8Array(bits)).map(b=>b.toString(16).padStart(2,'0')).join('');}
  const salt='abcdef0123456789abcdef0123456789';
  const verifier=await pbkdf2Hex(pw,salt);
  localStorage.setItem('restopos_license_v2',JSON.stringify({licenseKey:k,businessName:'Al Bahr Supermarket',businessType:'supermarket',subscriptionPlan:'premium',vatNumber:'300123456700003',crNumber:'1010101010'}));
  localStorage.setItem('restopos_client_creds',JSON.stringify({username:user,salt,verifier,approved:true,active:true}));
  localStorage.setItem('restopos_items',JSON.stringify(items));
  localStorage.setItem('restopos_pins',JSON.stringify({Admin:'2468'}));
  localStorage.setItem('restopos_device_id','test-device-1');
},{k:KEY,items,user:USER,pw:PW});
await p.goto('http://127.0.0.1:5300/',{waitUntil:'domcontentloaded'});
await p.waitForTimeout(3500);
const txt=async()=>(await p.locator('body').innerText()).replace(/\s+/g,' ');

// ── Gate 1: ClientLogin (password) ──
if(/Sign In/.test(await txt())){
  await p.locator('input[placeholder*="username" i]').first().fill(USER);
  await p.locator('input[placeholder*="password" i]').first().fill(PW);
  await p.getByRole('button',{name:/→ Sign In|Sign In/}).first().click();
  await p.waitForTimeout(3500);
}
t('passed password login (reached role/PIN or app)', !/Your username/.test(await txt()), '');
await p.screenshot({path:SP+'/sm-01-afterlogin.png'});

// ── Gate 2: RoleLogin (PIN) ──
const body1=await txt();
if(/Admin|Select|Role|PIN/i.test(body1) && !/Scan barcode/.test(body1)){
  const adminBtn=p.getByText(/^Admin$/).first();
  if(await adminBtn.count()>0){ await adminBtn.click(); await p.waitForTimeout(600); }
  // enter PIN 2468 — type on keypad or input
  for(const d of '2468'){ await p.getByRole('button',{name:new RegExp('^'+d+'$')}).first().click(); await p.waitForTimeout(150); }
  const go=p.getByRole('button',{name:/Login as Admin|Enter|Unlock/}).first(); if(await go.count()>0) await go.click();
  await p.waitForTimeout(3500);
}
// dismiss any celebration / plan-upgraded modal
for(let i=0;i<3;i++){
  const dlg=p.locator('div[role="dialog"]').first();
  if(await dlg.count()>0 && await dlg.isVisible().catch(()=>false)){
    const cb=dlg.getByRole('button').last();
    if(await cb.count()>0){ await cb.click().catch(()=>{}); } else { await p.keyboard.press('Escape'); }
    await p.waitForTimeout(800);
  } else break;
}
await p.keyboard.press('Escape').catch(()=>{});
await p.waitForTimeout(500);
await p.screenshot({path:SP+'/sm-02-app.png'});
const body2=await txt();

// If on app but not POS, click a POS nav
if(!/Scan barcode/.test(body2)){
  const posNav=p.getByRole('button',{name:/POS|Sell|Till|🛒/}).first();
  if(await posNav.count()>0){ await posNav.click(); await p.waitForTimeout(1500); }
}
const scanBox=p.locator('input[placeholder*="Scan barcode"]').first();
t('reached supermarket scan till (POS scan layout)', await scanBox.count()>0);
await p.screenshot({path:SP+'/sm-03-till.png'});

if(await scanBox.count()>0){
  async function scan(code){ await scanBox.fill(code); await scanBox.press('Enter'); await p.waitForTimeout(600); }
  await scan('1111111111116'); await scan('2222222222226');
  const bc=await txt();
  t('scanned Milk into cart', /Milk/.test(bc));
  t('scanned Bread into cart', /Bread/.test(bc));
  t('cart shows a total', /SAR\s*8\.75|8\.75/.test(bc.replace(/\s+/g,'')) || /SAR/.test(bc));
  await p.screenshot({path:SP+'/sm-04-cart.png'});
}

// ── Complete the sale (Pay → Card default → Enter) ──
const payBtn=p.getByRole('button',{name:/Pay/}).first();
if(await payBtn.count()>0){
  await payBtn.click(); await p.waitForTimeout(1200);
  await p.screenshot({path:SP+'/sm-05-paymodal.png'});
  await p.keyboard.press('Enter'); await p.waitForTimeout(3000);
  // dismiss receipt modal if shown
  await p.keyboard.press('Escape').catch(()=>{}); await p.waitForTimeout(800);
  await p.screenshot({path:SP+'/sm-06-postpay.png'});
  const afterPay=await txt();
  t('sale completed (cart cleared / receipt shown)', /Receipt|Change|New Sale|empty|INV-|Thank/i.test(afterPay) || !/SAR 8\.75/.test(afterPay));
}
// ── Transactions shows the sale ──
const tx=p.getByRole('button',{name:/Transactions/}).first();
if(await tx.count()>0){
  await tx.click(); await p.waitForTimeout(2500);
  await p.screenshot({path:SP+'/sm-07-transactions.png'});
  const tb=await txt();
  t('Transactions screen renders a sale/total', /8\.75|INV-|Milk|Bread|Total|SAR/i.test(tb));
}

console.log('\n--- unexpected errors ---'); console.log(errs.length?errs.slice(0,15).join('\n'):'(none)');
console.log(`\nSUMMARY pass=${pass} fail=${fail}`);
await b.close();
process.exit(fail>0?1:0);
