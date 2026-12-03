// A duel's link as chat apps show it: GET|HEAD /duel/<code> (the room) and /duel/<code>/<round> (one finished round), and
// their pictures, the same with .png. The page is an embed (Discord's component embed, Open Graph for the rest) that sends
// people on to the duel; a finished round's shows the picture itself to whoever didn't play it (the duel page has nothing
// for them). /beta/duel/… is the same for the beta page. Caddy sends these here from the page's own name (ops/caddy).
//
// Reads only: no cookie, no session, no write, no seat, no room loaded or kept (duel.js glance). What is public is what
// glance gives: names, and of rounds that are final their scores, marks and timing. An unknown, expired or cancelled code,
// and a refused request, is the general card (200), so a chat never shows an error. Codes aren't logged (server.js logUrl).
//
// Discord keeps a preview for about 30 minutes and doesn't redraw posted messages, so a round has its own address. A
// picture's carries what is drawn in it (?v=), and is kept under that address only: a day, as a name is drawn in it (a round not over: an hour).
// No animated picture: a moving one is 10 to 50 times the bytes and the work, and phones show its first frame or nothing.
import crypto from 'node:crypto';
import { canvas, fit, mix, textWidth } from './paint.js';
import { C as FELT, SEAM, STONE, LAST } from './share.js';
import * as D from '../public/duel-rules.js';
import { RUSH_MS } from '../public/rush-rules.js';

export const WIDTH = 1200, HEIGHT = 630, JSON_MAX = 3000;
const PNGS = 200, PNG_BYTES = 16e6, DRAWS = 60, LOOKS = 300; // pictures kept; a client's drawn in 10 min, and its looks a minute
const PATH = /^(\/beta)?\/duel\/([\w-]{16})(?:\/([1-9]\d{0,2}))?(\.png)?$/;
export const isDuelPath = (p) => /^(?:\/beta)?\/duel(?:\/|$)/.test(p);

// ---------- the picture ----------
// (style.css: --bg, .duel-res --lane, --fg-hi, --muted, --line, --bad, .duel-lane .x; --accent and --them)
const BG = [22, 21, 18], LANE = [29, 28, 25], HI = [232, 230, 227], MUTED = [154, 151, 146], LINE = [61, 58, 54], BAD = [236, 122, 116], MISS = [42, 28, 27], WHITE = [255, 255, 255];
const SEAT = [[90, 167, 240], [224, 161, 58]], SHADE = [0.34, 0.51, 0.68, 0.84, 1];
const X = 44, W = WIDTH - 2 * X, LANES = 412, LANE_H = 74, LANE_GAP = 8;

// Which of a duel's puzzles came when, as the trajectories' steps: [{ t, s: the score, combo }], from the start.
const steps = (blocks, start) => { let s = 0; return [{ t: start, s, combo: 0 }, ...blocks.map((b) => ({ t: b.to, s: s += b.ok ? 1 : 0, combo: b.combo }))]; };

