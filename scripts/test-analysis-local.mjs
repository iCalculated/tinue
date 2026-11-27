// Syntaks in the browser for the analysis view: public/syntaks-analysis.js (the main thread) and the view's routing
// (analysis-view.js ask6) against a fake worker, with a clock of its own; its answers against server/syntaks.js's; and
// syntaks/analysis-worker.js itself on the real engine (skipped when the wasm isn't built).
//   node scripts/test-analysis-local.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAnalysis } from '../public/analysis-view.js';
import { createLocal, shape } from '../public/syntaks-analysis.js';
import { toServer } from '../public/pagesym.js';
import { Game } from '../shared/tak.js';
import { parseInfo } from '../shared/tei.js';

const tick = () => new Promise((r) => setImmediate(r));
let n = 0;
const test = async (name, f) => { try { await f(); n++; console.log('ok', name); } catch (e) { console.log('FAIL', name, e); process.exitCode = 1; } };
const info = (move, x = {}) => ({ multipv: 1, depth: 9, nodes: 100, cp: 10, mate: null, wdl: [600, 0, 400], pv: [move], ...x });

// A page of fakes: a 6×6 puzzle solved, the server's requests held (sent), the engine's download held (R.dl) and a worker
// whose messages the test sends.
function rig({ size = 6, plies = ['a1', 'f6', 'c3', 'd4', 'c4', 'd3', 'b4'], sym = 0, reply = () => undefined, prefetch = false, nav = {}, simd = true, stored = true, komi = 0, hidden = false } = {}) {
  let t = 1e6, timers = [], seq = 0, R = null;
  const now = () => t, later = (f, ms) => { timers.push({ id: ++seq, at: t + ms, f }); return seq; }, drop = (id) => { timers = timers.filter((x) => x.id !== id); };
  const sent = [], workers = [], gets = [], doc = { hidden, querySelector: () => null };
  const spawn = () => { const w = { sent: [], dead: false, postMessage: (m) => { w.sent.push(m); if (m.n && !R.deaf && !w.deaf) queueMicrotask(() => w.onmessage?.({ data: { type: 'heard', n: m.n } })); }, terminate: () => { w.dead = true; } }; workers.push(w); return w; };
  const engine = { supports: (s) => simd && s === 6, status: () => engine.state, state: 'idle', beforeLoad: new Set(), load: () => new Promise((r) => { engine.loaded = r; }) };
  const local = createLocal({ later, drop, now, spawn, engine, nav, get: (signal, moving) => new Promise((ok, no) => gets.push({ ok, no, signal, moving })) });
  const S = { p: { size, komi, sym, tree: {} }, x: toServer(sym, size), solver: 1, hist: [], moves: plies.map((ptn) => ({ ptn })), misses: [], view: null, branch: null, onBranch: false, status: 'solved', lines: [], loadedKey: null };
  const official = () => S.moves.map((m) => m.ptn), gameAt = (ps) => { const g = new Game(size); g.komi = komi; for (const m of ps) g.play(m); return g; };
  const d = { S: () => S, local, doc, board: { snaps: [], cur: 0 }, engine: { lines: async () => ({ wins1: [], wins3: [], threats: [], tinue: false, pinned: {} }), analyze: async () => ({ kind: 'none', side: 1 }) },
    tiltak: { stop() {}, supports: (s) => s < 6, analyze: () => new Promise(() => {}) }, SRC: {}, store: { get: () => stored, set() {} },
    serverAnalyze: (tps, k, lines, ctl) => new Promise((ok, no) => { const r = { tps, lines, ok, no }; sent.push(r); ctl.signal.addEventListener('abort', () => { r.aborted = true; no(new Error('abort')); }); const a = reply(r); if (a !== undefined) ok(a); }),
    finePointer: { matches: true }, pend: () => null, shownLine: official, officialLine: official, gameAt, enginePos: (p) => ({ plies: p }), fromEngine: (s, r) => r, treePlies: () => [], colorName: String, esc: String, whiteChance: () => 0.5,
    showLine: async () => {}, afterExplore() {}, now, later, drop, prefetch };
  const ana = createAnalysis(d);
  const pass = async (ms) => { const end = t + ms; for (;;) { await tick(); await tick(); timers.sort((a, b) => a.at - b.at); if (!timers.length || timers[0].at > end) break; const x = timers.shift(); t = x.at; x.f(); } t = end; await tick(); await tick(); };
  const at = (i) => { S.view = i >= official().length ? null : i; ana.show(); };
  R = { S, d, ana, pass, at, sent, workers, gets, engine, local, doc, timers: () => timers,
    gos: () => workers.flatMap((w) => w.sent.filter((m) => m.type === 'go')), go: () => R.gos().at(-1), w: () => workers.at(-1),
    msg: (m, w = workers.at(-1)) => w.onmessage?.({ data: { depth: 9, nodes: 900, ms: 300, kns: 500, id: R.go()?.id, ...m } }),
    here: async () => { R.at(7); await pass(10); gets[0].ok('module'); await pass(10); } }; // (downloaded; the first position had gone to the server)
  return R;
}
const served = (...ls) => ({ engine: 'syntaks', depth: 12, multipv: true, lines: ls.map(([move, winProb]) => ({ move, pv: [move], winProb, mate: null, depth: 12 })) });
const abc = [info('a2'), info('a3', { multipv: 2 }), info('a4', { multipv: 3 })];

