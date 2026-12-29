// Receipt HTML → exact printer dots, in the browser.
//
// The browser lays the receipt out (it shapes and orders Arabic correctly),
// then the vector layout is drawn straight at the printer's own resolution —
// letters are rendered once, at final size, never scaled afterwards. See
// receiptRaster.js for what happens to the dots.
import { headDots, qrDotsPerModule, packMono, buildEscPosJob, bytesToBase64, inkedRows } from "./receiptRaster.js";

const PX_PER_MM = 96 / 25.4;
const CANVAS_ROWS = 4000;             // well inside every browser's canvas limit
export const QR_MODULE_PX = 8;        // makeQRDataURL draws each module this big
const EDGE_DOTS = 8;                  // 1mm each side, for printers a little out of line
const QR_QUIET = 4;                   // blank modules required around a QR

// A QR as an image whose every module is a whole number of pixels, quiet zone
// included, so the renderer can recover the exact grid from it.
export function drawQrMatrix(count, isDark) {
  const n = count + QR_QUIET * 2;
  const c = document.createElement("canvas");
  c.width = c.height = n * QR_MODULE_PX;
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = "#000";
  for (let r = 0; r < count; r++) for (let q = 0; q < count; q++) {
    if (isDark(r, q)) g.fillRect((q + QR_QUIET) * QR_MODULE_PX, (r + QR_QUIET) * QR_MODULE_PX, QR_MODULE_PX, QR_MODULE_PX);
  }
  return c.toDataURL("image/png");
}

function parseColor(s) {
  const m = /rgba?\(([^)]+)\)/.exec(s || "");
  if (!m) return null;
  const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return { lum: 0.299 * r + 0.587 * g + 0.114 * b, a };
}

// Colours and greys do not exist on thermal paper. Text becomes black on white,
// or white on black inside a dark box, before drawing — not after.
function toInk(el, win, onDark = false) {
  const cs = win.getComputedStyle(el);
  const set = (k, v) => el.style.setProperty(k, v, "important");
  const bg = parseColor(cs.backgroundImage !== "none" ? cs.backgroundImage : cs.backgroundColor);
  if (bg && bg.a > 0.1) {
    onDark = bg.lum < 128;
    set("background", onDark ? "#000" : "#fff");
  }
  set("color", onDark ? "#fff" : "#000");
  for (const side of ["top", "right", "bottom", "left"]) {
    if (parseFloat(cs.getPropertyValue(`border-${side}-width`)) > 0) {
      const c = parseColor(cs.getPropertyValue(`border-${side}-color`));
      if (c && c.a > 0.1) set(`border-${side}-color`, onDark && !(bg && bg.a > 0.1) ? "#fff" : "#000");
    }
  }
  set("opacity", "1");
  set("text-shadow", "none");
  set("box-shadow", "none");
  for (const child of el.children) if (child.tagName !== "STYLE" && child.tagName !== "SCRIPT") toInk(child, win, onDark);
}

async function inlineImage(img) {
  if (!img.src || img.src.startsWith("data:")) return;
  try {
    const blob = await (await fetch(img.src, { mode: "cors" })).blob();
    img.src = await new Promise((ok) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.readAsDataURL(blob); });
    await img.decode();
  } catch {
    // A logo that cannot be read would block the whole receipt from printing.
    img.remove();
  }
}

const loadImage = (src) => new Promise((ok, fail) => {
  const im = new Image();
  im.onload = () => ok(im);
  im.onerror = () => fail(new Error("Receipt could not be drawn"));
  im.src = src;
});