// x: { names: [a, b | null], runs: [a, b] | null } (runs as the result page's: marks, timing, combo, over, never, score, errors)
// Before a result: a row of the felt board, the first player's road along it, and a square marked for the other, whose stones
// face it once they have joined. Drawn as the puzzle cards' board (share.js), under the two names.
export const INVITE_H = 400;
const SQ = 150, HEAD_H = 124, box = (x, y, w, h, r) => { // a rounded rectangle
  const p = []; for (const [cx, cy, a] of [[x + w - r, y + r, -1], [x + w - r, y + h - r, 0], [x + r, y + h - r, 1], [x + r, y + r, 2]]) for (let i = 0; i <= 8; i++) { const t = (a + i / 8) * Math.PI / 2; p.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]); }
  return [p];
};
function invitePng(names) {
  const cv = canvas(WIDTH, INVITE_H, BG), top = HEAD_H + 6, mid = (top + INVITE_H) / 2, on = names[1] != null;
  for (const k of [0, 1]) { const f = fit(names[k] ?? '?', W / 2 - 24, 60, 34); cv.text(f.text, k ? X + W : X, 82, f.px, names[k] == null ? MUTED : HI, k); cv.rect(k * WIDTH / 2, HEAD_H, WIDTH / 2, 6, k && !on ? LINE : SEAT[k]); }
  cv.rect(0, top, WIDTH, INVITE_H - top, FELT.b1);
  const step = SQ * SEAM.period, dash = SQ * SEAM.dash, t = SQ * SEAM.width;
  for (let x = SQ; x < WIDTH; x += SQ) for (let y = top; y < INVITE_H; y += step) cv.rect(x - t / 2, y, t, Math.min(dash, INVITE_H - y), FELT.thread, SEAM.alpha);
  for (const y of [mid - SQ / 2, mid + SQ / 2]) for (let x = 0; x < WIDTH; x += step) cv.rect(x, y - t / 2, dash, t, FELT.thread, SEAM.alpha);
  const s = SQ * STONE.size, edge = 2;
  const stone = (x, y, k, cap) => {
    const r = cap ? s / 2 : s * STONE.radius, l = x - s / 2, u = y - s / 2, side = k ? ['p2', 'p2s', 'p2b'] : ['p1', 'p1s', 'p1b'];
    for (const [g, a] of [[4, 0.06], [2, 0.08], [0, 0.12]]) cv.poly(box(l - g, u - g + 5, s + 2 * g, s + 2 * g, r + g), FELT.shadow, a);
    cv.poly(box(l, u, s, s, r), FELT[side[2]]); cv.poly(box(l + edge, u + edge, s - 2 * edge, s - 2 * edge, r - edge), FELT[side[cap ? 1 : 0]]);
  };
  for (const k of on ? [0, 1] : [0]) for (let i = 0; i < 4; i++) {
    const x = (i + 0.5) * SQ, n = [1, 2, 1, 1][i]; // (a captive under one, as on a board)
    for (let j = 0; j < n; j++) stone(k ? WIDTH - x : x, mid + (n - 1) * 5 - j * 11, j < n - 1 ? 1 - k : k, i === 3);
  }
  if (!on) { // the square they would play on: the last move's thread, dashed
    const a = SQ * LAST.inset, x = 4 * SQ + a, y = mid - SQ / 2 + a, w = SQ - 2 * a, lw = SQ * LAST.dashed, n = 7, u = w / (2 * n - 1);
    cv.rect(x, y, w, w, FELT.pri, LAST.wash);
    for (let i = 0; i < n; i++) { const o = i * 2 * u; for (const [l, t_, ww, hh] of [[x + o, y, u, lw], [x + o, y + w - lw, u, lw]]) cv.rect(l, t_, ww, hh, FELT.pri); if (i && i < n - 1) for (const l of [x, x + w - lw]) cv.rect(l, y + o, lw, u, FELT.pri); }
  }
  return cv.png();
}
export function duelPng({ names, runs }) {
  if (!runs) return invitePng(names);
  const cv = canvas(WIDTH, HEIGHT, BG), right = (k) => (k ? X + W : X);
  const none = { start: 0, end: 0, blocks: [] };
  const L = runs.every((r) => !r.marks) ? { lanes: runs.map((r) => D.laneOf(r) ?? none), end: Math.max(RUSH_MS, ...runs.map((r) => D.laneOf(r)?.end ?? 0)) } : D.lanesOf(...runs);
  for (const k of [0, 1]) {
    const f = fit(names[k], W / 2 - 24, 52, 34);
    cv.text(f.text, right(k), 66, f.px, HI, k);
    const n = String(runs[k].score), left = D.leftText(runs[k]);
    cv.text(n, right(k), 178, 128, SEAT[k], k);
    if (left) cv.text(left, right(k) + (k ? -1 : 1) * (textWidth(n, 128) + 22), 178, 38, MUTED, k);
  }
  const end = L ? L.end : Math.max(1, ...runs.map((r) => r.marks.length)), x = (t) => X + W * t / end;
  drawRace(cv, runs, L, end, x);
  if (!L) return cv.png();
  for (const k of [0, 1]) {
    const y = LANES + k * (LANE_H + LANE_GAP), blocks = L.lanes[k].blocks;
    cv.rect(X, y, W, LANE_H, LANE);
    D.layout(blocks, L.end, W / 2).forEach((o, i) => { // (as on the page, at twice its size)
      const b = blocks[i], l = X + o.x * 2, w = o.w * 2 - Math.min(2, o.w / 2);
      if (b.ok) return cv.rect(l, y, w, LANE_H, mix(LANE, SEAT[k], SHADE[D.shadeOf(b.combo)]));
      cv.rect(l, y, w, LANE_H, MISS); cv.rect(l, y + LANE_H - 8, w, 8, BAD);
      const r = Math.min(11, w / 2 - 1), cx = l + w / 2, cy = y + LANE_H / 2 - 4;
      if (r >= 2) cv.lines([[[cx - r, cy - r], [cx + r, cy + r]], [[cx - r, cy + r], [cx + r, cy - r]]], Math.min(5, r), BAD);
    });
  }
  for (const t of D.ticksOf(L.end).filter((_, i, a) => a.length < 5 || i % 2 === 0)) cv.text(D.tickText(t), x(t), 616, 32, MUTED, t ? 0.5 : 0);
  return cv.png();
}
// The trajectories: both scores over time (over the puzzles, where a run has no times), the gap in its leader's colour, a line
// that glows and whitens with the combo it is on.
const TOP = 212, APART = 5;
function drawRace(cv, runs, L, end, x) {
  const base = L ? LANES - 28 : HEIGHT - 52, top = D.outcome(...runs).win < 0 ? 1 : 0, max = Math.max(1, ...runs.map((r) => r.score)), y = (s) => base - (base - TOP) * s / max;
  const path = runs.map((r, k) => (L ? steps(L.lanes[k].blocks, L.lanes[k].start) : steps([...r.marks].map((m, i) => ({ to: i + 1, ok: m === '1', combo: 0 })), 0)));
  const stop = path.map((p, k) => (L ? Math.max(L.lanes[k].end, p.at(-1).t) : p.at(-1).t));
  cv.rect(X, base + 9, W, 2, LINE);
  const at = [...path[0].map((o) => [o.t, 0, o.s]), ...path[1].map((o) => [o.t, 1, o.s])].sort((a, b) => a[0] - b[0]), s = [0, 0];
  at.forEach(([t, k, v], i) => {
    s[k] = v;
    const to = at[i + 1]?.[0] ?? end, lo = Math.min(...s), hi = Math.max(...s);
    if (hi > lo && to > t) cv.rect(x(t), y(hi), x(to) - x(t), y(lo) - y(hi), SEAT[s[0] > s[1] ? 0 : 1], 0.2);
  });
  for (const k of [1 - top, top]) { // (the winner's over the other's, and a little higher: both are seen where they coincide)
    const off = k === top ? -APART : APART, Y = (s) => y(s) + off, by = [[], [], [], [], []], p = path[k], last = p.at(-1);
    p.forEach((o, i) => {
      const n = p[i + 1];
      by[D.shadeOf(o.combo)].push([[x(o.t), Y(o.s)], [x(n ? n.t : stop[k]), Y(o.s)]]);
      if (n && n.s !== o.s) by[D.shadeOf(n.combo)].push([[x(n.t), Y(o.s)], [x(n.t), Y(n.s)]]);
    });
    by.forEach((list, i) => cv.lines(list, 7 + i, i < 4 ? SEAT[k] : mix(SEAT[k], WHITE, 0.35), 1, 14 + i * 5, 0.25 + i * 0.1));
    const dot = [[[x(stop[k]), Y(last.s)], [x(stop[k]), Y(last.s)]]];
    cv.lines(dot, 28, BG); cv.lines(dot, 20, SEAT[k], 1, 20, 0.5);
  }
}