await test('the engine is fetched at the first 6×6 analysed, once; never on 5×5, with the engine off, hidden, to save data, on 2G, with little memory, or without SIMD', async () => {
  const R = rig();
  assert.equal(R.gets.length, 0, 'not at page load');
  R.at(7); R.at(6); await R.pass(500); R.at(5); await R.pass(500);
  assert.equal(R.gets.length, 1);
  for (const o of [{ size: 5, plies: ['a1', 'e5', 'c3'] }, { stored: false }, { hidden: true }, { nav: { connection: { saveData: true } } }, { nav: { connection: { effectiveType: '2g' } } }, { nav: { deviceMemory: 1 } }, { simd: false }]) {
    const Q = rig(o);
    Q.at(3); await Q.pass(500); Q.at(2); await Q.pass(500);
    assert.equal(Q.gets.length, 0, JSON.stringify(o));
    if (!o.size && o.stored !== false) assert.equal(Q.sent.length, 2, 'the server answers: ' + JSON.stringify(o));
  }
});
await test('no Worker (a fake page without one): the real engine check says no', () => assert.equal(createLocal({ later() {}, drop() {} }).supports(6, 0), typeof Worker === 'function'));
await test('play-on fetching the engine now: its download first, then the browser\'s cache', async () => {
  const R = rig(); R.engine.state = 'loading';
  R.at(7); await R.pass(500);
  assert.equal(R.gets.length, 0); R.engine.loaded(); await R.pass(10); assert.equal(R.gets.length, 1);
});
await test('while it loads the server is asked, once; ready with the request on its way: it is kept, no second search', async () => {
  const R = rig();
  await R.here();
  assert.equal(R.sent.length, 1); assert.equal(R.gos().length, 0); assert.ok(!R.sent[0].aborted);
  R.sent[0].ok(served(['a2', 0.5])); await R.pass(10);
  assert.equal(R.S.eng.done, true); assert.ok(!R.S.eng.where); await R.pass(1000); assert.equal(R.gos().length, 0);
  R.at(6); await R.pass(500);
  assert.equal(R.sent.length, 1, 'then nothing more is asked of it'); assert.equal(R.gos().length, 1);
});
for (const [why, end] of [['fails', (s) => s.no(new Error('net'))], ['is busy', (s) => s.ok({ error: 'busy' })], ['refuses', (s) => s.ok({ refused: 30 })]])
  await test(`the request kept then ${why}: searched here, no new request`, async () => {
    const R = rig();
    await R.here(); end(R.sent[0]); await R.pass(3000);
    assert.equal(R.sent.length, 1); assert.equal(R.gos().length, 1); assert.ok(!R.S.eng.down); assert.equal(R.S.eng.where, 'browser', 'and credited');
  });
