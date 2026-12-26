import { test } from "node:test";
import assert from "node:assert/strict";
import { headDots, needsDriver, qrDotsPerModule, packMono, inkedRows, buildEscPosJob, bytesToBase64 } from "./receiptRaster.js";

const image = (w, h, fill) => {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set([...Array(3).fill(fill(x, y)), 255], (y * w + x) * 4);
  return px;
};

// Reads a job back the way a printer does.
function decode(job) {
  const bands = [];
  let i = 0, drawer = false, cut = false;
  while (i < job.length) {
    const [a, b] = [job[i], job[i + 1]];
    if (a === 0x1b && b === 0x40) i += 2;
    else if (a === 0x1b && (b === 0x61 || b === 0x64)) i += 3;
    else if (a === 0x1b && b === 0x70) { drawer = true; i += 5; }
    else if (a === 0x1d && b === 0x56) { cut = true; i += 4; }
    else if (a === 0x1d && b === 0x76) {
      const stride = job[i + 4] + job[i + 5] * 256, rows = job[i + 6] + job[i + 7] * 256;
      bands.push({ stride, rows, data: job.subarray(i + 8, i + 8 + stride * rows) });
      i += 8 + stride * rows;
    } else throw new Error(`unknown byte ${a} at ${i}`);
  }
  return { bands, drawer, cut };
}

test("paper width maps to the printer head, with a merchant override", () => {
  assert.equal(headDots("80mm"), 576);
  assert.equal(headDots("58mm"), 384);
  assert.equal(headDots(undefined), 576);
  assert.equal(headDots("80mm", "512"), 512);
  assert.equal(headDots("80mm", "auto"), 576);
  assert.equal(headDots("80mm", "515"), 512); // whole bytes only
});

test("office and virtual printers never receive raw bytes", () => {
  for (const n of ["Microsoft Print to PDF", "HP LaserJet M15w", "Fax", "EPSON EcoTank L3250"]) assert.ok(needsDriver(n), n);
  for (const n of ["XP-80C", "EPSON TM-T20III Receipt", "POS-80", "Generic / Text Only", ""]) assert.ok(!needsDriver(n), n);
});

test("every dot is pure black or white, grey text included", () => {
  const bits = packMono(image(16, 1, (x) => (x < 8 ? 0x77 : 0xee)), 16, 1);
  assert.deepEqual([...bits], [0xff, 0x00]);
});

test("a logo area is dithered, the text around it is not", () => {
  const w = 64, h = 64;
  const bits = packMono(image(w, h, () => 128), w, h, [{ x: 0, y: 32, w, h: 32 }]);
  const ones = (from, to) => [...bits.subarray(from * 8, to * 8)].reduce((s, b) => s + b.toString(2).replace(/0/g, "").length, 0);
  assert.equal(ones(0, 32), 64 * 32);
  assert.ok(Math.abs(ones(32, 64) / (64 * 32) - 0.5) < 0.05);
});

test("a very long bill is as wide as a short one and loses no rows", () => {
  for (const rows of [50, 200, 201, 12345]) {
    const bits = new Uint8Array(72 * rows).map((_, i) => (i * 31) & 255 | 1);
    const { bands, cut } = decode(buildEscPosJob(bits, 72));
    assert.ok(bands.every((b) => b.stride === 72));
    assert.equal(bands.reduce((s, b) => s + b.rows, 0), rows);
    assert.deepEqual(Buffer.concat(bands.map((b) => b.data)), Buffer.from(bits));
    assert.ok(cut);
  }
});

test("blank paper at the end is not printed; the drawer opens only when asked", () => {
  const bits = new Uint8Array(72 * 100);
  bits[72 * 9] = 1;
  assert.equal(inkedRows(bits, 72), 10);
  assert.equal(inkedRows(new Uint8Array(72), 72), 0);
  assert.equal(decode(buildEscPosJob(bits, 72)).drawer, false);
  assert.equal(decode(buildEscPosJob(bits, 72, { drawer: true })).drawer, true);
});

test("QR modules are whole dots, at least 3 when the paper allows", () => {
  assert.equal(qrDotsPerModule(105, 254, 576), 3);
  assert.equal(qrDotsPerModule(45, 254, 576), 5);
  assert.equal(qrDotsPerModule(105, 900, 384), 3);
  assert.equal(qrDotsPerModule(150, 254, 384), 2); // only what physically fits
});

test("base64 round-trips past the chunk size", () => {
  const b = new Uint8Array(100000).map((_, i) => i & 255);
  assert.deepEqual(new Uint8Array(Buffer.from(bytesToBase64(b), "base64")), b);
});
