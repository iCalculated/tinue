// Live Rush duels: the pure rules (public/duel-rules.js), the rooms with a fake clock (server/duel.js createDuel), then the
// routes on a throwaway server and database: names, tokens, limits, restarts, the switch. A finished run counts as a solo one
// (rush_runs, bests, Top scores), and nothing else of solo is touched.
//   node scripts/test-duel.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { testServer, ROOT } from './lib/boot.mjs';
import { duelClient } from './lib/duel-client.mjs';
import * as D from '../public/duel-rules.js';
import * as R from '../public/rush-rules.js';
import { createRush } from '../server/rush.js';
import { createDuel, LEFT_MS, SET_LEN, MAX_ROUNDS, MAX_IP_ROOMS, MAX_IP_STARTS, MAX_SETS } from '../server/duel.js';

let n = 0, failed = 0;
const test = async (name, fn) => { try { await fn(); n++; console.log('ok', name); } catch (e) { failed++; console.log('FAIL', name, '\n ', (e.stack || String(e)).split('\n').slice(0, 14).join('\n  ')); } };
const gid = (c) => c.repeat(32);
const SAMPLE = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/rush-sym-sample.json'), 'utf8'));

// ---------- the rules ----------
await test('the server\'s clock: the shortest round trip wins; seconds of latency and any skew; go never moves back or jumps at the end', () => {
  // server = perf + SKEW; a slow, lopsided answer is off by up to half its round trip, the quick one by little
  for (const SKEW of [0, 1.7e12, -300e3]) {
    let l = [];
    l = D.addSample(l, { t0: 1000, t1: 5000, now: 1000 + 3900 + SKEW }); // 2 s each way, all on the way up
    assert.ok(Math.abs(D.offsetOf(l) - SKEW) <= 2000);
    l = D.addSample(l, { t0: 6000, t1: 6080, now: 6050 + SKEW });
    l = D.addSample(l, { t0: 7000, t1: 8200, now: 7100 + SKEW });
    assert.ok(Math.abs(D.offsetOf(l) - SKEW) <= 40); assert.equal(D.rttOf(l), 4000);
  }
  let l = []; for (let i = 0; i < 20; i++) l = D.addSample(l, { t0: i * 1000, t1: i * 1000 + 50, now: i });
  assert.equal(l.length, 8);
  assert.equal(D.addSample(l, { t0: 200e3, t1: 200100, now: 1 }).length, 1, 'old samples go');
  assert.equal(D.offsetOf([]), null); assert.equal(D.rttOf([]), 0);
  assert.equal(D.goPerf(10e3, 4e3, 1e3), 6e3); assert.equal(D.goPerf(10e3, 4.2e3, 2e3, 6e3), 5800);
  assert.equal(D.goPerf(10e3, 9e3, 5.5e3, 6e3), 6e3, 'kept in the last second'); assert.equal(D.goPerf(10e3, 4e3, 8e3), 8e3, 'never in the past');
  assert.deepEqual([6000, 5000, 4001, 4000, 1, 0, -5].map(D.countAt), [null, 5, 5, 4, 1, 0, 0]);
});
await test('poll delays, the winner, and the words', () => {
  assert.equal(D.pollDelay({ where: 'run' }), 1000); assert.equal(D.pollDelay({ where: 'run', hidden: true }), 1000); assert.equal(D.pollDelay({ where: 'load' }), 400);
  assert.equal(D.pollDelay({ where: 'lobby', hidden: true }), 5000); assert.equal(D.pollDelay({ where: 'wait' }), 1500);
  assert.deepEqual([0, 121e3].map((doneFor) => D.pollDelay({ where: 'done', doneFor })), [2000, 5000]);
  assert.deepEqual([1, 2, 3, 4, 9].map((fails) => D.pollDelay({ where: 'run', fails })), [1000, 2000, 3000, 5000, 5000]);
  const r = (score, errors, over = 'done') => ({ score, errors, over });
  assert.deepEqual(D.outcome(r(5, 9), r(4, 0)), { win: 1, by: 'score' }); assert.deepEqual(D.outcome(r(4, 1), r(4, 0)), { win: -1, by: 'errors' });
  assert.deepEqual(D.outcome(r(4, 1), r(4, 1)), { win: 0, by: null }); assert.deepEqual(D.outcome(r(9, 0, 'left'), r(4, 0)).win, 1, 'a score counts though its player left');
  assert.deepEqual([1, -1, 0].map(D.headText), ['You won', 'You lost', 'Draw']);
  assert.equal(D.marksOf([{ solved: true }, { solved: false }, { solved: false, unfinished: true }]), '10');
  const o = (run, here = 'on') => D.stripText({ name: 'Al', here, run: { score: 3, errors: 1, left: 61e3, began: true, over: null, ...run } }, 10e3, 5e3).time;
  assert.equal(o({}), '1:01'); assert.equal(o({ paused: true }), '‖ 1:01'); assert.equal(o({}, 'lost'), 'Reconnecting…'); assert.equal(o({ over: 'left' }, 'away'), 'Left');
  assert.equal(o({ over: 'done' }), 'Finished'); assert.equal(o({ began: false }), 'Starting late'); assert.equal(o({ over: 'left', never: true }), 'Didn’t start');
  assert.equal(D.stripText(null, 0, 0).name, 'Guest'); assert.equal(D.noteText({ k: 'left', name: null }), 'Guest left.');
});