await test('lines as they deepen, then done: nothing is searched again there', async () => {
  const R = rig();
  await R.here(); R.at(6); await R.pass(500);
  assert.deepEqual(R.go(), { type: 'go', id: R.go().id, n: R.go().n, tps: R.S.posG.toTPS(), halfKomi: 0, lines: 3, ms: 3400, nodes: 3e6, long: 380 });
  R.msg({ type: 'lines', infos: abc, depth: 6 }); await R.pass(300);
  assert.deepEqual(R.S.lines.map((l) => l.move), ['a2', 'a3', 'a4']); assert.equal(R.S.eng.thinking, true); assert.equal(R.S.eng.where, 'browser');
  R.msg({ type: 'done', infos: abc, depth: 11 }); await R.pass(300);
  assert.equal(R.S.eng.thinking, false); assert.equal(R.S.eng.depth, 11);
  const c = R.gos().length;
  R.at(5); await R.pass(500); R.at(6); await R.pass(500);
  assert.equal(R.gos().length, c + 1, 'only the other position');
  assert.equal(R.S.eng.depth, 11); assert.equal(R.S.eng.thinking, false);
});
await test('an interrupted search: its lines stay, a return searches again and never shows less', async () => {
  const R = rig();
  await R.here(); R.at(6); await R.pass(500); R.msg({ type: 'lines', infos: abc, depth: 12 }); await R.pass(10);
  R.at(5); assert.equal(R.w().sent.at(-2).type, 'stop'); await R.pass(500);
  R.at(6); await R.pass(500);
  assert.equal(R.S.lines[0].move, 'a2'); assert.equal(R.S.eng.thinking, true);
  R.msg({ type: 'lines', infos: [info('b1'), info('b2', { multipv: 2 })], depth: 7 }); await R.pass(300);
  assert.equal(R.S.eng.depth, 12); assert.equal(R.S.lines[0].move, 'a2');
  R.msg({ type: 'done', infos: [info('b1')], depth: 11 }); await R.pass(300);
  assert.equal(R.S.eng.depth, 12); assert.equal(R.S.eng.done, true); assert.equal(R.S.lines[0].move, 'a2');
});
await test('held arrows search nothing; 30 settled steps: one search each at most, no request, one worker', async () => {
  const R = rig({ plies: 'a1 f6 c3 d4 c4 d3 b4 e4 b3 e3 b2 e2 b5 e5 a5 f5 a4 f4 a3 f3 a2 f2 b1 e1 c1 d1 c2 d2 c5 d5'.split(' ') });
  R.at(30); await R.pass(10); R.gets[0].ok('m'); await R.pass(10);
  for (let i = 29; i > 5; i--) { R.at(i); await R.pass(33); }
  assert.equal(R.gos().length, 0); await R.pass(500); assert.equal(R.gos().length, 1);
  const c = R.gos().length, s = R.sent.length;
  for (let i = 1; i <= 30; i++) { R.at(i % 2 ? i : 31 - i); await R.pass(600); }
  assert.ok(R.gos().length - c <= 30); assert.equal(R.sent.length, s); assert.equal(R.workers.length, 1);
});
await test('a quick step waits 80 ms, not the server\'s 200', async () => {
  const R = rig();
  await R.here(); R.at(6); await R.pass(50); R.at(5); await R.pass(70); const c = R.gos().length;
  await R.pass(20); assert.equal(R.gos().length, c + 1);
});
await test('stale: lines and a result of a search left change nothing anywhere', async () => {
  for (const leave of ['step', 'off', 'left']) {
    const R = rig();
    await R.here(); R.at(6); await R.pass(500); const old = R.go().id, w = R.w();
    if (leave === 'step') { R.at(5); await R.pass(500); } else if (leave === 'off') R.ana.setEngine(false); else R.ana.leave();
    const before = JSON.stringify([...R.ana.cache].map(([k, e]) => [k, e.eng])) + JSON.stringify(R.S.lines);
    for (const type of ['lines', 'done']) R.msg({ type, id: old, infos: abc, depth: 20, error: 'x' }, w);
    await R.pass(10);
    assert.equal(JSON.stringify([...R.ana.cache].map(([k, e]) => [k, e.eng])) + JSON.stringify(R.S.lines), before, leave);
    assert.equal(R.local.status(), 'ready');
  }
});
await test('stopped at once: engine off, page hidden, leaving; the worker goes after 10 s (at once on leaving), and no timer stays', async () => {
  const R = rig();
  await R.here(); R.at(6); await R.pass(500);
  R.ana.setEngine(false); assert.equal(R.w().sent.at(-1).type, 'stop'); assert.ok(!R.w().dead); await R.pass(10e3); assert.ok(R.w().dead);
  R.ana.setEngine(true); await R.pass(500); assert.equal(R.workers.length, 2, 'on again: a new one, no download'); assert.equal(R.gets.length, 1);
  R.doc.hidden = true; R.ana.seen(); assert.equal(R.w().sent.at(-1).type, 'stop'); const c = R.gos().length;
  await R.pass(5000); R.doc.hidden = false; R.ana.seen(); await R.pass(6000);
  assert.ok(!R.workers[1].dead || R.gos().length > c); assert.equal(R.gos().length, c + 1, 'back: it goes on');
  R.doc.hidden = true; R.ana.seen(); await R.pass(10e3); assert.ok(R.w().dead);
  R.doc.hidden = false; R.ana.seen(); await R.pass(10); assert.equal(R.workers.length, 3);
  R.ana.leave(); assert.ok(R.w().dead); assert.equal(R.timers().length, 0);
});
await test('hidden: a step asks nothing here', async () => {
  const R = rig(); await R.here(); R.doc.hidden = true; R.ana.seen(); R.at(6); await R.pass(1000);
  assert.equal(R.gos().length, 0); R.doc.hidden = false; R.ana.seen(); await R.pass(10); assert.equal(R.gos().length, 1);
});
await test('a play-out or free game on: no search here', async () => {
  for (const k of ['playOn', 'free']) { const R = rig(); await R.here(); R.S[k] = {}; R.at(6); await R.pass(1000); assert.equal(R.gos().length, 0); }
});
await test('an error of a search left: its instance isn\'t trusted again; the position shown is searched by another, no request', async () => {
  const R = rig();
  await R.here(); R.at(6); await R.pass(500); const old = R.go().id, w = R.w(), s = R.sent.length;
  R.at(5); await R.pass(500); R.msg({ type: 'error', id: old, error: 'unreachable' }, w); await R.pass(10);
  assert.ok(w.dead); assert.equal(R.workers.length, 2); assert.equal(R.w().sent.at(-1).tps, R.S.posG.toTPS()); assert.equal(R.sent.length, s);
  R.msg({ type: 'done', infos: abc }); await R.pass(300); assert.equal(R.S.eng.done, true); assert.equal(R.S.eng.where, 'browser');
  R.at(4); await R.pass(500); R.msg({ type: 'error', id: old, error: 'again' }); await R.pass(10); // (the second failure)
  assert.equal(R.local.status(), 'failed'); assert.equal(R.sent.length, s + 1);
});
await test('a worker gone silent: found within 2.5 s however you step, then the server', async () => {
  for (const every of [300, 1000, 5000]) {
    const R = rig();
    await R.here(); R.w(); const s = R.sent.length; R.deaf = true;
    for (let i = 0; i < 8000 / every; i++) { R.at(i % 2 ? 5 : 6); await R.pass(every); }
    assert.ok(R.workers[0].dead, every); assert.ok(R.sent.length > s, every);
    await R.pass(5000); R.at(4); await R.pass(6000);
    assert.equal(R.local.status(), 'failed', every);
  }
  const R = rig(); await R.here(); R.at(6); await R.pass(500); R.at(5); await R.pass(4000); // (one that answers isn't)
  assert.equal(R.workers.length, 1); assert.equal(R.local.status(), 'ready');
});
await test('the long search: a step ends it and its worker at once, no failure counted; not again for 3 s; ending by itself soon, it is let', async () => {
  const R = rig();
  await R.here(); R.at(6); await R.pass(500); R.msg({ type: 'lines', infos: abc, depth: 9 }); R.msg({ type: 'long', ms: 3000 }); await R.pass(500);
  const w = R.w(), g = R.gos().length;
  R.at(5); assert.ok(w.dead); await R.pass(500);
  assert.equal(R.workers.length, 2); assert.equal(R.gos().length, g + 1); assert.ok(R.go().long > 2000 && R.go().long <= 3000, R.go().long); assert.equal(R.go().ms - R.go().long, 3020, 'with all its time');
  R.at(4); await R.pass(500); assert.equal(R.workers.length, 2, 'the short ones hear a stop');
  await R.pass(3000); R.at(3); await R.pass(500); assert.equal(R.go().long, 380);
  R.msg({ type: 'long', ms: 3000 }); await R.pass(2900); R.at(2); await R.pass(500); assert.equal(R.workers.length, 2, 'nearly over');
  for (let i = 0; i < 4; i++) { await R.pass(3500); R.at(i % 2 ? 3 : 4); await R.pass(500); R.msg({ type: 'long', ms: 3000 }); R.at(5); await R.pass(500); }
  assert.equal(R.local.status(), 'ready');
});
await test('the long search begun before the worker heard of the step: that worker goes, the new position searched by another; engine off likewise', async () => {
  const R = rig();
  await R.here(); R.at(6); await R.pass(500); const old = R.go().id;
  R.at(5); await R.pass(500); const id = R.go().id, w = R.w();
  R.msg({ type: 'long', id: old, ms: 3000 }, w); assert.ok(w.dead); assert.equal(R.w().sent.at(-1).id, id);
  R.msg({ type: 'done', infos: abc }); await R.pass(10); assert.equal(R.S.eng.done, true);
  R.at(4); await R.pass(500); R.ana.setEngine(false); R.msg({ type: 'long', ms: 3000 }); assert.ok(R.w().dead); assert.equal(R.workers.length, 2);
});
for (const [why, crash] of [['an error', (R) => R.msg({ type: 'error', error: 'trap' })], ['the worker dying', (R) => R.w().onerror({ message: 'oom' })], ['no instance', (R) => R.msg({ type: 'error', id: undefined, error: 'x' })], ['a hang', (R) => R.pass(8000)], ['an illegal move', (R) => R.msg({ type: 'lines', infos: [info('a1')] })]])
  await test(`a crash (${why}): the server is asked at once, its lines shown till then kept; the next search gets a new worker`, async () => {
    const R = rig();
    await R.here(); R.at(6); await R.pass(500); R.msg({ type: 'lines', infos: abc, depth: 8 }); await R.pass(10);
    const w = R.w(), s = R.sent.length;
    await crash(R); await R.pass(10);
    assert.ok(w.dead); assert.equal(R.sent.length, s + 1); assert.equal(R.S.lines[0].move, 'a2');
    R.sent.at(-1).ok(served(['b2', 0.5])); await R.pass(300);
    assert.equal(R.S.eng.done, true); assert.ok(!R.S.eng.where, 'the server\'s, and credited so'); assert.equal(R.S.lines[0].move, 'b2');
    R.at(5); await R.pass(500); assert.equal(R.workers.length, 2);
  });
