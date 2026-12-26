// Receipt bitmap → ESC/POS bytes.
//
// A thermal head has a fixed number of dots across the paper (576 on 80mm, 384
// on 58mm) and every dot is either burnt or not. Receipts used to be handed to
// the Windows driver as one tall grey picture, which it shrank to fit its own
// page length — the longer the bill, the narrower and blurrier the print. Here
// the receipt is already exactly as many dots wide as the head, already pure
// black and white, and goes straight to the printer, so nothing can rescale it
// however long the bill is.
//
// Pure functions only: no DOM, so all of it is unit-tested.

const HEAD_DOTS = { 58: 384, 80: 576 };
const BAND_ROWS = 200;      // small enough for the buffer of cheap printers
const BLACK_BELOW = 168;    // luminance; a little high so thin Arabic strokes stay solid

// Dots across the head for a paper width such as "80mm". `override` is the
// merchant's own setting (some 80mm printers have 512 dots).
export function headDots(paperWidth, override) {
  const forced = parseInt(override, 10);
  if (forced >= 200 && forced <= 900) return forced - (forced % 8);
  return (parseFloat(paperWidth) || 80) < 70 ? HEAD_DOTS[58] : HEAD_DOTS[80];
}

// Printers that must never receive raw ESC/POS: they would print the bytes as
// pages of symbols (office printers) or save a corrupt file (virtual ones).
export function needsDriver(printerName) {
  return /pdf|xps|onenote|\bfax\b|document writer|laserjet|deskjet|officejet|inkjet|envy|ecotank|workforce|pixma|imageclass|imagerunner|brother (hl|dcp|mfc)|xerox|kyocera|ricoh/i
    .test(String(printerName || ""));
}

// Dots per QR module: the largest whole number that fits the size asked for,
// never under 3 (0.375mm) unless the paper itself is too narrow. Whole numbers
// are the point — a module that is 2.4 dots wide is what stops phones reading it.
export function qrDotsPerModule(modules, wantedDots, maxDots) {
  const fits = Math.max(1, Math.floor(maxDots / modules));
  return Math.min(fits, Math.max(3, Math.floor(wantedDots / modules)));
}

// RGBA pixels → 1 bit per dot, MSB first, 1 = black. Areas in `photos`
// ({x,y,w,h}) are logos: those are dithered so shading survives; everything else
// is a hard cut, so text has no grey fringe.
export function packMono(rgba, width, height, photos = []) {
  const stride = Math.ceil(width / 8);
  const bits = new Uint8Array(stride * height);
  const lum = (i) => {
    const a = rgba[i + 3] / 255;
    return (0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]) * a + 255 * (1 - a);
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (lum((y * width + x) * 4) < BLACK_BELOW) bits[y * stride + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  for (const p of photos) {
    const x0 = Math.max(0, Math.floor(p.x)), x1 = Math.min(width, Math.ceil(p.x + p.w));
    const y0 = Math.max(0, Math.floor(p.y)), y1 = Math.min(height, Math.ceil(p.y + p.h));
    const w = x1 - x0;
    if (w <= 0) continue;
    let carry = new Float32Array(w + 2);
    for (let y = y0; y < y1; y++) {
      const next = new Float32Array(w + 2);
      for (let x = 0; x < w; x++) {
        const px = x0 + x;
        const v = lum((y * width + px) * 4) + carry[x + 1];
        const black = v < 128;
        const err = black ? v : v - 255;
        const mask = 0x80 >> (px & 7);
        if (black) bits[y * stride + (px >> 3)] |= mask;
        else bits[y * stride + (px >> 3)] &= ~mask;
        carry[x + 2] += err * 7 / 16;
        next[x] += err * 3 / 16;
        next[x + 1] += err * 5 / 16;
        next[x + 2] += err / 16;
      }
      carry = next;
    }
  }
  return bits;
}

// Rows up to and including the last one with ink: trailing blank paper is waste.
export function inkedRows(bits, stride) {
  let i = bits.length - 1;
  while (i >= 0 && bits[i] === 0) i--;
  return i < 0 ? 0 : Math.floor(i / stride) + 1;
}

// The complete print job. Bands print with no gap between them, so the length
// of the receipt is unlimited and its width never changes.
export function buildEscPosJob(bits, stride, { drawer = false, cut = true } = {}) {
  const rows = inkedRows(bits, stride);
  const parts = [[0x1b, 0x40], [0x1b, 0x61, 0x00]];
  if (drawer) parts.push([0x1b, 0x70, 0x00, 0x19, 0xfa]);
  for (let y = 0; y < rows; y += BAND_ROWS) {
    const n = Math.min(BAND_ROWS, rows - y);
    parts.push([0x1d, 0x76, 0x30, 0x00, stride & 255, stride >> 8, n & 255, n >> 8]);
    parts.push(bits.subarray(y * stride, (y + n) * stride));
  }
  parts.push([0x1b, 0x64, 0x04]);
  if (cut) parts.push([0x1d, 0x56, 0x42, 0x00]);
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export function bytesToBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
