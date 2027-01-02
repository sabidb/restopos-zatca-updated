import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { bundle, OUT } from "../../tools/build-report-engine.mjs";

test("the emailed report uses the till's current report maths", async () => {
  assert.equal(await readFile(OUT, "utf8"), await bundle(), "stale: run `npm run build:report-engine` and commit the result");
});