await test('twice: the server for the rest of the page; failing too, what was found here stays', async () => {
  const R = rig();
  await R.here(); R.at(6); await R.pass(500); R.w().onerror({}); R.at(5); await R.pass(500);
  R.msg({ type: 'lines', infos: abc, depth: 8 }); R.w().onerror({}); await R.pass(10);
  assert.equal(R.local.status(), 'failed');
  for (let i = 0; i < 4; i++) { for (const s of R.sent) s.ok({ error: 'busy' }); await R.pass(3000); }
  assert.equal(R.S.lines[0].move, 'a2'); assert.equal(R.S.eng.thinking, false);
  const c = R.gos().length; R.at(4); await R.pass(500); assert.equal(R.gos().length, c); assert.equal(R.gets.length, 1);
});
await test('the download failing: the server, as before', async () => {
  const R = rig(); R.at(7); await R.pass(10); R.gets[0].no(new Error('404')); await R.pass(10); R.at(6); await R.pass(500);
  assert.equal(R.sent.length, 2); assert.equal(R.gets.length, 1); assert.notEqual(R.local.status(), 'ready');
});
await test('a download failing: asked for again at a step a minute later, then four; three in all', async () => {
  const R = rig(), step = async () => { R.at(R.S.view === 6 ? 5 : 6); await R.pass(500); };
  R.at(7); await R.pass(10); R.gets[0].no(new Error('net')); await step(); await R.pass(50e3); await step(); assert.equal(R.gets.length, 1);
  await R.pass(20e3); await step(); assert.equal(R.gets.length, 2); R.gets[1].no(new Error('net')); await R.pass(100e3); await step(); assert.equal(R.gets.length, 2);
  await R.pass(150e3); await step(); assert.equal(R.gets.length, 3); R.gets[2].ok('m'); await R.pass(10); assert.equal(R.local.status(), 'ready');
  const Q = rig(); Q.at(7); for (let i = 0; i < 9; i++) { await Q.pass(10); Q.gets.at(-1).no(new Error('net')); await Q.pass(400e3); Q.at(i % 2 ? 5 : 6); await Q.pass(500); }
  assert.equal(Q.gets.length, 3); assert.equal(Q.local.status(), 'failed');
});
await test('a download without a byte for 8 s is given up and aborted; one that moves is not', async () => {
  const R = rig(); R.at(7); await R.pass(10);
  for (let i = 0; i < 5; i++) { await R.pass(7000); R.gets[0].moving(); }
  assert.ok(!R.gets[0].signal.aborted); await R.pass(8000); assert.ok(R.gets[0].signal.aborted); assert.equal(R.local.status(), 'idle');
});
await test('play-on asks for the engine: our download is aborted before its own, waits for it, then takes it from the cache', async () => {
  const R = rig(); R.at(7); await R.pass(10); R.ana.leave();
  for (const f of R.engine.beforeLoad) f();
  assert.ok(R.gets[0].signal.aborted, 'before it asks'); R.engine.state = 'loading'; await R.pass(5000);
  assert.equal(R.gets.length, 1); R.engine.state = 'ready'; R.engine.loaded(); await R.pass(10);
  assert.equal(R.gets.length, 2); R.gets[1].ok('m'); await R.pass(10); assert.equal(R.local.status(), 'ready');
  const Q = rig(); Q.engine.state = 'loading'; Q.at(7); await Q.pass(61e3); assert.equal(Q.gets.length, 0); assert.equal(Q.local.status(), 'idle', 'a stalled one isn\'t waited for without end');
});
await test('2G or Save-Data once the engine is here: still used', async () => {
  const nav = { connection: { effectiveType: '4g' } }, R = rig({ nav });
  await R.here(); nav.connection.effectiveType = 'slow-2g'; nav.connection.saveData = true; const s = R.sent.length;
  R.at(6); await R.pass(500); assert.equal(R.gos().length, 1); assert.equal(R.sent.length, s);
});
await test('credited to this browser from the first moment, where it will be searched here', async () => {
  const R = rig(); await R.here(); R.at(6); await R.pass(100); R.at(5);
  assert.equal(R.S.eng.where, 'browser'); assert.equal(R.gos().length, 1, 'not begun yet');
});
for (const [why, crash] of [['a crash', (R) => R.w().onerror({ message: 'oom' })], ['a hang', (R) => R.pass(6000)], ['a trap', (R) => R.msg({ type: 'error', error: 'x' })]])
  await test(`your miss, ${why} in its search: the server is asked, once`, async () => {
    const R = rig(); R.S.misses = [{ at: 6, ptn: 'a6' }];
    await R.here(); R.at(6); await R.pass(1000); R.msg({ type: 'done', infos: abc }); await R.pass(500);
    const s = R.sent.length; await crash(R); await R.pass(100);
    assert.equal(R.sent.length, s + 1); assert.equal(R.sent.at(-1).lines, 1);
    R.sent.at(-1).ok({ engine: 'syntaks', winProb: 0.3, pv: ['b1'], depth: 9 }); await R.pass(300);
    assert.equal(R.S.lines.find((l) => l.move === 'a6').ev.p, 0.3); assert.equal(R.S.eng.thinking, false);
    R.at(5); await R.pass(500); R.at(6); await R.pass(2000); assert.equal(R.sent.length, s + 1);
  });
