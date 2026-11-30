// Live Rush duels: the pure rules (public/duel-rules.js), the rooms with a fake clock (server/duel.js createDuel), then the
// routes on a throwaway server and database: names, tokens, limits, restarts, the switch. Solo Rush is never touched.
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
const ones = (s) => s.split('1').length - 1;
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

await test('the play: live score, mistakes, clock; marks hidden until both are over; the result; idempotent; nothing of solo touched', async () => {
  const w = room(), solo = () => JSON.stringify(['rush_runs', 'rush_puzzles', 'rush_moves', 'rush_lead', 'users', 'attempts'].map((t) => w.db.prepare('SELECT * FROM ' + t).all())), before = solo();
  const [a, b] = await lobby(w), [set] = await go(a, b);
  await a.prog(''); await b.prog(''); T += 20e3;
  await a.prog('1101', { left: 150e3, combo: 6 }); T += 1000; await b.prog('1');
  assert.deepEqual(b.you().run, { began: true, score: 3, errors: 1, paused: false, over: null, left: 149e3 }); none(b.last.body, '1101', 'ids');
  await a.prog('1101', { left: 140e3, paused: true }); T += 5000; await b.prog('1'); assert.deepEqual([b.you().run.left, b.you().run.paused], [140e3, true], 'an engine pause holds the clock shown');
  for (let i = 0; i < 17; i++) { T += 10e3; await a.prog('1101'); await b.prog('1'); }
  await a.prog('11011', { end: true, left: 0 }); assert.equal(a.s.phase, 'run'); await b.prog('1'); assert.equal(b.you().run.over, 'done'); assert.ok(!b.s.ids);
  const r = await a.result(body(set, '11011')); assert.deepEqual([r.code, r.body], [200, { id: 1 }]);
  assert.deepEqual((await a.result(body(set, '1111111'))).body, { id: 1 }, 'posted again: the first stands');
  await b.prog('10', { end: true }); assert.equal(b.s.phase, 'done'); assert.deepEqual(b.s.ids, set.slice(0, 5).map((p) => p.id));
  assert.deepEqual([b.you().run.marks, b.you().run.score, b.me().run.marks], ['11011', 4, '10']);
  const rows = w.db.prepare('SELECT * FROM duel_results ORDER BY seat').all();
  assert.deepEqual(rows.map((x) => [x.seat, x.player, x.score, x.errors, x.over, x.marks, x.flags]), [[0, 'g' + gid('a'), 4, 1, 'done', '11011', null], [1, 'g' + gid('b'), 1, 1, 'done', '10', null]]);
  assert.equal(solo(), before);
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
  await a.join(); none(a.last.body, set[2].id, 'marks', 'ids', '1011'); assert.equal(a.s.prov, true);
  await a.prog('111', { left: 90e3 }); assert.deepEqual([a.s.phase, a.me().run.over], ['run', null]);
  T += 25e3; await b.poll(); assert.equal(b.s.prov, true); T += 100e3; await b.poll(); assert.equal(b.s.prov, true); T += 30e3; await b.poll(); assert.deepEqual([b.s.prov, b.you().run.marks], [undefined, '111']);
  await a.join(); assert.equal(a.you().run.marks, '1011'); await a.prog('11111'); assert.deepEqual([a.s.phase, a.me().run.score], ['done', 3], 'it has seen the puzzles: final');
});

