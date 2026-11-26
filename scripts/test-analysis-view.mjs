// The analysis view's asking half (public/analysis-view.js createAnalysis) against fakes, with a clock of its own: searches
// joined in flight, the pacing wait, proofs over estimates, the solver's facts.
import assert from 'node:assert/strict';
import { createAnalysis } from '../public/analysis-view.js';
import { Game } from '../shared/tak.js';

const tick = () => new Promise((r) => setImmediate(r));
function rig({ size = 6, plies = ['a1', 'f6', 'c3', 'd4', 'c4', 'd3', 'b4'], reply = () => undefined, prefetch = false } = {}) {
  let t = 1e6, timers = [], seq = 0;
  const sent = [], aborted = [];
  const S = { p: { size, komi: 0, sym: 0, tree: {} }, x: { back: (m) => m, tps: (x) => x, answer: (r) => r, analysis: (r) => r, facts: (r) => r }, solver: 1, hist: [], moves: plies.map((ptn) => ({ ptn })),
    misses: [], view: null, branch: null, onBranch: false, status: 'solved', lines: [], loadedKey: null };
  const official = () => S.moves.map((m) => m.ptn), gameAt = (ps) => { const g = new Game(size); for (const m of ps) g.play(m); return g; };
  const d = { S: () => S, board: { snaps: [], cur: 0 }, engine: { lines: async () => ({ wins1: [], wins3: [], threats: [], tinue: false, pinned: {} }), analyze: async () => ({ kind: 'none', side: 1 }) },
    tiltak: { stop() {}, supports: (n) => n < 6, analyze: () => new Promise(() => {}) }, SRC: {}, store: { get: (k, x) => x, set() {} },
    serverAnalyze: (tps, komi, lines, ctl) => new Promise((ok, no) => {
      const r = { tps, lines, ok, no }, a = reply(r, sent.push(r));
      ctl.signal.addEventListener('abort', () => { aborted.push(tps); no(new Error('abort')); });
      if (a !== undefined) ok(a);
    }),
    finePointer: { matches: true }, pend: () => null, shownLine: official, officialLine: official, gameAt, enginePos: (p) => ({ plies: p }), fromEngine: (s, r) => r, treePlies: () => [], colorName: String, esc: String, whiteChance: () => 0.5,
    showLine: async () => {}, afterExplore() {}, now: () => t, later: (f, ms) => { timers.push({ id: ++seq, at: t + ms, f }); return seq; }, drop: (id) => { timers = timers.filter((x) => x.id !== id); }, prefetch };
  const ana = createAnalysis(d);
  const pass = async (ms) => { const end = t + ms; for (;;) { await tick(); await tick(); timers.sort((a, b) => a.at - b.at); if (!timers.length || timers[0].at > end) break; const x = timers.shift(); t = x.at; x.f(); } t = end; await tick(); await tick(); };
  const at = (i) => { S.view = i >= official().length ? null : i; ana.show(); };
  return { S, d, ana, pass, at, sent, aborted };
}
const answer = (r, ...ls) => ({ engine: 'syntaks', depth: 12, multipv: true, lines: ls.map(([move, winProb]) => ({ move, pv: [move], winProb, mate: null, depth: 12 })) });
let n = 0;
const test = async (name, f) => { try { await f(); n++; } catch (e) { console.log('FAIL', name, e); process.exitCode = 1; } };