await test('too slow here: the server first, this browser when it fails, the solver never', async () => {
  const R = rig();
  await R.here(); R.at(6); await R.pass(500); R.msg({ type: 'done', infos: abc, kns: 50 }); await R.pass(10);
  assert.equal(R.S.eng.done, true, 'what it found stays');
  const s = R.sent.length, c = R.gos().length;
  R.at(5); await R.pass(500); assert.equal(R.sent.length, s + 1); assert.equal(R.gos().length, c);
  R.sent.at(-1).ok({ error: 'busy' }); await R.pass(10); assert.equal(R.gos().length, c + 1); assert.ok(!R.S.eng.down);
});
await test('rather slow: twice running, then the server; once is nothing', async () => {
  const R = rig(); await R.here();
  for (const [i, kns, asked] of [[6, 100, 0], [5, 400, 0], [4, 100, 0], [3, 100, 0], [2, 100, 1]]) { const s = R.sent.length; R.at(i); await R.pass(500); assert.equal(R.sent.length, s + asked, i); if (!asked) R.msg({ type: 'done', infos: abc, kns }); await R.pass(10); }
});
await test('your miss: one search of one line, after the position\'s own; none once you step on', async () => {
  const R = rig(); R.S.misses = [{ at: 6, ptn: 'a6' }];
  await R.here(); R.at(6); await R.pass(1000); R.msg({ type: 'done', infos: abc }); assert.equal(R.gos().length, 1); await R.pass(500);
  assert.equal(R.gos().length, 2); assert.equal(R.go().lines, 1); assert.equal(R.go().ms, 1000);
  R.msg({ type: 'done', infos: [info('b1', { wdl: [200, 0, 800] })] }); await R.pass(500); // (Black to move there)
  assert.equal(R.S.lines.find((l) => l.move === 'a6').ev.p, 0.8);
  await R.pass(5000); assert.equal(R.gos().length, 2);
  const Q = rig(); Q.S.misses = [{ at: 6, ptn: 'a6' }]; await Q.here(); Q.at(6); await Q.pass(500); Q.msg({ type: 'done', infos: abc }); await Q.pass(100); Q.at(5); await Q.pass(1000);
  assert.ok(!Q.gos().some((g) => g.lines === 1));
});
await test('no search ahead of you here (as before on the server)', async () => {
  const R = rig({ prefetch: true }); R.at(7); await R.pass(10); R.sent[0].ok(served(['a2', 0.5])); R.gets[0].ok('m'); await R.pass(5000);
  assert.equal(R.gos().length, 0); assert.equal(R.sent.length, 1);
});
await test('each symmetry: the same position goes to the engine as at sym 0, the answer comes back turned', async () => {
  const plies = ['a1', 'f6', 'c3', 'd4', 'c4', 'd3', 'b4'], base = rig();
  await base.here(); base.at(6); await base.pass(500);
  for (let s = 1; s < 8; s++) {
    const x = toServer(s, 6), R = rig({ sym: s, plies: plies.map(x.fwd) });
    await R.here(); R.at(6); await R.pass(500);
    assert.equal(R.go().tps, base.go().tps, 'sym ' + s);
    R.msg({ type: 'lines', infos: abc }); await R.pass(10);
    assert.equal(R.S.lines[0].move, x.fwd('a2'));
  }
});

