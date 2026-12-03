// A duel's link (server/duel-card.js, paint.js; duel.js glance, duel_cards): what each state shows and doesn't, the embed's
// limits, the pictures, what is kept, the routes on a throwaway server, the log, the client's addresses, Caddy's rules.
//   node scripts/test-duel-card.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { testServer, ROOT } from './lib/boot.mjs';
import { createRush } from '../server/rush.js';
import { createDuel } from '../server/duel.js';
import { createDuelCards, component, duelPage, duelPng, versionOf, isDuelPath, JSON_MAX, WIDTH, HEIGHT, INVITE_H } from '../server/duel-card.js';
import { fit, textWidth } from '../server/paint.js';

let n = 0, failed = 0, T = 1.8e12;
const test = async (name, fn) => { try { await fn(); n++; console.log('ok', name); } catch (e) { failed++; console.log('FAIL', name, '\n ', (e.stack || String(e)).split('\n').slice(0, 14).join('\n  ')); } };
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tinue-duel-card-'))), S = testServer(dir), schema = path.join(dir, 's.db');
const SAMPLE = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/rush-sym-sample.json'), 'utf8'));
await S.stop(await S.boot(schema));
{ const d = new DatabaseSync(schema), ins = d.prepare('INSERT INTO puzzles (id, size, tps, plies, tree, source, init_rating, rating, komi, turn) VALUES (?,?,?,?,?,?,?,?,?,1)');
  for (let i = 0; i < 260; i++) { const p = SAMPLE[i % SAMPLE.length]; ins.run('p' + i, 6, p.tps, p.plies, JSON.stringify(p.tree), 't', 800 + i * 5, 800 + i * 5, p.komi || 0); }
  const u = d.prepare('INSERT INTO users (id, name, token_hash, created_at) VALUES (?,?,?,1)'); u.run(1, 'Ann_1', 'h1'); u.run(2, 'Ben', 'h2'); u.run(3, 'Cat', 'h3'); d.close(); }