// ---------- the page ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const inScript = (x) => JSON.stringify(x).replace(/[<>&\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const cut = (s, n) => { const l = [...s]; return l.length > n ? l.slice(0, n - 1).join('') + '…' : s; };
const bytes = (s, n) => { while (Buffer.byteLength(s) > n) s = [...s].slice(0, -2).join('') + '…'; return s; }; // at most n bytes
// A name in Discord's markdown: shown as it is, and nobody is told.
const md = (s) => cut(s, 32).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/[\\`*_~|>#\[\]()<:@+.\-]/g, (c) => (c === '@' || c === '<' ? c + '\u200b' : '\\' + c));
const hex = (c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
const NEUTRAL = [58, 55, 52];

// What a card says: { title, desc, big, lines, color, image: { path, v, alt } | null, rounds }. g: duel.js glance.
function words(g) {
  const names = g?.names?.map((n) => (n == null ? null : cut(n, 32)));
  if (!g) return { title: 'tinue Rush', desc: 'Tak puzzles against the clock.', big: '## tinue Rush', lines: ['Tak puzzles against the clock.'], color: SEAT[0] };
  if (g.state === 'wait') return { title: `${names[0]} wants a duel`, desc: 'tinue Rush', big: `## ${md(names[0])} wants a duel`, lines: [], color: SEAT[0], button: 'Join' };
  const tally = g.rounds[0] + g.rounds[1] + g.rounds[2] > 1 ? `Rounds ${g.rounds[0]}–${g.rounds[1]}` : null;
  if (g.state === 'on') return { title: `${names[0]} v ${names[1]}`, desc: [tally, 'tinue Rush'].filter(Boolean).join(' · '), big: `## ${names.map(md).join(' v ')}`, lines: tally ? [tally] : [], color: NEUTRAL, button: 'Open' };
  const [a, b] = g.runs, o = D.outcome(a, b).win, left = g.runs.map((r, i) => (D.leftText(r) ? `${i}` : '')).filter(Boolean);
  const line = `${D.outcome(a, b).by === 'errors' ? 'Decided on mistakes' : 'Mistakes'} ${a.errors}–${b.errors} · Best combo ${a.combo}–${b.combo}`;
  const gone = left.map((i) => (g.runs[i].never ? [names[i], 'didn’t start'] : [names[i], 'left']));
  return { title: `${names[0]} ${a.score} – ${b.score} ${names[1]}`, desc: [line, ...gone.map((x) => x.join(' ')), tally].filter(Boolean).join(' · '),
    big: `## ${md(names[0])} ${a.score} – ${b.score} ${md(names[1])}`, lines: [line, ...gone.map(([n, w]) => `${md(n)} ${w}`), ...(tally ? [tally] : [])], color: o ? SEAT[o > 0 ? 0 : 1] : NEUTRAL, button: 'Open' };
}
const drawn = (g) => ({ names: g.names, runs: g.state === 'final' ? g.runs : null });
export const versionOf = (g) => crypto.createHash('sha256').update('3' + JSON.stringify(drawn(g))).digest('base64url').slice(0, 12); // ('3': the drawing's own)

