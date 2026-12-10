#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════
// MIGRATE AN OLD POS's MySQL PRODUCTS → a RestoPOS-importable CSV.
//
// Many shops run an older POS that stores everything in a LOCAL MySQL on the PC
// (XAMPP / WAMP / MariaDB). This script reads that database and writes a CSV with
// the columns RestoPOS's Import wizard understands:
//
//     name, nameAr, category, price, cost, barcode
//
// Then: open RestoPOS → Create → Menu Items → 📥 Import → pick this CSV, map the
// columns (it auto-suggests), and apply. Stock is intentionally NOT imported —
// new products start at 0 so the catalogue and inventory stay consistent.
//
// ─── THERE IS NO UNIVERSAL SCHEMA ──────────────────────────────────────────────
// Every old POS names its tables/columns differently, so you MUST edit the QUERY
// below to match the source database. Inspect it first, e.g. in phpMyAdmin or:
//     SHOW TABLES;  then  DESCRIBE <the products table>;
// and map its real column names into the SELECT ... AS aliases.
//
// ─── USAGE ─────────────────────────────────────────────────────────────────────
//     npm i mysql2                       # one-time, anywhere you run this
//     node tools/mysql-to-csv.mjs \
//        --host=127.0.0.1 --user=root --password=secret --database=oldpos \
//        > products.csv
//
// Read-only: it runs a single SELECT and never writes to the source database.
// ═══════════════════════════════════════════════════════════════════

// ─── 1. EDIT THIS QUERY to match the old POS's real tables/columns ─────────────
// The aliases on the right (AS name, AS nameAr, ...) must stay exactly as shown;
// change only the column/table names on the left to whatever the old DB uses.
const QUERY = `
  SELECT
    product_name      AS name,      -- English/display name  (REQUIRED)
    product_name_ar   AS nameAr,    -- Arabic name           (optional)
    category_name     AS category,  -- category label        (optional)
    sell_price        AS price,     -- selling price         (REQUIRED)
    cost_price        AS cost,      -- cost price             (optional)
    barcode           AS barcode    -- barcode / SKU          (optional)
  FROM products
  -- WHERE is_deleted = 0           -- uncomment / adjust to skip archived rows
`;

// ─── 2. Connection + helpers (normally no edits needed below) ──────────────────
function arg(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
}

function toCSV(rows) {
  const cols = ["name", "nameAr", "category", "price", "cost", "barcode"];
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const out = [cols.join(",")];
  for (const r of rows) out.push(cols.map((c) => esc(r[c])).join(","));
  return out.join("\n");
}

async function main() {
  let mysql;
  try {
    mysql = (await import("mysql2/promise")).default;
  } catch {
    console.error("This script needs the mysql2 package. Run:  npm i mysql2");
    process.exit(1);
  }

  const conn = await mysql.createConnection({
    host: arg("host", "127.0.0.1"),
    port: Number(arg("port", "3306")),
    user: arg("user", "root"),
    password: arg("password", ""),
    database: arg("database", ""),
  });

  try {
    const [rows] = await conn.query(QUERY);
    if (!rows.length) {
      console.error("Query returned 0 rows — check the table/column names in QUERY.");
      process.exit(2);
    }
    // Light clean-up: drop rows with no name, coerce prices to numbers.
    const clean = rows
      .filter((r) => String(r.name ?? "").trim() !== "")
      .map((r) => ({
        name: String(r.name).trim(),
        nameAr: r.nameAr == null ? "" : String(r.nameAr).trim(),
        category: r.category == null ? "" : String(r.category).trim(),
        price: Number.parseFloat(r.price) || 0,
        cost: Number.parseFloat(r.cost) || 0,
        barcode: r.barcode == null ? "" : String(r.barcode).trim(),
      }));
    process.stdout.write(toCSV(clean) + "\n");
    console.error(`✅ Wrote ${clean.length} product(s) to CSV (of ${rows.length} rows read).`);
    console.error("   Next: RestoPOS → Create → Menu Items → Import → pick this CSV.");
  } finally {
    await conn.end();
  }
}

main().catch((e) => { console.error("mysql-to-csv failed:", e && e.message); process.exit(1); });