const ones = (s) => s.split('1').length - 1;
const timing = (marks, e = null) => { let c = 0, clock = 180e3; const t = [...marks].map((m, i) => { c = m === '1' ? c + 1 : 0; clock -= m === '1' ? 2000 : 12000; return [1000 + (i + 1) * 2000, clock, c]; }); return { s: 1000, t, e }; };
const opened = [];
function world({ on = true, file = null } = {}) {
  if (!file) { file = path.join(dir, crypto.randomUUID() + '.db'); fs.copyFileSync(schema, file); }
  const db = new DatabaseSync(file), now = () => T, rush = createRush(db, { now }), duel = createDuel(db, { kit: rush.kit, now, on });
  opened.push(duel);
  const call = async (body, user, route) => { let out; await duel.handle({}, {}, new URL('http://x/'), route, { user, body: async () => body, json: (r, code, b) => { out = { code, body: JSON.parse(JSON.stringify(b)) }; }, refuse: () => false, ip: '1.1.1.1' }); return out; };
  const player = (g, id = null) => {
    const user = id && { id, name: 'x' }, p = { page: 'page' + g.repeat(6), n: 0, code: null, seat: null, s: null,
      async op(op, more = {}) { const r = await call({ op, page: p.page, code: p.code, seat: p.seat, ...(user ? {} : { guest: { gid: g.repeat(32) } }), ...more }, user, 'POST /api/rush/duel'); if (r.body.code) { p.s = r.body; p.code = r.body.code; } if (r.body.seat) p.seat = r.body.seat; return r; },
      poll: (more = {}) => p.op('poll', { n: ++p.n, board: true, rtt: 50, ep: p.s?.ep, ...more }),
      prog: (marks, x = {}) => p.poll({ p: { round: p.s.round, began: true, marks, combo: ones(marks), left: 100e3, timing: timing(marks), ...x } }),
      result: (b) => call({ ...b, code: p.code, seat: p.seat }, user, 'POST /api/rush/duel/result') };
    return p;
  };
  // the routes, as server.js has them
  const limits = new Map(); let draws = 0;
  const cards = createDuelCards({ duel, base: () => 'https://tinue.me/', ip: (r) => r.ip ?? '9', draw: (x) => { draws++; return duelPng(x); },
    limited: (k, max, ms) => { const w = limits.get(k) ?? { n: 0, reset: T + ms }; if (T >= w.reset) { w.n = 0; w.reset = T + ms; } limits.set(k, w); return w.n++ >= max ? 1 : 0; } });
  const get = (p, { method = 'GET', ip } = {}) => { const out = { headers: {} }, res = { writeHead(c, h) { out.status = c; out.headers = h; return res; }, end(b) { out.body = b; } }; cards.handle({ method, headers: {}, ip }, res, new URL(p, 'http://x')); return out; };
  return { db, duel, player, get, cards, file, draws: () => draws, close() { duel.stop(); db.close(); } };
}
async function lobby(w, ia = 1, ib = 2) { const a = w.player('a', ia), b = w.player('b', ib); await a.op('create'); await b.op('join', { code: a.code }); b.code = a.code; await a.poll(); await b.poll(); return [a, b]; }
async function go(a, b) { await a.poll(); await b.poll(); await a.poll({ ready: true }); await b.poll({ ready: true }); await a.poll(); await a.poll({ have: a.s.round }); await b.poll({ have: b.s.round }); await a.poll(); T = a.s.goAt; }
async function play(a, b, ma, mb) { await go(a, b); T += 60e3; await a.prog(ma); await b.prog(mb); await a.prog(ma, { end: true, timing: timing(ma, 59e3) }); await b.prog(mb, { end: true, timing: timing(mb, 60e3) }); }
const embed = (html) => { const m = /<head>[^]*<script id="discord:component-embed" type="application\/json">([^]*?)<\/script>[^]*<\/head>/.exec(html); assert.ok(m, 'in the head'); assert.ok(Buffer.byteLength(m[1]) <= 3000); return JSON.parse(m[1]).component; };
const meta = (html, k) => html.match(new RegExp(`<meta (?:property|name)="${k}" content="([^"]*)">`))?.[1];
// what Discord allows, held to the letter
function valid(c) {
  let count = 0;
  const walk = (x) => { count++;
    const keys = { 1: ['type', 'components'], 2: ['type', 'style', 'label', 'url'], 10: ['type', 'content'], 12: ['type', 'items'], 17: ['type', 'accent_color', 'components'] }[x.type];
    assert.ok(keys, 'type ' + x.type); assert.deepEqual(Object.keys(x).filter((k) => !keys.includes(k)), []);
    if (x.type === 2) { assert.equal(x.style, 5); assert.match(x.url, /^https?:\/\//); assert.ok(x.label); }
    if (x.type === 12) for (const i of x.items) { assert.match(i.media.url, /^https?:\/\/[^?]+\.png(\?|$)/); assert.ok(i.media.url.length <= 2048); }
    for (const y of x.components ?? []) walk(y); };
  assert.equal(c.type, 17); assert.ok(Number.isInteger(c.accent_color) && c.accent_color >= 0 && c.accent_color < 1 << 24); walk(c); assert.ok(count <= 40); return c;
}
const textOf = (c) => c.components.filter((x) => x.type === 10).map((x) => x.content).join('\n');
// a PNG read back: { w, h, at(x, y) }; its chunks' sums are checked
function png(buf) {
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  let at = 8, w, h; const data = [];
  while (at < buf.length) { const len = buf.readUInt32BE(at), type = buf.toString('latin1', at + 4, at + 8), d = buf.subarray(at + 8, at + 8 + len); assert.equal(buf.readUInt32BE(at + 8 + len), zlib.crc32(buf.subarray(at + 4, at + 8 + len)) >>> 0); if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); assert.deepEqual([...d.subarray(8)], [8, 2, 0, 0, 0]); } if (type === 'IDAT') data.push(d); at += 12 + len; }
  const raw = zlib.inflateSync(Buffer.concat(data)), s = w * 3 + 1; assert.equal(raw.length, s * h); for (let y = 0; y < h; y++) assert.equal(raw[y * s], 0);
  return { w, h, at: (x, y) => [...raw.subarray(y * s + 1 + x * 3, y * s + 4 + x * 3)] };
}
const tables = (w) => JSON.stringify(['duel_rooms', 'duel_sets', 'duel_results', 'duel_cards', 'users', 'rush_runs'].map((t) => w.db.prepare('SELECT * FROM ' + t).all()));
const all = (w, code, rounds = 2) => ['', '.png', ...Array.from({ length: rounds }, (_, i) => ['/' + (i + 1), '/' + (i + 1) + '.png']).flat()].map((x) => w.get('/duel/' + code + x));