await test('a clock shown is never past what bonuses allow; a result is shown only as fast as it can be (stored and flagged all the same); one posted after a leave is not written over', async () => {
  const w = room(), [a, b] = await lobby(w), [set] = await go(a, b); await a.prog('', { left: 1e9 }); assert.ok(a.me().run.left <= 190e3, String(a.me().run.left));
  T += 50; assert.equal((await a.result(body(set, '1'.repeat(100)))).code, 200); await b.prog(''); assert.deepEqual([b.you().run.over, b.you().run.score], ['done', 0]);
  const x = w.db.prepare('SELECT score, flags FROM duel_results').get(); assert.equal(x.score, 100); assert.match(x.flags, /fast/);
  const w2 = room(), [c, d] = await lobby(w2), [s2] = await go(c, d); await c.prog(''); T += 20e3; await c.leave({ p: { round: 1, began: true, marks: '11', left: 9 } }); await c.result(body(s2, '111')); await d.prog('1'); await d.prog('1', { end: true }); assert.equal(d.s.phase, 'done');
  assert.deepEqual({ ...w2.db.prepare('SELECT score, over, ms, played_at > 0 p FROM duel_results WHERE seat = 0').get() }, { score: 3, over: 'left', ms: 180000, p: 1 });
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
  T += 3601e3; w = room(); w.db.exec(`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${MAX_SETS}) INSERT INTO duel_sets SELECT 'x' || i, 1, ${T - 1800e3}, '[]' FROM k`); [a, b] = await lobby(w); await a.poll({ ready: true }); await b.poll({ ready: true }); assert.deepEqual([b.s.phase, b.s.note.k], ['lobby', 'busy']); assert.match(D.noteText(b.s.note), /Too many duels/);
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
        assert.equal((await a.state()).playing, false); const t0 = (await a.state()).began; await a.leave(); await a.open(code); await until(async () => /You won/.test((await a.state()).screen), 'the result again'); await sleep(1500); await a.ready(); await b.ready(); await begun(a, b, t0);
        // and while the other's board is gone, nothing pretends
        await a.solve(1); await sleep(1500); await a.boardDies(); await until(async () => /Your run ended/.test((await a.state()).screen), 'said'); await b.end(); await until(async () => /You lost/.test((await b.state()).screen), 'b', 8000);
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
  assert.match(rush, /if \(s\?\.duel\) \{ if \(!s\.ended && !s\.gone\) s\.duel\.left\(s\); return; \}/);
  assert.doesNotMatch(duel, /Date\.now\(\)[^;]*goAt|rushHistory|rushBest|rushQueue|rushSpares|api\/rush\/(result|run|best|top)/);
  assert.doesNotMatch(duel, /[?&](code|seat|gid)=/, 'nothing in a URL');
  // (each of these is a fairness or an isolation rule no node test can reach: the browser's, scripts/e2e-duel.mjs)
  assert.match(rush, /const calm = \(\) => !st\?\.duel && reducedMotion\(\);/); assert.match(rush, /function snapshot\(s\) \{ const b = s && !s\.duel &&/); assert.match(rush, /function morePuzzles\(\) \{\n  if \(!st \|\| st\.duel \|\|/);
  assert.match(rush, /begin\(puzzles, hooks\) \{[\s\S]{0,200}puzzles: puzzles\.map\(turned\)/); assert.match(rush, /if \(DUEL && DUEL_ARG\.test\(arg/); assert.match(rush, /if \(DUEL\) buildDuel\(\);/); assert.match(rush, /async function startDuel\(\) \{\n  const g = \+\+gen,/);
  assert.match(rush, /if \(duelMod\?\.playingNow\(\)\) return history\.replaceState/); assert.match(duel, /const link = \(\) => location\.origin \+ K\.base\(\) \+ '#\/rush\/'/);
  assert.match(fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8'), /\.enter\(\{ frame: board, arg, app: APP \}\)/); assert.match(fs.readFileSync(path.join(ROOT, 'public/api.js'), 'utf8'), /&& path !== '\/api\/rush\/duel'\) reportSlow/);
  assert.deepEqual(R.queueOf([{ t: T, body: { run: 'x.y.z|1' } }], T).length, 1);
});

for (const d of opened) d.stop();
fs.rmSync(dir, { recursive: true, force: true });
if (failed) { console.error(`${failed} FAILED, ${n} passed`); process.exit(1); }
console.log(`all ${n} passed`);
process.exit(0);