// a run's timing as its page would send it: secs a puzzle each, solving or missing as marks says
function timing(marks, { s = 0, secs = 2, e = null, w = 1 } = {}) {
  let at = s, clock = R.RUSH_MS, combo = 0;
  const t = [...marks].map((m) => { at += secs * 1000; clock -= secs * 1000; if (m === '1') { for (let c = combo + 1; c <= combo + w; c++) clock += R.bonusAt(c); combo += w; } else { combo = 0; clock -= R.WRONG_MS; } clock = Math.max(0, clock); return [at, clock, combo]; });
  return { s, t, e };
}
await test('timing: built from a run, read back, and refused when anything about it can\'t be', () => {
  const res = [{ solved: true, clock: 178000.4, combo: 1 }, { solved: false, clock: 165000, combo: 0 }, { solved: false, unfinished: true, clock: 0, combo: 0 }];
  const tm = D.timingOf(res, [1003000.6, 1006000], { go: 1000000, began: 1001000, end: null }); assert.deepEqual(tm, { s: 1000, t: [[3001, 178000, 1], [6000, 165000, 0]], e: null });
  assert.deepEqual(D.cleanTiming(tm, '10'), tm); assert.deepEqual(D.timingOf(res, [1003000.6, 1006000], { go: 1000000, began: 1001000, end: 1000500 }).e, 6000, 'an end before the last mark is the last mark\'s');
  for (const [r, e, o] of [[res, [1], { go: 1, began: 1 }], [res, [1, 2], { go: null, began: 1 }], [[{ solved: true }], [1], { go: 0, began: 0 }]]) assert.equal(D.timingOf(r, e, o), null);
  assert.deepEqual(D.timingOf([], [], { go: 5, began: 9, end: 100 }), { s: 4, t: [], e: 95 }); assert.equal(D.timingOf(Array(140).fill(res[0]), Array(140).fill(9e3), { go: 0, began: 0 }).t.length, 100);
  const ok = timing('11011111', { w: 2 }), bad = (f, marks = '11011111', max) => { const x = structuredClone(ok); f(x); return D.cleanTiming(x, marks, max); };
  assert.deepEqual(bad(() => {}), ok); assert.equal(bad(() => {}, '11011111', 15999), null, 'past now'); assert.equal(bad(() => {}, '1101111'), null); assert.equal(bad(() => {}, '11111111'), null, 'the combo says a miss');
  for (const f of [(x) => { x.s = -1; }, (x) => { x.s = 1.5; }, (x) => { x.s = 3000; }, (x) => { x.t[3][0] = 100; }, (x) => { x.t[3][0] = '9'; }, (x) => { x.t[7][0] = 1e9; }, (x) => { x.t[1][1] = 1e9; }, (x) => { x.t[1][1] = -1; }, (x) => { x.t[1][1] = NaN; }, (x) => { x.t[1][2] = 2; }, (x) => { x.t[1][2] = 900; }, (x) => { x.s = 30001; }, (x) => { for (const q of x.t) q[0] += 30 * 60e3; }, (x) => { x.t[2][2] = 1; },
    (x) => { x.t[2].push(1); }, (x) => { x.t[2] = null; }, (x) => { x.t = {}; }, (x) => { x.t = null; }, (x) => { x.e = 5; }, (x) => { x.e = 'x'; }, (x) => { x.e = 1e9; }, (x) => { x.t.pop(); }]) assert.equal(bad(f), null, String(f));
  for (const x of [null, undefined, 5, 'x', [], {}]) assert.equal(D.cleanTiming(x, ''), null);
  { const huge = (n, c) => ({ s: 0, t: Array.from({ length: n }, (_, i) => [(i + 1) * 2000, Math.min(D.clockMax(i + 1), 180000), (i + 1) * c]), e: null }); assert.ok(D.cleanTiming(huge(50, 2), '1'.repeat(50))); assert.equal(D.cleanTiming(huge(50, 61), '1'.repeat(50)), null); const x = huge(50, 40); x.t[49][1] = D.clockMax(50) + 1; assert.equal(D.cleanTiming(x, '1'.repeat(50)), null, 'a clock no run has'); x.t[49][1] = 1200001; assert.equal(D.cleanTiming(x, '1'.repeat(50)), null); }
  // no puzzle quicker than one can be; an end no later than the clock at the last puzzle, and a minute
  assert.ok(bad((x) => { x.t[0][0] = 200; })); for (const f of [(x) => { x.t[0][0] = 199; }, (x) => { x.t[3][0] = x.t[2][0] + 199; }, (x) => { for (const q of x.t) q[0] = 2000; }]) assert.equal(bad(f), null, String(f));
  assert.equal(bad((x) => { x.e = 900e3; }).e, 16000 + ok.t.at(-1)[1] + 60e3); assert.equal(bad((x) => { x.e = 200e3; }).e, 200e3); assert.equal(D.cleanTiming({ s: 5000, t: [], e: 900e3 }, '').e, 245e3); assert.deepEqual([D.gainsOf(ok, 0), D.gainsOf(timing('0' + '1'.repeat(12)), 1), D.gainsOf(timing('1'.repeat(12)), 5)], [R.bonusAt(5) * 1 + 0, R.bonusAt(5) + R.bonusAt(12), R.bonusAt(12)]);
  assert.deepEqual(D.cleanTiming({ ...ok, z: 'extra' }, '11011111'), ok, 'nothing else is kept'); assert.ok(JSON.stringify(timing('1'.repeat(100), { secs: 4 })).length < 2400);
});
await test('lanes: blocks on one clock from go, a late start, a pause, the end; drawn so that none hides another; what is hit; where the panel goes; the axis, the shades at the bonuses, the rows', () => {
  for (const a of D.SHADES) assert.ok(R.bonusAt(a) > 0); assert.deepEqual([0, 4, 5, 11, 12, 19, 20, 29, 30, 200].map(D.shadeOf), [0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
  const run = (marks, x = {}, over = 'done') => ({ marks, over, score: ones(marks), errors: marks.length - ones(marks), timing: timing(marks, x) });
  const A = run('11101', { s: 1500, e: 185000 }), B = run('1', { secs: 3 }, 'left'), L = D.lanesOf(A, B), [a, b] = L.lanes;
  assert.deepEqual([L.end, a.start, a.end, b.end], [185000, 1500, 185000, 3000]); assert.deepEqual(a.blocks.map((x) => [x.i, x.from, x.to, x.ok, x.combo, x.clock]), [[0, 1500, 3500, true, 1, 178000], [1, 3500, 5500, true, 2, 176000], [2, 5500, 7500, true, 3, 174000], [3, 7500, 9500, false, 0, 162000], [4, 9500, 11500, true, 1, 160000]]);
  const held = D.laneOf({ ...run('1'), timing: { s: 0, t: [[60000, 177000, 1]], e: null } }); assert.deepEqual([held.blocks[0].to - held.blocks[0].from, held.end], [60000, 237000], 'wall time, an engine\'s pause in it; no end said: the clock run out');
  assert.deepEqual([D.laneOf({ ...run(''), timing: { s: 0, t: [], e: null } }).end, D.laneOf({ ...run('1'), timing: { s: 0, t: [[1190e3, 150000, 1]], e: null } }).end], [180000, D.TIMING_MAX]);
  assert.deepEqual([D.endOf({ s: 0, t: [[5000, 60000, 1]] }, 12000), D.endOf({ s: 0, t: [[5000, 60000, 1]] }, 99e3), D.endOf({ s: 0, t: [[5000, 60000, 1]] }, 10), D.endOf({ s: 7, t: [] }, 5)], [12000, 65000, 5000, 7]);
  // none, no timing, never begun
  assert.equal(D.laneOf({ marks: '11', over: 'done' }), null); assert.equal(D.laneOf({ over: 'done' }), null); assert.equal(D.lanesOf({ marks: '11', over: 'done' }, A), null);
  assert.deepEqual(D.laneOf({ marks: '', over: 'left', never: true }).blocks, []); assert.ok(D.lanesOf(A, { marks: '', over: 'left', never: true })); assert.equal(D.lanesOf(run(''), run('')), null);
  // drawn: true edges where there is room; else in order, inside the lane, each with a width, a mistake's and the last's wider; and each is hit where it is drawn
  const near = (x, y, e = 1e-6) => assert.ok(Math.abs(x - y) <= e, x + ' ' + y); D.layout(a.blocks, L.end, 1850).forEach((o, k) => { near(o.x, a.blocks[k].from / 100); near(o.x + o.w, a.blocks[k].to / 100); });
  for (const [n, pace, W, end] of [[95, 1100, 288, 234e3], [95, 400, 608, 234e3], [100, 5, 288, 300e3], [100, 0, 120, 1000], [40, 4500, 608, 180e3], [1, 0, 288, 1000], [30, 900, 288, 27e3]]) for (const bad of [[], [6, 13, 20, n - 2], [...Array(n).keys()]]) {
    const bl = Array.from({ length: n }, (_, i) => ({ i, ok: !bad.includes(i), from: i * pace, to: (i + 1) * pace })), o = D.layout(bl, end, W), sum = bl.reduce((s, x, k) => s + (k === n - 1 ? 4 : x.ok ? 1.5 : 3), 0), fit = Math.min(1, W / sum);
    o.forEach((x, k) => { assert.ok(x.w >= (k === n - 1 ? 4 : bl[k].ok ? 1.5 : 3) * fit - 1e-6, [n, pace, W, k, x.w].join()); assert.ok(x.x >= -1e-6 && x.x + x.w <= W + 1e-6); if (k) assert.ok(x.x >= o[k - 1].x + o[k - 1].w - 1e-6); assert.equal(D.blockAt(o, x.x + x.w / 2), k); });
  }
  const last = [{ ok: true, from: 0, to: 9990 }, { ok: true, from: 9990, to: 10000 }]; const z = D.layout(last, 10000, 300); near(z[1].x, 296); near(z[0].x + z[0].w, 296);
  const gap = [{ x: 10, w: 5 }, { x: 18, w: 2 }, { x: 40, w: 10 }]; assert.deepEqual([0, 9, 10, 14.9, 15.2, 17, 19, 25, 29, 35, 60, 63].map((x) => D.blockAt(gap, x, 12)), [0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, -1]); assert.equal(D.blockAt(gap, 30, 2), -1); assert.equal(D.blockAt([], 3, 99), -1);
  // the panel: on screen, off the lanes, a useful picture where there is room, gone where there is none
  for (const vw of [320, 390, 500, 768, 1280]) for (const vh of [568, 700, 800, 844]) for (const top of [-60, 60, 200, 300, 500]) for (const mid of [0, 20, vw / 2, vw]) { const q = { top, bottom: top + 130 }, p = D.panelAt(q, mid, vw, vh), room = Math.max(vh - q.bottom, top) - 14;
    if (!p) { assert.ok(room < 120); continue; } assert.ok(p.left >= 8 && p.left + p.w <= vw - 8, JSON.stringify([vw, p])); assert.ok(p.pic + 18 + (p.row || !p.pic ? 0 : 104) <= room + 1e-6 && (p.pic === 0 || p.pic >= 80), JSON.stringify([vw, vh, top, p])); if (room >= 365 && vw >= 390 || room >= 258 && vw >= 500) assert.equal(p.pic, 240); assert.equal(p.below || top - 14 > vh - q.bottom - 14, true); }
  for (const end of [1000, 11500, 22000, 60000, 181000, 240000, 20 * 60e3, 30 * 60e3]) { const t = D.ticksOf(end); assert.ok(t.length >= 1 && t.length <= 8 && t[0] === 0 && t.at(-1) <= end * 0.95, end + ': ' + t); } assert.deepEqual([D.ticksOf(181000).length, D.ticksOf(210000).length], [6, 7]); assert.equal(D.tickText(90000), '1:30');
  assert.deepEqual([D.rowOf(A, a, 3).k, D.rowOf(A, a, 0).ms, D.rowOf(A, a, 5).k, D.rowOf(A, a, 6).k, D.rowOf(B, b, 1).k, D.rowOf({ marks: '1' }, null, 0), D.rowOf({}, null, 0).k], ['missed', 2000, 'unfinished', 'none', 'none', { k: 'solved' }, 'none']);
  for (const [vw, vh] of [[320, 480], [667, 375], [844, 390], [320, 568], [390, 700]]) { const span = vw < 620 ? 126 : 142, p = D.panelAt({ top: 0, bottom: span }, 100, vw, vh, true, 52); assert.ok(p.pic >= 120 && span + 14 + p.pic + (p.row ? 18 : 174) <= vh, JSON.stringify([vw, vh, p])); }
  const r = (k, ms) => ({ k, ms }); assert.deepEqual([D.faster(r('solved', 1000), r('solved', 2000)), D.faster(r('solved', 1000), r('solved', 1030)), D.faster(r('missed', 1), r('solved', 9)), D.faster(r('solved', 9), r('none')), D.faster(r('solved'), r('solved')), D.faster(r('solved', 5), r('solved'))], [1, 0, 0, 0, 0, 0], 'both solved it, with times'); assert.equal(D.faster(r('solved', 2000), r('solved', 1000)), -1);
  assert.deepEqual([D.countsOf({ score: 3, errors: 1, combo: 0 }), D.countsOf({ score: 0, errors: 2 })], [[[3, 'solved'], [1, 'mistake'], ['best combo', 0]], [[0, 'solved'], [2, 'mistakes']]]);
});

// ---------- the rooms, on a fake clock ----------
let T = 1.8e12;
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tinue-duel-')));
const SEED = 260;
function seed(db) {
  const ins = db.prepare('INSERT INTO puzzles (id, size, tps, plies, tree, source, init_rating, rating, komi, turn, grade) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  for (let i = 0; i < SEED; i++) { const p = SAMPLE[i % SAMPLE.length]; ins.run('p' + i, 6, p.tps, p.plies, JSON.stringify(p.tree), 'test', 800 + i * 5, 800 + i * 5, p.komi || 0, 1, null); }
}
const schema = path.join(dir, 's.db'), S = testServer(dir);
await S.stop(await S.boot(schema)); { const d = new DatabaseSync(schema); seed(d); d.close(); }
const opened = [];
function room({ on = true, file = null } = {}) {
  if (!file) { file = path.join(dir, 'f' + Math.random().toString(36).slice(2) + '.db'); fs.copyFileSync(schema, file); }
  const db = new DatabaseSync(file), now = () => T, rush = createRush(db, { now }), duel = createDuel(db, { kit: rush.kit, now, on });
  const limits = [];
  // a request, as server.js would pass it on
  const call = async (body, { user = null, route = 'POST /api/rush/duel', ip = '1.1.1.1', cap = false } = {}) => {
    let out = { code: 404, body: { error: 'unknown route' } };
    const res = {}, seen = new Map();
    const refuse = (key, max, ms) => { limits.push(key); if (!cap) return false; const w = cap.get(key) || { n: 0, reset: T + ms }; if (T >= w.reset) { w.n = 0; w.reset = T + ms; } cap.set(key, w); if (w.n >= max) { out = { code: 429, body: { error: 'Too many requests.' } }; return true; } w.n++; return false; };
    await duel.handle({}, res, new URL('http://x/'), route, { user, body: async () => JSON.parse(JSON.stringify(body)), json: (r, code, b) => { out = { code, body: JSON.parse(JSON.stringify(b)) }; }, refuse, ip });
    return { ...out, quiet: !!res.quiet };
  };
  // a player: its page, seat and last answer
  const player = (g, opt = {}) => {
    const p = { page: 'page' + g.repeat(6), n: 0, opt, code: null, seat: null, s: null, ep: null,
      id: () => (opt.user ? {} : { guest: { gid: gid(g) } }),
      async op(op, more = {}) { const r = await call({ op, page: p.page, code: p.code, seat: p.seat, ...p.id(), ...more }, opt); if (r.body.code) { p.s = r.body; p.code = r.body.code; } if (r.body.seat) p.seat = r.body.seat; p.last = r; return r; },
      create: () => p.op('create'), join: (code) => p.op('join', { code: code || p.code }),
      poll: (more = {}) => p.op('poll', { n: ++p.n, hidden: false, rtt: 80, board: true, ep: p.s?.ep, ...more }),
      prog: (marks, x = {}) => p.poll({ p: { round: p.s.round, began: true, marks, combo: ones(marks), left: 100e3, paused: false, ...x } }),
      leave: (more = {}) => p.op('leave', more), me: () => p.s.seats[p.s.me], you: () => p.s.seats[1 - p.s.me],
      result: (body, x = {}) => call({ ...body, code: p.code, seat: p.seat, round: p.s.round, ...x }, { ...opt, route: 'POST /api/rush/duel/result' }) };
    return p;
  };
  opened.push(duel);
  return { db, duel, call, player, limits, file, close: () => { duel.stop(); db.close(); } };
}
function ones(s) { return s.split("1").length - 1; }
async function lobby(w, optA = {}, optB = {}) { const a = w.player('a', optA), b = w.player('b', optB); await a.create(); await b.join(a.code); await a.poll(); await b.poll(); return [a, b]; }
// both ready, the puzzles out, acknowledged; the clock at go
async function go(a, b) {
  await a.poll({ ready: true }); await b.poll({ ready: true }); await a.poll();
  const sa = a.s.set, sb = b.s.set;
  assert.ok(Array.isArray(sa) && Array.isArray(sb), 'the puzzles came');
  await a.poll({ have: a.s.round }); await b.poll({ have: b.s.round }); await a.poll();
  T = a.s.goAt;
  return [sa, sb];
}
const body = (set, marks, x = {}) => {
  const rows = [...marks].map((m, i) => ({ id: set[i].id, solved: m === '1', ms: 3000, combo: 0 }));
  return { mode: 'rush', size: 6, score: ones(marks), moves: marks.length, errors: marks.length - ones(marks), bestCombo: Math.min(1, ones(marks)), units: ones(marks), ms: 180000, paused: 0, build: 7, puzzles: rows, playedAt: T, ...x };
};
const none = (o, ...words) => { const t = JSON.stringify(o); for (const w of words) assert.ok(!t.includes(w), w + ' in ' + t.slice(0, 400)); };

await test('create, join, the third is told it is full; own link, second tab, unknown and malformed codes', async () => {
  const w = room(), a = w.player('a'), b = w.player('b'), c = w.player('c');
  assert.equal((await a.create()).code, 200); assert.match(a.code, /^[\w-]{16}$/); assert.equal(a.s.phase, 'wait'); assert.equal(a.s.me, 0);
  const again = await a.create(); assert.equal(again.body.code, a.code, 'asked twice: the same room');
  assert.equal((await b.join(a.code)).body.phase, 'lobby'); assert.equal(b.s.me, 1);
  assert.deepEqual((await c.join(a.code)).body, { error: 'full' }); assert.equal(c.last.code, 409);
  const own = w.player('a'); own.page = 'otherpage1'; await own.join(a.code); assert.equal(own.s.me, 0, 'own link: own seat');
  await a.poll(); assert.equal(a.s.elsewhere, true, 'the newer page has it'); T += 7000; await a.poll(); assert.ok(!a.s.elsewhere, 'the other tab went quiet: it comes back');
  for (const code of ['x'.repeat(16), 'short', null, 7, '../../../../etc/x']) assert.deepEqual((await c.op('join', { code })).body, { error: 'gone' });
  for (const op of ['x', null, 'result', '__proto__']) assert.equal((await w.call({ op })).code, 400);
  assert.equal((await w.call({ op: 'create', page: 'pagepage' })).code, 400, 'nobody'); assert.equal((await w.call({ op: 'create', guest: { gid: gid('d') } })).code, 400, 'no page');
});

await test('names only as public: accounts by name, guests as null; no gid, id or player key in any answer; a guest who signs in stays one player', async () => {
  const w = room(), add = (id, name) => w.db.prepare("INSERT INTO users (id, name, token_hash, created_at) VALUES (?,?,?,1)").run(id, name, 'h' + id);
  add(7123, 'Ann'); add(7124, null); add(7125, 'Bob');
  const a = w.player('a', { user: { id: 7123, name: 'Ann' } }), b = w.player('b', {});
  await a.create(); await b.join(a.code); await a.poll(); await b.poll();
  assert.equal(b.you().name, 'Ann'); assert.equal(a.you().name, null);
  none([a.last.body, b.last.body], gid('a'), gid('b'), '7123', 'player', '"k"');
  b.opt.user = { id: 7125, name: 'Bob' }; await b.poll(); assert.equal(b.me().name, 'Bob', 'signed in: the same seat'); assert.equal(b.s.me, 1);
  // ...the account's link again is its seat, not a third player's; the first player's account signing in elsewhere takes no second seat
  const b2 = w.player('e', { user: { id: 7125, name: 'Bob' } }); b2.page = 'bobsphone'; await b2.join(a.code); assert.equal(b2.s.me, 1);
  // another named account with the seat's token is refused; a nameless one that registers keeps it
  a.opt.user = { id: 7125, name: 'Bob' }; assert.deepEqual((await a.poll()).body, { error: 'seat' });
  const w2 = room(); w2.db.prepare("INSERT INTO users (id, name, token_hash, created_at) VALUES (5, NULL, 'x', 1), (6, 'Cy', 'y', 1)").run();
  const [g, h] = await lobby(w2, { user: { id: 5, name: null } }); w2.db.exec("UPDATE users SET name = 'Gus' WHERE id = 5"); await h.poll(); assert.equal(h.you().name, 'Gus');
  h.opt.user = { id: 6, name: 'Cy' }; await h.poll(); await g.poll(); assert.equal(g.you().name, 'Cy');
  // a browser id alone is no credential for a named account: signed out, its browser gets neither that account's seat nor
  // its waiting room (a guest's seat, and a nameless account's, it does get back)
  w2.db.prepare("UPDATE users SET gid = ? WHERE id = 5").run(gid('f')); const f = w2.player('f'); await f.join(g.code); assert.equal(f.last.body.error, 'full'); await f.create(); assert.notEqual(f.code, g.code);
  const w3 = room(); w3.db.prepare("INSERT INTO users (id, name, token_hash, created_at, gid) VALUES (5, NULL, 'x', 1, ?)").run(gid('f')); const [n5] = await lobby(w3, { user: { id: 5, name: null } }); const f3 = w3.player('f'); await f3.join(n5.code); assert.equal(f3.s.me, 0);
});

await test('tokens: solo run tokens are refused here and seat tokens there (another label); a freed seat\'s and another room\'s token die', async () => {
  const w = room(), [a, b] = await lobby(w), key = w.db.prepare('SELECT k FROM rush_key').get().k;
  const { signer } = await import('../server/rush.js'), sign = signer(key);
  assert.equal(sign.runOk(a.seat, 'rush', 6), null);
  const solo = sign.run('rush', 6, T);
  for (const seat of [solo, a.seat.slice(0, -1) + (a.seat.endsWith('A') ? 'B' : 'A'), '', null, 5, a.seat + 'x', {}]) assert.equal((await w.call({ op: 'poll', code: a.code, seat, page: a.page })).body.error, 'seat');
  assert.deepEqual((await w.call({ ...body([{ id: 'p1' }], '1'), code: a.code, seat: solo, round: 1 }, { route: 'POST /api/rush/duel/result' })).body, { error: 'bad run' });
  const c = w.player('e'); await c.create(); assert.equal((await w.call({ op: 'poll', code: a.code, seat: c.seat, page: a.page })).body.error, 'seat');
  await b.leave(); assert.equal((await b.poll()).body.error, 'seat'); await a.poll(); assert.equal(a.s.phase, 'wait'); assert.equal(a.s.note.k, 'left');
  const d = w.player('d'); await d.join(a.code); assert.equal(d.s.me, 1); assert.equal((await b.poll()).body.error, 'seat', 'nor for the next one\'s');
});

await test('lobby to go: no puzzle before both are ready, the same frozen ones to both, only to their own pages; goAt 5 s off plus the slower round trip', async () => {
  const w = room(), [a, b] = await lobby(w);
  await a.poll({ ready: true, board: false }); assert.equal(a.me().ready, false, 'not without a board');
  await a.poll({ ready: true }); assert.equal(a.s.phase, 'lobby'); none(a.last.body, 'tps', 'set');
  await b.poll({ ready: true, ep: a.s.ep - 1 }); assert.equal(b.me().ready, false, 'a delayed Ready of before');
  await b.poll({ ready: true, hidden: true }); assert.equal(b.s.phase, 'lobby', 'not while a page is hidden');
  await b.poll({ ready: true, rtt: 3000 }); assert.equal(b.s.phase, 'load'); assert.equal(b.s.round, 1); assert.equal(b.s.set.length, SET_LEN);
  const other = await w.call({ op: 'poll', code: a.code, seat: a.seat, page: 'anotherpage', n: 1 }); assert.ok(other.body.elsewhere && !other.body.set, 'no other page');
  await a.poll(); assert.deepEqual(a.s.set, b.s.set);
  assert.deepEqual(a.s.set, JSON.parse(w.db.prepare('SELECT puzzles FROM duel_sets').get().puzzles));
  assert.ok(a.s.set.every((p, i, l) => p.tps && p.tree && l.findIndex((q) => q.id === p.id) === i));
  await a.poll({ have: 1 }); assert.equal(a.s.phase, 'load'); assert.ok(!a.s.set, 'sent until acknowledged');
  w.db.exec(`UPDATE puzzles SET status = 'paused', tree = '"win"'`); // frozen: what happens to the puzzles now is nothing to this round
  await b.poll(); assert.deepEqual(b.s.set, JSON.parse(w.db.prepare('SELECT puzzles FROM duel_sets').get().puzzles));
  const t = T; await b.poll({ have: 1, rtt: 3000 }); assert.equal(b.s.phase, 'run'); assert.equal(b.s.goAt, t + 5000 + 4500 + 600 > t + 10000 ? t + 10000 : 0);
  await a.poll(); assert.equal(a.s.goAt, b.s.goAt); assert.ok(!a.s.set); none(a.last.body, 'tree');
});

await test('the load phase: an explicit leave waits again; a page that never acknowledges sends both back, unready; the next start is fresh', async () => {
  const w = room(), [a, b] = await lobby(w);
  await a.poll({ ready: true }); await b.poll({ ready: true }); const first = b.s.set.map((p) => p.id);
  await a.poll({ have: 1 }); T += 15500; await a.poll(); assert.equal(a.s.phase, 'lobby'); assert.deepEqual([a.s.note.k, a.me().ready, a.you().ready], ['lost', false, false]);
  await b.poll(); await a.poll({ ready: true }); await b.poll({ ready: true }); assert.equal(b.s.round, 2); assert.ok(!b.s.set.some((p) => first.includes(p.id)));
  await b.leave(); await a.poll(); assert.equal(a.s.phase, 'wait'); assert.equal(a.me().ready, false);
  // and in the countdown, either player: the one left waits in the room, and a new player takes the empty seat
  const c = w.player('c'); await c.join(a.code); await a.poll(); await c.poll(); await go(a, c); T -= 3000;
  await a.leave(); await c.poll(); assert.equal(c.s.phase, 'wait'); assert.equal(c.s.me, 1); const d = w.player('d'); await d.join(c.code); assert.equal(d.s.me, 0); assert.equal(d.s.phase, 'lobby');
});

await test('the play: live score, mistakes, clock; marks hidden until both are over; the result; idempotent; nothing of solo touched but by a run that counts', async () => {
  const w = room(), solo = (l = ['rush_runs', 'rush_puzzles', 'rush_moves', 'rush_lead', 'users', 'attempts']) => JSON.stringify(l.map((t) => w.db.prepare('SELECT * FROM ' + t).all())), before = solo();
  const [a, b] = await lobby(w), [set] = await go(a, b);
  await a.prog(''); await b.prog(''); T += 20e3;
  await a.prog('1101', { left: 150e3, combo: 6 }); T += 1000; await b.prog('1');
  assert.deepEqual(b.you().run, { began: true, score: 3, errors: 1, paused: false, over: null, left: 149e3 }); none(b.last.body, '1101', 'ids');
  await a.prog('1101', { left: 140e3, paused: true }); T += 5000; await b.prog('1'); assert.deepEqual([b.you().run.left, b.you().run.paused], [140e3, true], 'an engine pause holds the clock shown');
  for (let i = 0; i < 17; i++) { T += 10e3; await a.prog('1101'); await b.prog('1'); }
  await a.prog('11011', { end: true, left: 0 }); assert.equal(a.s.phase, 'run'); await b.prog('1'); assert.equal(b.you().run.over, 'done'); assert.ok(!b.s.ids);
  assert.equal(solo(), before, 'progress and the end it reports are nothing to solo');
  const r = await a.result(body(set, '11011')); assert.deepEqual([r.code, r.body], [200, { id: 1, best: { rush: { today: 4, week: 4, all: 4 }, streak: { today: null, week: null, all: null } }, newBest: 'all' }]); const after = solo();
  assert.deepEqual((await a.result(body(set, '1111111'))).body, { id: 1 }, 'posted again: the first stands');
  await b.prog('10', { end: true }); assert.equal(b.s.phase, 'done'); assert.deepEqual(b.s.ids, set.slice(0, 5).map((p) => p.id));
  assert.deepEqual([b.you().run.marks, b.you().run.score, b.me().run.marks], ['11011', 4, '10']);
  const rows = w.db.prepare('SELECT * FROM duel_results ORDER BY seat').all();
  assert.deepEqual(rows.map((x) => [x.seat, x.player, x.score, x.errors, x.over, x.marks, x.flags]), [[0, 'g' + gid('a'), 4, 1, 'done', '11011', null], [1, 'g' + gid('b'), 1, 1, 'done', '10', null]]);
  assert.equal(solo(), after, 'a repeat, and the other\'s end without a result: nothing'); const un = ['users', 'attempts', 'puzzles']; assert.deepEqual(w.db.prepare('SELECT duel, score, gid, user_id, run, abandoned, day IS NOT NULL d FROM rush_runs').all().map((x) => ({ ...x })), [{ duel: a.code + '/1/0', score: 4, gid: gid('a'), user_id: null, run: null, abandoned: 0, d: 1 }]); assert.equal(solo(un.slice(0, 2)), '[[],[]]');
  const st = w.db.prepare('SELECT LENGTH(state) n FROM duel_rooms').get().n; assert.ok(st < 8000, 'the row is small: ' + st);
});

await test('progress is bounded: only its own page, round and run, never shorter or rewritten, never faster than can be, never after the end', async () => {
  const w = room(), [a, b] = await lobby(w); await go(a, b);
  await a.prog('1'.repeat(90)); assert.equal(a.me().run.score, 0, 'ninety solved at go');
  T += 10e3; await a.prog('101'); await a.prog('1'); await a.prog('0111'); await a.prog('11x'); await a.prog('1'.repeat(101)); assert.equal(a.me().run.score, 2); assert.equal(a.me().run.errors, 1);
  await a.poll({ p: { round: 2, began: true, marks: '101111' } }); await a.op('poll', { page: 'anotherpage', n: 99, p: { round: 1, began: true, marks: '101111', end: true } }); await a.poll(); assert.equal(a.me().run.score, 2); assert.equal(a.me().run.over, null);
  for (const bad of [null, 5, 'x', [], { round: 1 }, { round: 1, began: 1, marks: '1011' }]) await a.poll({ p: bad }); assert.equal(a.me().run.score, 2);
  await a.prog('1011', { combo: 1e12, left: 1e15 }); assert.ok(a.me().run.left <= 20 * 60e3); await a.prog('1011', { combo: NaN, left: -5 }); await a.prog('1011', { combo: 'x', left: {} });
  await a.prog('10111', { end: true }); await a.prog('1011111'); assert.equal(a.me().run.score, 4);
  for (const x of [{ n: 'x' }, { rtt: -1 }, { rtt: 'x' }, { hidden: 5 }, { board: {} }, { ready: 'yes' }, { have: {} }, { ep: [] }]) assert.equal((await b.poll(x)).code, 200);
});

await test('silence: reconnecting, then left after 20 s; a poll brings it back, even after the round was done; the score counts; an explicit leave is final', async () => {
  const w = room(), [a, b] = await lobby(w), [set] = await go(a, b);
  await a.prog(''); T += 5000; await b.prog('111'); T += 7000; await a.prog('1'); assert.equal(a.you().here, 'lost'); assert.equal(a.you().run.over, null);
  T += LEFT_MS - 6500; await a.prog('1'); assert.equal(a.you().run.over, 'left'); assert.equal(a.you().run.score, 3);
  await b.prog('1111'); assert.equal(b.me().run.over, null, 'it was only quiet'); await a.prog('1'); assert.equal(a.you().run.over, null);
  T += 21e3; await a.prog('11', { end: true }); assert.equal(a.s.phase, 'done'); await b.prog('11111'); assert.equal(b.s.phase, 'run', 'still playing');
  await b.prog('111111', { end: true }); await a.poll(); assert.equal(a.s.phase, 'done'); assert.equal(D.outcome(a.me().run, a.you().run).win, -1);
  // silent to the end, its result posted later (the queue): it replaces "left" for 10 minutes
  const w2 = room(), [c, d] = await lobby(w2), [set2] = await go(c, d);
  await c.prog('1'); T += 15e3; await d.prog('1'); T += 21e3; await c.prog('1', { end: true }); assert.equal(c.s.phase, 'done'); assert.equal(c.you().run.over, 'left');
  assert.equal((await d.result(body(set2, '11'))).code, 200); await c.poll(); assert.deepEqual([c.you().run.over, c.you().run.score], ['done', 2]);
  // a leave: final, with the score it said; its result later is stored, not shown
  const w3 = room(), [e, f] = await lobby(w3), [set3] = await go(e, f);
  await e.prog(''); T += 5000; await f.leave({ p: { round: 1, began: true, marks: '11', left: 9 } }); await e.prog('1'); assert.deepEqual([e.you().run.over, e.you().run.score], ['left', 2]);
  await f.prog('1111'); await e.prog('1'); assert.deepEqual([e.you().run.over, e.you().run.score], ['left', 2]);
  assert.equal((await f.result(body(set3, '111'))).code, 200); await e.prog('1', { end: true }); assert.deepEqual([e.you().run.over, e.you().run.score], ['left', 2]);
  assert.equal(w3.db.prepare('SELECT COUNT(*) n FROM duel_results').get().n, 2); void set;
});

await test('starting late: a full clock, seen; never: left at 20 s of silence or 60 s, with nothing; 20 minutes is the end of any run', async () => {
  const w = room(), [a, b] = await lobby(w); await go(a, b);
  await a.prog(''); T += 8000; await b.poll(); await a.prog(''); assert.equal(a.you().run.began, false); T += 100; await b.prog('', { left: 180e3 }); await a.prog('1'); assert.deepEqual([a.you().run.began, a.you().run.left], [true, 180e3]);
  const w2 = room(), [c, d] = await lobby(w2); await go(c, d); await c.prog('');
  for (let i = 0; i < 12; i++) { T += 5500; await c.prog('1'); await d.poll(); }
  assert.deepEqual([d.me().run.over, d.me().run.never], ['left', true]); for (const x of [{}, { age: 100 }, { age: 65e3 }]) await d.prog('11', x); assert.equal(d.me().run.over, 'left', 'here all the while, and too late to begin');
  for (let i = 0; i < 130; i++) { T += 10e3; await c.prog('1'); } assert.equal(c.me().run.over, 'left'); assert.equal(c.s.phase, 'done');
});

await test('offline across go for longer than that: a run that began in time counts, however late it is heard of; quiet and back in time begins; one that began too late doesn\'t', async () => {
  for (const off of [64e3, 150e3]) { // (a server down from go on is the same: nobody is heard)
    const w = room(), [a, b] = await lobby(w); await go(a, b); await b.prog('');
    for (let t = 0; t < off; t += 4000) { T += 4000; await b.prog('11'); }
    assert.deepEqual([b.you().run.over, b.you().run.never], ['left', true]);
    await a.prog('1'.repeat(10), { age: off - 500 }); assert.deepEqual([a.me().run.over, a.me().run.score], [null, 10]); await b.prog('11'); assert.deepEqual([b.you().run.over, b.you().run.score], [null, 10]);
    await b.prog('11', { end: true }); await a.prog('1'.repeat(12), { age: off + 500, end: true }); assert.equal(a.s.phase, 'done'); assert.equal(D.outcome(a.me().run, a.you().run).win, 1);
  }
  const w = room(), [a, b] = await lobby(w), [set] = await go(a, b); for (let t = 0; t < 190e3; t += 5000) { T += 5000; await b.prog('11', { age: t }); } await b.prog('11', { end: true });
  assert.equal((await a.result(body(set, '111'))).code, 200); await b.poll(); assert.deepEqual([b.you().run.over, b.you().run.score], ['done', 3], 'or its result alone');
  const w2 = room(), [c, d] = await lobby(w2); await go(c, d); await c.prog(''); T += 25e3; await c.prog(''); assert.equal(c.you().run.over, 'left'); await d.poll(); assert.equal(d.me().run.over, null, 'back in time'); T += 10e3; await d.prog('', { age: 10 }); assert.equal(d.me().run.began, true);
  const w9 = room(), [k, l] = await lobby(w9); await go(k, l); T += 30e3; w9.duel.tick(); await k.poll(); assert.deepEqual([k.s.phase, k.me().run.over, k.you().run.over], ['run', null, 'left'], 'both quiet, one back'); await l.prog('1', { age: 29e3 }); assert.equal(l.me().run.over, null);
  const w3 = room(), [e, f] = await lobby(w3); await go(e, f); T += 100e3; await e.prog('11', { age: 10e3 }); assert.equal(e.me().run.over, 'left'); await f.prog('1', { age: 99e3 }); assert.equal(f.me().run.over, null);
  const w4 = room(), [g, h] = await lobby(w4); await go(g, h); w4.duel.flush(); w4.close(); T += 90e3; const w5 = room({ file: w4.file }), G = w5.player('a'), H = w5.player('b'); for (const [o, p] of [[g, G], [h, H]]) { p.code = o.code; p.seat = o.seat; p.n = o.n; p.s = o.s; await p.prog('111', { age: 89e3 }); assert.deepEqual([p.me().run.over, p.me().run.score], [null, 3], 'the server down across go'); }
});

await test('a dead board is said with every poll: its leave lost, the room still hears; a finished opponent gets the result', async () => {
  const w = room(), [a, b] = await lobby(w); await go(a, b); await a.prog(''); await b.prog(''); T += 9000; await b.prog('111', { end: true });
  await a.prog('1', { gone: true }); assert.deepEqual([a.me().run.over, a.me().run.score, a.s.phase], ['left', 1, 'done']); await a.prog('1111', { gone: true }); assert.equal(a.me().run.score, 1);
});

await test('a page that comes back to its duel is heard at once; what it said before is not', async () => {
  const w = room(), [a, b] = await lobby(w); for (let i = 0; i < 40; i++) { T += 1000; await a.poll({ ready: i > 30 }); await b.poll(); } assert.equal(b.you().ready, true);
  await a.join(); assert.equal(a.me().ready, false, 'opened again: not ready'); await a.poll({ ready: true }); await b.poll({ ready: true }); assert.equal(b.s.phase, 'load');
  const w2 = room(), [c, d] = await lobby(w2); await c.poll({ ready: true }); await c.create(); assert.equal(c.me().ready, false);
  const old = w2.player('a'); Object.assign(old, { code: c.code, seat: c.seat, page: c.page, n: c.n - 1, s: c.s }); await old.poll({ ready: true }); assert.equal(old.me().ready, false, 'a delayed poll of before'); void d;
});

await test('Duel again after going off with the link: the room where the friend is; after a restart too; not one the friend has left', async () => {
  const w = room(), a = w.player('a'), b = w.player('b'); await a.create(); const code = a.code; await b.join(code); for (let i = 0; i < 6; i++) { T += 5000; await b.poll(); }
  a.page = 'afresh000'; await a.create(); assert.deepEqual([a.code, a.s.phase, a.s.me], [code, 'lobby', 0]); await b.poll(); assert.equal(b.you().here, 'on');
  w.duel.flush(); w.close(); const w2 = room({ file: w.file }), A = w2.player('a'); A.code = code; await A.create(); assert.equal(A.code, code); const X = w2.player('e'); X.code = code; await X.create(); assert.notEqual(X.code, code, 'a code is nothing to another player');
  await A.create(); T += 130e3; const n = w2.player('a'); await n.create(); assert.equal(n.s.phase, 'wait');
});

await test('the room\'s owner: the creator; after they leave in the countdown, whoever stayed (Cancel is theirs, and a silent newcomer is freed)', async () => {
  const w = room(), [a, b] = await lobby(w); assert.deepEqual([a.s.host, b.s.host], [true, false]); await go(a, b); T -= 3000; await a.leave(); await b.poll(); assert.equal(b.s.host, true);
  const d = w.player('d'); await d.join(a.code); assert.deepEqual([d.s.me, d.s.host], [0, false]); await d.leave(); await b.poll(); assert.equal(b.s.phase, 'wait', 'the newcomer\'s leave closes nothing');
  await d.join(); for (let i = 0; i < 25; i++) { T += 5000; await b.poll(); } assert.equal(b.s.phase, 'wait', 'nor does its silence hold the seat'); await d.join(); await b.leave(); await d.poll(); assert.equal(d.s.why, 'cancelled');
});

await test('a leave before go on the server\'s clock doesn\'t wipe a run that has begun (a page whose go came early)', async () => {
  const w = room(), [a, b] = await lobby(w); await go(a, b); T -= 900; await a.prog('1'); await b.leave(); await a.prog('1'); assert.deepEqual([a.s.phase, a.me().run.score, a.you().run.over, a.you().run.never], ['run', 1, 'left', true]);
});

await test('a result with a player only lost is provisional: no marks or puzzles for either, until their clock must be out; seen then, it is final', async () => {
  const w = room(), [a, b] = await lobby(w), [set] = await go(a, b); await a.prog(''); await b.prog(''); T += 9000; await a.prog('11', { left: 120e3 }); await b.prog('1011', { end: true }); T += 21e3; await b.poll();
  assert.deepEqual([b.s.phase, b.s.prov, b.s.ids, b.you().run.marks, b.me().run.combo], ['done', true, undefined, undefined, undefined]);
  assert.deepEqual(b.s.own, { combo: 3, marks: '1011', ids: set.slice(0, 4).map((p) => p.id) }); none(b.last.body, JSON.stringify(set[4].id));
  await a.join(); none(a.last.body, JSON.stringify(set[2].id), '"1011"'); assert.deepEqual([a.s.prov, a.s.ids, a.me().run.marks, a.you().run.marks, a.s.own], [true, undefined, undefined, undefined, { combo: 2, marks: '11', ids: set.slice(0, 2).map((p) => p.id) }]);
  await a.op('join', { pics: 1 }); await b.poll({ pics: 1 }); assert.deepEqual(b.last.body.pics.map((p) => p.id), set.slice(0, 4).map((p) => p.id), 'their own puzzles\' pictures only');
  await a.prog('111', { left: 90e3 }); assert.deepEqual([a.s.phase, a.me().run.over], ['run', null]);
  T += 25e3; await b.poll(); assert.equal(b.s.prov, true); T += 100e3; await b.poll(); assert.equal(b.s.prov, true); T += 30e3; await b.poll(); assert.deepEqual([b.s.prov, b.you().run.marks], [undefined, '111']);
  await a.join(); assert.equal(a.you().run.marks, '1011'); await a.prog('11111'); assert.deepEqual([a.s.phase, a.me().run.score], ['done', 3], 'it has seen the puzzles: final');
});

// Sasha's duel: the tab closed mid-run at go+50 s without a word, the other player's run finished, the link opened again.
await test('a run whose page is gone is final as soon as it is known: another page has the seat, or says its lock is free, or the page itself says it plays nothing; then both see the whole result', async () => {
  const played = async (w) => { const [a, b] = await lobby(w), [set] = await go(a, b); await a.prog('', { timing: timing('') }); await b.prog(''); T += 49.7e3; await a.prog('111', { left: 130e3, timing: timing('111', { secs: 10 }) }); await b.prog('11', { timing: timing('11') }); return [a, b, set]; };
  const back = (w, a) => { const p = w.player('a'); p.code = a.code; p.page = 'afresh000'; return p; };
  { // after the round (go+125), as it happened: by the link alone (no seat token), at once, for both
    const w = room(), [a, b, set] = await played(w); T += 21e3; await b.prog('11', { timing: timing('11') }); T += 54e3; await b.prog('1101', { end: true, timing: timing('1101', { secs: 5, e: 125e3 }) }); assert.equal(b.s.prov, true); none(b.last.body, '"111"');
    const c = back(w, a); await c.join(); assert.deepEqual([c.s.phase, c.s.prov, c.me().run.over, c.me().run.marks, c.you().run.marks, c.s.ids], ['done', undefined, 'left', '111', '1101', set.slice(0, 4).map((p) => p.id)]);
    await b.poll(); assert.deepEqual([b.s.prov, b.you().run.marks, b.you().run.over], [undefined, '111', 'left']);
    // its lane: the part played, to when it was last heard of
    assert.deepEqual(c.me().run.timing, { ...timing('111', { secs: 10 }), e: 49700 }); const L = D.lanesOf(c.me().run, c.you().run); assert.deepEqual([L.lanes[0].blocks.length, L.lanes[0].end, D.rowOf(c.me().run, L.lanes[0], 3).k, D.rowOf(c.me().run, L.lanes[0], 5).k], [3, 49700, 'unfinished', 'none']);
    // the old page comes back (unfrozen): told, nothing of it counts, its result is kept, and the two don't fight over the seat
    T += 100; await a.prog('11111', { end: true }); assert.deepEqual([a.s.elsewhere, a.s.out, a.me().run.score], [true, true, 3]); assert.equal((await a.result(body(set, '11111'))).code, 200); await b.poll(); assert.deepEqual([b.you().run.over, b.you().run.score, b.you().run.marks], ['left', 3, '111']);
    assert.deepEqual({ ...w.db.prepare("SELECT score, over, marks FROM duel_results WHERE player LIKE 'ga%'").get() }, { score: 5, over: 'left', marks: '11111' });
    for (let i = 0; i < 30; i++) { T += 2000; await c.poll(); await a.prog('11111', { end: true }); assert.deepEqual([c.s.elsewhere, a.s.elsewhere], [undefined, true]); }
    await a.leave(); await b.poll(); assert.equal(b.you().here, 'on', 'the old page\'s leave is nothing to the seat'); await c.poll({ ready: true }); await b.poll({ ready: true }); await c.poll(); assert.equal(c.s.phase, 'load', 'a rematch');
  }
  { // while the other still plays; by a poll with the seat's token too (a page that was "elsewhere" all along)
    const w = room(), [a, b] = await played(w), c = back(w, a); c.seat = a.seat; await c.poll(); assert.deepEqual([c.s.elsewhere, c.me().run.over], [true, null], 'another tab kills nothing'); await c.join(); assert.deepEqual([c.s.elsewhere, c.me().run.over], [true, null]);
    await a.prog('1111', { left: 120e3 }); assert.equal(a.me().run.score, 4); for (let i = 0; i < 5; i++) { T += 5000; await b.prog('11'); await c.poll(); } assert.deepEqual([c.s.elsewhere, c.me().run.over, c.s.out], [undefined, 'left', undefined]); none(c.last.body, '"11"', 'ids');
    await a.prog('11111'); assert.deepEqual([a.s.out, a.s.elsewhere, a.me().run.score], [true, true, 4], 'no way back into a run after that'); await b.prog('11', { end: true }); await c.poll(); assert.deepEqual([c.s.prov, c.you().run.marks], [undefined, '11']);
  }
  { // within the 20 s, its lock free: at once; only for the run's own page, only with the seat
    const w = room(), [a, b] = await played(w), c = back(w, a); for (const dead of ['someoneelse', 'afresh000', 5, null, {}]) { await c.op('join', { dead }); assert.deepEqual([c.me().run.over, c.s.elsewhere], [null, true], String(dead)); }
    const x = w.player('c'); x.code = a.code; assert.equal((await x.op('join', { dead: a.page })).body.error, 'full'); await b.poll({ dead: a.page }); await b.op('poll', { dead: a.page, page: 'bfresh000' }); await a.prog('111'); assert.equal(a.me().run.over, null);
    await c.op('join', { dead: a.page }); assert.deepEqual([c.me().run.over, c.s.elsewhere, c.me().run.score], ['left', undefined, 3]); await b.prog('11'); assert.equal(b.you().run.over, 'left'); await a.prog('1111'); assert.deepEqual([a.s.out, a.me().run.score], [true, 3]);
    const w2 = room(), [d] = await played(w2), e = back(w2, d); e.seat = d.seat; await e.poll(); await e.poll({ dead: d.page }); assert.deepEqual([e.me().run.over, e.s.elsewhere], ['left', undefined], 'by a poll');
    const w3 = room(), [f, g] = await played(w3), h = back(w3, f); await f.prog('1111', { end: true }); await h.op('join', { dead: f.page }); assert.equal(h.me().run.over, 'done', 'a finished run stays one'); void g;
  }
  { // two fresh pages, each of which knows that the run's is gone: the later one has the seat, and keeps it (and its Rematch)
    const w = room(), [a, b] = await played(w), c = back(w, a), d = back(w, a); d.page = 'dfresh000'; const dead = a.page; await c.op('join', { dead }); await d.op('join', { dead }); assert.equal(d.s.elsewhere, undefined);
    const swap = async (n) => { for (let i = 0; i < n; i++) { T += 1000; await c.poll(c.s.elsewhere ? { dead } : {}); await d.poll(d.s.elsewhere ? { dead } : {}); assert.deepEqual([c.s.elsewhere, d.s.elsewhere], [true, undefined], String(i)); } };
    await c.poll({ dead }); await swap(10); await b.prog('11', { end: true }); assert.equal(b.s.phase, 'done'); await swap(10); await d.poll({ ready: true }); await c.poll({ dead }); await b.poll(); assert.equal(b.you().ready, true); await b.poll({ ready: true }); await d.poll(); assert.equal(d.s.phase, 'load');
  }
  { // before go: as its leave would have: the other waits, the fresh page takes a seat
    const w = room(), [a, b] = await lobby(w); await go(a, b); T -= 3000; const c = back(w, a); await c.op('join', { dead: a.page }); assert.deepEqual([c.s.phase, c.s.seats.every(Boolean), c.s.elsewhere], ['lobby', true, undefined]); await b.poll(); assert.equal(b.s.phase, 'lobby');
    const w2 = room(), [d, e] = await lobby(w2); await d.poll({ ready: true }); await e.poll({ ready: true }); await d.poll(); assert.equal(d.s.phase, 'load'); const f = back(w2, d); f.seat = d.seat; assert.equal((await f.poll({ dead: d.page })).body.error, 'seat'); await f.join(); assert.equal(f.s.phase, 'lobby');
  }
  { // the same page, opened again in the same tab, its leave lost: it says so; a late one of those says nothing
    const w = room(), [a, b] = await played(w); const n = a.n; await a.poll({ quit: 2 }); await a.op('poll', { n, quit: 1 }); assert.equal(a.me().run.over, null); await a.poll({ quit: 1 }); assert.deepEqual([a.me().run.over, a.s.out], ['left', true]); await b.prog('11', { end: true }); assert.deepEqual([b.s.prov, b.you().run.marks], [undefined, '111']);
  }
  { // a run of nothing yet; a leave for an earlier round; a leave as a beacon sends it: whoever's cookie it carries
    const w = room(), [a, b] = await lobby(w); await go(a, b); await b.prog(''); T += 22e3; await b.prog('1'); const c = back(w, a); await c.join(); assert.deepEqual([c.me().run.over, c.me().run.never], ['left', true]); await c.poll(); assert.equal(c.me().run.over, 'left');
    const w2 = room(), [d, e] = await played(w2); await d.leave({ p: { round: 7, began: true, marks: '1' } }); await e.prog('11'); assert.equal(e.you().run.over, null);
    w2.db.prepare("INSERT INTO users (id, name, token_hash, created_at) VALUES (77, 'Zed', 'h', 1)").run(); d.opt.user = { id: 77, name: 'Zed' }; assert.equal((await d.leave({ p: { round: 1, began: true, marks: '1111', left: 5e3 } })).code, 200); await e.prog('11'); assert.deepEqual([e.you().run.over, e.you().run.score, e.you().name], ['left', 4, null]);
  }
  { // its leave, when the round is over without it: what it says counts, and it is final
    const w = room(), [a, b] = await played(w); T += 21e3; await b.prog('11', { end: true }); assert.equal(b.s.prov, true); await a.leave({ p: { round: 1, began: true, marks: '1111', left: 100e3 } }); await b.poll(); assert.deepEqual([b.s.prov, b.s.phase, b.you().run.marks, b.you().here], [undefined, 'done', '1111', 'gone']);
  }
  { // frozen for 40 s, the same page: it was only quiet, and the result is whole
    const w = room(), [a, b] = await played(w); T += 40e3; await b.prog('11'); assert.equal(b.you().run.over, 'left'); await a.prog('1111', { left: 90e3 }); assert.deepEqual([a.me().run.over, a.s.out], [null, undefined]); await b.prog('11', { end: true }); await a.prog('1111', { end: true }); assert.deepEqual([a.s.phase, a.s.prov, a.me().run.over], ['done', undefined, 'done']);
  }
});

await test('a clock shown is never past what bonuses allow; a result is shown only as fast as it can be (stored and flagged all the same); one posted after a leave is not written over', async () => {
  const w = room(), [a, b] = await lobby(w), [set] = await go(a, b); await a.prog('', { left: 1e9 }); assert.ok(a.me().run.left <= 190e3, String(a.me().run.left));
  T += 50; assert.equal((await a.result(body(set, '1'.repeat(100)))).code, 200); await b.prog(''); assert.deepEqual([b.you().run.over, b.you().run.score], ['done', 0]);
  const x = w.db.prepare('SELECT score, flags FROM duel_results').get(); assert.equal(x.score, 100); assert.match(x.flags, /fast/);
  const w2 = room(), [c, d] = await lobby(w2), [s2] = await go(c, d); await c.prog(''); T += 20e3; await c.leave({ p: { round: 1, began: true, marks: '11', left: 9 } }); await c.result(body(s2, '111')); await d.prog('1'); await d.prog('1', { end: true }); assert.equal(d.s.phase, 'done');
  assert.deepEqual({ ...w2.db.prepare('SELECT score, over, ms, played_at > 0 p FROM duel_results WHERE seat = 0').get() }, { score: 3, over: 'left', ms: 180000, p: 1 });
});

await test('timing: held back exactly as the marks are; only its own, only as long as they are; kept through a restart; a bad one is dropped, the marks stay; from the last poll, the leave or the result', async () => {
  const w = room(), [a, b] = await lobby(w), [set] = await go(a, b); await a.prog('', { timing: timing('') }); await b.prog('');
  T += 12e3; await a.prog('110', { timing: timing('110') }); await b.prog('11', { timing: timing('11') });
  none([a.last.body, b.last.body], 'timing', 'marks', '"t":'); for (const p of [a, b]) { await p.poll({ pics: 1 }); none(p.last.body, 'timing', 'pics', set[0].id); await p.join(); none(p.last.body, 'timing', 'pics'); }
  for (const bad of [5, 'x', { s: 0, t: [], e: null }, { ...timing('110'), s: -1 }, timing('111'), timing('110', { secs: 9 })]) await a.prog('110', { timing: bad });
  await a.prog('1101', { timing: 'x' }); T += 9000; await a.prog('1101', { end: true, timing: timing('1101', { e: 20e3 }) }); none(a.last.body, 'timing', 'marks');
  await b.prog('11', { timing: timing('11') }); none(b.last.body, 'timing', 'marks'); w.duel.flush();
  await b.prog('11', { end: true }); // (no timing this time: what it said before, of the same marks, stands)
  assert.deepEqual([b.you().run.timing, b.me().run.timing], [timing('1101', { e: 20e3 }), timing('11', { e: 21e3 })], 'an end it didn\'t give is when the room heard it was over');
  assert.ok(w.db.prepare('SELECT LENGTH(state) n FROM duel_rooms').get().n < 8000);
  w.duel.flush(); w.close(); const w2 = room({ file: w.file }), B = w2.player('b'); Object.assign(B, { code: b.code, seat: b.seat, n: b.n, s: b.s }); await B.poll(); assert.deepEqual(B.you().run.timing, timing('1101', { e: 20e3 }));
  // the puzzles again, for a page that was reloaded: both done, its own round, so far as either got, a few times
  await B.poll({ pics: 2 }); assert.ok(!B.s.pics); await B.poll({ pics: 1 }); assert.deepEqual(B.s.pics, set.slice(0, 4)); let n = 1; for (let i = 0; i < 20; i++) { await B.poll({ pics: 1 }); if (B.s.pics) n++; } assert.equal(n, 8); T += 600e3; await B.poll({ pics: 1 }); assert.equal(B.s.pics?.length, 4, 'not for good');
  const X = w2.player('e'); await X.op('poll', { code: b.code, pics: 1 }); none(X.last.body, 'timing', 'pics', 'tps');
  w2.db.exec('DELETE FROM duel_sets'); const A = w2.player('a'); Object.assign(A, { code: a.code, seat: a.seat, n: a.n, s: a.s }); await A.poll({ pics: 1 }); assert.deepEqual(A.s.pics, []);
  // a player who left: the leave carries it; lost for good: what it last said, and only once it can't go on
  const w3 = room(), [c, d] = await lobby(w3); await go(c, d); await c.prog(''); await d.prog(''); T += 9000; await c.leave({ p: { round: 1, began: true, marks: '11', left: 9, timing: timing('11', { e: 8000 }) } }); await d.prog('1', { end: true, timing: timing('1', { e: 8500 }) }); assert.deepEqual(d.you().run.timing, timing('11', { e: 8000 }));
  const w4 = room(), [e, f] = await lobby(w4); await go(e, f); await e.prog(''); await f.prog(''); T += 9000; await e.prog('11', { left: 120e3, timing: timing('11') }); await f.prog('1', { end: true, timing: timing('1', { e: 8500 }) }); T += 21e3; await f.poll({ pics: 1 }); assert.equal(f.s.prov, true); none(f.s.seats, 'timing'); assert.deepEqual([f.s.own.timing, f.s.pics.map((p) => p.id)], [timing('1', { e: 8500 }), f.s.own.ids]); assert.equal(f.s.own.ids.length, 1);
  T += 200e3; await f.poll({ pics: 1 }); assert.deepEqual([f.s.prov, f.you().run.timing, f.s.pics?.length], [undefined, timing('11', { e: 9000 }), 2]);
  // marks told without it (an old page, a lost poll): none, rather than another's
  const w5 = room(), [g, h] = await lobby(w5), [s5] = await go(g, h); await g.prog(''); await h.prog(''); T += 9000; await g.prog('11', { timing: timing('11') }); await g.prog('111', { end: true }); await h.prog('1', { end: true, timing: timing('1', { e: 8000 }) }); assert.deepEqual([h.you().run.timing, h.me().run.timing], [undefined, timing('1', { e: 8000 })]);
  T += 200e3; assert.equal((await g.result(body(s5, '1111', { timing: timing('1111', { e: 9000 }) }))).code, 200); await h.poll(); assert.deepEqual(h.you().run.timing, timing('1111', { e: 9000 })); assert.equal(w5.db.prepare('SELECT flags FROM duel_results WHERE seat = 0').get().flags, null);
  // a forged timing without an end, and a result long after: the axis stays as long as the run was
  const w7 = room(), [m, q] = await lobby(w7), [s7] = await go(m, q); await m.prog(''); await q.prog(''); T += 9000; await m.prog('1', { end: true, timing: { s: 0, t: [[8000, 182000 - 10000, 1]], e: null } }); const e7 = q.s && (await q.prog('1', { end: true, timing: timing('1', { e: 8500 }) }), q.you().run.timing.e); assert.ok(e7 >= 8000 && e7 <= 16000, String(e7));
  T += 400e3; await m.result(body(s7, '1', { timing: { s: 0, t: [[390000, 170000, 1]], e: 390000 } })); await q.poll(); assert.deepEqual(q.you().run.timing, { s: 0, t: [[8000, 172000, 1]], e: e7 }, 'times past the run\'s end don\'t replace it');
  const w6 = room(), [k, l] = await lobby(w6), [s6] = await go(k, l); await k.prog(''); T += 9000; await k.prog('11', { timing: timing('11') }); T += 180e3; await k.result(body(s6, '101', { timing: timing('11') })); await l.prog('1', { end: true }); await k.poll(); assert.equal(k.me().run.timing, undefined, 'a rewrite doesn\'t keep the timing of what it replaced');
  // ...nor a rewrite as long as it
  const w8 = room(), [k2, l2] = await lobby(w8), [s8] = await go(k2, l2); await k2.prog(''); T += 9000; await k2.prog('11', { timing: timing('11') }); T += 180e3; await k2.result(body(s8, '10')); await l2.prog('1', { end: true }); await k2.poll(); assert.deepEqual([k2.me().run.marks, k2.me().run.timing], ['10', undefined]);
  // a poll's timing is never ahead of the clock on the wall
  const w9 = room(), [m2, n2] = await lobby(w9); await go(m2, n2); await m2.prog(''); await n2.prog(''); T += 9000; await m2.prog('11', { end: true, timing: timing('11', { secs: 9 }) }); await n2.prog('11', { end: true, timing: timing('11') }); await m2.poll(); assert.deepEqual([m2.me().run.timing, m2.you().run.timing?.t], [undefined, timing('11').t]);
  // a result's timing without an end, the run still going as far as the room knew: the end is then, or the clock run out
  const w10 = room(), [o2, p2] = await lobby(w10), [s10] = await go(o2, p2); await o2.prog(''); await p2.prog(''); T += 30e3; await o2.result(body(s10, '11', { timing: timing('11') })); await p2.prog('1', { end: true, timing: timing('1', { e: 9000 }) }); assert.deepEqual(p2.you().run.timing, timing('11', { e: 30e3 }));
  // called left for silence, seen as final, and a result long after: nothing in it is past when that run can have ended
  for (const [marks, tm, want] of [['1', { s: 0, t: [[2000, 179000, 1]], e: 500000 }, (e) => e === 73e3], ['1', 'x', (e) => e === 73e3], ['1', { s: 0, t: [[190000, 179000, 1]], e: 200000 }, 'none'], ['11111', timing('11111', { secs: 14, e: 70e3 }), (e) => e === 70e3], ['11111', timing('11111', { secs: 15, e: 90e3 }), (e) => e === 73e3 + R.bonusAt(5)]]) {
    const w11 = room(), [x, y] = await lobby(w11), [s11] = await go(x, y); await x.prog(''); await y.prog(''); T += 3000; await x.prog('1', { left: 10000, timing: { s: 0, t: [[2000, 179000, 1]], e: null } }); T += 1000; await y.prog('1', { end: true, timing: timing('1', { e: 3500 }) }); T += 21e3; await y.poll(); assert.equal(y.s.prov, true);
    T += 120e3; await y.poll(); assert.equal(y.s.prov, undefined); T += 400e3; assert.equal((await x.result(body(s11, marks, { timing: tm }))).code, 200); await y.poll(); const got = y.you().run; assert.equal(got.marks, marks);
    if (want === 'none') assert.deepEqual(got.timing.t, [[2000, 179000, 1]]); else assert.ok(want(got.timing?.e), JSON.stringify([marks, got.timing]));
  }
});

await test('what one client can make the server store is bounded: rounds a room, starts and rooms an address, sets in all; a set whose round never began isn\'t kept; no space is "busy", never "gone"', async () => {
  const sets = (w) => w.db.prepare('SELECT COUNT(*) n FROM duel_sets').get().n;
  let w = room(), [a, b] = await lobby(w);
  for (let i = 0; i < 5; i++) { await a.poll({ ready: true }); await b.poll({ ready: true }); assert.equal(b.s.phase, 'load'); T += 15500; await a.poll(); await b.poll(); } assert.equal(sets(w), 0, 'loads that failed');
  await a.poll({ ready: true }); await b.poll({ ready: true }); await b.leave(); assert.equal(sets(w), 0); await b.join(); await a.poll(); await b.poll(); await go(a, b); T -= 2000; await b.leave(); assert.equal(sets(w), 0, 'left in the countdown');
  w = room(); [a, b] = await lobby(w, {}, {});
  for (let i = 0; i < MAX_ROUNDS + 3 && a.s.phase !== 'closed'; i++) { await a.poll({ ready: true }); await b.poll({ ready: true }); if (b.s.phase !== 'load') { await a.poll(); break; } await a.poll({ have: b.s.round }); await b.poll({ have: b.s.round }); await a.poll(); T = a.s.goAt; await a.prog('', { end: true }); await b.prog('', { end: true }); assert.equal(b.s.phase, 'done'); await a.poll(); }
  assert.deepEqual([a.s.phase, a.s.why, a.s.round, sets(w)], ['closed', 'rounds', MAX_ROUNDS, MAX_ROUNDS]);
  w = room(); let n = 0; for (let k = 0; k < MAX_IP_ROOMS + 5; k++) if ((await w.call({ op: 'create', page: 'pagepage', guest: { gid: (k + 1e6).toString(16).padStart(32, '0') } })).code === 200) n++; assert.equal(n, MAX_IP_ROOMS); assert.equal((await w.player('a', { ip: '2.2.2.2' }).create()).code, 200);
  w = room(); n = 0; for (let k = 0; k < 4; k++) { [a, b] = [w.player('a'), w.player('b')]; a.id = () => ({ guest: { gid: gid('' + k) } }); b.id = () => ({ guest: { gid: gid('' + (k + 5)) } }); await a.create(); await b.join(a.code); await a.poll(); await b.poll(); for (let i = 0; i < 40; i++) { await a.poll({ ready: true }); await b.poll({ ready: true }); if (b.s.phase === 'load') n++; await b.leave(); await b.join(); await a.poll(); await b.poll(); } } assert.equal(n, MAX_IP_STARTS); assert.equal(b.s.phase, 'lobby');
  T += 3601e3; w = room(); w.db.exec(`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${MAX_SETS}) INSERT INTO duel_sets SELECT 'x' || i, 1, ${T - 1800e3}, '[]' FROM k`); [a, b] = await lobby(w); await a.poll({ ready: true }); await b.poll({ ready: true }); assert.deepEqual([b.s.phase, b.s.note.k], ['lobby', 'busy']); assert.match(D.noteText(b.s.note), /Too busy/);
  T += 1900e3; await a.poll(); await b.poll(); await b.join(); await a.join(); await a.poll(); await b.poll(); if (a.s.phase === 'closed') [a, b] = await lobby(w); await a.poll({ ready: true }); await b.poll({ ready: true }); assert.equal(b.s.phase, 'load', 'older ones make way'); assert.ok(sets(w) < MAX_SETS);
  w = room(); w.db.exec(`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 900) INSERT INTO duel_sets SELECT 'x' || i, 1, ${T - 3 * 864e5}, '[]' FROM k`); w.duel.sweep(); assert.equal(sets(w), 0, 'a sweep keeps up');
  // no space in memory for a room that exists
  w = room(); [a, b] = await lobby(w); const [set] = await go(a, b); await a.prog(''); w.duel.flush(); w.close(); w = room({ file: w.file }); for (let i = 0; i < 500; i++) await w.call({ op: 'create', page: 'pagepage', guest: { gid: (i + 1e6).toString(16).padStart(32, '0') } }, { ip: '3.3.3.' + i });
  for (const r of [await w.call({ op: 'poll', code: a.code, seat: a.seat, page: a.page, n: 99 }), await w.call({ op: 'join', code: a.code, page: 'pagepage', guest: { gid: gid('a') } }), await w.call({ ...body(set, '1'), code: a.code, seat: a.seat, round: 1 }, { route: 'POST /api/rush/duel/result' })]) assert.deepEqual([r.code, r.body], [503, { error: 'busy' }]); assert.equal(R.postOutcome({ error: 'busy' }), 'keep');
  w = room(); [a, b] = await lobby(w); for (let i = 0; i < 70; i++) { T += 60e3; await a.poll(); await b.poll(); } assert.equal(a.s.phase ?? a.last.body.error, 'closed', 'a lobby nobody starts doesn\'t stay for ever');
});

await test('rematch: both must press; fresh puzzles, the same room; a late result of the last round changes nothing on screen; away or gone stops it', async () => {
  const w = room(), [a, b] = await lobby(w), [s1] = await go(a, b);
  await a.prog(''); await b.prog(''); T += 10e3; await a.prog('1', { end: true }); await b.prog('11', { end: true });
  await a.poll({ ready: true }); assert.equal(a.s.phase, 'done'); await b.poll(); assert.equal(b.you().ready, true);
  T += 1000; const [s2] = await go(a, b); assert.equal(a.s.round, 2); assert.ok(!s2.some((p) => s1.some((q) => q.id === p.id)), 'no puzzle twice');
  assert.equal((await a.result(body(s1, '111'), { round: 1 })).body.id, 1); await a.poll(); assert.equal(a.me().run.score, 0);
  assert.equal(w.db.prepare('SELECT score FROM duel_results WHERE round = 1 AND seat = 0').get().score, 3);
  assert.equal((await a.result(body(s1, '1'), { round: 3 })).code, 400);
  await a.prog('', { end: true }); await b.prog('', { end: true }); await b.leave(); await a.poll({ ready: true }); assert.equal(a.you().here, 'gone');
  await b.join(); await a.poll(); assert.equal(a.you().here, 'on'); T += 25e3; await a.poll({ ready: true }); assert.equal(a.you().here, 'away'); assert.equal(a.s.phase, 'done');
});

await test('results: odd ones are flagged, never refused; garbage leaves the progress; only an unknown room, seat, round or purged set is refused', async () => {
  const run = async (make, marks = '11') => { const w = room(), [a, b] = await lobby(w), [set] = await go(a, b); await a.prog(''); T += 20e3; await a.prog(marks); T += 170e3; const r = await a.result(make(set)); return { w, a, b, r, row: w.db.prepare('SELECT * FROM duel_results WHERE seat = 0').get() }; };
  let x = await run((s) => body(s, '1101')); assert.deepEqual([x.r.code, x.row.flags, x.row.marks, x.row.ms], [200, null, '1101', 180000]);
  x = await run((s) => { const b = body(s, '111'); b.puzzles[2].id = s[5].id; return b; }); assert.deepEqual([x.r.code, x.row.flags], [200, 'gap']);
  x = await run((s) => body(s, '10')); assert.equal(x.row.flags, 'below'); x = await run((s) => ({ ...body(s, '111'), score: 99 })); assert.deepEqual([x.row.flags, x.row.marks], ['shape', '111']);
  for (const junk of [{}, { puzzles: 'x' }, { puzzles: [null] }, { puzzles: [{ id: 'nope', solved: true }] }, { puzzles: [{ id: '__proto__', solved: true }] }]) { x = await run(() => junk); assert.deepEqual([x.r.code, x.row.marks], [200, '11']); assert.match(x.row.flags, /shape/); }
  { const w = room(), [a, b] = await lobby(w), [set] = await go(a, b); await a.prog(''); T += 3000; await a.result(body(set, '111')); assert.equal(w.db.prepare('SELECT flags FROM duel_results').get().flags, 'fast');
    for (const bad of [{ round: 2 }, { round: 0 }, { round: 'x' }, { code: 'x'.repeat(16) }, { seat: 'x' }]) assert.deepEqual((await b.result(body(set, '1'), bad)).body, { error: 'bad run' });
    w.db.exec('DELETE FROM duel_sets'); assert.deepEqual((await b.result(body(set, '1'))).body, { error: 'bad run' }); }
  { const w = room(), [a, b] = await lobby(w); await a.poll({ ready: true }); await b.poll({ ready: true }); assert.equal((await a.result(body(b.s.set, '1'))).code, 400, 'before any run'); }
});


// ---------- a finished run counts as a solo one ----------
// a round both play, seat a's run finished and its clock out: what the room then knows; say: a's marks by progress
async function played(opt = {}, { optB = {}, marks = '1101', say = marks.slice(0, 2), over = true } = {}) {
  const w = room(), runs = () => w.db.prepare('SELECT * FROM rush_runs ORDER BY id').all(), [a, b] = await lobby(w, opt, optB), [set] = await go(a, b);
  await a.prog(''); await b.prog(''); T += 20e3; for (let i = 0; i < 17; i++) { await a.prog(say); await b.prog('1'); T += 10e3; } await b.prog('1');
  if (over) await a.prog(marks, { end: true, left: 0 }); await b.poll();
  return { w, a, b, set, runs };
}
// the solo answer to the same run, as the same player: posted to the solo route on a copy of the database
async function soloOf(w, marks, set, { user = null, g = 'a', body: more = {} } = {}) {
  const f = path.join(dir, 'f' + Math.random().toString(36).slice(2) + '.db'); w.db.exec(`VACUUM INTO '${f}'`);
  const db = new DatabaseSync(f), rush = createRush(db, { now: () => T }), { signer } = await import('../server/rush.js'), sign = signer(rush.kit.key), tok = sign.run('rush', 6, T - 190e3), ids = set.map((p) => p.id).slice(0, 80);
  let out = null; await rush.handle({}, {}, new URL('http://x/'), 'POST /api/rush/result', { user, body: async () => ({ ...body(set, marks), run: tok, pages: [{ start: 0, ids, sig: sign.page(tok, 0, ids) }], ...(user ? {} : { guest: { gid: gid(g) } }), ...more }), json: (r, code, x) => { out = { code, body: x }; }, refuse: () => false, ip: '1' });
  const rows = ['rush_runs', 'rush_puzzles', 'rush_moves', 'rush_playouts', 'rush_lead'].map((t) => db.prepare('SELECT * FROM ' + t).all()); db.close(); return { out, rows };
}
const top = async (w) => { let out; await createRush(w.db, { now: () => T }).handle({}, {}, new URL('http://x/?mode=rush&size=6'), 'GET /api/rush/top', { json: (r, c, x) => { out = x; }, refuse: () => false, ip: '1' }); return out.top.map((x) => [x.named ? x.name : 'Guest', x.score]); };
await test('a finished duel run is a Rush run: the same rows and the same answer as the solo one, for a guest, an account and a nameless account; each player\'s own; on the top list', async () => {
  const mv = (set) => ({ ...body(set, '1101'), puzzles: body(set, '1101').puzzles.map((p, i) => ({ ...p, sym: 2, hidden: false, clock: 170000 - i * 1000, combo: i % 2, mv: [{ first: 100, ms: 900, weight: 1, correct: p.solved, at: 1000 + i * 3000, ptn: 'a1', clock: 170000 - i * 1000 }], ...(p.solved ? {} : { wrong: 'a1' }) })), env: { input: 'touch', confirm: true, calm: false, width: 'phone' } });
  for (const user of [null, { id: 1, name: 'Ann' }, { id: 2, name: null }]) {
    const { w, a, b, set, runs } = await played(user ? { user } : {}); for (const [i, nm] of [[1, 'Ann'], [2, null]]) w.db.prepare('INSERT INTO users (id, name, token_hash, created_at) VALUES (?,?,?,1)').run(i, nm, 'h' + i);
    const want = await soloOf(w, '1101', set, { user, body: mv(set) }); assert.equal(want.out.code, 200, JSON.stringify(want.out.body));
    const r = await a.result(mv(set)); assert.deepEqual(r.body, { id: 1, best: want.out.body.best, newBest: 'all' }); none(r.body, gid('a'), 'player');
    const rows = ['rush_runs', 'rush_puzzles', 'rush_moves', 'rush_playouts', 'rush_lead'].map((t) => w.db.prepare('SELECT * FROM ' + t).all());
    const { duel, run, minted_at, ...same } = rows[0][0], { duel: d0, run: r0, minted_at: m0, ...solo } = want.rows[0][0]; assert.deepEqual(same, solo); assert.equal(duel, `${a.code}/1/0`); assert.equal(d0, null); assert.equal(minted_at, a.s.goAt ?? minted_at); assert.deepEqual(rows.slice(1), want.rows.slice(1)); assert.deepEqual([rows[1].length, rows[2].length], [4, 4]);
    assert.deepEqual(await top(w), [[user?.name ?? 'Guest', 3]]);
    const x = await b.result(body(set, '1')); assert.equal(x.body.newBest, 'all'); assert.deepEqual(runs().map((q) => [q.duel.slice(-3), q.score]), [['1/0', 3], ['1/1', 1]]); assert.deepEqual(await top(w), [[user?.name ?? 'Guest', 3], ['Guest', 1]]);
    for (const p of [a, b]) for (let i = 0; i < 3; i++) assert.deepEqual((await p.result(body(set, '1111111'))).body, { id: 1 }); assert.equal(runs().length, 2); w.db.prepare("UPDATE duel_results SET played_at = NULL").run(); assert.deepEqual((await a.result(body(set, '1101'))).body, { id: 1 }); assert.equal(runs().length, 2, 'one row per seat and round, whatever the duel\'s own row says');
    assert.equal(w.db.prepare('SELECT COUNT(*) n FROM attempts').get().n, 0); assert.ok(w.db.prepare('SELECT * FROM users').all().every((u) => u.games === 0));
  }
});
await test('what doesn\'t count: left, finalised as left, never begun, every flag, what solo refuses, a run longer than the time since go, a first puzzle off the clock; the duel\'s own result stands', async () => {
  const no = async (what, x, r) => { assert.equal(r.code, 200, what); assert.deepEqual(r.body, { id: 1 }, what); assert.equal(x.runs().length, 0, what); };
  const B = (x, m = '1101', more = {}) => body(x.set, m, more);
  { const x = await played(); await x.a.result(B(x)); assert.equal(x.runs().length, 1, 'the control'); }
  { const x = await played({}, { over: false }); await x.a.leave(); await no('left', x, await x.a.result(B(x))); }
  { const x = await played({}, { over: false }); await x.a.poll({ p: { round: 1, began: true, marks: '11', gone: true } }); await no('its board died', x, await x.a.result(B(x))); }
  { const x = await played({}, { over: false }); await x.a.poll({ quit: 1 }); await no('said it plays nothing', x, await x.a.result(B(x))); }
  { const x = await played({}, { over: false }); const p = x.w.player('a'); Object.assign(p, { page: 'freshpage', code: x.a.code }); await p.join(); await p.poll({ dead: x.a.page }); await no('its page was replaced', x, await x.a.result(B(x))); }
  { const w = room(), [a, b] = await lobby(w), [set] = await go(a, b), x = { w, a, b, set, runs: () => w.db.prepare('SELECT * FROM rush_runs').all() }; for (let i = 0; i < 62; i++) { T += 1000; await a.poll(); await b.prog('1'); } assert.ok(a.me().run.never); T += 130e3; await b.poll(); await no('here, and never begun', x, await a.result(B(x))); }
  { const x = await played(); await no('abandoned', x, await x.a.result(B(x, '1101', { abandoned: true }))); }
  for (const [what, m] of [['below', (x) => B(x, '1')], ['gap', (x) => { const q = B(x); q.puzzles[3].id = x.set[9].id; return q; }], ['rewrite', (x) => B(x, '0111')], ['another mode', (x) => B(x, '1101', { mode: 'streak' })], ['another size', (x) => B(x, '1101', { size: 5 })],
    ['shape: the score', (x) => B(x, '1101', { score: 4 })], ['shape: too long', (x) => B(x, '1101', { ms: 190000 })], ['shape: quicker than a puzzle can be', (x) => { const q = B(x); q.puzzles[1].ms = 100; return q; }], ['shape: paused for nothing', (x) => B(x, '1101', { ms: 185000, paused: 9000 })], ['shape: env', (x) => B(x, '1101', { env: { input: 'x' } })], ['shape: no moves', (x) => { const q = B(x); q.puzzles[0].mv = []; return q; }],
    ['the first puzzle off the clock', (x) => { const q = B(x); q.puzzles[0].ms = 175000; return q; }], ['nothing played', (x) => ({ ...B(x, ''), })]]) { const x = await played({}, what === 'nothing played' ? { marks: '' } : what === 'rewrite' || what === 'below' ? {} : {}); const r = await x.a.result(m(x)); await no(what, x, r); }
  { const x = await played({}, { over: false }); await x.a.prog('01'); await no('progress rewritten', x, await x.a.result(B(x))); }
  { const w = room(), [a, b] = await lobby(w), [set] = await go(a, b), x = { w, a, b, set, runs: () => w.db.prepare('SELECT * FROM rush_runs').all() }; await a.prog(''); await b.prog(''); T += 60e3; await a.prog('11', { end: true }); await no('fast', x, await a.result(B(x, '11'))); }
  { const w = room(), [a, b] = await lobby(w), [set] = await go(a, b), x = { w, a, b, set, runs: () => w.db.prepare('SELECT * FROM rush_runs').all() }; await a.prog(''); T += 20e3; await a.prog('1'); T += 161e3; const q = B(x, '10', { ms: 230000, paused: 50000 }); q.puzzles[1] = { ...q.puzzles[1], wrong: 'a1', mv: [{ first: 1, ms: 5, weight: 1, correct: false, ptn: 'a1', check: 'no', checkMs: 2000, paused: 9000, path: [] }] }; q.ms = 189000; q.paused = 9000; await no('engine time there was none of yet', x, await a.result(q)); assert.equal(w.db.prepare('SELECT flags FROM duel_results').get().flags, null, 'the duel takes it'); }
  { const x = await played(); x.w.db.prepare('DELETE FROM puzzles WHERE id = ?').run(x.set[1].id); await no('a puzzle of it is gone, as solo', x, await x.a.result(B(x))); assert.equal(x.w.db.prepare('SELECT score FROM duel_results WHERE seat = 0').get()?.score, 3); }
  { const x = await played(), sql = x.w.db.prepare('SELECT k FROM rush_key').get().k, { signer } = await import('../server/rush.js'), run = signer(sql).run('rush', 6, T - 190e3); assert.deepEqual((await x.a.result(B(x), { seat: run })).body, { error: 'bad run' }, 'a solo token here'); const s = await soloOf(x.w, '1101', x.set, { body: { run: x.a.seat } }); assert.equal(s.out.code, 400, 'a seat\'s token there'); assert.equal(x.runs().length, 0); }
});
await test('engine pauses and bonuses count as solo\'s do: the same body is taken by both, or by neither', async () => {
  for (const [ms, paused, mine, want] of [[184000, 3000, 3000, true], [184000, 3000, 1500, false], [181900, 0, 0, true], [183000, 0, 0, false]]) {
    const x = await played({}, { marks: '10', say: '1' }); T += 20e3; const q = body(x.set, '10', { ms, paused, errors: 1, moves: 2 }); q.puzzles[1] = { ...q.puzzles[1], ms: 20000, wrong: 'a1', mv: [{ first: 1, ms: 5000, weight: 1, correct: false, ptn: 'a1', check: 'no', checkMs: Math.min(1500, mine), paused: mine, path: [] }] };
    const s = await soloOf(x.w, '10', x.set, { body: q }); assert.equal(s.out.code === 200, want, [ms, paused, mine, JSON.stringify(s.out.body)].join()); await x.a.result(q); assert.equal(x.runs().length === 1, want, 'the duel as solo: ' + [ms, paused, mine]);
  }
});
await test('late: out of reach while the round ended (taken once it is heard of, also after ten minutes, a restart, a closed room), after a rematch, not once its player has seen the other\'s puzzles', async () => {
  for (const at of ['soon', 'long after', 'restart', 'next round']) {
    let x = await played({}, { over: at === 'next round' }); const { set } = x; let { a, b, w } = x;
    if (at !== 'next round') { T += 25e3; await b.prog('1', { end: true }); assert.equal(b.s.phase, 'done'); }
    if (at === 'long after') T += 15 * 60e3;
    if (at === 'restart') { w.duel.flush(); w.close(); w = room({ file: w.file }); const o = a; a = w.player('a'); Object.assign(a, { code: o.code, seat: o.seat, s: o.s }); T += 5000; }
    if (at === 'next round') { await b.prog('1', { end: true }); await go(a, b); await a.prog(''); }
    const r = await a.result(body(set, '1101', { playedAt: T - 5000 }), { round: 1 }); assert.deepEqual([r.body.id, r.body.newBest], [1, 'all'], at); const runs = () => w.db.prepare('SELECT * FROM rush_runs').all(); assert.deepEqual(runs().map((q) => [q.score, q.duel]), [[3, a.code + '/1/0']]);
    for (let i = 0; i < 2; i++) assert.deepEqual((await a.result(body(set, '1101'), { round: 1 })).body, { id: 1 }, at); assert.equal(runs().length, 1, at);
  }
  { const x = await played({}, { over: false }); T += 25e3; await x.b.prog('1', { end: true }); T += 9 * 60e3; await x.a.poll(); assert.ok(x.a.s.ids, 'it has the whole result'); assert.deepEqual((await x.a.result(body(x.set, '1101'))).body, { id: 1 }); assert.equal(x.runs().length, 0); }
  { const x = await played(); await x.a.leave(); await x.b.prog('1', { end: true }); await x.a.join(); await x.a.poll(); await go(x.a, x.b); assert.equal((await x.a.result(body(x.set, '1101'), { round: 1 })).body.newBest, 'all', 'finished, and then off the page'); }
  { const x = await played({}, { over: false }); await x.a.leave(); await x.b.prog('1', { end: true }); await x.a.join(); await go(x.a, x.b); assert.deepEqual((await x.a.result(body(x.set, '1101'), { round: 1 })).body, { id: 1 }, 'left, and the next round on'); assert.equal(x.runs().length, 0); }
  { const x = await played(); await x.b.prog('1', { end: true }); await x.a.prog('01'); const y = await played({}, { over: false }); await y.a.prog('01'); await y.a.prog('1101', { end: true }); await y.b.prog('1', { end: true }); await go(y.a, y.b); await y.a.result(body(y.set, '1101'), { round: 1 }); assert.equal(y.runs().length, 0, 'the flag outlives the round'); }
});
await test('a load that failed, or a leave before go: no run of that round counts, later either', async () => {
  const w = room(), [a, b] = await lobby(w); await a.poll({ ready: true }); await b.poll({ ready: true }); const set = b.s.set; T += 20e3; await a.poll(); assert.equal(a.s.phase, 'lobby'); T += 10e3; await b.poll();
  assert.equal((await a.result(body(set, '11'), { round: 1 })).code, 400); await b.poll(); await a.poll(); await go(a, b); assert.equal(a.s.round, 2); assert.equal((await a.result(body(set, '11'), { round: 1 })).code, 400); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM rush_runs').get().n, 0);
});
await test('who: one player in both seats counts once; a guest who signed in; a browser joined to an account; another account\'s token; what is told, and to whom', async () => {
  const users = (w, ...l) => { for (const [id, name, g] of l) w.db.prepare('INSERT INTO users (id, name, token_hash, created_at, gid) VALUES (?,?,?,1,?)').run(id, name, 'h' + id, g ?? null); };
  { const w = room(); users(w, [1, 'Ann', gid('b')]); const [a, b] = await lobby(w, { user: { id: 1, name: 'Ann' } }); assert.equal(b.s.me, 1, 'signed out, its browser takes the other seat'); const [set] = await go(a, b); await a.prog(''); await b.prog(''); T += 20e3; await a.prog('1'); await b.prog('1'); T += 170e3;
    for (const p of [b, a, b]) await p.result(body(set, '11')); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM rush_runs').get().n, 1); assert.deepEqual(w.db.prepare('SELECT over, score FROM duel_results').all().map((x) => [x.over, x.score]), [['done', 2], ['done', 2]]); }
  { const w = room(); users(w, [1, 'Ann', gid('a')]); w.db.exec('UPDATE users SET gid = NULL'); const { a, b, set, runs } = await played(); a.opt.user = { id: 1, name: 'Ann' }; void w;
    const r = await a.result(body(set, '1101')); assert.deepEqual(r.body, { id: 1 }, 'not this account\'s: nothing is told'); assert.deepEqual([runs()[0].gid, runs()[0].user_id], [gid('a'), null], 'a guest\'s, as a solo one would be'); void b; }
  { const x = await played(); users(x.w, [1, 'Ann', gid('a')]); x.a.opt.user = { id: 1, name: 'Ann' }; const r = await x.a.result(body(x.set, '1101')); assert.equal(r.body.newBest, 'all'); assert.equal(x.runs()[0].user_id, 1, 'registered since: the account\'s'); assert.equal(x.runs()[0].named, 1); }
  { const x = await played(); users(x.w, [1, 'Ann', gid('a')]); const r = await x.a.result(body(x.set, '1101')); assert.equal(r.body.newBest, 'all'); assert.equal(x.runs()[0].gid, gid('a'), 'the browser\'s own, as solo keeps it'); assert.deepEqual(await top(x.w), [['Ann', 3]]); }
  { const x = await played(); users(x.w, [1, 'Ann']); x.a.opt.user = { id: 1, name: 'Ann' }; await x.a.poll(); const r = await x.a.result(body(x.set, '1101')); assert.equal(r.body.newBest, 'all'); assert.equal(x.runs()[0].user_id, 1, 'the seat was the account\'s by then'); }
  { const w = room(); users(w, [1, 'Ann'], [2, 'Bob']); const [a, b] = await lobby(w, { user: { id: 1, name: 'Ann' } }), [set] = await go(a, b); await a.prog(''); T += 190e3; a.opt.user = { id: 2, name: 'Bob' }; const r = await a.result(body(set, '11')); assert.deepEqual(r.body, { id: 1 }); assert.equal(w.db.prepare('SELECT user_id FROM rush_runs').get().user_id, 1); a.opt.user = null; none((await a.result(body(set, '11'))).body, 'best'); }
  { const w = room(), [a, b] = await lobby(w), [s1] = await go(a, b); for (const p of [a, b]) await p.prog(''); T += 190e3; assert.equal((await a.result(body(s1, '11'))).body.newBest, 'all'); await a.prog('11', { end: true }); await b.prog('', { end: true }); await a.poll(); await b.poll(); const [s2] = await go(a, b); await a.prog(''); T += 190e3; const r = await a.result(body(s2, '1')); assert.deepEqual([r.body.newBest, r.body.best.rush.all], [null, 2], 'no better'); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM rush_runs').get().n, 2); }
});
await test('an earlier round is its own player\'s: whoever takes a freed seat gets nothing of it, and changes nothing; a seat from before that was kept, and its own late result', async () => {
  const res = (w) => w.db.prepare('SELECT player, score, over, played_at FROM duel_results ORDER BY round, seat').all().map((x) => Object.values(x).join());
  for (const old of [false, true]) {
    const x = await played({}, { over: true }), { w, a, b, set, runs } = x; await b.prog('1', { end: true }); T += 1000; await a.poll(); await b.poll({ ready: true }); await a.poll({ ready: true }); await b.poll(); assert.equal(b.s.phase, 'load'); await b.leave();
    const c = w.player('c'); await c.join(a.code); assert.equal(c.s.me, 1); if (old) for (const s of w.duel.rooms.get(a.code).seats) delete s.from;
    const was = res(w); for (const round of [1, 2]) assert.equal((await c.result(body(set, '1111'), { round })).code, 400); assert.deepEqual([res(w), runs().length], [was, 0], 'c played none of it'); assert.equal((await b.result(body(set, '1'), { round: 1 })).code, 400, 'a seat given up');
    assert.equal((await a.result(body(set, '1101'), { round: 1 })).body.newBest, 'all', 'a\'s own, late'); assert.deepEqual(runs().map((q) => q.gid), [gid('a')]);
    await a.poll(); await c.poll(); await go(a, c); await c.prog(''); await a.prog('', { end: true }); T += 190e3; assert.equal((await c.result(body(w.duel.rooms.get(a.code).ids.map((id) => ({ id })), '11'))).body.newBest, 'all', 'c\'s own round');
  }
});
await test('who: one account signed in at both seats: one counts, whoever posts first, also a round later; the other player\'s does; another opponent after that counts again', async () => {
  const ann = { id: 1, name: 'Ann' }, users = (w) => w.db.prepare('INSERT INTO users (id, name, token_hash, created_at) VALUES (1, ?, ?, 1)').run('Ann', 'h');
  for (const [order, polls, late] of [['ab', true, false], ['ba', true, false], ['ba', false, false], ['ab', false, true], ['ba', true, true]]) {
    const x = await played({ user: ann }), { w, a, b, set, runs } = x; users(w); await b.prog('1', { end: true });
    if (late) { await a.poll(); await b.poll(); await go(a, b); await a.prog(''); await b.prog(''); }
    b.opt.user = ann; if (polls) await b.poll();
    for (const p of order) { const r = await (p === 'a' ? a : b).result(body(set, p === 'a' ? '1101' : '1'), { round: 1 }); assert.equal(r.code, 200); }
    assert.deepEqual(runs().map((q) => [q.user_id, q.score]), [[1, 3]], [order, polls, late].join()); b.opt.user = null;
    if (polls) assert.equal((await b.result(body(set, '1111'), { round: 1 })).body.best, undefined); assert.equal(runs().length, 1);
  }
  { const x = await played({ user: ann }), { w, a, b, set, runs } = x; users(w); b.opt.user = ann; await b.poll(); b.opt.user = null; await b.result(body(set, '1')); assert.equal(runs().length, 0, 'signed out again'); await a.result(body(set, '1101')); assert.equal(runs().length, 1); }
  { const x = await played({ user: ann }), { w, b, set, runs } = x; users(w); await b.result(body(set, '1')); assert.equal(runs().length, 1, 'the control'); }
});
await test('a late result posted again, altered: the first stands, with its flags, and it doesn\'t count', async () => {
  const x = await played({}, { over: false }), row = () => Object.values(x.w.db.prepare('SELECT marks, flags, over, ts FROM duel_results WHERE seat = 0').get()).join(); T += 25e3; await x.b.prog('1', { end: true }); T += 15 * 60e3;
  await x.a.result(body(x.set, '0111')); const was = row(); assert.match(was, /0111,rewrite,left/); for (const m of ['1111111', '1101', '0111']) { T += 1000; assert.deepEqual((await x.a.result(body(x.set, m))).body, { id: 1 }); } assert.deepEqual([row(), x.runs().length], [was, 0]);
});
await test('the server away in mid-round for longer than a run can be: a finished run counts, whoever is heard first; one only heard of as going on is left', async () => {
  for (const min of [21, 35, 600]) for (const first of ['result', 'tick', 'other', 'sweep', 'own end', 'own']) {
    const x = await played({}, { over: false }); const { set, a: a0, b: b0 } = x; let w = x.w; w.duel.flush(); w.close(); T += min * 60e3; w = room({ file: w.file }); const of = (g, o) => Object.assign(w.player(g), { code: o.code, seat: o.seat, s: o.s, n: 500 }), a = of('a', a0), b = of('b', b0), runs = () => w.db.prepare('SELECT * FROM rush_runs').all();
    if (first === 'tick') { await b.poll(); for (let i = 0; i < 6; i++) { T += 5000; w.duel.tick(); } } if (first === 'other') for (let i = 0; i < 30; i++) { T += 1000; await b.poll(); } if (first === 'sweep') w.duel.sweep(); if (first === 'own end') await a.prog('1101', { end: true }); if (first === 'own') { await b.poll(); await a.poll(); await a.poll(); }
    const r = await a.result(body(set, '1101', { playedAt: T - (min - 1) * 60e3 })); assert.equal(r.code, 200); assert.equal(runs().length, first === 'own' ? 0 : 1, min + ' ' + first); if (first !== 'own') assert.equal(r.body.newBest, 'all'); assert.deepEqual((await a.result(body(set, '1101'))).body, { id: 1 });
    await b.poll(); T += 10e3; await b.poll(); if (first !== 'own' && min === 21) assert.deepEqual([b.s.phase, b.you().run.score], ['done', 3], first);
  }
  { const w = room(), [a, b] = await lobby(w); await go(a, b); for (let i = 0; i < 1260; i++) { T += 1000; if (i % 5 === 0) await b.prog(''); } assert.deepEqual([b.s.phase, b.me().run.over, w.duel.rooms.get(a.code).seats[1].run.auto], ['done', 'left', false], 'one that goes on and on, up all the while, is left for good'); }
});
await test('a duel\'s puzzles are drawn as a solo run\'s: the same pool and ramp, the last 400 ids at most left out', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/duel.js'), 'utf8'); assert.match(src, /planRun\(kit\.pool\(\), 'rush', 0, SET_LEN, no\)/); assert.match(src, /draw\(\[\.\.\.used\]\.slice\(-MAX_PUZZLES\)\)/);
  const w = room(); w.db.exec("UPDATE puzzles SET themes = 'gaelet' WHERE id IN ('p3','p4'); UPDATE puzzles SET flaw = 2 WHERE id = 'p5'; UPDATE puzzles SET status = 'paused' WHERE id = 'p6'"); const [a, b] = await lobby(w), seen = new Set();
  for (let k = 0; k < 12; k++) { const [set] = await go(a, b); assert.ok(set.length >= 20); for (const p of set) seen.add(p.id); for (const p of [a, b]) { await p.prog('', { end: true }); } T += 1000; } for (const id of ['p3', 'p4', 'p5', 'p6']) assert.ok(!seen.has(id), id);
});
await test('Recent runs: a duel\'s run once, with its scores when known; never an error from what is stored, nor a lost record', () => {
  const rec = (t, duel, score = 3) => ({ v: 1, t, mode: 'rush', score, sum: { score, moves: 4, errors: 1, bestCombo: 2, accuracy: 0.75, ms: 1, perMove: 1, highest: 900 }, puzzles: [], ...(duel ? { duel } : {}) });
  let l = R.addDuel([rec(5)], rec(9, { id: 'x/1/0', left: true })); l = R.addDuel(l, rec(12, { id: 'x/1/0' })); assert.deepEqual(l.map((x) => [x.t, R.duelText(x)]), [[9, 'Duel, left'], [5, '']], 'kept once, where it was');
  l = R.tellDuel(l, { id: 'x/1/0', s: [3, 4], name: 'Ann' }); assert.equal(R.duelText(l[0]), 'Duel, 3–4 vs Ann'); assert.equal(R.tellDuel(l, { id: 'x/1/0', s: [3, 4], name: 'Ann' }), null, 'nothing new'); assert.equal(R.tellDuel(l, { id: 'x/2/0', s: [3, 4] }), null, 'not kept (cleared): not brought back'); assert.equal(R.tellDuel('junk', { id: 'x' }), null);
  l = R.addDuel(l, rec(20, { id: 'x/1/0' })); assert.equal(R.duelText(l[0]), 'Duel, 3–4 vs Ann', 'what was told stays'); l = R.addDuel(l, rec(21, { id: 'x/2/0' })); assert.equal(l.length, 3); assert.equal(R.recentLabel(l[1], 'now'), 'Rush, 3 solved, 75% accuracy, now, Duel, 3–4 vs Ann');
  for (const [d, t] of [[{ s: [1, 2] }, 'Duel, 1–2 vs Guest'], [{ s: ['a', 2], name: 'x' }, 'Duel'], [{ s: [1, 2], name: 'y'.repeat(99) }, 'Duel, 1–2 vs Guest'], [{}, 'Duel'], [7, ''], [null, ''], ['x', ''], [{ s: [1, 2], name: 7, left: 'x' }, 'Duel, 1–2 vs Guest']]) { assert.equal(R.duelText(rec(1, d)), t); assert.equal(R.historyOf([{ ...rec(1), duel: d }]).length, 1, 'shown whatever it says'); assert.equal(R.addDuel([{ ...rec(1), duel: d }], rec(2, { id: 'q' })).length, 2); }
  assert.equal(R.addDuel(Array.from({ length: 30 }, (_, i) => rec(i + 1)), rec(99, { id: 'q' })).length, R.HIST_MAX);
});
await test('the client before this (git show f2afbb4c8): it reads a list with duels in it, and its own writes keep them', async () => {
  const old = path.join(dir, 'oldclient'); fs.mkdirSync(old); const r = spawnSync('sh', ['-c', `git archive f2afbb4c8 public shared package.json | tar -x -C "${old}"`], { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0 || !fs.existsSync(path.join(old, 'public/rush-rules.js'))) { console.log('   (skipped: no history here)'); return; }
  const O = await import(path.join(old, 'public/rush-rules.js')), p = (id) => ({ id, rating: 900, solved: true, ms: 5, answer: 'a1', size: 6, tps: 'x6/x6/x6/x6/x6/x6 1 1', komi: 0 }), rec = (t, duel) => ({ v: 1, t, mode: 'rush', score: 1, sum: { score: 1, moves: 1, errors: 0, bestCombo: 1, accuracy: 1, ms: 1, perMove: 1, highest: 900 }, puzzles: [p('a')], ...(duel ? { duel } : {}) });
  const duel = { id: 'x/1/0', s: [1, 2], name: 'Ann' }, l = O.addRun(R.addDuel([rec(1)], rec(2, duel)), rec(3)); assert.equal(O.historyOf(l).length, 3); assert.deepEqual(l.find((x) => x.t === 2).duel, duel); assert.equal(O.recentLabel(l[1], 'now'), 'Rush, 1 solved, 100% accuracy, now'); assert.equal(R.duelText(R.historyOf(l)[1]), 'Duel, 1–2 vs Ann');
});

await test('cancel, idle, freed seats, retention', async () => {
  let w = room(), [a, b] = await lobby(w); await a.leave(); assert.deepEqual((await b.poll()).body.phase ?? b.last.body.error, 'closed'); assert.equal(b.s.why, 'cancelled'); assert.deepEqual((await w.player('c').op('join', { code: a.code })).body, { error: 'gone' });
  w = room(); a = w.player('a'); await a.create(); T += 31 * 60e3; await a.poll(); assert.deepEqual([a.s.phase, a.s.why], ['closed', 'idle']);
  w = room(); [a, b] = await lobby(w); for (let i = 0; i < 25; i++) { T += 5000; await a.poll(); } assert.equal(a.s.phase, 'wait', 'the second player\'s seat is freed after 2 min'); assert.equal((await b.poll()).body.error, 'seat'); await b.join(); assert.equal(b.s.phase, 'lobby');
  for (let i = 0; i < 40; i++) { T += 5000; await b.poll(); } assert.equal(b.you().here, 'away'); assert.equal(b.s.phase, 'lobby', 'the first player may be off sending the link');
  w = room(); [a, b] = await lobby(w); await go(a, b); await a.prog(''); await b.prog(''); T += 5 * 60e3; w.duel.tick(); w.duel.rooms.clear(); T += 40 * 60e3; w.duel.sweep();
  assert.equal(w.db.prepare("SELECT COUNT(*) n FROM duel_results WHERE over = 'left'").get().n, 2); assert.equal(w.db.prepare('SELECT open FROM duel_rooms').get().open, 0);
  T += 3 * 864e5; w.duel.sweep(); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM duel_sets').get().n, 0); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM duel_rooms').get().n, 1); T += 31 * 864e5; w.duel.sweep(); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM duel_rooms').get().n, 0);
});

await test('limits and bounds: a whole duel at its real pace passes them, two players on one address; floods don\'t; rooms per player and in all; a poll is cheap and writes nothing', async () => {
  const cap = new Map(), w = room(), [a, b] = await lobby(w, { cap }, { cap }); await go(a, b);
  for (let r = 0; r < 2; r++) { for (let i = 0; i < 400; i++) { T += 500; for (const p of [a, b]) assert.equal((await p.prog('1'.repeat(Math.min(100, i >> 2)))).code, 200); } for (const p of [a, b]) await p.prog('1', { end: true }); if (!r) await go(a, b); }
  let n429 = 0; for (let i = 0; i < 400; i++) if ((await a.poll()).code === 429) n429++; assert.ok(n429 > 100);
  n429 = 0; for (let i = 0; i < 100; i++) if ((await w.call({ op: 'join', code: 'y'.repeat(16), page: 'pagepage', guest: { gid: gid('9') } }, { cap, ip: '9.9.9.9' })).code === 429) n429++; assert.ok(n429 >= 40);
  n429 = 0; for (let i = 0; i < 15; i++) { const p = w.player('8', { cap, ip: '8.8.8.8' }); await p.create(); if (p.last.code === 429) n429++; else { assert.equal((await p.create()).code, 200); await p.leave(); } } assert.equal(n429, 5, 'new rooms are counted, coming back to one isn\'t');
  // one player, many rooms: three at most
  const v = room(); for (let i = 0; i < 6; i++) { const p = v.player('a'); await p.create(); const o = v.player('b'); o.page = 'pageb' + i + 'xx'; await v.call({ op: 'join', code: p.code, page: o.page, guest: { gid: gid('' + i) } }); }
  assert.ok([...v.duel.rooms.values()].filter((r) => r.phase !== 'closed').length <= 3);
  const u = room(); for (let i = 0; i < 520; i++) await u.call({ op: 'create', page: 'pagepage', guest: { gid: (i + 1e6).toString(16).padStart(32, '0') } }, { ip: '3.3.3.' + i }); assert.ok(u.duel.rooms.size <= 500);
  assert.equal((await u.call({ op: 'create', page: 'pagepage', guest: { gid: gid('c') } })).body.error, 'busy'); T += 130e3; assert.equal((await u.call({ op: 'create', page: 'pagepage', guest: { gid: gid('c') } })).code, 200, 'quiet rooms make room');
  // cost
  const z = room(), ps = []; for (let k = 0; k < 40; k++) { const p = z.player((k % 16).toString(16), { ip: '4.4.4.' + k }); p.id = () => ({ guest: { gid: (k + 5e6).toString(16).padStart(32, '0') } }); await p.create(); ps.push(p); }
  z.duel.flush(); const w0 = z.duel.stats().writes, t0 = performance.now(); for (let k = 0; k < 100; k++) for (const p of ps) { T += 1; await p.poll(); }
  const each = (performance.now() - t0) / 4000; assert.equal(z.duel.stats().writes, w0, 'polls write nothing'); assert.ok(each < 0.5, each + ' ms a poll'); console.log(`   (${each.toFixed(3)} ms a poll)`);
  const q = z.player('e'), y = z.player('d'); await q.create(); await y.join(q.code); await q.poll(); await y.poll(); await go(q, y); z.duel.flush(); const w1 = z.duel.stats().writes; for (let k = 0; k < 20; k++) { T += 250; await q.prog('1'); await y.prog('1'); } assert.equal(z.duel.stats().writes, w1); z.duel.flush(); assert.equal(z.duel.stats().writes, w1 + 1, 'one row for a room, every 5 s');
  assert.ok(q.last.quiet, 'no access-log line for an answered poll');
});

await test('a restart in the load, the countdown and the run: the room goes on (progress comes back with the next poll)', async () => {
  for (const at of ['lobby', 'load', 'count', 'run', 'done']) {
    let w = room(), [a, b] = await lobby(w), set = null;
    if (at === 'load') { await a.poll({ ready: true }); await b.poll({ ready: true }); set = b.s.set; }
    if (at === 'count') { await go(a, b); T -= 3000; }
    if (at === 'run' || at === 'done') { await go(a, b); await a.prog(''); await b.prog(''); T += 9000; await a.prog('111'); await b.prog('1'); }
    if (at === 'done') { await a.prog('111', { end: true }); await b.prog('1', { end: true }); }
    if (at === 'run') w.duel.flush(); // (SIGTERM)
    if (at === 'run') await a.prog('1111'); // (and a poll after the flush, lost)
    w.close(); T += 4000;
    const w2 = room({ file: w.file }), A = w2.player('a'), B = w2.player('b');
    for (const [o, p] of [[a, A], [b, B]]) { p.code = o.code; p.seat = o.seat; p.n = o.n; p.s = o.s; await p.poll(); assert.equal(p.last.code, 200, at); }
    assert.equal(A.s.phase, { lobby: 'lobby', load: 'load', count: 'run', run: 'run', done: 'done' }[at], at);
    if (at === 'load') { assert.deepEqual(A.s.set, set); }
    if (at === 'count') assert.ok(A.s.goAt > 0);
    if (at === 'run') { assert.equal(B.you().run.score, 3); await A.prog('1111'); await B.prog('1'); assert.equal(B.you().run.score, 4); }
    if (at === 'done') assert.equal(A.s.ids.length, 3);
    w2.close();
  }
});

await test('the switch off: create and join are unknown routes; a room in progress finishes and its results are taken; no rematch', async () => {
  const w = room(), [a, b] = await lobby(w), [set] = await go(a, b); await a.prog(''); await b.prog(''); w.duel.flush(); w.close();
  const o = room({ on: false, file: w.file }), A = o.player('a'), B = o.player('b'); Object.assign(A, { code: a.code, seat: a.seat, n: a.n, s: a.s }); Object.assign(B, { code: b.code, seat: b.seat, n: b.n, s: b.s });
  T += 9000; assert.equal((await A.prog('11')).code, 200); assert.equal(A.s.off, true);
  const c = o.player('c'); for (const r of [await c.create(), await c.op('join', { code: a.code }), await c.op('poll', { code: 'z'.repeat(16) }), await c.op('x')]) assert.deepEqual([r.code, r.body], [404, { error: 'unknown route' }]);
  await A.prog('11', { end: true }); await B.prog('1', { end: true }); T += 180e3; assert.equal((await A.result(body(set, '11'))).code, 200); await A.poll({ ready: true }); await B.poll({ ready: true }); assert.equal(B.s.phase, 'done');
  o.close();
});

// ---------- the real server ----------
const DB = path.join(dir, 't.db'); fs.copyFileSync(schema, DB);
const http = async (p, b, headers = {}) => { const r = await fetch(S.base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(b) }); return { status: r.status, text: await r.text().then((t) => t), get body() { return JSON.parse(this.text); } }; };
await test('the real server: off by default (byte for byte an unknown route); on: a room over HTTP, SIGTERM and SIGKILL in between; nothing of it in the access log', async () => {
  let child = await S.boot(DB);
  const un = await http('/api/nope', {}), off = await http('/api/rush/duel', { op: 'create', page: 'pagepage1', guest: { gid: gid('a') } }); assert.deepEqual([off.status, off.text], [un.status, un.text]);
  for (const bad of ['[]', '{', 'null']) { const r = await fetch(S.base + '/api/rush/duel', { method: 'POST', body: bad }); assert.deepEqual([r.status, await r.text()], [un.status, un.text], 'off, ' + bad); }
  await S.stop(child); child = await S.boot(DB, { TINUE_CONTEST: '1' });
  const P = (g) => ({ page: 'page' + g.repeat(8), guest: { gid: gid(g) }, n: 0 });
  const A = P('a'), B = P('b'), call = async (p, op, more = {}) => { const r = await http('/api/rush/duel', { op, page: p.page, guest: p.guest, code: p.code, seat: p.seat, n: ++p.n, board: true, rtt: 20, ...(p.s ? { ep: p.s.ep } : {}), ...more }); const b = r.body; if (b.code) { p.s = b; p.code = b.code; } if (b.seat) p.seat = b.seat; return r; };
  await call(A, 'create'); B.code = A.code; await call(B, 'join'); await call(A, 'poll'); await call(A, 'poll', { ready: true }); await call(B, 'poll'); await call(B, 'poll', { ready: true }); assert.equal(B.s.phase, 'load');
  const set = B.s.set; await S.stop(child); child = await S.boot(DB, { TINUE_CONTEST: '1' }); // SIGTERM in the load
  await call(A, 'poll', { have: 1 }); await call(B, 'poll', { have: 1 }); assert.equal(B.s.phase, 'run');
  const gone = new Promise((r) => child.once('exit', r)); child.kill('SIGKILL'); await gone; child = await S.boot(DB, { TINUE_CONTEST: '1' }); // and a crash in the countdown
  await call(A, 'poll'); assert.ok(A.s.goAt > A.s.now); await new Promise((r) => setTimeout(r, A.s.goAt - A.s.now + 50));
  await call(A, 'poll', { p: { round: 1, began: true, marks: '1' } }); await call(B, 'poll', { p: { round: 1, began: true, marks: '' } }); await S.stop(child); child = await S.boot(DB, { TINUE_CONTEST: '1' }); // SIGTERM writes the progress
  await call(B, 'poll', { p: { round: 1, began: true, marks: '' } }); assert.equal(B.s.seats[0].run.score, 1);
  const r = await http('/api/rush/duel/result', { ...body(set, '1', { playedAt: Date.now() }), code: A.code, seat: A.seat, round: 1 }); assert.deepEqual([r.status, r.body], [200, { id: 1 }]);
  // solo refuses a seat's token, and a solo run is as ever
  assert.equal((await http('/api/rush/result', { ...body(set, '1'), run: A.seat, pages: [], guest: { gid: gid('a') } })).status, 400);
  assert.equal((await fetch(S.base + '/api/rush/run?mode=rush&size=6&run=' + A.seat)).status, 400); assert.equal((await fetch(S.base + '/api/rush/run?mode=rush&size=6')).status, 200);
  for (const bad of ['[]', '{', 'null']) assert.equal((await fetch(S.base + '/api/rush/duel', { method: 'POST', body: bad })).status, 400);
  assert.equal((await fetch(S.base + '/api/rush/duel')).status, 404);
  const log = fs.readFileSync(path.join(dir, 'access.log'), 'utf8'); none(log.replace(/run=\S+/g, ''), A.code, gid('a'), A.seat);
  const lines = log.split('\n').filter((l) => l.includes('/api/rush/duel ')); assert.ok(lines.length > 0 && lines.length < 12, 'polls aren\'t logged: ' + lines.length);
  await S.stop(child);
});
await test('the code before this (f2cb83cb5) takes this database and its rooms, and this takes its: the marks, without timing', async () => {
  const old = path.join(dir, 'before'); fs.mkdirSync(old);
  const r = spawnSync('sh', ['-c', `git archive f2cb83cb5 server shared public | tar -x -C "${old}"`], { cwd: ROOT, encoding: 'utf8' }); if (r.status) { console.log('   (skipped: no history here)'); return; }
  const O = testServer(dir, { root: old }), P = (g) => ({ page: 'page' + g.repeat(8), guest: { gid: gid(g) }, n: 0 }), A = P('1'), B = P('2');
  const call = async (S_, p, op, more = {}) => { const b = await (await fetch(S_.base + '/api/rush/duel', { method: 'POST', body: JSON.stringify({ op, page: p.page, guest: p.guest, code: p.code, seat: p.seat, n: ++p.n, board: true, rtt: 20, ...(p.s ? { ep: p.s.ep } : {}), ...more }) })).json(); if (b.code) { p.s = b; p.code = b.code; } if (b.seat) p.seat = b.seat; return b; };
  let child = await S.boot(DB, { TINUE_CONTEST: '1' });
  await call(S, A, 'create'); B.code = A.code; await call(S, B, 'join'); await call(S, A, 'poll'); await call(S, A, 'poll', { ready: true }); await call(S, B, 'poll'); await call(S, B, 'poll', { ready: true }); await call(S, A, 'poll', { have: 1 }); await call(S, B, 'poll', { have: 1 });
  await new Promise((z) => setTimeout(z, B.s.goAt - B.s.now + 2500)); const p = (marks, x) => ({ p: { round: 1, began: true, marks, ...x } });
  await call(S, A, 'poll', p('1', { timing: timing('1', { secs: 1 }) })); await call(S, B, 'poll', p('')); await S.stop(child); child = await O.boot(DB, { TINUE_CONTEST: '1' });
  await call(O, A, 'poll', p('11', { timing: timing('11', { secs: 1 }), end: true })); assert.equal(A.s.seats[0].run.score, 2, 'this page with the server before'); await call(O, B, 'poll', p('1', { end: true, timing: timing('1', { secs: 1 }) })); assert.deepEqual([B.s.phase, B.s.seats[0].run.marks], ['done', '11']); none(B.s, 'timing'); await call(O, B, 'poll', { pics: 1 }); assert.ok(!B.s.pics);
  await O.stop(child); child = await S.boot(DB, { TINUE_CONTEST: '1' }); await call(S, B, 'poll', { pics: 1 }); assert.deepEqual([B.s.phase, B.s.seats[0].run.marks, B.s.pics.length], ['done', '11', 2]); none(B.s.seats, 'timing'); await S.stop(child);
});
// The page's own code (public/duel.js) against that server: scripts/lib/duel-client.mjs.
await test('two pages, public/duel.js itself: back to the duel in the same tab, Ready counts at once; Rematch too; a run offline across go; a dead board whose leave is lost; a board that never loads', async () => {
  const child = await S.boot(DB, { TINUE_CONTEST: '1' }), all = [], sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let g = 0x500; const mk = (o = {}) => { const c = duelClient({ base: S.base, gid: (++g).toString(16).padStart(32, '0'), ...o }); all.push(c); return c; };
  const until = async (f, what, ms = 25e3) => { const t = Date.now(); let last; while (Date.now() - t < ms) { if (await f().catch((e) => { last = e; return false; })) return; await sleep(60); } throw new Error('timed out: ' + what + (last ? '\n' + last.stack : '')); };
  const inLobby = (a, b) => until(async () => { const [x, y] = [await a.state(), await b.state()]; return [x, y].every((z) => z.s?.phase === 'lobby' && z.s.seats.every((s) => s?.board)); }, 'the lobby');
  const pair = async (oa, ob) => { const a = mk(oa), b = mk(ob), code = await a.create(); await b.open(code); await inLobby(a, b); return [a, b, code]; };
  const begun = (a, b, n = 0) => until(async () => (await a.state()).began > n && (await b.state()).began > n, 'go', 20e3);
  try {
    await Promise.all([
      (async () => { // back in the same tab
        const [a, b, code] = await pair(); assert.match((await a.state()).screen, /Most solved wins, then fewer mistakes/); assert.match((await a.state()).screen, /Cancel/); await sleep(6000);
        await a.leave(); await a.open(code); await sleep(1500); await a.ready(); await b.ready(); const t = Date.now(); await begun(a, b); assert.ok(Date.now() - t < 12e3, 'ready at once: ' + (Date.now() - t));
        assert.equal((await a.state()).playing, true); await a.solve(2); await b.solve(1); await sleep(4000); await a.end(); await b.end(); await until(async () => /You won/.test((await a.state()).screen), 'the result');
        assert.equal((await a.state()).playing, false); const kept = async (c) => (await c.history()).list; await until(async () => (await kept(a))[0]?.[0] === 'Rush, 2 solved, 100% accuracy, Duel, 2–1 vs Guest', 'in Recent runs'); assert.deepEqual(await kept(b), [['Rush, 1 solved, 100% accuracy, Duel, 1–2 vs Guest', 1, true]]); await sleep(5000); assert.equal((await a.history()).told, 1, 'polls write nothing again');
        const t0 = (await a.state()).began; await a.leave(); await a.open(code); await until(async () => /You won/.test((await a.state()).screen), 'the result again'); await sleep(1500); await a.ready(); await b.ready(); await begun(a, b, t0);
        assert.equal((await kept(a)).length, 1, 'once, whatever was opened again'); // and while the other's board is gone, nothing pretends
        await a.solve(1); await sleep(1500); await a.boardDies(); await until(async () => /Your run ended/.test((await a.state()).screen), 'said'); await b.end(); await until(async () => /You lost/.test((await b.state()).screen), 'b', 8000);
        assert.equal((await kept(a)).length, 1, 'a run the board ended isn\'t kept, as solo'); assert.equal((await kept(b)).length, 1, 'nothing finished in it');
        await until(async () => { const x = await a.state(); return x.rematch.disabled === true && /LOAD Retry/.test(x.boardLine); }, 'no Rematch without a board'); await a.board({ up: true }); await until(async () => (await a.state()).rematch.disabled === false && (await a.state()).boardLine === '', 'the board came back');
      })(),
      (async () => { // a lost leave
        const [a, b] = await pair(); await a.ready(); await b.ready(); await begun(a, b); await b.solve(3); await sleep(1500); await b.end(); await a.net({ dropLeave: true }); await a.boardDies();
        await until(async () => /You won/.test((await b.state()).screen) && /Left/.test((await b.state()).screen), 'the result, its leave lost', 8000);
      })(),
      (async () => { // a board that never loads: said, with Retry, and the page lives
        const a = mk({ board: false }), b = mk(), code = await a.create(); await b.open(code); await until(async () => /LOAD Retry/.test((await a.state()).boardLine), 'said'); await sleep(1000); assert.equal((await a.state()).retries, 0);
        await a.board({ up: true }); await inLobby(a, b); await a.ready(); await b.ready(); await begun(a, b);
      })(),
      (async () => { // asleep for a minute in the countdown: too late, and told, not let play for nothing; offline as long: it counts
        const [a, b] = await pair(), [c, d] = await pair(); await Promise.all([a.ready(), b.ready(), c.ready(), d.ready()]); await until(async () => (await a.state()).counting && (await c.state()).counting, 'the countdown');
        await c.net({ cut: true }); await a.sleep(72e3); await begun(d, c); await c.solve(10); for (let i = 0; i < 14; i++) { await sleep(5000); if (i === 12) await c.solve(1); }
        await c.net({ cut: false }); await until(async () => (await d.state()).s.seats[0].run.score === 11 && !(await d.state()).s.seats[0].run.over, 'the run counts', 12e3);
        await until(async () => /You didn’t start/.test((await a.state()).screen), 'told', 20e3); assert.equal((await a.state()).began, null); await c.end(); await d.end(); await until(async () => /You won/.test((await c.state()).screen), 'won');
      })(),
    ]);
  } finally { for (const c of all) await c.stop(); await S.stop(child); }
});
await test('a tab closed mid-run and the link opened again: the fresh page knows by the lock, both get the whole result; another tab kills nothing; the old page coming back is told once; a stalled poll', async () => {
  const child = await S.boot(DB, { TINUE_CONTEST: '1' }), all = [], sleep = (ms) => new Promise((r) => setTimeout(r, ms)); let g = 0xb00;
  const mk = (o = {}) => { const c = duelClient({ base: S.base, gid: (++g).toString(16).padStart(32, '0'), ...o }); all.push(c); return c; };
  const until = async (f, what, ms = 25e3) => { const t = Date.now(); let last; while (Date.now() - t < ms) { if (await f().catch((e) => { last = e; return false; })) return; await sleep(60); } throw new Error('timed out: ' + what + (last ? '\n' + last.stack : '')); };
  const begun = async () => { const ga = (0x2b00 + ++g).toString(16).padStart(32, '0'), a = mk({ gid: ga }), b = mk(), code = await a.create(); await b.open(code); await until(async () => [await a.state(), await b.state()].every((z) => z.s?.phase === 'lobby' && z.s.seats.every((s) => s?.board)), 'the lobby'); await a.ready(); await b.ready(); await until(async () => (await a.state()).began && (await b.state()).began, 'go', 20e3); await sleep(1500); await a.solve(2); await b.solve(1); await sleep(1500); return [a, b, code, () => mk({ gid: ga })]; };
  try {
    await Promise.all([
      (async () => { // the tab destroyed, no leave: the lock is free, so the room is told at once
        const [a, b, code, again] = await begun(), k = await a.locks(); assert.deepEqual(k.held, ['tinue.duel.' + k.kept.page]); assert.equal(k.kept.code, code); await a.stop();
        const c = again(); await c.keep(k.kept); const t = Date.now(); await c.open(code); await until(async () => /You left/.test((await c.state()).screen), 'You left', 3000); assert.ok(Date.now() - t < 3000); await b.end();
        await until(async () => /duel-lane-1/.test((await c.state()).lanes) && /duel-lane-1/.test((await b.state()).lanes), 'lanes', 4000); for (const x of [await c.state(), await b.state()]) { assert.doesNotMatch(x.screen, /Waiting|lost connection|may change/); assert.equal((x.lanes.match(/data-i=/g) || []).length, 3); }
      })(),
      (async () => { // another tab of the same player: the lock is taken; nothing happens to the run; then the first one is closed
        const [a, b, code, again] = await begun(), k = await a.locks(), c = again(); await c.taken(k.held, true); await c.keep(k.kept); await c.open(code); await sleep(3500); assert.match((await c.state()).screen, /Open in another tab/); assert.equal((await b.state()).s.seats[0].run.over, null); await a.solve(1); await a.stop(); await c.taken(k.held, false); await until(async () => /You left/.test((await c.state()).screen), 'told', 4000); await b.stop();
      })(),
      (async () => { // no locks: after the 20 s; the old page (asleep, not gone) says it is open elsewhere, stops, and stays so
        const [a, b, code, again] = await begun(); await a.net({ cut: true }); await sleep(2000); const c = again(); await c.open(code); await until(async () => /Open in another tab/.test((await c.state()).screen), 'elsewhere', 4000); await until(async () => /You left/.test((await c.state()).screen), 'left', 26e3); await b.end(); await until(async () => /duel-lane-1/.test((await c.state()).lanes), 'final', 4000);
        await a.solve(1); await a.net({ cut: false }); await until(async () => /Open in another tab/.test((await a.state()).screen), 'told', 8000); const x = await a.state(); assert.deepEqual([x.running, x.playing], [false, false]); await sleep(5000); assert.equal((await a.state()).drawn, x.drawn); assert.match((await c.state()).screen, /Left/); assert.equal((await c.state()).s.seats[0].run.score, 2); await until(async () => !(await a.queue()), 'its result taken');
      })(),
      (async () => { // a closing page's leave goes as a beacon too (text/plain); the same tab back after a lost leave
        const [a, b] = await begun(); await a.net({ dropLeave: true }); await a.close(); assert.deepEqual((await a.beacons()).map((x) => [x.op, x.p.marks, typeof x.page]), [['leave', '11', 'string']]); await until(async () => (await b.state()).s.seats[0].run.over === 'left', 'left', 2500); assert.deepEqual((await a.history()).list, [['Rush, 2 solved, 100% accuracy, Duel, left', 2, true]]);
        const [c, d, code] = await begun(); await c.net({ dropLeave: true }); await c.leave(); await sleep(500); await c.open(code); await until(async () => (await d.state()).s.seats[0].run.over === 'left' && /You left/.test((await c.state()).screen), 'quit', 4000); assert.deepEqual((await c.locks()).held, []);
      })(),
      (async () => { // two fresh tabs after that: the later one has the result, and neither is drawn again
        const [a, b, code, again] = await begun(), k = await a.locks(); await a.stop(); const c = again(), d = again(); await c.keep(k.kept); await d.keep(k.kept); await c.open(code); await until(async () => /You left/.test((await c.state()).screen), 'c', 3000); await d.open(code); await until(async () => /You left/.test((await d.state()).screen), 'd', 3000);
        const calm = async () => { await until(async () => /Open in another tab/.test((await c.state()).screen), 'told', 4000); await sleep(1500); const n = [(await c.state()).drawn, (await d.state()).drawn]; await sleep(6000); assert.deepEqual([(await c.state()).drawn, (await d.state()).drawn], n); assert.equal((await d.state()).s.elsewhere, undefined); };
        await calm(); await b.end(); await until(async () => /duel-lane-1/.test((await d.state()).lanes), 'lanes', 4000); await calm();
      })(),
      (async () => { // finished out of reach, its page gone before the network is back: the fresh page sends that result first, and it counts
        const [a, b, code, again] = await begun(); await a.net({ cut: true }); await a.solve(2); await a.end(); const k = await a.locks(), q = await a.queue(); assert.ok(q.length === 1 && k.kept); await a.stop();
        const c = again(); await c.net({ cut: true }); await c.keep(k.kept); await c.queue(q); await c.open(code); await sleep(2500); assert.equal((await c.queue()).length, 1); await c.net({ cut: false });
        await until(async () => { const r = (await b.state()).s.seats[0].run; return r.score === 4 && r.over === 'done'; }, 'it counts', 8000); assert.equal(await c.queue(), null); await b.end(); await until(async () => /duel-lane-1/.test((await c.state()).lanes), 'lanes', 5000); for (const x of [await c.state(), await b.state()]) assert.doesNotMatch(x.screen, /Left|You left|Waiting/);
      })(),
      (async () => { // polls that never settle: given up after their timeout, and the run goes on to a whole result
        const [a, b] = await begun(); await a.net({ stall: true }); await sleep(23e3); await a.solve(1); await a.net({ stall: false }); await until(async () => { const r = (await b.state()).s.seats[0].run; return r.score === 3 && !r.over; }, 'back', 14e3); await a.end(); await b.end(); await until(async () => /duel-lane-1/.test((await a.state()).lanes), 'the result'); assert.doesNotMatch((await a.state()).screen, /Left|Waiting/);
      })(),
    ]);
  } finally { for (const c of all) await c.stop(); await S.stop(child); }
});
await test('the result page: lanes and cards with both players\' results; polls repaint nothing; a reload, another tab\'s storage, an old page on one side, a result that changes while it is looked at', async () => {
  const child = await S.boot(DB, { TINUE_CONTEST: '1' }), all = [], sleep = (ms) => new Promise((r) => setTimeout(r, ms)); let g = 0x900;
  const mk = (o = {}) => { const c = duelClient({ base: S.base, gid: (++g).toString(16).padStart(32, '0'), ...o }); all.push(c); return c; };
  const until = async (f, what, ms = 25e3) => { const t = Date.now(); let last; while (Date.now() - t < ms) { if (await f().catch((e) => { last = e; return false; })) return; await sleep(60); } throw new Error('timed out: ' + what + (last ? '\n' + last.stack : '')); };
  const begun = async (oa, ob) => { const a = mk(oa), b = mk(ob), code = await a.create(); await b.open(code); await until(async () => [await a.state(), await b.state()].every((z) => z.s?.phase === 'lobby' && z.s.seats.every((s) => s?.board)), 'the lobby'); await a.ready(); await b.ready(); await until(async () => (await a.state()).began && (await b.state()).began, 'go', 20e3); return [a, b, code]; };
  try {
    await Promise.all([
      (async () => {
        const [a, b, code] = await begun(); await sleep(1500); await a.solve(1); await sleep(1200); await a.solve(1); await sleep(1500); await a.miss(); await b.solve(1); await sleep(3000); await b.end(); await a.solve(2); await sleep(2500); await a.end();
        const up = async (c) => /duel-lane-1/.test((await c.state()).lanes);
        await until(async () => await up(a) && await up(b), 'lanes'); let x = await a.state(), y = await b.state();
        assert.match(x.screen, /^You won/); assert.match(y.screen, /^You lost/); assert.deepEqual([x.read, y.read], [['4 solved 1 mistake best combo 2', '1 solved 0 mistakes best combo 1'], ['1 solved 0 mistakes best combo 1', '4 solved 1 mistake best combo 2']]); assert.deepEqual(x.s.seats, y.s.seats.map((s, i) => ({ ...s, ready: x.s.seats[i].ready, here: x.s.seats[i].here })), 'both see the same');
        assert.equal((x.lanes.match(/data-i=/g) || []).length, 6); assert.match(x.lanes, /class="x"/); assert.match(x.lanes, /aria-label="Puzzle 3, rated \d+\. You missed [\d.]+s, combo 0, 2:\d\d left\. Guest (not reached|unfinished)"/); assert.doesNotMatch(x.lanes + x.html, /eplay|playhead|slider/);
        assert.match(x.cards, /^\[1 picture/); assert.match(x.cards, /\[3 picture a1 .*?You ✗ missed/); assert.match(x.cards, /Guest not reached|Guest unfinished/); assert.match(y.cards, /You not reached|You unfinished/); assert.match(x.cards, /faster/); assert.match(x.cards, /combo 2, 2:\d\d left/);
        const n = x.drawn, html = x.lanes; await sleep(5000); x = await a.state(); assert.deepEqual([x.drawn, x.lanes === html, x.refreshed], [n, true, 0], 'polls repaint nothing');
        // reload: the tab's record; without it (another device), the room's puzzles; asked once
        assert.deepEqual((await a.state()).asks, []); await a.leave(); await a.open(code); await until(() => up(a), 'again'); x = await a.state(); assert.match(x.cards, /\[3 picture a1/);
        await b.leave(); await b.forget(); await b.open(code); await until(async () => /\[5 picture/.test((await b.state()).cards), 'the room\'s puzzles'); await sleep(4500); y = await b.state(); assert.deepEqual(y.asks, [1]); assert.doesNotMatch(y.cards, /no picture/);
        assert.deepEqual([x.puzzles[4].answer != null, y.puzzles[0].answer != null, y.puzzles.slice(1).map((p) => p.answer ?? null)], [true, true, [null, null, null, null]], 'the answer of a puzzle never reached stays its own');
        // another round's record, or another room's, isn't this one's; a puzzle of the room's without a position is not asked for again and again
        for (const other of [{ round: 9 }, { round: 1, code: 'x'.repeat(16) }]) { await a.leave(); await a.rewriteRec(other); await a.open(code); await until(async () => /\[5 picture/.test((await a.state()).cards), 'the room\'s'); assert.doesNotMatch((await a.state()).cards, /\[3 picture a1/); }
        await b.leave(); await b.forget(); await b.net({ noTps: true }); await b.open(code); await until(async () => /no picture/.test((await b.state()).cards), 'one without'); await sleep(9000); assert.equal((await b.state()).asks.length, 2); await b.net({ noTps: false });
        assert.ok(!(await a.tab()).join().includes('Guest')); assert.doesNotMatch((await a.state()).html, /<table/);
      })(),
      (async () => { // one page from before: marks and cards, no lanes, and said so
        const [a, b] = await begun({}, { old: true }); await sleep(1500); await a.solve(2); await b.solve(1); await sleep(1500); await a.end(); await b.end();
        await until(async () => /No times/.test((await a.state()).screen), 'said'); const x = await a.state(); assert.match(x.cards, /\[2 picture/); assert.match(x.cards, /You ✓ solved 1.0s . Guest ✓ solved/); assert.ok(!/duel-lane-\d/.test(x.lanes)); assert.match(x.read[0], /^2 solved 0 mistakes best combo 2$/);
      })(),
      (async () => { // the other's result, provisional, then final, while this one looks at it
        const [a, b] = await begun(); await sleep(1500); await a.solve(1); await b.solve(3); await sleep(1200); await b.net({ cut: true }); await a.end(); await until(async () => /Guest lost connection. Score may change/.test((await a.state()).screen), 'provisional', 40e3);
        const x = await a.state(); assert.match(x.screen, /^You lost/); assert.ok(!/No times/.test(x.lanes)); assert.match(x.lanes, /id="duel-lane-1"[^>]*><span>Waiting…<\/span><\/div>/); assert.equal((x.lanes.match(/data-k="0"/g) || []).length, 1); assert.equal((x.lanes.match(/data-k="1"/g) || []).length, 0); assert.deepEqual(x.read, ['1 solved 0 mistakes best combo 1', '3 solved 0 mistakes']); assert.match(x.cards, /^\[1 picture .*You ✓ solved.*Guest …/); assert.doesNotMatch(x.cards + x.lanes, /not reached|\[2/); assert.doesNotMatch(x.screen, /You lost connection/); assert.ok(!x.s.ids); await b.end(); await b.net({ cut: false }); await until(async () => /data-k="1"/.test((await a.state()).lanes), 'final', 30e3); x.f = await a.state(); assert.doesNotMatch(x.f.screen, /may change|Waiting/); assert.match(x.f.cards, /\[3 picture/); assert.equal(x.f.drawn, x.drawn, 'in place');
      })(),
    ]);
  } finally { for (const c of all) await c.stop(); await S.stop(child); }
});
await test('rollback: the server before this (f2afbb4c8) reads a database with duel runs in it, posts solo runs to it, and this one goes on from there', async () => {
  const old = path.join(dir, 'prev'); fs.mkdirSync(old);
  const r = spawnSync('sh', ['-c', `git archive f2afbb4c8 server shared public | tar -x -C "${old}"`], { cwd: ROOT, encoding: 'utf8' }); if (r.status) { console.log('   (skipped: no history here)'); return; }
  const x = await played(); await x.a.result(body(x.set, '1101')); await x.b.prog('1', { end: true }); x.w.close(); const O = testServer(dir, { root: old });
  for (const Z of [O, S, O]) {
    const child = await Z.boot(x.w.file, { TINUE_CONTEST: '1' }); const top = await (await fetch(Z.base + '/api/rush/top?mode=rush&size=6')).json(); assert.equal(top.top[0].score, 3); assert.equal(top.top[0].named, false);
    const run = await (await fetch(Z.base + '/api/rush/run?mode=rush&size=6')).json(), ids = run.puzzles.map((p) => p.id), post = async (marks) => (await fetch(Z.base + '/api/rush/result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body(run.puzzles, marks), run: run.run, pages: [{ start: 0, ids, sig: run.sig }], guest: { gid: gid('a') } }) })).json();
    const a = await post('11'); assert.ok(a.id, JSON.stringify(a)); assert.deepEqual([a.best.rush.all, a.newBest], [3, null], 'the duel\'s run is one of its bests there too'); assert.equal((await post('11')).error, 'run already posted');
    const c = await (await fetch(Z.base + '/api/rush/duel/result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body(x.set, '1101'), code: x.a.code, seat: x.a.seat, round: 1 }) })).json(); assert.deepEqual(c, { id: 1 }); await Z.stop(child);
  }
  const d = new DatabaseSync(x.w.file, { readOnly: true }); assert.deepEqual(d.prepare('SELECT COUNT(*) n, COUNT(duel) k FROM rush_runs').get(), Object.assign(Object.create(null), { n: 4, k: 1 })); d.close();
});
await test('the schema is additive: a database with duels boots under the code before them (git show of main), and solo works there', async () => {
  const old = path.join(dir, 'old'); fs.mkdirSync(old);
  const base = spawnSync('git', ['merge-base', 'HEAD', '775799a7d'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  if (!base) { console.log('   (skipped: no history here)'); return; }
  const r = spawnSync('sh', ['-c', `git archive ${base} server shared public/rush-rules.js public/playon.js public/analysis.js public/shared public/index.html package.json public | tar -x -C "${old}"`], { cwd: ROOT, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr);
  const O = testServer(dir, { root: old }), child = await O.boot(DB); assert.equal((await fetch(O.base + '/api/rush/run?mode=rush&size=6')).status, 200); assert.equal((await fetch(O.base + '/api/rush/duel', { method: 'POST', body: '{}' })).status, 404); await O.stop(child);
});
await test('the page\'s side: solo posts and reads nothing of a duel\'s; duel.js is loaded only behind the switch, and is told of by the polls alone', () => {
  const rush = fs.readFileSync(path.join(ROOT, 'public/rush.js'), 'utf8'), duel = fs.readFileSync(path.join(ROOT, 'public/duel.js'), 'utf8');
  assert.match(rush, /const DUEL = window\.TINUE_DUEL === true/); assert.doesNotMatch(rush, /^import .*duel/m);
  assert.match(rush, /if \(s\.duel\) \{[^\n]*return s\.duel\.ended\(s\); \}[^\n]*\n  if \(s\.gone !== 'left' && !s\.boardDown\) saveRun\(rec\);/);
  assert.match(rush, /if \(s\?\.duel\) \{ if \(!s\.gone\) s\.duel\.left\(s, keepalive\); return; \}/);
  assert.doesNotMatch(duel, /Date\.now\(\)[^;]*goAt|rushHistory|rushBest|rushQueue|rushSpares|api\/rush\/(result|run|best|top)/);
  assert.doesNotMatch(duel, /[?&](code|seat|gid)=/, 'nothing in a URL');
  // (each of these is a fairness or an isolation rule no node test can reach: the browser's, scripts/e2e-duel.mjs)
  assert.match(rush, /const calm = \(\) => !st\?\.duel && reducedMotion\(\);/); assert.match(rush, /function snapshot\(s\) \{ const b = s && !s\.duel &&/); assert.match(rush, /function morePuzzles\(\) \{\n  if \(!st \|\| st\.duel \|\|/);
  assert.match(rush, /begin\(puzzles, hooks\) \{[\s\S]{0,200}puzzles: puzzles\.map\(turned\)/); assert.match(rush, /if \(DUEL && DUEL_ARG\.test\(arg/); assert.match(rush, /if \(DUEL\) buildDuel\(\);/); assert.match(rush, /async function startDuel\(\) \{\n  const g = \+\+gen,/);
  assert.match(rush, /if \(duelMod\?\.playingNow\(\)\) return history\.replaceState/); assert.match(duel, /const link = \(\) => location\.origin \+ K\.base\(\) \+ '#\/rush\/'/);
  assert.match(fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8'), /\.enter\(\{ frame: board, arg, app: APP \}\)/); assert.match(fs.readFileSync(path.join(ROOT, 'public/api.js'), 'utf8'), /&& path !== '\/api\/rush\/duel'\) reportSlow/);
  const view = fs.readFileSync(path.join(ROOT, 'public/duel-result.js'), 'utf8'); assert.doesNotMatch(view + duel, /localStorage|history\.(push|replace)State/); assert.doesNotMatch(view, /api|fetch\(/, 'the result page asks nothing of its own'); assert.match(rush, /cardHTML\(rec, i\)\)\.join/); assert.match(rush, /lookBack\(rec\) : null/);
  assert.deepEqual(R.queueOf([{ t: T, body: { run: 'x.y.z|1' } }], T).length, 1);
});

for (const d of opened) d.stop();
fs.rmSync(dir, { recursive: true, force: true });
if (failed) { console.error(`${failed} FAILED, ${n} passed`); process.exit(1); }
console.log(`all ${n} passed`);
process.exit(0);
