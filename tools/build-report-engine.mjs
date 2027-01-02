// Copies the till's own daily-report maths into the Cloud Functions folder, so
// the emailed report and the report on the till are the same calculation.
// Functions deploy only their own folder, hence a generated file.
//   npm run build:report-engine     (src/lib/reportEngine.test.mjs fails if stale)
import { build } from "esbuild";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
export const OUT = root + "functions/reportEngine.gen.js";

export async function bundle() {
  const r = await build({
    stdin: { contents: 'export { buildDailyReport, uniqueSalesById, isCountableSale } from "./src/lib/dailyReport.js";', resolveDir: root },
    bundle: true, format: "esm", platform: "neutral", write: false, legalComments: "none", charset: "utf8",
    banner: { js: "// GENERATED from src/lib/dailyReport.js — do not edit. Run: npm run build:report-engine" },
  });
  return r.outputFiles[0].text;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await writeFile(OUT, await bundle());