// → { bits, stride, dots, rows }
export async function renderReceipt(html, { paperWidth = "80mm", dots: override } = {}) {
  const dots = headDots(paperWidth, override);
  const paperPx = Math.round((parseFloat(paperWidth) || 80) * PX_PER_MM);
  const iframe = document.createElement("iframe");
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.cssText = `position:fixed;left:-99999px;top:0;border:0;background:#fff;width:${paperPx}px;height:10px;`;
  document.body.appendChild(iframe);
  try {
    const win = iframe.contentWindow, doc = win.document;
    doc.open();
    // Web fonts cannot follow the layout into the drawing, so measuring with
    // them would misplace every line. Receipts name system fonts first anyway.
    doc.write(String(html).replace(/<link\b[^>]*>/gi, "").replace(/@import[^;]+;/gi, "").replace(/<script\b[\s\S]*?<\/script>/gi, ""));
    doc.close();
    doc.documentElement.style.overflow = "hidden";
    const body = doc.body;
    await Promise.all(Array.from(doc.images).map(inlineImage));
    await Promise.all(Array.from(doc.images).map((i) => i.decode().catch(() => {})));
    toInk(body, win);

    // The head prints 72mm of 80mm paper, so the receipt's own side margins
    // are cropped: the content itself spans the head.
    const cs = win.getComputedStyle(body);
    const box = body.getBoundingClientRect();
    const pad = (s) => parseFloat(cs[`padding${s}`]) || 0;
    const contentLeft = box.left + pad("Left");
    let contentW = box.width - pad("Left") - pad("Right");
    const overflow = body.scrollWidth - pad("Left");
    if (overflow > contentW + pad("Right") + 1) contentW = overflow; // a table wider than the paper: fit it, do not cut it
    const scale = (dots - EDGE_DOTS * 2) / contentW;
    const left = contentLeft - EDGE_DOTS / scale;

    const qrs = [], photos = [];
    for (const img of doc.images) {
      const n = img.naturalWidth / QR_MODULE_PX;
      if (img.hasAttribute("data-qr") && Number.isInteger(n) && n >= 21) {
        const per = qrDotsPerModule(n, img.getBoundingClientRect().width * scale, dots - EDGE_DOTS * 2);
        const side = `${(n * per) / scale}px`;
        for (const [k, v] of [["width", side], ["height", side], ["max-width", "none"], ["visibility", "hidden"]]) img.style.setProperty(k, v, "important");
        qrs.push({ img, size: n * per });
      } else photos.push(img);
    }

    const height = Math.ceil(Math.max(body.scrollHeight, box.top + body.getBoundingClientRect().height));
    const place = (img) => {
      const r = img.getBoundingClientRect();
      return { x: (r.left - left) * scale, y: r.top * scale, w: r.width * scale, h: r.height * scale };
    };
    const photoRects = photos.map(place);
    const qrRects = qrs.map((q) => ({ ...q, ...place(q.img) }));

    const rows = Math.ceil(height * scale);
    const css = Array.from(doc.querySelectorAll("style")).map((s) => s.textContent).join("\n").replace(/]]>/g, "");
    const layoutW = Math.max(paperPx, Math.ceil(contentLeft + contentW));
    const markup = new XMLSerializer().serializeToString(body);
    const svg = await loadImage("data:image/svg+xml;charset=utf-8," + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${dots}" height="${rows}" viewBox="${left} 0 ${dots / scale} ${rows / scale}" preserveAspectRatio="none">` +
      `<foreignObject x="0" y="0" width="${layoutW}" height="${height + 8}"><div xmlns="http://www.w3.org/1999/xhtml" dir="${win.getComputedStyle(doc.documentElement).direction}" style="width:${paperPx}px">` +
      `<style><![CDATA[${css}]]></style>${markup}</div></foreignObject></svg>`));

    const stride = Math.ceil(dots / 8);
    const bits = new Uint8Array(stride * rows);
    const canvas = document.createElement("canvas");
    const g = canvas.getContext("2d", { willReadFrequently: true });
    for (let y = 0; y < rows; y += CANVAS_ROWS) {
      const h = Math.min(CANVAS_ROWS, rows - y);
      canvas.width = dots; canvas.height = h; // also clears it
      g.fillStyle = "#fff"; g.fillRect(0, 0, dots, h);
      g.drawImage(svg, 0, -y, dots, rows);
      g.imageSmoothingEnabled = false;
      for (const q of qrRects) g.drawImage(q.img, Math.max(0, Math.round((dots - q.size) / 2 + (q.x + q.w / 2 - dots / 2))), Math.round(q.y) - y, q.size, q.size);
      const px = g.getImageData(0, 0, dots, h).data;
      bits.set(packMono(px, dots, h, photoRects.map((p) => ({ ...p, y: p.y - y }))), y * stride);
    }
    return { bits, stride, dots, rows };
  } finally {
    iframe.remove();
  }
}

export async function receiptToEscPos(html, { drawer, ...opts } = {}) {
  const r = await renderReceipt(html, opts);
  return bytesToBase64(buildEscPosJob(r.bits, r.stride, { drawer }));
}

// For printers that only work through their Windows driver: the same crisp
// dots, cut into pieces shorter than a driver page so none gets shrunk to fit.
export async function receiptToSlices(html, opts = {}) {
  const r = await renderReceipt(html, opts);
  const total = inkedRows(r.bits, r.stride);
  const per = Math.floor((r.dots / 72) * 250); // 250mm of paper
  const out = [];
  for (let y = 0; y < total; y += per) {
    const h = Math.min(per, total - y);
    const c = document.createElement("canvas");
    c.width = r.dots; c.height = h;
    const g = c.getContext("2d");
    const im = g.createImageData(r.dots, h);
    for (let yy = 0; yy < h; yy++) for (let x = 0; x < r.dots; x++) {
      const v = r.bits[(y + yy) * r.stride + (x >> 3)] & (0x80 >> (x & 7)) ? 0 : 255;
      im.data.set([v, v, v, 255], (yy * r.dots + x) * 4);
    }
    g.putImageData(im, 0, 0);
    out.push({ base64: c.toDataURL("image/png").split(",")[1], rows: h, dots: r.dots });
  }
  return out;
}