// ---------- the answer's shape, against the server's own ----------
await test('shape: exactly what server/syntaks.js answers for the same engine lines (White, Black, mates, one line, a short set)', async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-local-')), bin = path.join(T, 'tei');
  const set = {
    '1 5': ['info depth 8 multipv 1 score cp 35 wdl 620 10 370 nodes 900 pv Ca2 1b3> 2c3+11 ' + 'd1 d2 d3 d4 d5 d6 e1 e2 e3 e4 e5', 'info depth 8 multipv 2 score cp -10 wdl 480 0 520 nodes 950 pv a4 b4', 'info depth 7 multipv 3 score mate -3 nodes 990 pv a5'],
    '2 5': ['info depth 8 multipv 1 score mate 2 wdl 1000 0 0 nodes 900 pv a3 b3', 'info depth 8 multipv 2 score cp 20 wdl 530 10 460 nodes 950 pv a4 b4'],
    '2 6': ['info depth 12 multipv 1 score mate -2 nodes 70 pv f1 f2'], '1 6': ['info depth 12 score mate 4 nodes 70 pv f1 f2'],
  };
  fs.writeFileSync(bin, `#!${process.execPath}\nconst set = ${JSON.stringify(set)}; let k = ''; require('readline').createInterface({ input: process.stdin }).on('line', (l) => { if (l.startsWith('position')) k = l.split(' ').slice(-2).join(' '); if (l.startsWith('go')) { for (const x of set[k]) console.log(x); console.log('bestmove ' + set[k][0].split(' pv ')[1].split(' ')[0]); } });\n`, { mode: 0o755 });
  process.env.TINUE_SYNTAKS = bin;
  const server = await import('../server/syntaks.js');
  for (const k of Object.keys(set)) for (const lines of [3, 1]) {
    if (lines === 1 && set[k].length > 1) continue;
    const tps = 'x6/x6/x6/x6/x6/x6 ' + k, { ms, ...want } = await server.analyze(tps, 2, { lines });
    const infos = set[k].map(parseInfo), { ms: _, ...got } = shape({ infos, depth: want.depth, nodes: want.nodes, ms: 0 }, tps, lines);
    assert.deepEqual(got, want, k + ' lines ' + lines);
  }
  fs.rmSync(T, { recursive: true, force: true });
});

