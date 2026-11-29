#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════
// Collision recovery CLI — reconcile sales exported from each till + cloud.
//
//   node tools/recover-collisions.mjs <source1.json> <source2.json> [...]
//
// Each JSON file may be: a bare array of sales, {source,sales:[...]}, or a
// localStorage dump object (every "restopos_sales" / "restopos_sales_YYYY-MM"
// array in it is gathered). See docs/COLLISION-RECOVERY.md for how to export.
//
// Writes:  reconciled-sales.json  (union, both sides of each collision kept)
//          recovery-audit.json    (collisions, reinstated sales, sequence gaps)
// Recalculates NOTHING. Output is a reconciliation record for owner/accountant
// review — it does not re-file ZATCA.
// ═══════════════════════════════════════════════════════════════════
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectCollisions, detectSequenceGaps, reconcile } from "../src/lib/collisionAudit.js";

const files = process.argv.slice(2).filter((a) => !a.startsWith("-"));
if (!files.length) {
  console.error("usage: node tools/recover-collisions.mjs <source1.json> <source2.json> [...]");
  console.error("  one file per till / cloud export. See docs/COLLISION-RECOVERY.md");
  process.exit(1);
}

function loadSource(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const label = path.basename(file).replace(/\.json$/i, "");
  if (Array.isArray(raw)) return { name: label, sales: raw };
  if (Array.isArray(raw.sales)) return { name: raw.source || label, sales: raw.sales };
  const sales = [];
  for (const [k, v] of Object.entries(raw)) {
    if (/^restopos_sales(_\d{4}-\d{2})?$/.test(k)) {
      let arr = v;
      if (typeof v === "string") { try { arr = JSON.parse(v); } catch { arr = []; } }
      if (Array.isArray(arr)) sales.push(...arr);
    }
  }
  return { name: raw.source || label, sales };
}

const sources = files.map(loadSource);
console.log("\nSources loaded:");
for (const s of sources) console.log(`  • ${s.name.padEnd(24)} ${s.sales.length} sales`);

const collisions = detectCollisions(sources);
const gaps = detectSequenceGaps(sources);
const { sales, audit } = reconcile(sources);

console.log("\n── COLLISIONS (same id, different sale on different sources) ──");
if (!collisions.length) console.log("  none — no sale was lost to an id collision across these sources.");
for (const col of collisions) {
  console.log(`  ${col.id}:`);
  for (const v of col.versions) console.log(`     total ${v.total.toFixed(2)} vat ${v.vat.toFixed(2)}  ${v.date} ${v.time}  from [${v.sources.join(", ")}]`);
}

console.log("\n── SUSPECTED MISSING (invoice-number gaps per prefix) ──");
const withGaps = gaps.filter((g) => g.missingCount);
if (!withGaps.length) console.log("  none — no gaps in the invoice-number sequences provided.");
for (const g of withGaps) console.log(`  prefix ${g.prefix}: ${g.missingCount} missing in ${g.min}..${g.max}  → vno ${g.missing.slice(0, 40).join(", ")}${g.missing.length > 40 ? " …" : ""}`);

console.log("\n── SUMMARY ──");
console.log(`  unique sale ids ........ ${audit.counts.uniqueIds}`);
console.log(`  collided ids ........... ${audit.counts.collidedIds}`);
console.log(`  sales reinstated ....... ${audit.counts.salesReinstated}  (re-id'd "<id>-REC2…", both sides kept)`);
console.log(`  suspected missing (gaps) ${audit.counts.suspectedMissingFromGaps}  (not in ANY source provided)`);
console.log(`  unified sale count ..... ${audit.counts.unifiedTotal}`);

fs.writeFileSync("reconciled-sales.json", JSON.stringify(sales, null, 2));
fs.writeFileSync("recovery-audit.json", JSON.stringify(audit, null, 2));
console.log(`\nWrote reconciled-sales.json (${sales.length} sales) and recovery-audit.json`);
console.log("NOTE: reconciled output is a record for accountant review. Reinstated sales may");
console.log("never have been ZATCA-reported and may carry duplicate invoice numbers — correcting");
console.log("that (credit notes / re-issue) is a business decision, not done by this tool.\n");

void fileURLToPath; // keep import for path resolution parity
