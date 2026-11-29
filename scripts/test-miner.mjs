// The nightly miner (scripts/miner, ops/miner) with a fake engine: fetch, the known list, row checks, the engine driver,
// the turn rule, verification, the ledger under kills at every named point, poison games, starvation, sealing, the units.
//   node --no-warnings scripts/test-miner.mjs [name ...]       (temporary files under TMPDIR; port TINUE_TEST_PORT)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Game } from '../shared/tak.js';
import { makeConfig } from './miner/config.mjs';
import { cleanRow, eligible, getRow, openDump, validateDump } from './miner/dump.mjs';
import { exportKnown, gidOf, imagesOf, posOf, readKnown } from './miner/known.mjs';
import { Syntaks, Starved, view } from './miner/engine.mjs';
import { candidates, replay } from './miner/detect.mjs';
import { altOf, decide, pre0Of, shorterThan } from './miner/screen.mjs';
import { confirmKeys, gate8M, validateRow, verifyBatch } from './miner/verify.mjs';
import { nearFlat } from './miner/prove.mjs';
import { FLATTISH, ROAD1, preflight } from './miner/preflight.mjs';
import { mineGame } from './miner/one.mjs';
import { status } from './miner/mine.mjs';
import { Busy, State } from './miner/state.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), M = path.join(ROOT, 'scripts/miner');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'tinue-miner-')), PORT = +(process.env.TINUE_TEST_PORT || 8797);
const thaw = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) { fs.chmodSync(path.join(d, e.name), 0o750); thaw(path.join(d, e.name)); } };
process.on('exit', () => { try { thaw(T); fs.rmSync(T, { recursive: true, force: true }); } catch { /* left behind */ } });
let n = 0, failed = 0;
const only = process.argv.slice(2);
const test = async (name, f) => { if (only.length && !only.some((o) => name.includes(o))) return; const t0 = Date.now(); try { await f(); n++; console.log(`ok ${name} (${Date.now() - t0} ms)`); } catch (e) { failed++; console.log('FAIL', name, '\n ', e.stack); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => { for (let i = 0; i < 400; i++) { if (f()) return; await wait(25); } throw new Error('never: ' + what); };

// ---- a small world: a dump, a known list, a fake engine, a config
const SCHEMA = `CREATE TABLE games (id INTEGER PRIMARY KEY, date INT, size INT, player_white VARCHAR(20), player_black VARCHAR(20), notation TEXT, result VARCHAR(10), timertime INT DEFAULT 0, timerinc INT DEFAULT 0, rating_white int default 1000, rating_black int default 1000, unrated int default 0, tournament int default 0, komi int default 0, pieces int default -1, capstones int default -1, opening VARCHAR(20) DEFAULT 'swap')`;
const LAST = ['A1', 'B1', 'C6', 'F6', 'B5', 'C1', 'D6', 'A5', 'D1', 'B6', 'C5', 'E6'];
const GAME = (last, komi = 4) => ({ date: 1, size: 6, player_white: 'Ann', player_black: 'Bob', notation: `P A6,P A3,P B3,P E4,P C3,P E2,P D3,P D4,P E3,P ${last},P F3`, result: 'R-0', rating_white: 1600, rating_black: 1600, komi, pieces: 30, capstones: 1 });
const DULL = { ...GAME('A1'), notation: 'P A6,P A3,P B3,P E4,P C3,P E2', result: '0-1' };
function mkDump(file, games) {
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file); db.exec(SCHEMA);
  for (const g of games) { const k = Object.keys(g); db.prepare(`INSERT INTO games(${k.join(',')}) VALUES (${k.map(() => '?')})`).run(...Object.values(g)); }
  db.close(); return file;
}
const engineFile = (mode = 'ok') => { const f = path.join(T, `eng-${mode}.sh`); if (!fs.existsSync(f)) fs.writeFileSync(f, `#!/bin/sh\nexec '${process.execPath}' --no-warnings '${path.join(ROOT, 'scripts/lib/fake-syntaks.mjs')}' ${mode}\n`, { mode: 0o755 }); return f; };
const mkKnown = (f, rows = [['p5-1', 'x6/x6/x6/x6/x6/x6 1 1']], at = Date.now()) => fs.writeFileSync(f, `# tinue-known v1 ${new Date(at).toISOString()} ${new Date(at).toISOString()}\n${rows.map((r) => r.join('\t')).join('\n')}\n# end ${rows.length}\n`);
const fetched = (d, o = {}) => fs.writeFileSync(`${d}/raw/fetch.json`, JSON.stringify({ at: '', ok: true, okAt: new Date().toISOString(), ...o }));
let wn = 0;
function world({ games = [], engine = 'ok', conf = {}, known } = {}) {
  const d = path.join(T, 'w' + ++wn), o = { stateDir: `${d}/state`, rawDir: `${d}/raw`, batchDir: `${d}/batches`, known: `${d}/known.tsv`, offFile: `${d}/OFF`, syntaks: engineFile(engine), deepBin: '', knownMin: 1, minFreePct: 0, cursorBase: 1000, gameWall: 20, gameCpu: 20, dbCap: 1 << 24, ...conf };
  for (const x of ['', '/state', '/raw', '/batches', '/state/work']) fs.mkdirSync(d + x, { recursive: true });
  const file = `${d}/miner.json`; fs.writeFileSync(file, JSON.stringify(o));
  if (games.length) mkDump(`${d}/raw/games.db`, games.map((g, i) => ({ id: 1001 + i, ...g })));
  mkKnown(o.known, known);
  if (games.length) fetched(d);
  return { d, file, cfg: makeConfig(o), set: (p) => { Object.assign(o, p); fs.writeFileSync(file, JSON.stringify(o)); } };
}
const CLEAN = { PATH: process.env.PATH, TMPDIR: os.tmpdir() };
const mineP = (w, env = {}, args = []) => { const c = spawn(process.execPath, ['--no-warnings', path.join(M, 'mine.mjs'), '--config', w.file, '--allow-test-url', ...args], { env: { ...CLEAN, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; c.stdout.on('data', (x) => { out += x; }); c.stderr.on('data', (x) => { out += x; }); c.done = new Promise((r) => c.on('close', (code, sig) => r({ code, sig, out }))); return c; };
const mine = (w, env, args) => mineP(w, env, args).done;
const ledger = (w) => { const db = new DatabaseSync(`${w.d}/state/state.db`, { readOnly: true }); const r = db.prepare('SELECT id, state, tries, starved, error, batch, result FROM games ORDER BY id').all(); db.close(); return r; };
const stat = (w) => JSON.parse(fs.readFileSync(`${w.d}/state/status.json`, 'utf8'));
const batches = (w) => fs.readdirSync(`${w.d}/batches`).filter((f) => !f.startsWith('.')).sort();
const rowsOf = (w, sub = 'puzzles') => batches(w).flatMap((b) => { const p = `${w.d}/batches/${b}/${sub}`, f = sub === 'puzzles' ? fs.readdirSync(p).map((x) => `${p}/${x}`) : [p]; return f.flatMap((x) => fs.readFileSync(x, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))); });
const kidsOf = (w) => spawnSync('ps', ['-A', '-o', 'command='], { encoding: 'utf8' }).stdout.split('\n').some((l) => l.includes('one.mjs') && l.includes(w.d));
const orphans = (w) => spawnSync('ps', ['-A', '-o', 'command='], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(w.d)).length;
// every game once, no duplicate puzzle, every batch whole
function whole(w, ids, puzzles) {
  const l = ledger(w); assert.deepEqual(l.map((r) => r.id), ids); assert.ok(l.every((r) => r.state === 'done' && r.batch), JSON.stringify(l.map((r) => [r.id, r.state, r.error])));
  const g = rowsOf(w, 'games.jsonl').map((r) => r.gameId); assert.deepEqual(g.slice().sort((x, y) => x - y), ids); assert.equal(new Set(g).size, g.length);
  const p = rowsOf(w); assert.equal(new Set(p.map((r) => r.id)).size, p.length); assert.equal(p.length, puzzles);
  for (const b of batches(w)) assert.deepEqual(verifyBatch(`${w.d}/batches/${b}`, `${w.d}/raw/games.db`).bad, []);
}

// ---- config
await test('config: unknown keys, types and ranges refused; the shipped file loads', () => {
  for (const [o, re] of [[{ nope: 1 }, /unknown key nope/], [{ scan: { nodez: 1 } }, /unknown key scan.nodez/], [{ runSecs: '5' }, /must be a number/], [{ maxTries: 0 }, /out of range/], [{ maxTries: 1.5 }, /out of range/], [{ rawDir: 'x' }, /absolute/], [{ backlog: 'yes' }, /boolean/], [{ scan: null }, /not an object/], [[], /not an object/], [{ userAgent: 'a\r\nX: y' }, /control/]]) assert.throws(() => makeConfig(o), re);
  const c = makeConfig(JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/miner/miner.json'), 'utf8')));
  assert.equal(c.cursorBase, 880521); assert.equal(c.backlog, false); assert.equal(c.gate.nodes, 8e6); assert.ok(Object.isFrozen(c) && Object.isFrozen(c.alt));
  assert.throws(() => makeConfig({ ['__proto__x']: 1 }));
});

// ---- fetch
await test('fetch: conditional, caps, bad data, redirects, crashes; the old dump survives every failure', async () => {
  const w = world({ conf: { url: `http://127.0.0.1:${PORT}/g.gz`, fetchSecs: 10 } });
  const A = fs.readFileSync(mkDump(`${T}/a.db`, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => ({ id: 1000 + i, ...DULL })))), B = fs.readFileSync(mkDump(`${T}/b.db`, Array.from({ length: 12 }, (_, i) => ({ id: 1001 + i, ...DULL }))));
  const small = fs.readFileSync(mkDump(`${T}/c.db`, [{ id: 1001, ...DULL }]));
  const bad = (f) => { const file = `${T}/x.db`; mkDump(file, [{ id: 2000, ...DULL }]); const db = new DatabaseSync(file); f(db); db.close(); return fs.readFileSync(file); };
  const S = { body: zlib.gzipSync(A), status: 200, headers: { etag: '"one"', 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' }, seen: [], cond: true };
  const srv = http.createServer((q, r) => { S.seen.push(q.headers); if (S.cond && q.headers['if-none-match'] === S.headers.etag) { r.writeHead(304); return r.end(); } r.writeHead(S.status, S.headers); r.end(S.body); });
  await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));
  const fetchIt = (env = {}, args = []) => new Promise((res) => { const c = spawn(process.execPath, ['--no-warnings', path.join(M, 'fetch.mjs'), '--config', w.file, '--allow-test-url', ...args], { env: { ...CLEAN, ...env } }); c.on('close', (code, sig) => res({ code, sig, ...JSON.parse(fs.existsSync(`${w.d}/raw/fetch.json`) ? fs.readFileSync(`${w.d}/raw/fetch.json`, 'utf8') : '{}') })); });
  const now = () => fs.readFileSync(`${w.d}/raw/games.db`);
  try {
    let r = await fetchIt(); assert.equal(r.code, 0, r.error); assert.ok(r.changed); assert.ok(now().equals(A)); assert.equal(S.seen[0]['user-agent'], 'puzzle-miner/1'); assert.equal(S.seen[0]['if-none-match'], undefined);
    assert.deepEqual(fs.readdirSync(`${w.d}/raw`).sort(), ['fetch.json', 'games.db', 'meta.json']);
    r = await fetchIt(); assert.equal(r.code, 0); assert.equal(r.changed, false); assert.equal(S.seen[1]['if-none-match'], '"one"'); assert.ok(S.seen[1]['if-modified-since']);
    // every failure: exit 1, said so, the old file and its meta as they were, nothing left behind
    const fails = async (what, re, set, undo = () => {}) => { const keep = { ...S }; S.cond = false; set(); const x = await fetchIt(); Object.assign(S, keep); undo(); assert.equal(x.code, 1, what); assert.match(x.error, re, what); assert.ok(now().equals(A), what); assert.deepEqual(fs.readdirSync(`${w.d}/raw`).sort(), ['fetch.json', 'games.db', 'meta.json'], what); };
    await fails('truncated', /./, () => { S.body = zlib.gzipSync(B).subarray(0, 300); });
    await fails('trailing garbage', /./, () => { S.body = Buffer.concat([zlib.gzipSync(B), Buffer.from('garbage')]); });
    await fails('not gzip', /./, () => { S.body = Buffer.from('<html>'); });
    await fails('not sqlite', /not an SQLite/, () => { S.body = zlib.gzipSync('hello'.repeat(50)); });
    await fails('HTTP 500', /HTTP 500/, () => { S.status = 500; });
    await fails('redirect', /./, () => { S.status = 302; S.headers = { location: `http://127.0.0.1:${PORT}/other` }; });
    await fails('gz cap', /size cap/, () => { w.set({ gzCap: 100 }); }, () => w.set({ gzCap: 1 << 30 }));
    await fails('db cap (a gzip bomb)', /size cap/, () => { S.body = zlib.gzipSync(Buffer.alloc(1 << 25)); });
    await fails('content-length over the cap', /size cap/, () => { w.set({ gzCap: 100 }); S.headers = { 'content-length': String(S.body.length) }; }, () => w.set({ gzCap: 1 << 30 }));
    await fails('content-encoding', /content-encoding/, () => { S.headers = { 'content-encoding': 'gzip' }; });
    await fails('a view', /plain table/, () => { S.body = zlib.gzipSync(bad((db) => db.exec('ALTER TABLE games RENAME TO g; CREATE VIEW games AS SELECT * FROM g'))); });
    await fails('a virtual table', /plain table/, () => { S.body = zlib.gzipSync(bad((db) => db.exec('DROP TABLE games; CREATE VIRTUAL TABLE games USING fts5(id, notation)'))); });
    await fails('a trigger', /triggers/, () => { S.body = zlib.gzipSync(bad((db) => db.exec('CREATE TRIGGER t AFTER INSERT ON games BEGIN SELECT 1; END'))); });
    await fails('a lost column', /no column/, () => { S.body = zlib.gzipSync(bad((db) => db.exec('ALTER TABLE games RENAME COLUMN komi TO k'))); });
    await fails('empty', /empty/, () => { S.body = zlib.gzipSync(bad((db) => db.exec('DELETE FROM games'))); });
    await fails('damaged pages', /./, () => { const x = Buffer.from(B); x.fill(0xff, 4096, 4096 + 2000); S.body = zlib.gzipSync(x); });
    await fails('shrunk', /shrank/, () => { S.body = zlib.gzipSync(small); });
    { // a WAL-format file is read like any other, and leaves no -wal or -shm
      const f = `${T}/wal.db`; mkDump(f, Array.from({ length: 11 }, (_, i) => ({ id: 1001 + i, ...DULL }))); const db = new DatabaseSync(f); db.exec('PRAGMA journal_mode=WAL; UPDATE games SET date = 2; PRAGMA wal_checkpoint(TRUNCATE)'); const b = fs.readFileSync(f); db.close();
      assert.equal(b[18], 2); fs.writeFileSync(`${T}/wal2.db`, b); assert.equal(validateDump(`${T}/wal2.db`).count, 11); assert.ok(!fs.existsSync(`${T}/wal2.db-shm`) && !fs.existsSync(`${T}/wal2.db-wal`));
    }
    // a crash between the two renames: the next night fetches unconditionally
    S.body = zlib.gzipSync(B); S.headers = { etag: '"two"' };
    r = await fetchIt({ MINER_FAILPOINT: 'fetch-renamed' }); assert.equal(r.sig, 'SIGKILL'); assert.ok(now().equals(B));
    const k = S.seen.length; r = await fetchIt(); assert.equal(r.code, 0, r.error); assert.equal(S.seen[k]['if-none-match'], undefined); assert.ok(r.changed);
    S.body = zlib.gzipSync(small); S.headers = { etag: '"three"' }; r = await fetchIt({}, ['--accept-shrink']); assert.equal(r.code, 0, r.error); assert.ok(now().equals(small));
    fs.writeFileSync(w.cfg.offFile, ''); const seen = S.seen.length; assert.equal((await fetchIt()).code, 0); assert.equal(S.seen.length, seen); fs.rmSync(w.cfg.offFile);
    w.set({ url: 'http://example.invalid/x' }); r = await fetchIt(); assert.equal(r.code, 1); assert.match(r.error, /https/);
  } finally { srv.closeAllConnections(); srv.close(); }
});

// ---- known
await test('known: whole, fresh and long enough, or refused; the exporter reads id and tps only and writes nothing else', () => {
  const w = world(), f = `${w.d}/src/b.db`, out = `${w.d}/k.tsv`, tps = 'x6/x6/x6/x6/x6/x6 1 1';
  fs.mkdirSync(path.dirname(f));
  const db = new DatabaseSync(f); db.exec('CREATE TABLE puzzles(id TEXT PRIMARY KEY, tps TEXT, secret TEXT); CREATE TABLE users(k TEXT)'); db.prepare('INSERT INTO puzzles VALUES (?, ?, ?)').run('ps12', tps, 'SECRET'); db.prepare('INSERT INTO puzzles VALUES (?, ?, ?)').run('pc900-14', tps + '1', 'SECRET'); db.close();
  const before = fs.readFileSync(f); fs.chmodSync(path.dirname(f), 0o550);
  assert.equal(exportKnown({ db: f, out }), 2);
  fs.chmodSync(path.dirname(f), 0o750);
  assert.ok(fs.readFileSync(f).equals(before)); assert.deepEqual(fs.readdirSync(path.dirname(f)), ['b.db']); assert.doesNotMatch(fs.readFileSync(out, 'utf8'), /SECRET/); assert.equal(fs.statSync(out).mode & 0o777, 0o640);
  const k = readKnown(out, w.cfg); assert.equal(k.count, 2); assert.ok(k.tps.has(tps) && k.pos.has(posOf(tps)) && k.gids.has(12) && k.gids.has(900));
  const src = fs.readFileSync(path.join(M, 'known.mjs'), 'utf8'); assert.deepEqual(src.match(/'(SELECT|INSERT|UPDATE|DELETE)[^']*'/g), ["'SELECT id, tps FROM puzzles'"]);
  assert.throws(() => exportKnown({ db: f, out, now: Date.now() + 27 * 3600e3 }), /too old/);
  const e = new DatabaseSync(f); e.exec("INSERT INTO puzzles VALUES ('bad id', 'x', '')"); e.close(); const keep = fs.readFileSync(out); assert.throws(() => exportKnown({ db: f, out }), /bad id/); assert.ok(fs.readFileSync(out).equals(keep));
  const z = new DatabaseSync(f); z.exec('DELETE FROM puzzles'); z.close(); assert.throws(() => exportKnown({ db: f, out }), /no puzzles/);
  const v = new DatabaseSync(f); v.exec("PRAGMA journal_mode=WAL; INSERT INTO puzzles VALUES ('p1', 'x', '')"); v.close(); assert.throws(() => exportKnown({ db: f, out }), /WAL/);
  const t = fs.readFileSync(out, 'utf8');
  for (const [x, re] of [[t.slice(0, -20), /not whole/], [t.replace('# end 2', '# end 3'), /wrong count/], [t.replace('v1', 'v2'), /not whole/], ['', /not whole/], [t.replace('ps12\t', 'ps12 '), /bad line/]]) { fs.writeFileSync(out, x); assert.throws(() => readKnown(out, w.cfg), re); }
  fs.writeFileSync(out, t); assert.throws(() => readKnown(out, w.cfg, Date.now() + 100 * 3600e3), /too old/); assert.throws(() => readKnown(out, makeConfig({ knownMin: 10 })), /too short/); assert.throws(() => readKnown(out, w.cfg, Date.now() - 5 * 3600e3), /too old/);
  for (const [id, g] of [['p654631', 654631], ['ps1', 1], ['pc77-12', 77], ['pdg5-3', 5], ['psn9', 9], ['deep1', null], ['p1-', null], ['x1', null]]) assert.equal(gidOf(id), g, id);
});

// ---- select
await test('select: each filter; rows checked value by value', () => {
  const B = GAME('A1'), vary = [{ size: 5 }, { unrated: 1 }, { opening: 'no-swap' }, { pieces: 40 }, { capstones: 2 }, { result: '0-0' }, { player_white: 'Guest12' }, { player_black: 'guest7' }, { rating_white: 1499 }, { rating_black: 900 }, { notation: '' }];
  const w = world({ games: [B, ...vary.map((v) => ({ ...B, ...v })), { ...B, pieces: -1, capstones: -1 }, { ...B, result: '1/2-1/2' }] }), d = openDump(w.cfg);
  const ids = eligible(d.db, w.cfg).map((r) => r.id); assert.deepEqual(ids, [1001, 1001 + vary.length + 1, 1001 + vary.length + 2]);
  assert.deepEqual(eligible(d.db, makeConfig({ cursorBase: 1001 }), { backlog: true }).map((r) => r.id), [1001]); d.db.close();
  const ok = { id: 5, ...B }, cfg = w.cfg; assert.equal(cleanRow(ok, cfg).komi, 4);
  for (const [v, re] of [[{ notation: 'M A1 A3 2' }, /spread/], [{ notation: 'M A1 A1 1' }, /spread/], [{ notation: 'M A1 B2 1' }, /spread/], [{ notation: 'M A1 A4 3 3 1' }, /spread/], [{ notation: 'P G1' }, /move/], [{ notation: 'P A1 X' }, /move/], [{ notation: 'P A1;DROP' }, /move/], [{ notation: 7 }, /notation/], [{ notation: 'P A1,'.repeat(9999) }, /notation/], [{ notation: Array(700).fill('P A1').join() }, /too many/],
    [{ komi: 9 }, /komi range/], [{ komi: 0.5 }, /komi/], [{ komi: null }, /komi/], [{ id: 'x' }, /id/], [{ id: -1 }, /id/], [{ date: 'x' }, /date/], [{ rating_white: 99999 }, /rating/], [{ player_white: 5 }, /name/], [{ result: '<b>' }, /result/]]) assert.throws(() => cleanRow({ ...ok, ...v }, cfg), re, JSON.stringify(v).slice(0, 60));
  assert.throws(() => cleanRow(undefined, cfg), /missing/);
  assert.equal(cleanRow({ ...ok, player_white: 'a\u0000‮\n' + 'x'.repeat(99) }, cfg).player_white, 'a' + 'x'.repeat(39));
  assert.throws(() => replay(cleanRow({ ...ok, notation: 'P A1,P A1' }, cfg)), /illegal move/); assert.throws(() => replay(cleanRow({ ...ok, notation: ok.notation + ',P B6' }, cfg)), /after the end/);
});

// ---- engine
await test('engine: timeouts, death, garbage, bounds, an excluded answer, illegal moves refused before sending', async () => {
  const eng = async (mode, o = {}) => { const e = new Syntaks({ bin: engineFile(mode), hash: 64, cwd: T, ...o }); await e.init(); return e; };
  let e = await eng('ok'), r = await e.search(ROAD1, 4, 100);
  assert.equal(r.mate, 1); assert.equal(r.p, 1); assert.equal(view(r, true), 1); assert.equal(view(r, false), 0);
  r = await e.search(ROAD1, 4, 100, { exclude: ['f4', 'Cf4'] }); assert.equal(r.mate, null); assert.equal(r.p, 0.48); assert.equal(view(r, false), 0.52);
  for (const x of [{ exclude: ['f9'] }, { exclude: ['a4'] }, { searchmoves: ['a1; quit'] }, { exclude: ['a1\nquit'] }]) await assert.rejects(e.search(ROAD1, 4, 100, x));
  await assert.rejects(e.search('x2,2,x3/x,2,x4/1,1,1,1,1,1/x3,2,x2/x2,2,x3/x6 2 7', 4, 100), /finished/); await assert.rejects(e.search(ROAD1.replace('x6 1', 'x3,x3 1'), 4, 100), /canonical/);
  const g = Game.fromTPS(ROAD1); await assert.rejects(e.search(ROAD1, 4, 100, { exclude: g.legalMoves().map((m) => g.moveToPTN(m)) }), /no move left/);
  e.kill(); await assert.rejects(e.search(ROAD1, 4, 100), /engine/);
  e = await eng('dead'); await assert.rejects(e.search(ROAD1, 4, 100), /exited/);
  e = await eng('hang', { graceMs: 1500 }); await assert.rejects(e.search(ROAD1, 4, 100), Starved); assert.ok(e.dead);
  e = await eng('garbage'); await assert.rejects(e.search(ROAD1, 4, 100), /unreadable/); e.kill();
  e = await eng('bound'); r = await e.search(FLATTISH, 4, 100); assert.equal(r.exact, false); assert.equal(r.p, null); assert.equal(view(r, true), null); e.kill();
  e = await eng('excluded'); await assert.rejects(e.search(ROAD1, 4, 100, { exclude: ['f4'] }), /exclBug/); e.kill();
  await assert.rejects(eng('nooption'), /no option HumanWDL/); await assert.rejects(new Syntaks({ bin: '/nonexistent', hash: 64, cwd: T }).init(), /engine/);
  for (const [m, re] of [['noexclude', /excludemoves|exclBug/], ['nosearchmoves', /searchmoves|exclBug/], ['hang', /timeout/]]) { const w = world({ engine: m }); if (m !== 'hang') await assert.rejects(preflight(w.cfg), re, m); }
  const w = world(), st = new State(w.cfg); assert.equal((await preflight(w.cfg, st)).warnings.length, 1); assert.equal((await preflight(w.cfg, st)).warnings.length, 0);
  st.run("UPDATE meta SET v = '{}' WHERE k LIKE 'golden:%'"); await assert.rejects(preflight(w.cfg, st), /another answer/); st.close();
});

// ---- detect and screen
await test('detect: both triggers, the gate, unknown evaluations', () => {
  const c = makeConfig({}), x = (p) => candidates([null, null, ...p], c).map((k) => [k.ply, k.trig]);
  assert.deepEqual(x([0.5, 0.9, 0.2]), [[3, 'AB']]); assert.deepEqual(x([0.6, 0.6, 0.2]), [[3, 'B']]); assert.deepEqual(x([0.6, 0.69, 0.5]), []); assert.deepEqual(x([0.2, 0.99]), []); assert.deepEqual(x([0.3, 1]), [[3, 'A']]);
  assert.deepEqual(x([null, 0.9]), []); assert.deepEqual(x([0.5, null, 0.9]), []); assert.deepEqual(x([0.5, 0.9, null]), [[3, 'A']]);
});
await test('screen: the rule; unknowns fail closed; slower wins; no move left; komi 0 at komi 2, with real komi near a flat ending', async () => {
  const c = makeConfig({}), D = (o) => decide({ plies: 3, pre0: 0.5, alt: 0.64, ...o }, c);
  for (const [o, w] of [[{}, []], [{ pre0: 0.501 }, ['pre0']], [{ pre0: null }, ['pre0']], [{ alt: 0.65 }, ['alt']], [{ alt: null }, ['alt']], [{ alt: 0.69, plies: 1 }, []], [{ alt: 0.7, plies: 1 }, ['alt']], [{ slower: ['a1'] }, ['slower']], [{ shorter: true }, ['shorter']], [{ alt: 0 }, []], [{ pre0: 0.9, alt: 0.9, slower: [1], shorter: true }, ['pre0', 'alt', 'slower', 'shorter']]]) assert.deepEqual(D(o), w, JSON.stringify(o));
  const res = (p, mate = null, best = 'a1') => ({ none: false, exact: p != null, p, mate, best, bestCanon: best });
  const mock = (f) => { const log = []; const s = async (hash, tps, hk, nodes, o = {}) => { log.push({ hash, tps, hk, nodes, ...o }); return f(log.at(-1), log.length); }; s.log = log; return s; };
  const base = { tps: ROAD1, prevTps: FLATTISH, komi: 2, plies: 1, keys: ['f4', 'Cf4'] };
  let s = mock(() => res(0.3)), a = await altOf(base, s, c); assert.equal(a.alt, 0.3); assert.deepEqual(s.log[0].exclude, ['f4', 'Cf4']); assert.equal(s.log[0].hk, 4); assert.equal(s.log[0].nodes, 2e6);
  a = await altOf(base, mock(() => res(1, 4, 'a1')), c); assert.deepEqual(a.slower, [{ m: 'a1', plies: 7 }]); assert.equal(a.alt, null);
  a = await altOf(base, mock(() => res(null)), c); assert.equal(a.alt, null);
  await assert.rejects(altOf(base, mock(() => ({ none: true })), c), /no line with moves left/);
  const g = Game.fromTPS(ROAD1), all = g.legalMoves().map((m) => g.moveToPTN(m));
  s = mock(() => { throw new Error('asked'); }); a = await altOf({ ...base, keys: all }, s, c); assert.equal(a.alt, 0); assert.ok(a.altNone); a = await altOf({ ...base, keys: all, komi: 0 }, s, c); assert.equal(a.alt, null); assert.equal(s.log.length, 0);
  // komi 0: the real komi only finds wins; the value is komi 2's; mates there are excluded, four of them are unknown
  const black = { ...base, tps: ROAD1.replace(/1 7$/, '2 7'), komi: 0 }; // (komi helps Black alone)
  s = mock((q, i) => (q.hk === 0 ? res(0.9) : i === 2 ? res(1, 2, 'a1') : res(0.2, null, 'b1'))); a = await altOf(black, s, c); assert.equal(a.alt, 0.2); assert.deepEqual(a.calMates, ['a1']); assert.deepEqual(a.slower, []); assert.deepEqual(s.log.at(-1).exclude, ['f4', 'Cf4', 'a1']); assert.deepEqual(s.log.filter((q) => q.searchmoves).map((q) => [q.hk, q.searchmoves]), [[0, ['a1']]]);
  let k = 0; const f4 = ['a1', 'a2', 'a5', 'a6']; a = await altOf(black, mock((q) => (q.hk === 0 ? res(0.1) : res(1, 2, f4[k++]))), c); assert.equal(a.alt, null);
  assert.equal(nearFlat(FLATTISH, 0), false); const flat = `${'1,2,1,2,1,2/'.repeat(5)}1,2,1,x3 1 18`; assert.equal(nearFlat(flat, 0), true);
  s = mock((q) => res(q.hk === 0 ? 0.6 : 0.2)); a = await altOf({ ...base, prevTps: flat, komi: 0 }, s, c); assert.equal(a.alt, 0.6);
  s = mock((q) => res(q.hk === 0 ? 0.1 : 0.7)); assert.equal(await pre0Of({ prevTps: flat, komi: 0 }, s, c), 0.9); assert.equal(s.log.length, 2); // (the loser is to move)
  s = mock(() => res(0.7)); assert.equal(await pre0Of({ prevTps: FLATTISH, komi: 0 }, s, c), 0.3); assert.deepEqual(s.log.map((q) => q.hk), [4]);
  assert.equal(await pre0Of({ prevTps: FLATTISH, komi: 2.5 }, mock((q) => { assert.equal(q.hk, 5); return res(null); }), c), null);
  assert.equal(await shorterThan({ ...base, plies: 5 }, mock(() => res(1, 2)), c), true); assert.equal(await shorterThan({ ...base, plies: 5 }, mock(() => res(1, 3)), c), false); assert.equal(await shorterThan({ ...base, plies: 3 }, mock(() => { throw new Error('asked'); }), c), false);
});

// ---- verify
async function puzzle() { // one real puzzle (1 ply) through the fake engine
  const w = world(), row = cleanRow({ id: 900001, ...GAME('A1') }, w.cfg), { Engines } = await import('./miner/engine.mjs'), eng = new Engines(w.cfg, T);
  const r = await mineGame(row, w.cfg, { tps: new Set(), pos: new Set(), gids: new Set() }, { eng, work: T }); eng.close();
  assert.ok(r.puzzle, JSON.stringify(r)); return { r, row, moves: replay(row).moves, w };
}
await test('verify: the 8M gate, the keys, and the row check catching every kind of broken row', async () => {
  const c = makeConfig({ deepBin: '' }), { r, moves } = await puzzle(), P = r.puzzle;
  assert.deepEqual(validateRow(P, moves), []); assert.equal(P.id, 'psn900001'); assert.equal(P.turn, 1); assert.equal(P.meta.screen.engine, 'syntaks'); assert.equal(P.meta.screen.found, true); assert.equal(P.meta.screen.wonGame, 1); assert.equal(r.side.turn, 1);
  const mut = (f) => { const x = structuredClone(P); f(x); return validateRow(x, moves); };
  const M3 = [(x) => { x.id = 'ps900001'; }, (x) => { x.meta.gameId = 7; }, (x) => { x.size = 5; }, (x) => { x.plies = 3; }, (x) => { x.plies = 2; }, (x) => { x.rating = NaN; }, (x) => { x.rating = 9999; }, (x) => { x.tags.push('tak'); }, (x) => { x.turn = 0; }, (x) => { x.swing.alts = ['a1']; }, (x) => { x.swing.pre0 = null; }, (x) => { x.tps = x.meta.prevTps; },
    (x) => { x.meta.prevTps = x.tps; }, (x) => { x.meta.lastMove = 'a2'; }, (x) => { x.meta.history.pop(); }, (x) => { x.meta.gameLine = ['a1']; }, (x) => { x.meta.ply = 9; }, (x) => { x.meta.ply = 99; }, (x) => { x.tree = { f3: null, a2: null }; }, (x) => { x.tree = {}; }, (x) => { x.tree = { 'f3 ': null }; }, (x) => { x.meta.mainLine = ['a2']; }, (x) => { x.meta.mainLine = []; }, (x) => { x.komi = 9; }, (x) => { x.tree = { f3: { r: 'a2', n: 'win' } }; }, (x) => { x.meta.pad = 'x'.repeat(1 << 20); }, (x) => { delete x.meta; }];
  for (const [i, f] of M3.entries()) assert.ok(mut(f).length, `mutation ${i}: ${f}`);
  const p3 = { tps: ROAD1, komi: 2, plies: 3, tree: { a1: { r: 'a2', n: 'win' } } }, res = (mate, best = 'a1') => ({ none: false, exact: true, p: 1, mate, best, bestCanon: best });
  const G = (f) => { const l = []; return gate8M(p3, async (h, t, k, nodes, o = {}) => { l.push(o); assert.equal(nodes, 8e6); assert.equal(h, 256); return f(l.length, o); }, c).then((x) => ({ ...x, l })); };
  assert.deepEqual((await G(() => res(1))).flags, ['shorter']); assert.deepEqual((await G((i) => res(i === 1 ? 2 : 2))).flags, ['missingKey']); let x = await G((i) => res(i === 1 ? 2 : null)); assert.ok(x.ok); assert.deepEqual(x.l[1].exclude, ['a1']); assert.ok((await G(() => res(null))).ok);
  await assert.rejects(G(() => { throw new Error('engine timeout'); }), /timeout/);
  const K = (f, p = p3) => confirmKeys(p, async (h, t, k, nodes, o = {}) => f(o, nodes), c, T);
  x = await K((o) => { assert.deepEqual(o.searchmoves, ['a1']); return res(2); }); assert.deepEqual(x, { ok: true, confirm: [{ key: 'a1', by: 'syntaks' }] });
  assert.equal((await K(() => res(3))).ok, false); assert.equal((await K(() => ({ ...res(2), exact: false }))).ok, false); assert.equal((await K(() => res(1), { ...p3, plies: 1, tree: 'win' })).ok, true); assert.equal((await K(() => res(2), { ...p3, plies: 1, tree: 'win' })).ok, false);
  const many = Object.fromEntries(Array.from({ length: 13 }, (_, i) => ['k' + i, null])); assert.equal((await K(() => res(2), { ...p3, plies: 7, tree: many })).ok, false);
});

// ---- the run
const IDS = (k) => Array.from({ length: k }, (_, i) => 1001 + i);
await test('run: a night end to end; the second night does nothing; nothing from the dump leaks into the report', async () => {
  const evil = { ...GAME('B1'), player_white: "x'; DROP TABLE games;--<script>|`$(id)`" };
  const w = world({ games: [GAME('A1'), evil, DULL, { ...GAME('C6'), komi: 0 }, { ...DULL, notation: 'M A1 A3 2' }, { ...DULL, notation: 'P A1,P A1,P A1' }] });
  let r = await mine(w); assert.equal(r.code, 0, r.out); whole(w, IDS(6), 3);
  const b = `${w.d}/batches/${batches(w)[0]}`, rep = fs.readFileSync(`${b}/report.md`, 'utf8'), man = JSON.parse(fs.readFileSync(`${b}/manifest.json`, 'utf8'));
  assert.match(rep, /DRY RUN: nothing was imported/); assert.match(rep, /\| scan \|/); assert.doesNotMatch(rep, /DROP|script|Ann|Bob/); assert.doesNotMatch(fs.readFileSync(`${b}/games.jsonl`, 'utf8'), /DROP|Ann/);
  assert.equal(man.dryRun, true); assert.equal(man.config.scan.nodes, 200000); assert.equal(man.files['games.jsonl'].lines, 6); assert.equal(fs.statSync(b).mode & 0o777, 0o550); assert.equal(fs.statSync(`${b}/manifest.json`).mode & 0o777, 0o440);
  const g = rowsOf(w, 'games.jsonl'); assert.equal(g[4].reject, 'bad row: spread'); assert.match(g[5].reject, /^bad game/); assert.equal(g[0].tries, 1);
  const s = stat(w); assert.ok(s.lastSuccess); assert.equal(s.pending.new, 0); assert.equal(s.lastBatch, batches(w)[0]); assert.equal(s.running, false); assert.equal(status(w.cfg, 50).code, 0);
  for (const f of ['verify.mjs']) { const v = spawnSync(process.execPath, ['--no-warnings', path.join(M, f), '--batch', b, '--dump', `${w.d}/raw/games.db`], { encoding: 'utf8' }); assert.equal(v.status, 0, v.stderr); }
  r = await mine(w); assert.equal(r.code, 0); assert.equal(batches(w).length, 1);
  // tampering is seen
  thaw(`${w.d}/batches`); fs.chmodSync(`${b}/games.jsonl`, 0o640); fs.appendFileSync(`${b}/games.jsonl`, '{}\n'); assert.ok(verifyBatch(b).bad.length);
  // a new game later, under a lower id than the last one done, is still found
  const db = new DatabaseSync(`${w.d}/raw/games.db`); db.prepare('DELETE FROM games WHERE id = 1003').run(); db.close();
});
await test('run: duplicates of the site, of earlier batches and within one; games the site has; the backlog off and on', async () => {
  const G1 = GAME('A1'), tps = replay({ komi: 4, notation: G1.notation }).tps[10];
  let w = world({ games: [G1, GAME('B1')], known: [['x-1', tps.replace(/\d+$/, '99')]] }); await mine(w); whole(w, IDS(2), 1); assert.equal(rowsOf(w, 'games.jsonl')[0].cands[0].reject, 'dup');
  w = world({ games: [G1, G1, GAME('B1')] }); await mine(w); whole(w, IDS(3), 2); assert.deepEqual(rowsOf(w, 'games.jsonl').map((g) => g.reject), [null, 'dup-final', null]);
  { const db = new DatabaseSync(`${w.d}/raw/games.db`); const k = Object.keys(G1); db.prepare(`INSERT INTO games(id,${k.join(',')}) VALUES (1004,${k.map(() => '?')})`).run(...Object.values(G1)); db.close(); }
  await mine(w); whole(w, IDS(4), 2); assert.equal(batches(w).length, 2);
  w = world({ games: [G1, GAME('B1')], known: [['pc1001-4', 'zzz']] }); await mine(w); whole(w, IDS(2), 1); assert.equal(rowsOf(w, 'games.jsonl')[0].reject, 'known game');
  w = world({ games: [{ ...G1, id: 900 }, { ...GAME('B1'), id: 901 }, { ...GAME('C6'), id: 1001 }] }); await mine(w); whole(w, [1001], 1);
  w.set({ backlog: true, backlogMax: 1 }); await mine(w); whole(w, [901, 1001], 2); await mine(w); whole(w, [900, 901, 1001], 3);
});
for (const fp of ['running', 'spawned', 'result', 'done', 'batch-row', 'batch-tmp', 'batch-renamed', 'batch-sealed']) await test(`kill at ${fp}: every game once, no duplicate, no orphan`, async () => {
  const w = world({ games: [GAME('A1'), GAME('B1'), DULL], conf: { maxBatchGames: 2 } });
  let r = await mine(w, { MINER_FAILPOINT: fp }); assert.equal(r.sig, 'SIGKILL', r.out);
  await until(() => orphans(w) === 0, 'the child ends');
  if (['batch-tmp', 'batch-renamed'].includes(fp)) { const s = new State(w.cfg); assert.equal(s.count('done'), 3); s.close(); }
  r = await mine(w); assert.equal(r.code, 0, r.out); whole(w, IDS(3), 2); assert.ok(!fs.readdirSync(`${w.d}/batches`).some((f) => f.startsWith('.tmp')));
  if (fp === 'running') { assert.equal(ledger(w)[0].tries, 2); assert.match(stat(w).notes.join(), /running when the last run died/); }
});
await test('killed and resumed gives the same puzzles as one run through', async () => {
  const games = LAST.slice(0, 6).map((l) => GAME(l)), a = world({ games }), b = world({ games });
  await mine(a); const c = mineP(b); await until(() => fs.existsSync(`${b.d}/state/state.db`) && fs.existsSync(`${b.d}/state/status.json`), 'started'); await wait(900); c.kill('SIGKILL'); await c.done; await until(() => orphans(b) === 0, 'ended');
  await mine(b); whole(b, IDS(6), 6);
  const text = (w) => rowsOf(w).sort((x, y) => x.meta.gameId - y.meta.gameId).map((x) => JSON.stringify(x)).join('\n'); assert.equal(text(a), text(b));
});
await test('poison games: quarantined after 3 tries, the rest done; a retry works', async () => {
  const w = world({ games: LAST.slice(0, 7).map((l) => GAME(l)), conf: { gameCpu: 1, gameWall: 30 } });
  const env = { MINER_POISON: '1001:loop,1002:exit,1003:garbage,1004:throw,1005:flood' };
  for (let i = 0; i < 3; i++) { const r = await mine(w, env); assert.equal(r.code, 0, r.out); }
  const l = ledger(w); assert.deepEqual(l.map((r) => r.state), [...Array(5).fill('quarantined'), 'done', 'done']); assert.match(l[0].error, /CPU limit/); assert.match(l[2].error, /garbage/); assert.match(l[4].error, /too large|garbage/);
  assert.equal(rowsOf(w).length, 2); assert.equal(stat(w).quarantined, 5); assert.ok(stat(w).lastSuccess); await until(() => orphans(w) === 0, 'no orphans');
  let r = await mine(w, {}, ['--retry', '1002']); assert.equal(r.code, 0, r.out); r = await mine(w); assert.equal(ledger(w)[1].state, 'done'); assert.equal(ledger(w)[0].state, 'quarantined'); assert.equal((await mine(w, {}, ['--retry', '1002'])).code, 1);
});
await test('a game that hangs without CPU: not counted at first, then quarantined; the games after it get done', async () => {
  const w = world({ games: LAST.slice(0, 3).map((l) => GAME(l)), conf: { gameWall: 1, maxStarved: 2, maxTries: 2 } }), env = { MINER_POISON: '1001:idle' };
  let r = await mine(w, env); assert.equal(r.code, 0, r.out); let l = ledger(w); assert.deepEqual(l.map((x) => x.state), ['error', 'done', 'done']); assert.equal(l[0].tries, 0); assert.equal(l[0].starved, 1);
  for (let i = 0; i < 2; i++) await mine(w, env); l = ledger(w); assert.equal(l[0].state, 'quarantined'); assert.ok(l[0].starved <= 2 + 2);
  const v = world({ games: LAST.slice(0, 4).map((l2) => GAME(l2)), conf: { gameWall: 1 } }); r = await mine(v, { MINER_POISON: '1001:idle,1002:idle' }); assert.equal(r.code, 1); assert.match(stat(v).lastError.msg, /starved/); assert.equal(ledger(v).length, 2); assert.equal(stat(v).lastSuccess, null);
});
await test('five errors in a row: a healthy engine keeps going, a broken one aborts and gives the tries back', async () => {
  const games = LAST.slice(0, 7).map((l) => GAME(l)), w = world({ games });
  let r = await mine(w, { MINER_POISON: IDS(5).map((i) => i + ':throw').join() }); assert.equal(r.code, 0, r.out); let l = ledger(w); assert.deepEqual(l.map((x) => x.state), [...Array(5).fill('error'), 'done', 'done']); assert.ok(l.slice(0, 5).every((x) => x.tries === 1));
  const v = world({ games }), bin = `${v.d}/eng.sh`; fs.writeFileSync(bin, `#!/bin/sh\n[ -e '${v.d}/broken' ] && exit 1\nexec '${engineFile()}'\n`, { mode: 0o755 }); v.set({ syntaks: bin });
  const c = mineP(v); await until(() => fs.existsSync(`${v.d}/state/state.db`) && fs.existsSync(`${v.d}/state/status.json`) && JSON.parse(fs.readFileSync(`${v.d}/state/status.json`)).pending.new != null, 'started'); fs.writeFileSync(`${v.d}/broken`, '');
  r = await c.done; assert.equal(r.code, 1, r.out); l = ledger(v).filter((x) => x.state !== 'done'); assert.ok(l.length >= 5); assert.ok(l.every((x) => x.state === 'error' && x.tries === 0), JSON.stringify(l)); assert.match(stat(v).lastError.msg, /5 games failed in a row/);
  fs.rmSync(`${v.d}/broken`); r = await mine(v); assert.equal(r.code, 0, r.out); assert.ok(ledger(v).every((x) => x.state === 'done'));
});
await test('SIGTERM (to the parent, or to everything at once), OFF and the run limit: nothing is booked as an error', async () => {
  const env = { MINER_POISON: '1002:idle' }, games = LAST.slice(0, 3).map((l) => GAME(l)), ready = async (w) => { await until(() => kidsOf(w), 'a game runs'); await wait(1200); };
  const after = (w, r) => { assert.equal(r.code, 0, r.out); const l = ledger(w); assert.ok(!l.some((x) => x.state !== 'done'), JSON.stringify(l.map((x) => [x.id, x.state, x.error]))); };
  let w = world({ games }), c = mineP(w, env); await ready(w); c.kill('SIGTERM'); after(w, await c.done); await until(() => orphans(w) === 0, 'gone'); await mine(w); whole(w, IDS(3), 3);
  w = world({ games }); c = mineP(w, env); await ready(w);
  const kids = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).stdout.split('\n').map((x) => x.trim().split(/\s+/).map(Number)), tree = (p) => kids.filter((k) => k[1] === p).flatMap((k) => [k[0], ...tree(k[0])]);
  for (const p of [...tree(c.pid).reverse(), c.pid]) try { process.kill(p, 'SIGTERM'); } catch { /* gone */ }
  after(w, await c.done);
  w = world({ games, conf: { gameWall: 20 } }); c = mineP(w, env); await ready(w); fs.writeFileSync(w.cfg.offFile, ''); let r = await c.done; after(w, r); assert.equal(stat(w).off, true); assert.equal(status(w.cfg, 50).code, 0); r = await mine(w); assert.equal(r.code, 0); assert.match(r.out, /off/);
  w = world({ games, conf: { runSecs: 3 } }); r = await mine(w, env); after(w, r); assert.match(r.out, /deadline/); assert.ok(stat(w).lastSuccess);
});
await test('a corrupt unsealed batch does not wedge the next start; an unknown directory is left alone', async () => {
  const w = world({ games: [GAME('A1'), GAME('B1')] }); await mine(w, { MINER_FAILPOINT: 'batch-renamed' });
  const b = batches(w)[0], p = `${w.d}/batches/${b}`; fs.chmodSync(p, 0o750); fs.chmodSync(`${p}/games.jsonl`, 0o640); fs.writeFileSync(`${p}/games.jsonl`, 'x'); fs.mkdirSync(`${w.d}/batches/stray`);
  const r = await mine(w); assert.equal(r.code, 0, r.out); assert.match(stat(w).notes.join(), /corrupt/); assert.match(stat(w).notes.join(), /stray is not in state.db/); assert.ok(fs.existsSync(`${w.d}/batches/.bad-${b}`)); assert.ok(fs.existsSync(`${w.d}/batches/stray`)); fs.rmdirSync(`${w.d}/batches/stray`); whole(w, IDS(2), 2);
});
await test('one run at a time; early failures are in status.json; --status exit codes; --preflight', async () => {
  let w = world({ games: [GAME('A1')] }); const s = new State(w.cfg); assert.throws(() => new State(w.cfg), Busy); let r = await mine(w); assert.equal(r.code, 0); assert.match(r.out, /another run/); s.close(); r = await mine(w); assert.equal(r.code, 0, r.out); whole(w, IDS(1), 1);
  w = world({ games: [GAME('A1')] }); fs.writeFileSync(w.cfg.known, 'x'); r = await mine(w); assert.equal(r.code, 1); assert.match(stat(w).lastError.msg, /known list/); assert.equal(stat(w).running, false);
  w = world({}); r = await mine(w); assert.equal(r.code, 1); assert.match(stat(w).lastError.msg, /no games dump/);
  w = world({ games: [GAME('A1')], engine: 'noexclude' }); r = await mine(w); assert.equal(r.code, 1); assert.match(stat(w).lastError.msg, /preflight/); assert.equal(ledger(w).length, 0); assert.equal((await mine(w, {}, ['--preflight'])).code, 1);
  w = world({ games: [GAME('A1')] }); r = await mine(w, {}, ['--preflight']); assert.equal(r.code, 0, r.out); assert.equal(status(w.cfg, 50).code, 1); await mine(w);
  assert.equal(status(w.cfg, 50).code, 0); assert.equal(status(w.cfg, 50, Date.now() + 51 * 3600e3).code, 1); fs.writeFileSync(`${w.d}/raw/fetch.json`, JSON.stringify({ at: '', ok: false, okAt: new Date(Date.now() - 60 * 3600e3).toISOString() })); assert.match(status(w.cfg, 50).text, /no good fetch/); assert.equal((await mine(w, {}, ['--status'])).code, 1);
  fs.writeFileSync(`${w.d}/raw/fetch.json`, JSON.stringify({ at: '', ok: false, okAt: new Date().toISOString() })); assert.equal(status(w.cfg, 50).code, 0);
});

// ---- what the review of the first version found
await test('a row with an integer too large for JavaScript, or a NUL in its text, costs that row alone', async () => {
  for (const col of ['date', 'komi', 'rating_white']) {
    const w = world({ games: [GAME('A1'), GAME('B1'), DULL] }), db = new DatabaseSync(`${w.d}/raw/games.db`); db.exec(`UPDATE games SET ${col} = 1152921504606846976 WHERE id = 1001`); db.close();
    const r = await mine(w); assert.equal(r.code, 0, r.out); whole(w, IDS(3), 1); assert.match(rowsOf(w, 'games.jsonl')[0].reject, /^bad row/, col);
  }
  const w = world({ games: [GAME('A1'), DULL] }), db = new DatabaseSync(`${w.d}/raw/games.db`), k = Object.keys(DULL);
  for (const id of [1152921504606846976n, -1152921504606846976n]) db.prepare(`INSERT INTO games(id,${k.join(',')}) VALUES (${id},${k.map(() => '?')})`).run(...Object.values(DULL));
  db.exec("UPDATE games SET notation = 'P A1' || char(0) || 'P B1' WHERE id = 1001"); db.close();
  assert.equal(validateDump(`${w.d}/raw/games.db`).maxId, 1002);
  const d = openDump(w.cfg); assert.deepEqual(eligible(d.db, w.cfg), [{ id: 1001, len: 9 }, { id: 1002, len: DULL.notation.length }]); assert.deepEqual(eligible(d.db, w.cfg, { backlog: true }), []); d.db.close();
  await mine(w); whole(w, IDS(2), 0); assert.equal(rowsOf(w, 'games.jsonl')[0].reject, 'bad row: notation');
});
await test('fetch: a damaged games.db is replaced, not compared with; a fetch that never ends is on record', async () => {
  const w = world({ conf: { url: `http://127.0.0.1:${PORT}/g.gz`, fetchSecs: 10 } }), A = fs.readFileSync(mkDump(`${T}/d.db`, [1, 2, 3].map((i) => ({ id: 1000 + i, ...DULL })))), one = fs.readFileSync(mkDump(`${T}/e.db`, [{ id: 1001, ...DULL }]));
  let body = zlib.gzipSync(A), hang = false;
  const srv = http.createServer((q, r) => { if (hang) return; r.writeHead(200, { etag: '"x"' }); r.end(body); }); await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));
  const go = () => { const c = spawn(process.execPath, ['--no-warnings', path.join(M, 'fetch.mjs'), '--config', w.file, '--allow-test-url'], { env: CLEAN }); c.done = new Promise((res) => c.on('close', (code) => res({ code, ...JSON.parse(fs.readFileSync(`${w.d}/raw/fetch.json`, 'utf8')) }))); return c; };
  const now = () => fs.readFileSync(`${w.d}/raw/games.db`);
  try {
    let r = await go().done; assert.equal(r.code, 0, r.error); const okAt = r.okAt;
    fs.writeFileSync(`${w.d}/raw/games.db`, Buffer.alloc(5000));
    body = zlib.gzipSync(one); r = await go().done; assert.equal(r.code, 1); assert.match(r.error, /shrank/); // the last good one's numbers still count
    body = zlib.gzipSync(A); r = await go().done; assert.equal(r.code, 0, r.error); assert.ok(now().equals(A));
    fs.writeFileSync(`${w.d}/raw/games.db`, Buffer.alloc(5000)); fs.rmSync(`${w.d}/raw/meta.json`); r = await go().done; assert.equal(r.code, 0, r.error); assert.ok(now().equals(A));
    hang = true; const good = JSON.parse(fs.readFileSync(`${w.d}/raw/fetch.json`, 'utf8')).okAt; assert.ok(good >= okAt);
    const c = go(); await until(() => JSON.parse(fs.readFileSync(`${w.d}/raw/fetch.json`, 'utf8')).ok === false, 'a record of the start'); c.kill('SIGKILL'); r = await c.done; assert.equal(r.ok, false); assert.equal(r.okAt, good); assert.match(r.error, /did not finish/);
  } finally { srv.closeAllConnections(); srv.close(); }
});
await test('--status: no fetch for too long, whatever it last said; times ahead of the clock; new quarantines', async () => {
  const w = world({ games: [DULL] }), ago = (h) => new Date(Date.now() - h * 3600e3).toISOString(), st = (o) => fs.writeFileSync(`${w.d}/state/status.json`, JSON.stringify({ lastSuccess: ago(1), ...o })), code = () => status(w.cfg, 50).code;
  st({}); assert.equal(code(), 0); fetched(w.d, { okAt: ago(60) }); assert.equal(code(), 1); fs.rmSync(`${w.d}/raw/fetch.json`); assert.equal(code(), 1);
  fetched(w.d, { okAt: ago(-24) }); assert.equal(code(), 1); fetched(w.d); st({ lastSuccess: ago(-24 * 365) }); assert.equal(code(), 1);
  st({ quarantinedAt: ago(1) }); assert.equal(code(), 1); st({ quarantinedAt: ago(60) }); assert.equal(code(), 0);
});
await test('a run in which every game fails is an error, is never a success and quarantines nothing', async () => {
  const games = LAST.slice(0, 6).map((l) => GAME(l)), env = { MINER_POISON: IDS(6).map((i) => i + ':throw').join() }; let w = world({ games });
  for (let i = 0; i < 4; i++) { const r = await mine(w, env); assert.equal(r.code, 1, r.out); }
  assert.equal(stat(w).lastSuccess, null); assert.match(stat(w).lastError.msg, /every game failed/); assert.ok(ledger(w).every((x) => x.state === 'error' && x.tries === 0)); assert.equal(status(w.cfg, 50).code, 1);
  const r = await mine(w); assert.equal(r.code, 0, r.out); whole(w, IDS(6), 6); assert.equal(status(w.cfg, 50).code, 0);
  w = world({ games: [GAME('A1'), DULL], conf: { maxTries: 1 } }); await mine(w, { MINER_POISON: '1001:throw' }); assert.ok(stat(w).lastSuccess); assert.equal(stat(w).quarantined, 1); assert.match(status(w.cfg, 50).text, /quarantined/); assert.equal(status(w.cfg, 50).code, 1);
  w = world({ games: [GAME('A1')] }); await mine(w, { MINER_POISON: '1001:throw' }); assert.equal(stat(w).lastSuccess, null); assert.equal(ledger(w)[0].tries, 1); // (too few to blame the miner)
});
await test('a batch that cannot be written is no success; the next run seals it and names it', async () => {
  const w = world({ games: [GAME('A1')] }); fs.chmodSync(`${w.d}/batches`, 0o550);
  let r = await mine(w); fs.chmodSync(`${w.d}/batches`, 0o750); assert.equal(r.code, 1, r.out); assert.equal(stat(w).lastSuccess, null); assert.ok(stat(w).lastError);
  r = await mine(w); assert.equal(r.code, 0, r.out); whole(w, IDS(1), 1); assert.equal(stat(w).lastBatch, batches(w)[0]); assert.ok(stat(w).lastSuccess);
});
await test('the manifest names what mined the games, not what sealed them, and the dump as it is on disk', async () => {
  const w = world({ games: [GAME('A1'), GAME('B1')] }), dumpSha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'), was = dumpSha(`${w.d}/raw/games.db`), eng = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  fs.writeFileSync(`${w.d}/raw/meta.json`, JSON.stringify({ sha256: 'not this one', fetchedAt: 'never' }));
  await mine(w, { MINER_FAILPOINT: 'done' });
  const bin = `${w.d}/eng2.sh`, old = w.cfg.syntaks; fs.writeFileSync(bin, fs.readFileSync(old, 'utf8') + '# another build\n', { mode: 0o755 }); w.set({ syntaks: bin, scan: { nodes: 999 } }); mkDump(`${w.d}/raw/games.db`, [GAME('A1'), GAME('B1'), DULL].map((g, i) => ({ id: 1001 + i, ...g })));
  const r = await mine(w); assert.equal(r.code, 0, r.out); whole(w, IDS(3), 2);
  const m = Object.fromEntries(batches(w).map((b) => [fs.readFileSync(`${w.d}/batches/${b}/games.jsonl`, 'utf8').includes('"gameId":1001') ? 'a' : 'b', JSON.parse(fs.readFileSync(`${w.d}/batches/${b}/manifest.json`, 'utf8'))]));
  assert.equal(m.a.engine.sha256, eng(old)); assert.equal(m.a.config.scan.nodes, 200000); assert.equal(m.a.dump.sha256, was); assert.equal(m.a.dump.maxId, 1002);
  assert.equal(m.b.engine.sha256, eng(bin)); assert.equal(m.b.config.scan.nodes, 999); assert.equal(m.b.dump.sha256, dumpSha(`${w.d}/raw/games.db`)); assert.equal(m.b.dump.maxId, 1003);
});
await test('a child whose parent is killed while it computes ends by itself, in a directory of its own', async () => {
  const w = world({ games: [GAME('A1'), GAME('B1')], conf: { gameCpu: 1, gameWall: 4 } }), c = mineP(w, { MINER_POISON: '1001:loop' });
  await until(() => kidsOf(w), 'a game runs'); c.kill('SIGKILL'); await c.done; await until(() => fs.readdirSync(`${w.d}/state/work`).length === 1, 'its own directory');
  for (let i = 0; i < 60 && orphans(w); i++) await wait(250);
  assert.equal(orphans(w), 0); const r = await mine(w); assert.equal(r.code, 0, r.out); whole(w, IDS(2), 2); assert.deepEqual(fs.readdirSync(`${w.d}/state/work`), []);
});
await test('gate: any other win the 8M search finds at the root rejects, one ply too', async () => {
  const c = makeConfig({ deepBin: '' }), res = (mate) => ({ none: false, exact: true, p: 1, mate, best: 'a1', bestCanon: 'a1' }), p3 = { tps: ROAD1, komi: 2, plies: 3, tree: { a1: { r: 'a2', n: 'win' } } };
  let i = 0; assert.deepEqual((await gate8M(p3, async () => res(++i === 1 ? 2 : 4), c)).flags, ['slower']);
  const p1 = { tps: ROAD1, komi: 2, plies: 1, tree: 'win' }, log = []; assert.deepEqual((await gate8M(p1, async (h, t, k, n2, o) => { log.push(o); return res(3); }, c)).flags, ['slower']); assert.deepEqual(log.map((o) => o.exclude.slice().sort()), [['Cf4', 'f4']]); assert.ok((await gate8M(p1, async () => res(null), c)).ok);
});
await test('screen: komi 0: a win at komi 2 is White\'s at komi 0 too; Black\'s is asked again', async () => {
  const c = makeConfig({}), res = (p, mate = null, best = 'a1') => ({ none: false, exact: true, p, mate, best, bestCanon: best }), base = { tps: ROAD1, prevTps: FLATTISH, komi: 0, plies: 1, keys: ['f4', 'Cf4'] };
  let i = 0; let a = await altOf(base, async (h, t, hk) => (hk === 0 ? res(0.2) : ++i === 1 ? res(1, 3) : res(0.2)), c); assert.deepEqual(a.slower, [{ m: 'a1', plies: 5 }]);
  i = 0; a = await altOf({ ...base, tps: ROAD1.replace(/1 7$/, '2 7') }, async (h, t, hk, n2, o) => (hk === 0 ? (o.searchmoves ? res(1, 4) : res(0.2)) : ++i === 1 ? res(1, 3) : res(0.2)), c); assert.deepEqual(a.slower, [{ m: 'a1', plies: 7 }]);
});
await test('dedupe: the same position rotated or mirrored is a duplicate, of the site and within a batch', async () => {
  const G1 = GAME('A1'), tps = replay({ komi: 4, notation: G1.notation }).tps[10], turnMove = (t) => t.replace(/([A-F])([1-6])/g, (_, c, r) => 'ABCDEF'[+r - 1] + (6 - 'ABCDEF'.indexOf(c))), mirror = (t) => t.replace(/[A-F]/g, (c) => 'FEDCBA'['ABCDEF'.indexOf(c)]);
  const R = { ...G1, notation: turnMove(G1.notation) }, X = { ...G1, notation: mirror(G1.notation) }, rt = replay({ komi: 4, notation: R.notation }).tps[10]; assert.notEqual(rt, tps); assert.equal(imagesOf(tps).length, 8); assert.ok(imagesOf(tps).includes(posOf(rt)));
  let w = world({ games: [G1], known: [['x-1', rt]] }); await mine(w); whole(w, IDS(1), 0); assert.equal(rowsOf(w, 'games.jsonl')[0].cands[0].reject, 'dup');
  w = world({ games: [G1, R, X] }); await mine(w); whole(w, IDS(3), 1); assert.deepEqual(rowsOf(w, 'games.jsonl').map((g) => g.reject), [null, 'dup-final', 'dup-final']);
});
await test('validateRow: a missing key deeper in the tree', () => {
  // a real 5-ply row (game 877903): at the second move two keys win
  const { row, moves } = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/lib/miner-row.json'), 'utf8')); assert.deepEqual(validateRow(row, moves), []);
  const x = structuredClone(row), n2 = Object.values(x.tree).map((v) => v?.n).find((v) => v && v !== 'win' && Object.keys(v).length > 1), first = x.meta.mainLine;
  const off = Object.keys(n2).find((k) => !first.includes(k)); delete n2[off]; assert.ok(validateRow(x, moves).some((b) => /inner key/.test(b)), JSON.stringify(validateRow(x, moves)));
});
await test('ops: install checks its sources and a run under way first, and never blames a busy state; the units answer a refused call', async () => {
  const O = path.join(ROOT, 'ops/miner'), ins = fs.readFileSync(path.join(O, 'install.sh'), 'utf8'), un = fs.readFileSync(path.join(O, 'uninstall.sh'), 'utf8');
  const part = `${T}/part/ops`; fs.mkdirSync(part, { recursive: true }); fs.cpSync(O, `${part}/miner`, { recursive: true });
  let r = spawnSync('sh', [`${part}/miner/install.sh`, '--dry-run'], { encoding: 'utf8' }); assert.equal(r.status, 1); assert.match(r.stderr, /LICENSE/); assert.match(r.stderr, /git archive/); assert.doesNotMatch(r.stdout, /useradd/);
  const bin = `${T}/bin`; fs.mkdirSync(bin); const stub = (n2, s) => fs.writeFileSync(`${bin}/${n2}`, `#!/bin/sh\n${s}\n`, { mode: 0o755 }); stub('id', 'echo 0'); stub('systemctl', 'echo activating'); stub('useradd', `touch '${T}/CHANGED'`);
  r = spawnSync('sh', [path.join(O, 'install.sh')], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } }); assert.equal(r.status, 1); assert.match(r.stderr, /under way/); assert.ok(!fs.existsSync(`${T}/CHANGED`));
  let w = world({ games: [GAME('A1')] }); const s = new State(w.cfg); assert.equal((await mine(w, {}, ['--preflight'])).code, 75); s.close();
  assert.match(ins, /"\$E" != 75: \]/); assert.match(ins, /-e \/etc\/tinue-miner\/OFF/);
  // pruning: no .part counts, and what `current` points at stays
  const opt = `${T}/opt`, rel = `${opt}/releases`; fs.mkdirSync(rel, { recursive: true }); for (const n2 of ['20260101T000000Z-a', '20260102T000000Z-b', '20260103T000000Z-c.part', '20260104T000000Z-d', '20260105T000000Z-e', '20260106T000000Z-f']) fs.mkdirSync(`${rel}/${n2}`); fs.symlinkSync(`${rel}/20260101T000000Z-a`, `${opt}/current`);
  const prune = /^prune\(\) \{[\s\S]*?^\}/m.exec(ins)[0].replaceAll('/opt/tinue-miner', opt); r = spawnSync('sh', ['-euc', `${prune}\nprune`], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); assert.deepEqual(fs.readdirSync(rel).sort(), ['20260101T000000Z-a', '20260103T000000Z-c.part', '20260104T000000Z-d', '20260105T000000Z-e', '20260106T000000Z-f']);
  for (const re of [/deep-miner/, /stamp-tinue-miner\.timer/, /reset-failed/]) assert.match(un, re);
  const unit = (n2) => fs.readFileSync(path.join(O, 'systemd', n2), 'utf8');
  for (const n2 of ['tinue-miner', 'tinue-miner-fetch', 'tinue-miner-known']) { const u = unit(n2 + '.service'); assert.match(u, /^SystemCallFilter=@system-service @pkey$/m); assert.match(u, /^SystemCallErrorNumber=EPERM$/m); }
  assert.match(unit('tinue-miner-known.service'), /^PrivateUsers=yes$/m); assert.match(unit('tinue-miner-known.service'), /^PrivatePIDs=yes$/m);
  // the preflight unit is the run's own unit, so it tries the run's sandbox
  const sed = /^preflight_unit\(\) \{[\s\S]*?^\}/m.exec(ins)[0]; r = spawnSync('sh', ['-euc', `${sed}\npreflight_unit '${path.join(O, 'systemd/tinue-miner.service')}'`], { encoding: 'utf8' });
  assert.match(r.stdout, /^ExecStart=.*mine\.mjs .* --preflight$/m); assert.match(r.stdout, /^TimeoutStartSec=10min$/m); assert.doesNotMatch(r.stdout, /^(Wants|After)=/m); assert.equal(r.stdout.match(/^(Private|Protect|SystemCall|Inaccessible|ReadWrite|ReadOnly|Restrict)\w*=.*$/mg).join('\n'), unit('tinue-miner.service').match(/^(Private|Protect|SystemCall|Inaccessible|ReadWrite|ReadOnly|Restrict)\w*=.*$/mg).join('\n'));
});