await test('waiting, lobby, the run, the end, a rematch: each card; scores, marks and timing only once both are over; nothing written, loaded or kept', async () => {
  const w = world(), a = w.player('a', 1); await a.op('create'); const code = a.code, P = '/duel/' + code;
  let r = w.get(P), c = valid(embed(r.body)); assert.equal(r.status, 200); assert.equal(textOf(c), '## Ann\\_1 wants a duel'); assert.deepEqual(c.components.at(-1).components.map((x) => [x.label, x.url]), [['Join', 'https://tinue.me' + P]]);
  assert.equal(meta(r.body, 'og:title'), 'Ann_1 wants a duel'); assert.match(r.headers['cache-control'], /max-age=30$/); assert.match(r.body, new RegExp(`location\\.replace\\("https://tinue\\.me/#/rush/${code}"\\)`)); assert.ok(r.body.includes(`href="https://tinue.me/#/rush/${code}"`), 'and without scripts');
  const b = w.player('b'); await b.op('join', { code }); b.code = code; c = embed(w.get(P).body); assert.equal(textOf(c), '## Ann\\_1 v Guest'); assert.equal(c.components.at(-1).components[0].label, 'Open');
  const was = tables(w), rooms = w.duel.rooms.size; all(w, code); w.get(P, { method: 'HEAD' }); assert.equal(tables(w), was); assert.equal(w.duel.rooms.size, rooms); assert.equal(w.duel.rooms.get(code).touched, T);
  await go(a, b); T += 30e3; await a.prog('1101'); await b.prog('11');
  const say = () => all(w, code).map((x) => String(x.body) + JSON.stringify(x.headers)).join(), live = say(), ver = JSON.stringify(w.duel.glance(code));
  assert.ok(!/1101|Mistakes|combo|timing/.test(live + ver)); assert.equal(textOf(embed(w.get(P).body)), '## Ann\\_1 v Guest');
  await a.prog('11011'); assert.equal(say(), live, 'not a byte changes with the score'); // (one over, the other not)
  await a.prog('11011', { end: true }); assert.equal(say(), live); assert.equal(w.duel.glance(code, 1).state, 'on'); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM duel_cards').get().n, 0);
  await b.prog('110', { end: true });
  r = w.get(P + '/1'); c = valid(embed(r.body)); assert.equal(textOf(c), '## Ann\\_1 4 – 2 Guest\n-# Mistakes 1–1 · Best combo 4–2'); assert.equal(c.accent_color, 0x5aa7f0); assert.deepEqual(c.components.at(-1).components.map((x) => x.label), ['Open', 'Play tinue']);
  assert.match(c.components[2].items[0].media.url, new RegExp(`^https://tinue\\.me/duel/${code}/1\\.png\\?v=[\\w-]{12}$`)); assert.match(r.headers['cache-control'], /max-age=3600$/); assert.match(w.get(P).headers['cache-control'], /max-age=30$/);
  assert.ok(!r.body.includes('<script>location.replace'), 'a finished round stays for who did not play it'); assert.match(r.body, /rushHistory/); assert.match(r.body, /<img /);
  assert.ok(!r.body.includes('>Duel<'), 'both seats are taken: nothing there for anyone else'); assert.equal(w.duel.glance(code, 1).free, false);
  // a rematch: the room's card is the new round's, the round's own stays; then the tally
  await play(a, b, '1', '11'); assert.equal(textOf(embed(w.get(P + '/1').body)), '## Ann\\_1 4 – 2 Guest\n-# Mistakes 1–1 · Best combo 4–2', 'for good');
  c = embed(w.get(P).body); assert.equal(textOf(c), '## Ann\\_1 1 – 2 Guest\n-# Mistakes 0–0 · Best combo 1–2\n-# Rounds 1–1'); assert.equal(c.accent_color, 0xe0a13a);
  await play(a, b, '11', '11'); assert.equal(embed(w.get(P).body).accent_color, 0x3a3734, 'a draw'); assert.equal(w.get(P + '/4').body.includes('wants'), false); assert.equal(meta(w.get(P + '/4').body, 'og:title'), 'tinue Rush');
  w.close();
});
await test('only quiet isn\'t over: no score while the run may come back, nor until its result can\'t be shown; a late one is in; left and never begun are said', async () => {
  let w = world(), [a, b] = await lobby(w); await go(a, b); T += 30e3; await a.prog('111'); await b.prog('11'); const P = '/duel/' + a.code;
  for (let k = 0; k < 8; k++) { T += 10e3; await a.poll(); w.duel.tick(); } // (b silent)
  await a.prog('111', { end: true }); assert.equal(a.s.phase, 'done'); assert.equal(a.s.prov, true); assert.equal(w.duel.glance(a.code, 1).state, 'on');
  for (let k = 0; k < 7; k++) { T += 60e3; await a.poll(); w.duel.tick(); } assert.ok(!a.s.prov, 'the opponent sees it'); assert.equal(a.s.card, undefined, 'no Share yet'); assert.equal(w.duel.glance(a.code, 1).state, 'on', 'anyone else not yet: it could still change'); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM duel_cards').get().n, 0);
  for (let k = 0; k < 6; k++) { T += 60e3; await a.poll(); w.duel.tick(); } assert.equal(textOf(embed(w.get(P).body)), '## Ann\\_1 3 – 2 Ben\n-# Mistakes 0–0 · Best combo 3–2\n-# Ben left'); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM duel_cards').get().n, 1, 'kept by the tick'); await a.poll(); assert.equal(a.s.card, true, 'Share');
  await b.prog('111'); assert.equal(a.s.phase, 'done'); assert.equal(w.duel.glance(a.code, 1).state, 'on', 'alive again: its kept card isn\'t shown'); assert.deepEqual(w.duel.glance(a.code).rounds, [0, 0, 0]); assert.equal(textOf(embed(w.get(P + '/1').body)), '## Ann\\_1 v Ben');
  await b.prog('1111', { end: true }); assert.match(textOf(embed(w.get(P + '/1').body)), /3 – 4/, 'back after all: the link says what the duel does'); w.duel.rooms.clear(); w.db.exec('DELETE FROM duel_rooms'); assert.match(textOf(embed(w.get(P + '/1').body)), /3 – 4/); w.close();
  w = world(); [a, b] = await lobby(w); await go(a, b); T += 10e3; await a.prog('1'); for (let k = 0; k < 9; k++) { T += 10e3; await a.poll(); w.duel.tick(); } await b.poll(); await a.prog('1', { end: true });
  assert.match(textOf(embed(w.get('/duel/' + a.code).body)), /Ben didn’t start/); w.close();
});
await test('kept: the card outlives the rounds after it, the room and its sets; names as they are now; a deleted account is a guest; bounded; the room not found, only its rounds', async () => {
  const w = world(), [a, b] = await lobby(w), code = a.code; await play(a, b, '1101', '111'); await play(a, b, '1', '0');
  const before = w.get(`/duel/${code}/1`).body, at = JSON.parse(w.db.prepare('SELECT data FROM duel_cards WHERE round = 1').get().data); assert.deepEqual(Object.keys(at), ['p', 'r']); assert.deepEqual(at.p, ['u1', 'u2']); assert.ok(JSON.stringify(at).length < 400); assert.equal(at.r[0].t.t.length, 4);
  T += 40 * 60e3; w.duel.tick(); w.duel.sweep(); T += 31 * 864e5; w.duel.sweep(); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM duel_rooms').get().n, 0); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM duel_sets').get().n, 0); w.duel.rooms.clear();
  const after = w.get(`/duel/${code}/1`).body; assert.equal(textOf(embed(after)), textOf(embed(before))); assert.equal(embed(after).components[2].items[0].media.url, embed(before).components[2].items[0].media.url); assert.ok(!after.includes('#/rush/' + code), 'no room to go to'); assert.ok(after.includes('href="https://tinue.me/#/rush"'));
  assert.match(textOf(embed(w.get('/duel/' + code).body)), /1 – 0/); const v1 = versionOf(w.duel.glance(code, 1));
  w.db.exec("UPDATE users SET name = 'Anna' WHERE id = 1; DELETE FROM users WHERE id = 2"); assert.match(textOf(embed(w.get(`/duel/${code}/1`).body)), /^## Anna 3 – 3 Guest/); assert.notEqual(versionOf(w.duel.glance(code, 1)), v1, 'another picture'); assert.equal(w.get(`/duel/${code}/1.png?v=${versionOf(w.duel.glance(code, 1))}`).headers['cache-control'], 'public, max-age=86400, immutable'); assert.equal(w.get(`/duel/${code}/1.png?v=${v1}`).headers['cache-control'], 'public, max-age=60');
  w.db.prepare('WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 20050) INSERT INTO duel_cards SELECT printf(\'%016d\', i), 1, ?, \'{}\' FROM k').run(T + 1); w.duel.sweep(); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM duel_cards').get().n, 20000);
  assert.equal(w.get('/duel/0000000000000100/1').status, 200, 'a row nobody can read is no card'); T += 366 * 864e5; w.duel.sweep(); assert.equal(w.db.prepare('SELECT COUNT(*) n FROM duel_cards').get().n, 0); w.close();
});
await test('who left in the end can\'t write another result into the link: not before the rematch, not after', async () => {
  const w = world(), [a, b] = await lobby(w), P = `/duel/${a.code}/1`; await go(a, b); T += 40e3; await a.prog('10'); await b.prog('11111'); await a.op('leave', { p: { round: 1, began: true, marks: '10', combo: 1, left: 1e5, timing: timing('10') } }); await b.prog('11111', { end: true }); assert.equal(b.s.card, true);
  const was = w.get(P).body, fake = { round: 1, mode: 'rush', size: 6, puzzles: JSON.parse(w.db.prepare('SELECT puzzles FROM duel_sets WHERE round = 1').get().puzzles).map((p) => ({ id: p.id, solved: true, ms: 500 })) }; assert.match(textOf(embed(was)), /1 – 5 Ben/);
  await a.poll(); await go(a, b); assert.equal((await a.result(fake)).code, 200); assert.equal(textOf(embed(w.get(P).body)), textOf(embed(was))); assert.equal(versionOf(w.duel.glance(a.code, 1)), embed(was).components[2].items[0].media.url.slice(-12)); w.close();
});
await test('a result that comes in the round after changes no earlier round\'s card; a restart in mid-duel; the switch off', async () => {
  const w = world(), [a, b] = await lobby(w), code = a.code; await go(a, b); T += 60e3; await a.prog('11'); const set = JSON.parse(w.db.prepare('SELECT puzzles FROM duel_sets').get().puzzles);
  for (let k = 0; k < 3; k++) { T += 10e3; await a.poll(); } await a.prog('11', { end: true }); for (let k = 0; k < 30; k++) { T += 10e3; await a.poll(); w.duel.tick(); }
  await a.poll(); b.n = 99; await b.poll(); await go(a, b); assert.equal(a.s.round, 2); assert.match(textOf(embed(w.get(`/duel/${code}/1`).body)), /Ann\\_1 2 – 0 Ben/, 'over for both');
  const before = w.db.prepare('SELECT data FROM duel_cards').get().data;
  const rows = [...'110'].map((m, i) => ({ id: set[i].id, solved: m === '1', ms: 2000, combo: 0 })); await b.result({ mode: 'rush', size: 6, score: 2, moves: 3, errors: 1, bestCombo: 2, units: 2, ms: 180e3, paused: 0, build: 7, puzzles: rows, playedAt: T, round: 1 });
  assert.equal(w.db.prepare('SELECT over FROM duel_results WHERE round = 1 AND seat = 1').get().over, 'done', 'its row is'); assert.equal(w.db.prepare('SELECT data FROM duel_cards').get().data, before); assert.match(textOf(embed(w.get(`/duel/${code}/1`).body)), /2 – 0/);
  w.duel.flush(); const w2 = world({ file: w.file, on: false }); assert.equal(w2.duel.rooms.size, 0); assert.match(textOf(embed(w2.get(`/duel/${code}/1`).body)), /2 – 0/); assert.equal(w2.duel.glance(code).state, 'on'); assert.equal(w2.duel.rooms.size, 0, 'looking loads nothing'); w2.close(); w.close();
  const x = world(), c = x.player('a', 1); await c.op('create'); const y = world({ file: x.file, on: false }); assert.equal(y.duel.glance(c.code), null); y.close();
  await c.op('leave'); assert.equal(x.duel.glance(c.code), null, 'cancelled'); const d = x.player('c', 3); await d.op('create'); T += 31 * 60e3; assert.equal(x.duel.glance(d.code), null, 'expired, settled or not'); x.close();
});
await test('unknown, malformed, over the limit: the general card, 200, never an error, never a lookup for a thing that is no code; HEAD; pictures', async () => {
  const w = world(), a = w.player('a', 1); await a.op('create'); const code = a.code;
  for (const p of ['/duel', '/duel/', '/duel/x', '/duel/' + 'x'.repeat(16), `/duel/${code}/0`, `/duel/${code}/1/2`, `/duel/${code}/9999`, '/duel/%00', '/duel/' + code + '/99', '/duel/<script>']) {
    const r = w.get(p); assert.equal(r.status, 200, p); assert.equal(textOf(valid(embed(r.body))), '## tinue Rush\n-# Tak puzzles against the clock.', p); assert.ok(!r.body.includes('script>"') && !r.body.includes('Ann'), p); assert.equal(meta(r.body, 'robots'), 'noindex'); assert.equal(meta(r.body, 'referrer'), 'no-referrer'); assert.equal(r.headers['x-robots-tag'], 'noindex'); assert.equal(r.headers['referrer-policy'], 'no-referrer'); assert.equal(r.headers['set-cookie'], undefined); }
  for (const p of ['/duel/' + 'x'.repeat(16) + '.png', `/duel/${code}/7.png`, '/duel/x.png']) if (/\.png$/.test(p)) { const r = w.get(p); assert.ok(r.status === 302 && r.headers.location === 'https://tinue.me/og.png' || r.status === 200 && p === '/duel/x.png', p); }
  const g = w.get(`/duel/${code}`), h = w.get(`/duel/${code}`, { method: 'HEAD' }); assert.equal(h.body, undefined); assert.deepEqual(h.headers, g.headers); assert.equal(+g.headers['content-length'], Buffer.byteLength(g.body));
  const url = new URL(embed(g.body).components.find((x) => x.type === 12).items[0].media.url), pic = w.get(url.pathname + url.search); assert.equal(pic.headers['cache-control'], 'public, max-age=3600, immutable'); assert.equal(pic.headers['content-type'], 'image/png'); assert.equal(w.get(url.pathname).headers['cache-control'], 'public, max-age=60'); assert.equal(w.get(url.pathname + '?v=no').headers['cache-control'], 'public, max-age=60'); const p = png(pic.body); assert.deepEqual([p.w, p.h], [WIDTH, INVITE_H]);
  assert.equal(w.draws(), 1, 'drawn once'); const hp = w.get(url.pathname + url.search, { method: 'HEAD' }); assert.equal(+hp.headers['content-length'], pic.body.length); assert.equal(hp.body, undefined);
  const beta = w.get('/beta/duel/' + code); assert.ok(beta.body.includes(`https://tinue.me/beta/#/rush/${code}`)); assert.ok(beta.body.includes(`https://tinue.me/beta/duel/${code}.png?v=`)); assert.equal(meta(w.get('/beta/duel/zz').body, 'og:image'), 'https://tinue.me/og.png');
  for (let i = 0; i < 400; i++) w.get(`/duel/${code}`, { ip: 'flood' }); const over = w.get(`/duel/${code}`, { ip: 'flood' }); assert.equal(over.status, 200); assert.equal(meta(over.body, 'og:title'), 'tinue Rush'); assert.equal(over.headers['cache-control'], 'no-store'); assert.equal(meta(w.get(`/duel/${code}`, { ip: 'discord' }).body, 'og:title'), 'Ann_1 wants a duel', 'others are not refused');
  // pictures drawn per client: refused ones are the general picture; what is kept is bounded
  let no = 0; for (let i = 0; i < 80; i++) { w.db.prepare('UPDATE users SET name = ? WHERE id = 1').run('N' + i); const r = w.get(`/duel/${code}.png`, { ip: 'draw' }); if (r.status === 302) { no++; assert.equal(r.headers['cache-control'], 'no-store'); } } assert.equal(no, 20); assert.equal(w.get(`/duel/${code}.png`, { ip: 'discord' }).status, 200);
  for (let i = 0; i < 250; i++) { w.db.prepare('UPDATE users SET name = ? WHERE id = 1').run('M' + i); w.get(`/duel/${code}.png`, { ip: 'i' + (i >> 4) }); } assert.ok(w.cards.stats().pngs <= 200 && w.cards.stats().held <= 16e6);
  w.close();
});
await test('worst names: the embed parses, is under its limit, shows the name as it is and tells nobody; the tags too', () => {
  const evil = ['</script><script>alert(1)</script>', '@everyone <@1> <@&2> [x](http://y)', '*_~`|>#-' .repeat(4), '\u2028\u2029"\\\u0000', '𝔘𝔫𝔦'.repeat(20), '😀'.repeat(40), 'W'.repeat(20), '<'.repeat(200)];
  const run = (marks) => ({ marks, combo: 20000, over: 'left', never: true, score: 100, errors: 100 });
  for (const x of evil) for (const g of [{ state: 'wait', code: 'x'.repeat(16), open: true, names: [x, null] }, { state: 'on', code: 'x'.repeat(16), open: true, names: [x, x], rounds: [50, 50, 50] }, { state: 'final', code: 'x'.repeat(16), open: true, round: 50, names: [x, x], runs: [run('1'), run('0')], rounds: [50, 50, 50] }]) {
    const html = duelPage(g, { base: 'https://tinue.me/beta/', code: g.code, round: g.round ?? null }), c = valid(embed(html)), t = textOf(c);
    assert.ok(!/[^\\]@(?!\u200b)/.test(t) && !/<@|<#|<:/.test(t), t); assert.equal(html.match(/<script/g).length, 2, x); assert.ok(!/\u2028|\u2029/.test(html.slice(html.indexOf('component-embed'), html.indexOf('</head>'))));
    assert.ok(Buffer.byteLength(meta(html, 'og:title').replace(/&(?:amp|lt|gt|quot|#39);/g, 'x')) <= 70); assert.ok(Buffer.byteLength(meta(html, 'og:description')) <= 700); assert.match(meta(html, 'theme-color'), /^#[0-9a-f]{6}$/); assert.equal(meta(html, 'twitter:card'), 'summary_large_image'); assert.equal(meta(html, 'og:image:width'), '1200'); assert.ok(meta(html, 'og:image:alt')); assert.equal(meta(html, 'og:site_name'), 'tinue');
    const b = duelPng({ names: g.names, runs: null }); assert.equal(png(b).w, WIDTH);
  }
  const w = { big: '## ' + 'é'.repeat(300), lines: ['x'.repeat(1500)], color: [1, 2, 3] }; assert.equal(JSON.parse(component(w, { url: 'https://t/', image: 'https://t/a.png', alt: 'y'.repeat(2500), site: 's' })).component.components.length, 4, 'the description first'); assert.equal(JSON.parse(component({ ...w, lines: ['x'.repeat(2900)] }, { url: 'https://t/', image: 'https://t/a.png', alt: '', site: 's' })).component.components.length, 3); assert.equal(component({ ...w, big: 'z'.repeat(JSON_MAX) }, { url: 'u', image: 'i', alt: '', site: 's' }), null);
});
await test('the picture: its size, the lanes where the result page has them, shades, a miss, what is left empty; every kind of run; quick and small', () => {
  const marks = '1'.repeat(10) + '0' + '1'.repeat(3), run = (m, e = 60e3) => ({ marks: m, combo: 9, over: 'done', timing: timing(m, e), score: ones(m), errors: m.length - ones(m) });
  const a = run(marks), b = run('11', 30e3), p = png(duelPng({ names: ['Ann', 'Ben'], runs: [a, b] })), x = (t) => Math.round(44 + 1112 * t / 60e3);
  assert.deepEqual(p.at(0, 0), [22, 21, 18]); assert.deepEqual(p.at(x(50e3), 450), [29, 28, 25], 'no time played: empty'); assert.deepEqual(p.at(x(50e3), 530), [29, 28, 25]);
  const S0 = p.at(x(2e3), 450), S1 = p.at(x(16e3), 450); assert.ok(S0[2] > 80 && S1[2] > S0[2] + 20, 'brighter: longer combo ' + S0 + ' ' + S1); assert.deepEqual(p.at(x(22e3), 420), [42, 28, 27], 'a miss'); assert.deepEqual(p.at(x(22e3), 482), [236, 122, 116], 'its line'); const o = p.at(x(2e3), 530); assert.ok(o[0] > o[2] + 30, 'the other is amber');
  assert.ok(Array.from({ length: 200 }, (_, i) => p.at(44 + i, 130)).some((c) => c[2] === 240 && c[0] === 90), 'a score in blue'); assert.ok(Array.from({ length: 200 }, (_, i) => p.at(1155 - i, 130)).some((c) => c[0] === 224 && c[2] === 58), 'and amber');
  // before a result: a row of the felt board under the names; the other's stones only once they have joined
  const wait = png(duelPng({ names: ['Ann', null], runs: null })), on = png(duelPng({ names: ['Ann', 'Ben'], runs: null }));
  assert.deepEqual([wait.w, wait.h, on.w, on.h], [WIDTH, INVITE_H, WIDTH, INVITE_H]); const felt = [74, 103, 97], white = [236, 231, 219], black = [21, 27, 26];
  assert.deepEqual([wait.at(75, 265), on.at(75, 265)], [white, white]); for (const x of [825, 1125]) assert.deepEqual([wait.at(x, 265), on.at(x, 265)], [felt, black], 'nobody there yet');
  assert.deepEqual([wait.at(900, 127), on.at(900, 127), on.at(300, 127)], [[61, 58, 54], [224, 161, 58], [90, 167, 240]]);
  const none = (m) => ({ marks: m, combo: 0, over: 'done', score: ones(m), errors: m.length - ones(m) }), long = run('1'.repeat(100), 1.2e6);
  for (const runs of [[none(''), none('')], [none('110'), run('11')], [none('0'), none('0')], [long, long], [{ ...none(''), over: 'left', never: true }, run('1')], [run('1'), { ...none('1'), timing: { s: 5, t: 'x' } }], [{ ...run('1'), timing: { s: 0, t: [[1.2e6, 0, 1]], e: 1.2e6 } }, none('')]]) assert.equal(png(duelPng({ names: ['a', 'b'], runs })).h, HEIGHT);
  // both lines are seen where they coincide; a tie decided on mistakes: the winner's over, and said
  const blues = (c) => c[2] > c[0] + 60 && c[2] > 150, ambers = (c) => c[0] > c[2] + 60 && c[0] > 150;
  for (const runs of [[run(''), run('')], [none('110'), none('110')], [run('111'), run('111')]]) { const q = png(duelPng({ names: ['a', 'b'], runs })); let c = 0; for (let X = 60; X < 1100; X += 20) { const col = Array.from({ length: 400 }, (_, i) => q.at(X, 205 + i)).slice(0, runs[0].timing ? 200 : 390); if (col.some(blues) && col.some(ambers)) c++; } assert.ok(c > 12, 'both: ' + c); }
  { const g = { state: 'final', code: 'x'.repeat(16), open: true, round: 1, names: ['Ann', 'Ben'], runs: [none('1100'), none('110')], rounds: [0, 1, 0] }, e = embed(duelPage(g, { base: 'https://tinue.me/', code: g.code, round: 1 })); assert.match(textOf(e), /Decided on mistakes 2–1/); assert.equal(e.accent_color, 0xe0a13a);
    const q = png(duelPng(g)); const col = Array.from({ length: 380 }, (_, i) => q.at(100, 205 + i)), up = col.findIndex((c) => blues(c) || ambers(c)); assert.ok(ambers(col[up]), 'the winner\'s line over'); }
  const t0 = performance.now(); for (let i = 0; i < 10; i++) duelPng({ names: ['Ann', 'Ben'], runs: [long, run(marks)] }); const ms = (performance.now() - t0) / 10; console.log(`   (${ms.toFixed(1)} ms)`); assert.ok(ms < 150, ms); // (under 50 here; room for a busy machine)
  assert.ok(duelPng({ names: ['Ann', 'Ben'], runs: [long, long] }).length < 300e3);
  assert.ok(textWidth('W'.repeat(20), 52) > 500 && textWidth(fit('W'.repeat(20), 500, 52, 34).text, 34) <= 500); assert.equal(textWidth('é', 50), textWidth('e', 50)); assert.equal(textWidth('漢', 50), textWidth('?', 50)); assert.equal(fit('Ann', 500, 52, 34).px, 52);
  const font = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/font/open-sans-bold.json'), 'utf8')); for (let c = 32; c < 127; c++) assert.ok(font.glyphs[String.fromCharCode(c)], String.fromCharCode(c)); assert.match(fs.readFileSync(path.join(ROOT, 'server/font/OFL.txt'), 'utf8'), /SIL OPEN FONT LICENSE Version 1\.1/);
});
await test('the real server: addresses, HEAD, POST, no cookie; the code in no log, however it is written; old links are the page\'s', async () => {
  const db = path.join(dir, 't.db'); fs.copyFileSync(schema, db); const child = await S.boot(db, { TINUE_CONTEST: '1', TINUE_ORIGINS: 'https://tinue.me', TINUE_SITE: 'https://tinue.me/' });
  const made = await (await fetch(S.base + '/api/rush/duel', { method: 'POST', body: JSON.stringify({ op: 'create', page: 'pagepage1', guest: { gid: 'a'.repeat(32) } }) })).json(), code = made.code;
  const raw = (p, method = 'GET', headers = {}) => new Promise((ok, no) => { const r = http.request({ port: S.PORT, host: '127.0.0.1', path: p, method, headers }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c) })); }); r.on('error', no); r.end(); });
  const page = await raw('/duel/' + code, 'GET', { host: 'evil.example', cookie: 'tinue_token=' + 'a'.repeat(48), 'user-agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' }); assert.equal(page.status, 200); assert.equal(page.headers['content-type'], 'text/html; charset=utf-8'); assert.equal(page.headers['set-cookie'], undefined); assert.ok(!page.body.includes('evil')); assert.equal(textOf(valid(embed(page.body.toString()))), '## Guest wants a duel');
  const pic = await raw(`/duel/${code}.png`); assert.equal(png(pic.body).w, 1200); const head = await raw(`/duel/${code}.png`, 'HEAD'); assert.equal(head.status, 200); assert.equal(head.body.length, 0); assert.equal(+head.headers['content-length'], pic.body.length);
  assert.equal((await raw('/duel/' + code, 'POST')).status, 404); assert.equal((await raw('/duels')).status, 404); assert.equal((await raw('/duel.js')).status, 200);
  for (const p of [`/duel/${code}/1?x=1`, `/duel/${code}/1.png?v=abc`, '/beta/duel/' + code, '/%64uel/' + code, '//duel/' + code, '/duel%2f' + code, '/x/../duel/' + code, '/DUEL/' + code, '/duel\\' + code, '/duel/%zz' + code, `http://h/duel/${code}`, '/duel;' + code, '/%2564uel/' + code, '/?u=/duel/' + code, '/api/leaderboard?x=/duel/' + code, '/api/leaderboard?x=%2Fduel%2F' + code, '/api/duel/' + code]) await raw(p).catch(() => {});
  for (const p of ['/api/leaderboard?x=/duel/', '/duel/../api/leaderboard', '/p/zz?y=/duel', '/api/duel/zz']) await raw(p); await raw('/api/state?z=/duel', 'POST');
  await S.stop(child);
  const log = fs.readFileSync(path.join(dir, 'access.log'), 'utf8'); for (const x of ['GET /api/leaderboard?x=/duel/ 200', 'GET /api/leaderboard 200', 'GET /p/zz?y=/duel ', 'GET /api/duel/zz 404', 'POST /api/state?z=/duel ', 'GET /api/leaderboard?x=/duel/* 200']) assert.ok(log.includes(x), 'an API request is logged as itself: ' + x); assert.ok(!log.includes(code), log.split('\n').find((l) => l.includes(code))); assert.ok(log.includes('GET /duel/* 200') && log.includes('/beta/duel/* 200') && log.includes('POST /api/rush/duel 200')); assert.ok(!(child.out() + child.err()).includes(code));
  const dev = await S.boot(db, { TINUE_CONTEST: '1' }), d = await (await fetch(S.base + '/duel/' + code)).text(); assert.ok(d.includes(`location.replace("${S.base}/#/rush/${code}")`), 'a dev server sends to itself'); await S.stop(dev);
});
await test('the page: the new address where the host has it, the old elsewhere; Share on a final result; Caddy hands the routes on; the names of them', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/duel.js'), 'utf8'), f = /const cards = \(\) => (\{.*\});\nconst link = (.*);\n/.exec(src); assert.ok(f);
  const at = (api, origin, base, round) => new Function('window', 'location', 'K', 'C', `const cards = () => ${f[1]}; const link = ${f[2]}; return link(${round});`)({ TINUE_API: api }, { origin, hostname: new URL(origin).hostname }, { base: () => base }, { code: 'CODE' });
  assert.equal(at('https://api.tinue.me', 'https://tinue.me', '/', 0), 'https://tinue.me/duel/CODE'); assert.equal(at('https://api.tinue.me', 'https://tinue.me', '/beta/', 3), 'https://tinue.me/beta/duel/CODE/3'); assert.equal(at('', 'http://localhost:8642', '/', 1), 'http://localhost:8642/duel/CODE/1'); assert.equal(at('https://tinue-api.shydrie.xyz', 'https://shydrie.xyz', '/tinue/', 0), 'https://shydrie.xyz/tinue/#/rush/CODE'); assert.equal(at('nonsense', 'https://x.y', '/', 0), 'https://x.y/#/rush/CODE');
  assert.match(src, /\$\('#duel-share'\)\.disabled = !s\.card;/);
  for (const [f_, re] of [['tinue.me', /@duel path \/duel\/\* \/beta\/duel\/\*\n\thandle @duel \{\n\t\timport upstream\n\t\}\n\thandle_path/], ['api.tinue.me', /@api path \/api \/api\/\* \/p\/\* \/duel\/\* \/beta\/duel\/\*/]]) assert.match(fs.readFileSync(path.join(ROOT, `ops/caddy/${f_}.caddy`), 'utf8'), re);
  for (const [p, y] of [['/duel', true], ['/duel/x', true], ['/beta/duel/x', true], ['/duel.js', false], ['/duels/x', false], ['/api/rush/duel', false]]) assert.equal(isDuelPath(p), y, p);
});

for (const d of opened) d.stop();
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED, ${n} passed` : `all ${n} passed`);
process.exit(failed ? 1 : 0);