// ---------- the worker ----------
const src = (f) => fs.readFileSync(new URL('../public/syntaks/' + f, import.meta.url), 'utf8');
// The worker as the browser runs it: worker.js (importScripts), then analysis-worker.js, in one scope.
function worker(onmessage) {
  const self = { location: { search: '' }, postMessage: (m) => onmessage(m) };
  new Function('self', 'importScripts', src('worker.js') + '\n' + src('analysis-worker.js') + '\nself.infoOf = infoOf; self.hook = (f) => { const t = tei; tei = (l) => { f(l); return t(l); }; }; self.fake = (f) => { tei = f; booted = Promise.resolve(); }; self.print = (l) => { lines.push(l); while (onLine && heard < lines.length) onLine(lines[heard++]); }; self.clear = () => { lines = []; };')(self, () => {});
  return self;
}
await test('info lines: the same as shared/tei.js reads them; text and cut-short lines are none', () => {
  const w = worker(() => {});
  for (const l of ['info depth 9 multipv 2 score cp 31 wdl 400 300 300 nodes 812 pv c3 d4', 'info depth 9 score mate -3 nodes 8 pv c3', 'info depth 9 multipv 1 score cp 31 lowerbound nodes 812 pv c3', 'info string score cp 3', 'info depth 4 score cp', 'info depth 4 score', 'info depth 4 nodes 3', 'bestmove a1', 'info  depth 9 score cp 0 upperbound'])
    assert.deepEqual(w.infoOf(l), parseInfo(l), l);
});
// A scripted engine: each go prints one search's lines, then what is left of a millisecond clock moves.
async function script(gos, job = {}) {
  const out = [], cmds = [], w = worker((m) => m.type !== 'heard' && out.push(m)), real = performance.now.bind(performance);
  let t = 0, k = 0;
  performance.now = () => t;
  try {
    w.fake((l) => { cmds.push(l); if (l.startsWith('go')) { w.clear(); for (const x of gos[Math.min(k, gos.length - 1)]) typeof x === 'number' ? t += x : w.print(x); k++; } return []; });
    w.onmessage({ data: { type: 'go', id: 1, tps: 'T', halfKomi: 4, lines: 3, ms: 3000, nodes: 3e6, ...job } });
    for (let i = 0; i < 400 && out.at(-1)?.type !== 'done'; i++) await new Promise((r) => setTimeout(r));
  } finally { performance.now = real; }
  return { out, cmds };
}
const L = (m, d, mv, x = 'score cp 5 wdl 500 0 500') => `info depth ${d} multipv ${m} ${x} nodes 10000 pv ${mv}`;
await test('sets: whole ones only, deeper ones only, bounded lines never, a move once; one cut short only as the last word, with three lines', async () => {
  const { out, cmds } = await script([
    [L(1, 6, 'a1'), L(2, 6, 'b1'), L(3, 6, 'c1'), 50],
    [L(1, 1, 'f6'), L(2, 1, 'e6'), L(3, 1, 'd6'), L(1, 7, 'f5', 'score cp 9 lowerbound'), 60, L(1, 7, 'b1'), 60],
    [L(1, 5, 'd1'), 2000],
    [L(1, 7, 'b1'), 1000]]);
  assert.deepEqual(cmds.slice(0, 5), ['setoption name HalfKomi value 4', 'teinewgame 6', 'setoption name MultiPV value 3', 'position tps T', 'go movetime 50']);
  const all = out.map((m) => m.infos.map((i) => i.pv[0]).join(' '));
  assert.deepEqual(all[0], 'a1 b1 c1'); assert.equal(all.at(-1), 'b1 a1 c1'); assert.equal(out.at(-1).depth, 7);
  assert.ok(!all.some((x) => /[def]/.test(x))); assert.ok(out.every((m) => m.ms > 3000 || m.depth === 6));
});
await test('the same depth searched again: the order shown stays', async () => {
  const { out } = await script([[L(1, 8, 'a1'), L(2, 8, 'b1'), L(3, 8, 'c1'), 100], [L(1, 8, 'b1'), L(2, 8, 'a1'), L(3, 8, 'd1'), 150]]);
  assert.ok(out.length > 1 && out.every((m) => m.infos.map((i) => i.pv[0]).join() === 'a1,b1,c1'));
});
await test('the long search: all the time left, from a clean hash, said first; its own answer at the depth shown counts, live; its bounds end it through the engine\'s clock', async () => {
  const short = [L(1, 8, 'a1'), L(2, 8, 'b1'), L(3, 8, 'c1'), 130];
  const { out, cmds } = await script([short, short, short, [L(1, 7, 'e1'), L(2, 7, 'f1'), L(3, 7, 'd1'), 300, L(1, 8, 'b1'), L(2, 8, 'a1'), L(3, 8, 'c1'), 300, L(1, 9, 'b2'), L(2, 9, 'b1'), L(3, 9, 'c1'), 2410]], { long: 380, ms: 3400 });
  assert.deepEqual(cmds.slice(-3), ['teinewgame 6', 'position tps T', 'go nodes 3000000 movetime 3010']);
  const k = out.findIndex((m) => m.type === 'long');
  assert.deepEqual({ ...out[k] }, { type: 'long', id: 1, ms: 3010 });
  assert.deepEqual(out.slice(k + 1).map((m) => [m.type, m.depth, m.infos[0].pv[0]]), [['lines', 8, 'b1'], ['lines', 9, 'b2'], ['done', 9, 'b2']]);
  const m = await script([short, short, short, [L(1, 6, 'x', 'score mate 3'), L(2, 6, 'y', 'score mate 3'), 400]], { long: 380 });
  assert.ok(m.out.at(-1).type === 'done');
});
await test('the bounds: time, nodes, depth, every line a mate, the first a mate for 1.2 s; a fewer-move position ends too', async () => {
  const d = (x) => x.out.at(-1);
  const three = (dep, sc) => [L(1, dep, 'a1', sc), L(2, dep, 'b1', sc), L(3, dep, 'c1', sc), 100];
  const at = async (gos, j) => d(await script(gos, j));
  assert.ok((await at([three(8)])).ms >= 2990);
  assert.equal((await at([three(8)], { nodes: 30000 })).nodes, 30000);
  assert.equal((await at([three(24)])).ms, 100);
  assert.equal((await at([three(8, 'score mate 3')])).ms, 100);
  assert.ok((await at([three(4, 'score mate 3')])).ms >= 1200, 'not deep enough to be sure of the mate');
  assert.ok((await at([[L(1, 8, 'a1', 'score mate 9'), L(2, 8, 'b1'), L(3, 8, 'c1'), 100]])).ms >= 1200);
  assert.equal((await at([[L(1, 8, 'a1'), 100]])).infos.length, 1);
});