// The component embed, at most JSON_MAX bytes: lines go first, then the description.
export function component(w, { url, image, alt, site }) {
  const build = (lines, alt_) => inScript({ component: { type: 17, accent_color: w.color[0] * 65536 + w.color[1] * 256 + w.color[2], components: [
    { type: 10, content: w.big }, ...(lines.length ? [{ type: 10, content: lines.map((l) => '-# ' + l).join('\n') }] : []),
    { type: 12, items: [{ media: { url: image }, ...(alt_ ? { description: alt_ } : {}) }] },
    { type: 1, components: [{ type: 2, style: 5, label: w.button ?? 'Play', url }, ...(w.button === 'Open' ? [{ type: 2, style: 5, label: 'Play tinue', url: site }] : [])] }] } });
  for (const s of [build(w.lines, alt), build(w.lines, ''), build([], '')]) if (Buffer.byteLength(s) <= JSON_MAX) return s;
  return null;
}

// base: the page's address ('https://tinue.me/', '…/beta/'). code null: not one. round: as asked for, or null.
export function duelPage(g, { base, code, round }) {
  const w = words(g), self = !g ? base + (code ? 'duel/' + code : '') : base + 'duel/' + code + (round ? '/' + round : '');
  const pic = g ? { url: `${base}duel/${code}${g.state === 'final' ? '/' + g.round : ''}.png?v=${versionOf(g)}`, w: WIDTH, h: g.state === 'final' ? HEIGHT : INVITE_H } : { url: base.replace(/beta\/$/, '') + 'og.png', w: 600, h: 675 };
  const to = base + '#/rush' + (code ? '/' + code : ''), rush = base + '#/rush', alt = g ? w.title : 'tinue';
  const json = component(w, { url: self, image: pic.url, alt, site: rush });
  // A final round: only a browser that played it is sent on (its own runs say so: duel.js keepRun); anyone else's duel page
  // would be "Duel full." or "Duel not found."
  const stay = g?.state === 'final';
  const go = stay ? `try{var c=${inScript(code)},h=JSON.parse(localStorage.getItem('tinue.rushHistory')||'[]'),s=JSON.parse(sessionStorage.getItem('tinue.duel')||'{}');${g.live ? `if(s.code===c||h.some(function(r){return r&&r.duel&&String(r.duel.id).indexOf(c.slice(0,8)+'/')===0}))location.replace(${inScript(to)})` : ''}}catch(e){}` : `location.replace(${inScript(to)})`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(w.title)} · tinue</title>
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<meta name="description" content="${esc(bytes(w.desc, 350))}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="tinue">
<meta property="og:title" content="${esc(bytes(w.title, 70))}">
<meta property="og:description" content="${esc(bytes(w.desc, 350))}">
<meta property="og:url" content="${esc(self)}">
<meta property="og:image" content="${esc(pic.url)}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="${pic.w}">
<meta property="og:image:height" content="${pic.h}">
<meta property="og:image:alt" content="${esc(alt)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="${hex(w.color)}">
${json ? `<script id="discord:component-embed" type="application/json">${json}</script>\n` : ''}<script>${go}</script>
</head><body style="margin:0;font:16px system-ui,sans-serif;background:#161512;color:#e8e6e3">
<main style="max-width:${stay ? 760 : 400}px;margin:0 auto;padding:16px">${stay ? `<img src="${esc(pic.url)}" alt="${esc(w.title)}" width="${WIDTH}" height="${HEIGHT}" style="display:block;width:100%;height:auto">` : ''}
<p><a style="color:#5aa7f0" href="${esc(stay ? rush : to)}">${stay ? 'Play Rush' : esc(w.title)}</a>${stay && g.free ? ` &nbsp; <a style="color:#5aa7f0" href="${esc(to)}">Duel</a>` : ''}</p></main>
</body></html>`;
}

// ---------- the routes ----------
// duel: server/duel.js. base(req): the page's address. limited(key, max, ms): true when over. ip(req).
export function createDuelCards({ duel, base, limited, ip, draw = duelPng }) {
  const pngs = new Map(); // version -> PNG, the least lately used first
  let held = 0;
  const HEAD = { 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
  function picture(g, v, who) {
    let b = pngs.get(v);
    if (b) { pngs.delete(v); pngs.set(v, b); return b; }
    if (limited('duelpng:' + who, DRAWS, 600e3)) return null;
    b = draw(drawn(g));
    pngs.set(v, b); held += b.length;
    for (const [k, x] of pngs) { if (pngs.size <= PNGS && held <= PNG_BYTES) break; pngs.delete(k); held -= x.length; }
    return b;
  }
  function handle(req, res, url) {
    const m = PATH.exec(url.pathname), [, , code = null, r, png] = m ?? [], page = base(req) + (url.pathname.startsWith('/beta/') ? 'beta/' : '');
    const who = ip(req), round = r ? +r : null, send = (status, type, body, cache) => res.writeHead(status, { ...HEAD, 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': cache }).end(req.method === 'HEAD' ? undefined : body);
    let g = null, kept = 'public, max-age=60';
    try { if (code && !limited('duelcard:' + who, LOOKS, 60e3)) g = duel.glance(code, round); else if (code) kept = 'no-store'; } catch (e) { console.error('duel card', e.message); kept = 'no-store'; }
    if (png) {
      const v = g && versionOf(g);
      let b = null;
      try { if (g) b = picture(g, v, who); } catch (e) { console.error('duel card', e.message); }
      // (no such picture now, or too many drawn for this client: the general one, not an error)
      if (!b) return void res.writeHead(302, { ...HEAD, location: page.replace(/beta\/$/, '') + 'og.png', 'cache-control': g ? 'no-store' : kept }).end();
      return send(200, 'image/png', b, url.searchParams.get('v') === v ? `public, max-age=${g.state === 'final' ? 86400 : 3600}, immutable` : 'public, max-age=60');
    }
    // (a round that is final keeps its address's card an hour: a rename is seen then)
    if (g) kept = g.state === 'final' && round ? 'public, max-age=3600' : 'public, max-age=30';
    send(200, 'text/html; charset=utf-8', duelPage(g, { base: page, code, round }), kept);
  }
  return { handle, stats: () => ({ pngs: pngs.size, held }) };
}
