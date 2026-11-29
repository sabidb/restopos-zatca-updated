# Recovering sales lost to cloned-till ID collisions

**Read this first — what is and isn't recoverable**

Before the device-prefix lease (see `src/lib/deviceRegistry.js`), a till set up by
**copying another device's data** shared its invoice prefix and counter, so two
*different* sales could get the same `id` (`INV-<prefix>-<vno>`). The id-keyed
merge then kept one and dropped the other.

- **The cloud cannot bring these back.** Every cloud store is keyed by sale id,
  so the collision overwrote the loser there too. The cloud has only the winner.
- **The only copy of a lost sale is on the till that created it** — in that
  device's own `localStorage`, *if it has not re-synced to the merged view and
  has not been wiped*. Export each till's data **before** doing anything that
  makes it sync.
- If a till was wiped/replaced, its unique sales are **gone** — no tool can
  rebuild them. This procedure then only *quantifies* the loss (invoice-number
  gaps); it cannot restore it.

## Step 1 — export each till's sales (do this on every physical device)

Open the RestoPOS app on the till, open the browser **DevTools → Console**, paste
this, and save the file it downloads. Give each till a distinct label.

```js
(function(){
  const dump={source: prompt("Label for THIS till (e.g. counter-1):")||("till-"+Date.now())};
  for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);
    if(/^restopos_sales(_\d{4}-\d{2})?$/.test(k)) dump[k]=localStorage.getItem(k);}
  const blob=new Blob([JSON.stringify(dump)],{type:"application/json"});
  const a=document.createElement("a");a.href=URL.createObjectURL(blob);
  a.download=(dump.source||"till")+".json";a.click();
})();
```

Also export the **cloud** copy the same way from any one device after it has
synced (label it `cloud`), so the tool can see which version "won".

## Step 2 — run the recovery tool

```bash
node tools/recover-collisions.mjs counter-1.json counter-2.json cloud.json
```

It prints:
- **COLLISIONS** — ids that hold a *different* sale on different tills (real lost
  sales, now recoverable because you have both copies).
- **SUSPECTED MISSING** — gaps in each prefix's invoice-number run; sales not in
  *any* file you provided (on a till you haven't exported yet, or truly lost).
- a **SUMMARY** with counts.

It writes:
- `reconciled-sales.json` — the union, with **both** sides of every collision
  kept; the dropped one re-id'd `INV-…-REC2` and tagged with `_recovery`
  provenance. **No total or VAT is recalculated.**
- `recovery-audit.json` — the full list of collisions, reinstated sales, and gaps.

## Step 3 — review (do NOT blind-import)

`reconciled-sales.json` is a **reconciliation record for you and your
accountant**, not an automatic fix:

- A reinstated sale may **never have been reported to ZATCA**, and it carries a
  **duplicate invoice number** (same `INV-…` as its collision twin). Issuing a
  correct document (credit note / re-issue) is a **business/accountant decision**.
- Decide per reinstated sale whether it belongs in the books, then correct it
  through the proper ZATCA path — never by silently overwriting live data.

The detection logic is pure and unit-tested in `src/lib/collisionAudit.test.mjs`.