const WASM = new URL('../public/syntaks/syntaks.wasm', import.meta.url);
if (!fs.existsSync(WASM)) console.log('   (the real engine skipped: no public/syntaks/syntaks.wasm in this checkout)');
else {
  const module = await WebAssembly.compile(fs.readFileSync(WASM)), got = [], cmds = [];
  const w = worker((m) => m.type !== 'heard' && got.push(m)); w.hook((l) => cmds.push(l));
  const until = async (f, ms = 8000) => { const t = Date.now(); while (!got.some(f)) { if (Date.now() - t > ms) throw new Error('no message'); await new Promise((r) => setTimeout(r, 2)); } return got.find(f); };
  const go = (id, tps, o = {}) => w.onmessage({ data: { type: 'go', id, tps, halfKomi: 4, lines: 3, ms: 400, nodes: 3e6, ...o } });
  const quiet = 'x6/x6/x2,1,x3/x3,2,x2/x6/2,x5 1 3', g = Game.fromTPS(quiet, 2);
  await test('the real engine: a go sent before it has booted; three legal lines, live then done', async () => {
    w.onmessage({ data: { type: 'init', module } }); go(1, quiet);
    const r = await until((m) => m.id === 1 && m.type === 'done');
    assert.equal(r.infos.length, 3); for (const i of r.infos) assert.ok(g.isLegal(g.parseMove(i.pv[0])));
    assert.ok(got.some((m) => m.type === 'lines' && m.id === 1)); assert.ok(r.depth >= 5); assert.ok(r.kns > 0);
  });
  await test('a newer search takes over within a chunk, the old one silent; stop: silence', async () => {
    go(2, quiet, { ms: 3000 }); await new Promise((r) => setTimeout(r, 120)); go(3, quiet, { lines: 1 });
    const r = await until((m) => m.id === 3 && m.type === 'done'); assert.equal(r.infos.length, 1);
    assert.ok(!got.some((m) => m.id === 2 && m.type === 'done'));
    go(4, quiet, { ms: 3000 }); await new Promise((r) => setTimeout(r, 150)); w.onmessage({ data: { type: 'stop' } }); const k = got.length;
    await new Promise((r) => setTimeout(r, 500)); assert.equal(got.length, k);
  });
  await test('options are sent when they change, the hash cleared with the komi; a mate; a rejected position is an error and the next search is sound', async () => {
    assert.deepEqual(cmds.filter((c) => /MultiPV|HalfKomi|newgame/.test(c)), ['setoption name HalfKomi value 4', 'teinewgame 6', 'setoption name MultiPV value 3', 'setoption name MultiPV value 1', 'setoption name MultiPV value 3']);
    cmds.length = 0; go(5, 'x6/x6/x6/x6/1,1,1,1,1,x/2,2,2,2,x2 1 6', { halfKomi: 0 });
    const r = await until((m) => m.id === 5 && m.type === 'done'); assert.match(r.infos[0].pv[0], /^C?f2$/); assert.ok(r.infos[0].mate > 0);
    assert.deepEqual(cmds.slice(0, 2), ['setoption name HalfKomi value 0', 'teinewgame 6']);
    go(6, 'x6/x6/x6/x6/x6/x6/x6 1 2'); assert.match((await until((m) => m.id === 6)).error, /rejected/);
    go(7, quiet); assert.equal((await until((m) => m.id === 7 && m.type === 'done')).infos.length, 3);
  });
  await test('the long search, real: deeper than short ones, heard live, its node and depth bounds end it; the next search is sound', async () => {
    cmds.length = 0; go(20, quiet, { ms: 1800, long: 380 });
    const r = await until((m) => m.id === 20 && m.type === 'done'); assert.ok(r.ms < 2300, r.ms); assert.equal(r.infos.length, 3);
    assert.ok(cmds.some((c) => /^go nodes/.test(c))); assert.ok(got.some((m) => m.type === 'long' && m.id === 20));
    const c = cmds.length; go(24, quiet, { ms: 2200, long: 1600 }); await until((m) => m.id === 24 && m.type === 'done');
    assert.ok(cmds.slice(c).filter((x) => x.startsWith('go')).length <= 9, 'no work while the long one waits');
    go(21, quiet, { ms: 6000, long: 380, nodes: 400000 }); assert.ok((await until((m) => m.id === 21 && m.type === 'done')).ms < 5000);
    const t = Date.now(); go(22, 'x6/x6/x6/x6/1,1,1,1,1,x/2,2,2,2,x2 1 6', { ms: 8000, long: 1 }); // (a mate seen in the long one: the engine's clock)
    const m = await until((x) => x.id === 22 && x.type === 'done'); assert.ok(m.infos[0].mate > 0); assert.ok(Date.now() - t < 3000);
    go(23, quiet, { ms: 300 }); assert.equal((await until((x) => x.id === 23 && x.type === 'done')).infos.length, 3);
  });
}
await test('play-on\'s engine is its own: nothing of the analysis in its files, and production loads none of it', () => {
  const pub = (f) => fs.readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
  for (const f of ['syntaks.js', 'syntaks/worker.js', 'defend.js', 'app.js']) assert.ok(!/analysis-worker|syntaks-analysis|MultiPV/.test(pub(f)), f);
  assert.match(pub('syntaks-analysis.js'), /new Worker\(workerURL\)/);
  assert.match(pub('syntaks-analysis.js'), /Promise\.all\(\[fetch\(play\.wasmURL, \{ signal \}\), workerURL \|\| script\(signal\)\]\)/, 'the worker\'s script comes with the engine: one replaced needs no network');
  assert.ok(!/play\.(search|load)\b/.test(pub('syntaks-analysis.js')));
});
console.log(`test-analysis-local: ${n} ok`);
process.exit();
