# Migrating a client from an old POS (local MySQL) into RestoPOS

Many shops run an older POS that keeps everything in a **local MySQL** on the PC
(XAMPP / WAMP / MariaDB). You can bring their products into RestoPOS without
retyping them. There is **no "connect to MySQL" button inside the app** on
purpose — a browser/Electron renderer can't safely open a MySQL socket, and every
old POS uses a different schema, so a blind importer would import garbage. The
reliable path is a CSV bridge.

## The RestoPOS import format

RestoPOS's Import wizard (Create → Menu Items → 📥 Import) reads **CSV, Excel
(.xlsx) or JSON**, and lets you map columns on screen. The fields it uses:

| Column   | Required | Notes                              |
|----------|----------|------------------------------------|
| name     | yes      | English / display name             |
| nameAr   | no       | Arabic name (auto-filled if blank) |
| category | no       | falls back to a default category   |
| price    | yes      | selling price                      |
| cost     | no       | cost price                         |
| barcode  | no       | barcode / SKU                      |

Stock is **not** imported — new products start at 0, set quantities separately.
Column order doesn't matter; the wizard maps them and can save the mapping per
supplier so repeat imports are one click.

## Option A — export the old DB to CSV, then import (simplest)

1. Open the old database in **phpMyAdmin** (or HeidiSQL / DBeaver).
2. Find the products table (`SHOW TABLES;` then `DESCRIBE <table>;`).
3. Export that table as **CSV** (phpMyAdmin → Export → CSV).
4. In RestoPOS: Create → Menu Items → Import → pick the CSV → map columns → apply.

## Option B — use the migration script (repeatable per client)

`tools/mysql-to-csv.mjs` reads the old MySQL directly and writes a RestoPOS-ready
CSV. You edit one `QUERY` block to match the old schema.

```bash
npm i mysql2        # one-time
node tools/mysql-to-csv.mjs \
  --host=127.0.0.1 --user=root --password=secret --database=oldpos \
  > products.csv
```

Then import `products.csv` as in Option A. The script is **read-only** (a single
SELECT) and never writes to the source database.

## Why this is safe

- The import **adds/updates** products; with "update existing" off, re-running the
  same file is a no-op, so you can't double-import.
- A blank cell never erases an existing value.
- Take a backup first (Settings → Backup → Full Backup) before any large import.