await test('a search left and come back to, then failing, falls back to the solver', async () => {
  let down = false;
  const R = rig({ reply: () => (down ? { error: 'busy' } : undefined) });
  R.at(6); await R.pass(500); R.at(5); await R.pass(500); R.at(6); await R.pass(500);
  down = true; for (const s of R.sent) s.ok({ error: 'busy' });
  await R.pass(5000);
  assert.equal(R.S.eng.thinking, false); assert.equal(R.S.eng.down, true); assert.equal(R.S.eng.src, 'solver');
});
await test('refused likewise: asked again when the server says', async () => {
  let first = true;
  const R = rig({ reply: (r) => (first ? undefined : answer(r, ['a2', 0.5])) });
  R.at(6); await R.pass(500); R.at(5); await R.pass(500); R.at(6); await R.pass(500);
  first = false; for (const s of R.sent) s.ok({ refused: 3 });
  await R.pass(5000);
  assert.equal(R.S.eng.done, true); assert.equal(R.S.lines[0].move, 'a2');
});
await test('a prefetch joined: your miss there is judged after it', async () => {
  const R = rig({ prefetch: true, reply: (r, k) => (k === 1 ? answer(r, ['a2', 0.5]) : r.lines === 1 ? { engine: 'syntaks', depth: 9, winProb: 0.2, mate: null, pv: ['b1'] } : undefined) });
  R.S.misses = [{ at: 6, ptn: 'a6' }];
  R.at(7); await R.pass(1000);
  assert.equal(R.sent.length, 2, 'one position ahead, no more, before a step');
  R.at(6); await R.pass(500);
  R.sent[1].ok(answer(R.sent[1], ['b4', 0.6]));
  await R.pass(2000);
  assert.ok(R.sent.some((s) => s.lines === 1));
  assert.equal(R.S.lines.find((l) => l.move === 'a6').ev.kind, 'prob');
});
await test('engine off within the third search\'s wait: nothing more is sent', async () => {
  const R = rig();
  R.at(6); await R.pass(500); R.at(5); await R.pass(500); R.at(4); await R.pass(20);
  assert.equal(R.sent.length, 2);
  R.ana.setEngine(false); await R.pass(3000);
  assert.equal(R.sent.length, 2);
});
await test('a third search is asked once, though its position is left and come back to within the wait', async () => {
  const R = rig();
  R.at(6); await R.pass(500); R.at(5); await R.pass(500); R.at(4); await R.pass(20); R.ana.show(); await R.pass(500);
  assert.equal(R.sent.length, 3);
});
await test('every move proven to lose: the estimates do not say otherwise', async () => {
  const R = rig({ reply: (r) => answer(r, ['a2', 0.45], ['a3', 0.4]) });
  R.d.engine.lines = async () => ({ wins1: [], wins3: [], threats: ['b4'], tinue: true, pinned: {} });
  R.at(7); await R.pass(500);
  assert.ok(R.S.lines.length >= 2);
  for (const l of R.S.lines) assert.deepEqual([l.ev.kind, l.ev.proven], ['loss', true]);
});
await test('a step on from a proven win stays a proven loss when the engine answers', async () => {
  const R = rig({ reply: (r, k) => answer(r, k === 1 ? ['b4', 0.8] : ['a2', 0.45]) });
  R.d.engine.lines = async (p) => ({ wins1: [], wins3: p.plies.length === 6 ? ['b4'] : [], threats: [], tinue: false, pinned: {} });
  R.at(6); await R.pass(500); R.at(7); await R.pass(500);
  for (const l of R.S.lines) assert.deepEqual([l.ev.kind, l.ev.proven], ['loss', true]);
});
await test('facts another request took the place of are asked for again', async () => {
  const R = rig(); let k = 0;
  R.d.engine.lines = async () => (k++ ? { wins1: [], wins3: [], threats: ['b4'], tinue: false, pinned: {} } : null);
  R.at(7); await R.pass(500);
  assert.deepEqual(R.S.sol?.threats, ['b4']);
});
await test('Tiltak crashing in a search begun elsewhere falls back where it is now', async () => {
  const ps = [], R = rig({ size: 5, plies: ['a1', 'e5', 'c3', 'd4', 'c4'], prefetch: true });
  R.d.tiltak.analyze = () => new Promise((ok, no) => ps.push({ ok, no }));
  R.at(5); await R.pass(500); ps[0].ok({ pv: ['a2'], winProb: 0.5, depth: 5, nodes: 10 }); await R.pass(1000);
  assert.equal(ps.length, 2);
  R.at(4); await R.pass(500); ps[1].no(new Error('crash')); await R.pass(500);
  assert.equal(R.S.eng.thinking, false); assert.equal(R.S.eng.down, true);
});
console.log(`test-analysis-view: ${n} ok`);
