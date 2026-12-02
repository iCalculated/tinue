// Pictures drawn here, with no dependencies: one 8-bit RGB buffer, edges by exact coverage (shapes) or by distance (lines),
// the letters from outlines (font/open-sans-bold.json), then PNG. For the duel cards (duel-card.js).
import fs from 'node:fs';
import zlib from 'node:zlib';

const FONT = JSON.parse(fs.readFileSync(new URL('./font/open-sans-bold.json', import.meta.url), 'utf8'));
const CURVE = 5; // straight pieces a curve is drawn as
export const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

// What a text is drawn as: a letter the font hasn't, without its accent, else a question mark.
const letters = (s) => [...String(s).normalize('NFC')].map((c) => (FONT.glyphs[c] ? c : [...c.normalize('NFD')][0])).map((c) => FONT.glyphs[c] ?? FONT.glyphs['?']);
export const textWidth = (s, px) => letters(s).reduce((w, g) => w + g[0], 0) * px / FONT.em;
// The text at the largest size that fits, min at the least; what still doesn't fit ends in …
export function fit(s, width, px, min) {
  const size = Math.max(min, Math.min(px, Math.floor(px * width / Math.max(1, textWidth(s, px)))));
  if (textWidth(s, size) <= width) return { text: s, px: size };
  const list = [...s];
  while (list.length && textWidth(list.join('') + '…', size) > width) list.pop();
  return { text: list.join('') + '…', px: size };
}