// ---- what is committed
const files = (d) => fs.readdirSync(d).filter((f) => f.endsWith('.mjs')).map((f) => path.join(d, f));
const code = (f) => fs.readFileSync(f, 'utf8').replace(/^\s*\/\/.*$/gm, '');
await test('static: the import graph stays inside shared/ and scripts/miner; no server, importer, Tiltak', () => {
  const ok = new Set(['tak', 'analyze', 'deep', 'pns', 'ptn', 'tei'].map((x) => path.join(ROOT, `shared/${x}.js`))), seen = new Set(files(M).filter((f) => !f.endsWith('calibrate.mjs')));
  for (const f of seen) for (const m of fs.readFileSync(f, 'utf8').matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"]+)['"]/g)) {
    if (m[1].startsWith('node:')) continue;
    const t = path.resolve(path.dirname(f), m[1]); assert.ok(ok.has(t) || path.dirname(t) === M && fs.existsSync(t) || [...ok].some((x) => x === t) || (ok.has(f) && t.startsWith(path.join(ROOT, 'shared'))), `${f} imports ${m[1]}`);
    assert.ok(!t.endsWith('calibrate.mjs')); if (t.startsWith(path.join(ROOT, 'shared'))) seen.add(t);
  }
});
await test('static: no way to write the site: databases, programs, network, paths', () => {
  for (const f of files(M)) {
    const s = code(f), b = path.basename(f); if (b === 'calibrate.mjs') continue;
    assert.equal(/new DatabaseSync/.test(s), ['util.mjs', 'state.mjs'].includes(b), b); if (b === 'util.mjs') assert.match(s, /new DatabaseSync\(u, \{ readOnly: true/);
    assert.equal(/\bfetch\(|node:https?|node:net|node:tls/.test(s), b === 'fetch.mjs', b);
    assert.ok(!/\bexec(File|Sync|FileSync)\(|systemctl|import\.mjs|server\/|tinue\.db|TINUE_DB|log-secret|mint-key|\/Users\/|shell: *true/.test(s), b);
    for (const m of s.matchAll(/\bspawn(?:Sync)?\(([^,]+),/g)) assert.ok(["'ps'", "'/bin/sh'", 'bin', 'this.bin', 'process.execPath'].includes(m[1].trim()), `${b}: ${m[0]}`);
    assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|CREATE)\b/.test(s) || ['state.mjs', 'batch.mjs', 'fetch.mjs'].includes(b) || !/\.(prepare|exec|run)\([^)]*\b(INSERT|UPDATE|DELETE|DROP|CREATE)\b/.test(s), b);
  }
});
await test('static: ops/miner: no addresses, paths or keys; shell syntax; dry runs; the units', () => {
  const O = path.join(ROOT, 'ops/miner'), walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of [...walk(O), ...files(M)]) { const s = fs.readFileSync(f, 'utf8'); for (const m of s.matchAll(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g)) assert.equal(m[0], '127.0.0.1', f); assert.doesNotMatch(s, /\/Users\/|\/home\/|PRIVATE KEY/, f); assert.doesNotMatch(s, /jaffray|ditaktic/i, f); }
  for (const f of ['install.sh', 'uninstall.sh']) {
    assert.equal(spawnSync('sh', ['-n', path.join(O, f)]).status, 0);
    for (const a of [[], f === 'install.sh' ? ['--no-enable'] : ['--purge']]) { const r = spawnSync('sh', [path.join(O, f), '--dry-run', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /\[dry-run\]/); if (a[0] === '--no-enable') assert.doesNotMatch(r.stdout, /enable --quiet/); }
    assert.equal(spawnSync('sh', [path.join(O, f), '--nope']).status, 2); const s = fs.readFileSync(path.join(O, f), 'utf8'); assert.doesNotMatch(s, /tinue\.service|\/srv\/tinue(?![, ])|\/var\/lib\/tinue(?!-miner|-build)/m);
  }
  const unit = (n) => fs.readFileSync(path.join(O, 'systemd', n), 'utf8'), U = { mine: unit('tinue-miner.service'), fetch: unit('tinue-miner-fetch.service'), known: unit('tinue-miner-known.service') };
  for (const [k, s] of Object.entries(U)) { for (const re of [/^Nice=19$/m, /^CPUSchedulingPolicy=idle$/m, /^CPUWeight=idle$/m, /^CPUQuota=100%$/m, /^IOSchedulingClass=idle$/m, /^MemoryMax=/m, /^TimeoutStartSec=/m, /^ProtectSystem=strict$/m, /^NoNewPrivileges=yes$/m, /^CapabilityBoundingSet=$/m, /^ConditionPathExists=!\/etc\/tinue-miner\/OFF$/m, /^InaccessiblePaths=.*-\/var\/lib\/tinue /m, /^InaccessiblePaths=.*-\/etc\/tinue /m, /^InaccessiblePaths=.*-\/srv\/tinue /m]) assert.match(s, re, k); assert.doesNotMatch(s, /MemoryDenyWriteExecute|ProcSubset|EnvironmentFile|\[Install\]/, k); }
  assert.match(U.mine, /^PrivateNetwork=yes$/m); assert.match(U.mine, /^KillMode=mixed$/m); assert.match(U.known, /^PrivateNetwork=yes$/m); assert.doesNotMatch(U.fetch, /PrivateNetwork/); assert.match(U.known, /^User=tinue$/m); assert.match(U.mine, /^User=tinue-miner$/m); assert.match(U.fetch, /^User=tinue-miner$/m); assert.match(U.mine, /-\/var\/lib\/tinue-backup /); assert.match(U.known, /^TemporaryFileSystem=\/var\/lib\/tinue-backup:ro$/m); assert.match(U.known, /^BindReadOnlyPaths=\/var\/lib\/tinue-backup\/latest\.db$/m); assert.match(U.fetch, /^LimitFSIZE=5G$/m);
  assert.match(U.mine, /^ReadWritePaths=\/var\/lib\/tinue-miner\/state \/var\/lib\/tinue-miner\/batches$/m); assert.match(U.fetch, /^ReadWritePaths=\/var\/lib\/tinue-miner\/raw$/m); assert.match(U.known, /^ReadWritePaths=\/var\/lib\/tinue-miner-known$/m);
});

console.log(`\n${n} tests passed${failed ? `, ${failed} failed` : ''}`);
process.exit(failed ? 1 : 0);