export function canvas(w, h, bg) {
  const stride = w * 3 + 1, buf = Buffer.alloc(stride * h); // (as PNG has it: a filter byte before each row)
  let cover = new Float32Array(0);
  const scratch = (n, v) => { if (cover.length < n) cover = new Float32Array(n); cover.fill(v, 0, n); return cover; };
  const blend = (x, y, c, a) => { const o = y * stride + 1 + x * 3; for (let k = 0; k < 3; k++) buf[o + k] += Math.round((c[k] - buf[o + k]) * a); };
  for (let x = 0; x < w; x++) blend(x, 0, bg, 1);
  for (let y = 1; y < h; y++) buf.copy(buf, y * stride, 0, stride);
  const cv = {
    w, h,
    // A rectangle; a: how opaque.
    rect(x, y, ww, hh, c, a = 1) {
      const x1 = Math.min(w, x + ww), y1 = Math.min(h, y + hh); x = Math.max(0, x); y = Math.max(0, y);
      for (let j = Math.floor(y); j < y1; j++) { const ay = Math.min(j + 1, y1) - Math.max(j, y); for (let i = Math.floor(x); i < x1; i++) { const f = ay * (Math.min(i + 1, x1) - Math.max(i, x)) * a; if (f > 0) blend(i, j, c, f); } }
    },
    // Contours [[[x, y], ...], ...]: the area each pixel has of them (signed areas summed along a row).
    poly(contours, c, a = 1) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of contours) for (const [x, y] of p) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      if (!(x1 > x0)) return;
      x0 = Math.floor(x0); y0 = Math.floor(y0); const W = Math.ceil(x1) - x0 + 2, H = Math.ceil(y1) - y0 + 1, acc = scratch(W * H, 0);
      for (const p of contours) for (let i = 0; i < p.length; i++) {
        let [ax, ay] = p[i], [bx, by] = p[(i + 1) % p.length];
        if (ay === by) continue;
        ax -= x0; bx -= x0; ay -= y0; by -= y0;
        const dir = ay < by ? 1 : -1; if (dir < 0) [ax, ay, bx, by] = [bx, by, ax, ay];
        const slope = (bx - ax) / (by - ay);
        for (let j = Math.floor(ay); j < by; j++) {
          const ya = Math.max(ay, j), yb = Math.min(by, j + 1), dy = (yb - ya) * dir, xa = ax + slope * (ya - ay), xb = ax + slope * (yb - ay);
          const l = Math.min(xa, xb), r = Math.max(xa, xb), li = Math.floor(l), row = j * W;
          if (r <= li + 1) { const m = (l + r) / 2 - li; acc[row + li] += dy * (1 - m); acc[row + li + 1] += dy * m; continue; }
          const s = 1 / (r - l), n = Math.ceil(r); // the edge crosses several pixels: the area left of it in each, differenced
          let was = 0;
          for (let k = li; k < n; k++) { const u = Math.max(l, k), v = Math.min(r, k + 1), before = (u - l) * s, part = (v - u) * s, full = before + part * (1 - ((u + v) / 2 - k)); acc[row + k] += dy * (full - was); was = full; }
          acc[row + n] += dy * (1 - was);
        }
      }
      for (let j = 0; j < H; j++) { const y = j + y0; let sum = 0; for (let i = 0; i < W; i++) { sum += acc[j * W + i]; const f = Math.min(1, Math.abs(sum)), x = i + x0; if (f > 0.002 && y >= 0 && y < h && x >= 0 && x < w) blend(x, y, c, f * a); } }
    },
    // Lines [[[x, y], ...], ...], width px wide with round ends; glow: how far a soft edge reaches past them, at `light`.
    lines(list, width, c, a = 1, glow = 0, light = 0) {
      const half = width / 2, reach = half + Math.max(1, glow);
      let x0 = w, y0 = h, x1 = 0, y1 = 0;
      for (const p of list) for (const [x, y] of p) { x0 = Math.min(x0, x - reach); x1 = Math.max(x1, x + reach); y0 = Math.min(y0, y - reach); y1 = Math.max(y1, y + reach); }
      x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0)); x1 = Math.min(w, Math.ceil(x1)); y1 = Math.min(h, Math.ceil(y1));
      if (x1 <= x0 || y1 <= y0) return;
      const W = x1 - x0, d2 = scratch(W * (y1 - y0), reach * reach);
      for (const p of list) for (let i = 0; i + 1 < p.length; i++) {
        const [ax, ay] = p[i], [bx, by] = p[i + 1], dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy || 1;
        const l = Math.max(x0, Math.floor(Math.min(ax, bx) - reach)), r = Math.min(x1, Math.ceil(Math.max(ax, bx) + reach)), t = Math.max(y0, Math.floor(Math.min(ay, by) - reach)), b = Math.min(y1, Math.ceil(Math.max(ay, by) + reach));
        for (let y = t; y < b; y++) for (let x = l; x < r; x++) { const px = x + 0.5 - ax, py = y + 0.5 - ay, u = Math.max(0, Math.min(1, (px * dx + py * dy) / len)), ex = px - u * dx, ey = py - u * dy, v = ex * ex + ey * ey, o = (y - y0) * W + x - x0; if (v < d2[o]) d2[o] = v; }
      }
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const v = d2[(y - y0) * W + x - x0];
        if (v >= reach * reach) continue;
        const d = Math.sqrt(v), core = Math.max(0, Math.min(1, half + 0.5 - d)) * a, g = glow ? light * Math.max(0, 1 - Math.max(0, d - half) / glow) ** 2 : 0, f = Math.max(core, g);
        if (f > 0.004) blend(x, y, c, f);
      }
    },
    // Text with its baseline at y; align 0: from x, 1: to x, 0.5: about it.
    text(s, x, y, px, c, align = 0) {
      const k = px / FONT.em; x -= textWidth(s, px) * align;
      for (const [adv, cs] of letters(s)) { if (cs.length) cv.poly(cs.map((p) => outline(p).map(([a, b]) => [x + a * k, y - b * k])), c); x += adv * k; }
    },
    png() {
      const chunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4, 'latin1'); data.copy(out, 8); out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length); return out; };
      const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2; // 8-bit RGB
      return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(buf, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
    },
  };
  return cv;
}
// A TrueType contour as points: between two off-curve points lies one on the curve.
function outline(p) {
  const pts = [];
  for (let i = 0; i < p.length; i += 3) pts.push([p[i], p[i + 1], p[i + 2]]);
  const on = [];
  pts.forEach((a, i) => { const b = pts[(i + 1) % pts.length]; on.push(a); if (!a[2] && !b[2]) on.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, 1]); });
  while (!on[0][2]) on.push(on.shift());
  const out = [];
  for (let i = 0; i < on.length; i++) {
    const a = on[i], b = on[(i + 1) % on.length];
    if (a[2]) { out.push([a[0], a[1]]); continue; }
    const s = on[i - 1];
    for (let k = 1; k < CURVE; k++) { const t = k / CURVE, u = 1 - t; out.push([u * u * s[0] + 2 * u * t * a[0] + t * t * b[0], u * u * s[1] + 2 * u * t * a[1] + t * t * b[1]]); }
  }
  return out;
}
