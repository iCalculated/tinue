// The analysis after a puzzle: production's engine row in app.js at source level (app.js runs only in a browser), and the
// analysis view (public/analysis-view.js): its asking half run against fakes with a clock, its drawing at source level.
// No answer is written for a position no longer shown; what the rate limit allows is asked, and a refusal is never "down".
//   node scripts/test-analysis-src.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAnalysis } from '../public/analysis-view.js';
import { Game } from '../shared/tak.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok', name); };
const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
// Code only: comments (which may name what the code must not do) are dropped before the checks.
const code = (src) => src.replace(/(^|\s)\/\/[^\n]*/g, '$1');
// A function's source, by brace matching from its first '{' after the parameter list (as test-freeplay.mjs).
function fn(name) {
  const i = app.search(new RegExp(`(?<=^|\\n)(async )?function ${name}\\(`));
  assert.ok(i >= 0, `function ${name} in app.js`);
  let d = 0;
  const j = app.indexOf('{', app.indexOf(')', i));
  for (let k = j; k < app.length; k++) { if (app[k] === '{') d++; else if (app[k] === '}' && --d === 0) return code(app.slice(i, k + 1)); }
  throw new Error(name);
}
const view = code(readFileSync(new URL('../public/analysis-view.js', import.meta.url), 'utf8'));
const ENGINE = ['runEngine', 'runServer', 'runTiltak', 'runSolver', 'setLines'];
const GUARD = /live\(\)|S\.evalKey !== /;
const firstAsync = (src) => Math.min(...[/\bawait\b/, /\bfetch\(/, /\.then\(/, /setTimeout\(/].map((r) => { const m = r.exec(src); return m ? m.index : Infinity; }));

await test('runEngine clears the shapes and the lines before its first await, fetch or .then', () => {
  const src = fn('runEngine'), a = firstAsync(src);
  for (const s of ['board.shapes?.([])', 'S.lines = []', 'S.sol = null', 'anaCtl?.abort()', 'tiltak.stop()']) {
    const i = src.indexOf(s);
    assert.ok(i >= 0 && i < a, `${s} before the first async step`);
  }
});

await test('every write of the lines (S.lines, S.sol, S.eng) after an async step is preceded by a live() check', () => {
  for (const name of ENGINE) {
    const src = fn(name);
    const a = firstAsync(src);
    for (const m of src.matchAll(/S\.(lines|sol|eng) = /g)) {
      if (m.index < a && name === 'runEngine') continue; // synchronous: the position is the one shown
      // the nearest start of a block callback, resumption point or function before the write
      const before = src.slice(0, m.index);
      const j = Math.max(before.lastIndexOf('=> {'), before.lastIndexOf('await '), before.lastIndexOf('function '));
      assert.ok(GUARD.test(before.slice(j)), `${name}: ${src.slice(m.index, m.index + 30)}… without a live() check before it`);
    }
  }
});

await test('board.shapes: in app.js only runEngine, to clear; in the view only drawArrows, after its check of the position', () => {
  assert.equal([...code(app).matchAll(/board\.shapes\?*\.?\(/g)].length, 1);
  assert.match(fn('runEngine'), /board\.shapes\?\.\(\[\]\)/);
  assert.equal([...view.matchAll(/board\.shapes\?*\.?\(/g)].length, 1);
  assert.match(view, /function drawArrows\([^\n]*\n[^\n]*\n\s*if \(!ui \|\| cur\?\.s !== S \|\| S\.evalKey !== cur\.path\) return;[\s\S]*board\.shapes/);
});

await test('6×6: runServer (Syntaks on the server) falls back to the solver, never to Tiltak (Sasha, 2026-11-21)', () => {
  const src = fn('runServer');
  assert.doesNotMatch(src, /runTiltak\(|tiltak\./, 'no Tiltak from the 6×6 path');
  assert.match(src, /const fallback = \(\) => \{ if \(live\(\)\) runSolver\(s, key, plies\); \}/);
  assert.match(view, /function search\(P\) \{\s*if \(syntaksBoard\(P\.size, P\.komi\)\) ask6\(P\);\s*else if \(tiltak\.supports\(P\.size, P\.komi\)\) runTiltak\(P\);\s*else runSolver\(P, false\);/);
  assert.doesNotMatch(view.slice(view.indexOf('function ask6'), view.indexOf('function misses')), /[tT]iltak/, 'no Tiltak from the view\'s 6×6 path');
  assert.match(fn('runTiltak'), /if \(!tiltak\.supports\(S\.p\.size, S\.p\.komi \|\| 0\)\) \{ tiltak\.stop\(\); return runSolver\(/, 'runTiltak asks supports() first (false on 6×6)');
});

await test('Tiltak searches here are by time: no nodes: key in a tiltak.analyze call', () => {
  for (const [name, src] of [...ENGINE.map((x) => [x, fn(x)]), ['view', view]]) {
    for (const m of src.matchAll(/tiltak\.analyze\(\{/g)) {
      let d = 0, k = m.index + 'tiltak.analyze('.length;
      for (; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}' && --d === 0) break; }
      const arg = src.slice(m.index, k + 1).replace(/onInfo: \(r\) => \{[\s\S]*$/, '');
      assert.ok(!/\bnodes\s*:/.test(arg), `${name}: ${arg}`);
      assert.match(arg, /\bms: \d+/, `${name}: a time limit`);
    }
  }
});

await test('production asks for one line at the old URL; the view for three; a server without lines answers one', () => {
  // (the position as the puzzle's own orientation writes it, and the answer turned to the page's labels before it is
  // read: pagesym.js toServer, identities at s = 0; scripts/test-pagesym.mjs runs both under every symmetry)
  assert.match(fn('runServer'), /serverAnalyze\(s\.x\.tps\(g\.toTPS\(\), komi\), komi, 1, ctl\)\.then\(\(r\) => \{\s*if \(!live\(\)\) return;\s*r = s\.x\.analysis\(r\);/);
  for (const src of [fn('runServer'), view]) assert.match(src, /\(r\.lines \?\? \[r\]\)\.map\(\(l, i\) => fromSyntaks\(l, (P\.)?mover, i\)\)/, 'the lines carry their index (mpv)');
  assert.match(fn('serverAnalyze'), /lines > 1 \? '&lines=' \+ lines : ''/, 'one line: the old URL');
  assert.match(fn('serverAnalyze'), /if \(ctl\.signal\.aborted\) stop\(\);/, 'an already-aborted ctl aborts the fetch at once');
});

await test('a miss that ends the game is a line, not a silence; every miss the lines don\'t have is judged exactly first', () => {
  // (tour19: a6 then f1+ said "no win ≤2")
  const ms = view.slice(view.indexOf('function misses'), view.indexOf('let tj = null'));
  assert.match(ms, /for \(const p of P\.pins\.filter\(\(x\) => x\.tags\.includes\('yours'\) && !e\.eng\.lines\.some\(\(l\) => l\.move === x\.move\)\)\) \{/);
  assert.match(ms, /const q = quickLine\(c, p\.move, P\.mover, P\.s\.x\.back\);\s*if \(q\) \{ e\.eng = \{ \.\.\.e\.eng, lines: \[\.\.\.e\.eng\.lines, q\] \}; got\(P\.key\); \} else ask \|\|= /);
  assert.match(ms, /if \(!isCur\(P\) \|\| !on \|\| jobs\.has\(id\)\) return;[\s\S]*?\n\s+if \(wait\(\) > 0\) \{ startT = later\(send, wait\(\)\); return; \}/, 'never sent from a visit left');
  assert.match(view, /let cl = quickLine\(c, m, P\.mover, x\.back\);[^\n]*\n\s*if \(!cl\) \{/);
});

await test('the puzzle pins come from the tree (treePlies), not from how the played line ends', () => {
  assert.match(view, /const tree = d\.treePlies\(\), pins = over \? \[\] : pinnedAt\(\{[^;]* tree \}\);/);
  assert.ok(!/wins:/.test(view), 'no "ends in a win" shortcut');
  // treePlies on a puzzle with a play-on game won after one tree move pair: [left at Sb4, null], nothing after
  const make = new Function('S', 'gameAt', 'officialLine', 'pliesLeftOf', fn('treePlies') + '; return treePlies;');
  const tree = { Sb4: { r: 'c4', n: { b5: { r: 'e1', n: 'win' } } } };
  const left = (node) => { const d = (x) => (x === 'win' ? 1 : x == null ? 0 : 2 + Math.max(...Object.values(x).map((v) => d(v.n)))); return d(node); };
  const S = { p: { tree }, solver: 1, hist: [], moves: ['Sb4', 'c4', 'a3', 'a4', 'b4'].map((ptn) => ({ ptn })) };
  const won = { result: () => ({ winner: 1 }) };
  assert.deepEqual(make(S, () => won, () => S.moves.map((m) => m.ptn), left)(), [5, null]);
  // the tree's own line to its road: every ply, the last a win in 1
  S.moves = ['Sb4', 'c4', 'b5', 'e1', 'a5'].map((ptn) => ({ ptn }));
  assert.deepEqual(make(S, () => won, () => S.moves.map((m) => m.ptn), left)(), [5, null, 3, null, 1]);
  // a slow win (off the tree, not over): nothing from there
  S.moves = ['Sb4', 'c4', 'd5'].map((ptn) => ({ ptn }));
  assert.deepEqual(make(S, () => ({ result: () => null }), () => S.moves.map((m) => m.ptn), left)(), [5, null]);
});

await test('playPV acts only on lines made for the position shown (PTN Ninja loads a line in 60 ms)', () => {
  const src = fn('playPV');
  const k = src.indexOf('S.evalKey !== line.slice(0, at).join(\' \')');
  assert.ok(k > 0 && k < src.indexOf('S.lines'), 'the key check comes before S.lines is read');
});

// ---------- the view's asking half, run ----------
// A page of fakes: a 6×6 puzzle solved in three plies, a clock that only moves when told, /api/analyze answered by `reply`.
const tick = () => new Promise((r) => setImmediate(r));
function rig({ size = 6, plies = ['a1', 'f6', 'c3', 'd4', 'c4', 'd3', 'b4'], reply, prefetch = false, stored } = {}) {
  let t = 1e6, timers = [], seq = 0;
  const sent = [], aborted = [], tilt = [], disk = new Map(stored ? [['anaEngine', stored.on]] : []);
  const S = { p: { size, komi: 0, sym: 0, tree: {} }, x: { back: (m) => m, tps: (x) => x, answer: (r) => r, analysis: (r) => r, facts: (r) => r }, solver: 1, hist: [], moves: plies.map((ptn) => ({ ptn })),
    misses: [], view: null, branch: null, onBranch: false, status: 'solved', lines: [], loadedKey: null };
  const official = () => S.moves.map((m) => m.ptn), gameAt = (ps) => { const g = new Game(size); for (const m of ps) g.play(m); return g; };
  const shown = () => S.branch && S.onBranch ? [...official().slice(0, S.branch.at), ...S.branch.moves] : official();
  const answer = (tps) => { const g = Game.fromTPS(tps, 0), ms = g.legalMoves().slice(0, 4).map((m) => g.moveToPTN(m)); return { engine: 'syntaks', depth: 9, multipv: true, lines: [0.6, 0.55, 0.4].map((p, i) => ({ move: ms[i], pv: [ms[i]], winProb: p, mate: null, depth: 9 })) }; };
  const d = { S: () => S, board: { snaps: [], cur: 0, append: (m) => d.appended = m }, engine: { lines: async () => ({ wins1: [], wins3: [], threats: [], tinue: false, pinned: {} }), analyze: async () => ({ kind: 'none', side: 1 }) },
    tiltak: { stop: () => tilt.push('stop'), supports: (n) => n < 6, analyze: (o) => { tilt.push(o.tps); return new Promise(() => {}); } }, SRC: {}, store: { get: (k, x) => disk.has(k) ? disk.get(k) : x, set: (k, v) => disk.set(k, v) },
    serverAnalyze: (tps, komi, lines, ctl, read) => new Promise((ok, no) => { const r = { tps, lines, at: t, done: (x) => ok(x), fail: no }; sent.push(r); ctl.signal.addEventListener('abort', () => { aborted.push(tps); no(new Error('abort')); }); const a = reply?.(r, answer); if (a === undefined && reply) return; ok(a ?? answer(tps)); }),
    finePointer: { matches: true }, pend: () => null, shownLine: shown, officialLine: official, gameAt, enginePos: (p) => ({ plies: p }), fromEngine: (s, r) => r, treePlies: () => [], colorName: String, esc: String, whiteChance: () => 0.5,
    showLine: async () => {}, afterExplore: () => {}, now: () => t, later: (f, ms) => { timers.push({ id: ++seq, at: t + ms, f }); return seq; }, drop: (id) => { timers = timers.filter((x) => x.id !== id); }, prefetch };
  const ana = createAnalysis(d);
  const pass = async (ms) => { const end = t + ms; for (;;) { await tick(); await tick(); timers.sort((a, b) => a.at - b.at); if (!timers.length || timers[0].at > end) break; const x = timers.shift(); t = x.at; x.f(); } t = end; await tick(); await tick(); };
  const at = (i) => { S.view = i >= official().length ? null : i; S.onBranch = false; ana.show(); };
  return { S, d, ana, pass, at, sent, aborted, tilt, official };
}

await test('an answer for a position left goes to the cache, never to the one shown; back there, it is drawn at once and nothing is asked', async () => {
  const held = [], R = rig({ reply: (r) => { held.push(r); } });
  R.at(6); await R.pass(500);
  R.at(5); await R.pass(500);
  assert.equal(R.sent.length, 2);
  const key = R.S.evalKey;
  held[0].done({ engine: 'syntaks', depth: 12, lines: [{ move: 'e5', pv: ['e5'], winProb: 0.9, mate: null, depth: 12 }] }); await R.pass(10);
  assert.equal(R.S.evalKey, key);
  assert.ok(!R.S.lines.some((l) => l.move === 'e5' && !l.prov), 'not this position\'s');
  R.at(6);
  assert.equal(R.S.lines[0].move, 'e5', 'drawn in the same task');
  assert.equal(R.S.eng.thinking, false);
  await R.pass(1000);
  assert.equal(R.sent.length, 2, 'asked once');
});
await test('a held arrow sends two searches at most, the last for the position it stops on', async () => {
  const R = rig({ plies: 'a1 f6 c3 d4 c4 d3 b4 e4 b3 e3 b2 e2 b5 e5 a5 f5 a4 f4 a3 f3'.split(' '), reply: () => undefined });
  for (let i = 19; i >= 0; i--) { R.at(i); await R.pass(33); }
  await R.pass(300);
  assert.ok(R.sent.length <= 2, String(R.sent.length));
  assert.equal(R.sent.at(-1).tps, new Game(6).toTPS());
});
await test('never more than 24 searches a minute: the next one waits, says so by itself, and is asked when the minute opens', async () => {
  const R = rig({ plies: 'a1 f6 c3 d4 c4 d3 b4 e4 b3 e3 b2 e2 b5 e5 a5 f5 a4 f4 a3 f3 a2 f2 b1 e1 c1 d1 c2 d2 c5 d5'.split(' ') });
  const n = R.official().length;
  for (let i = n; i > n - 27; i--) { R.at(i); await R.pass(1000); }
  assert.ok(R.sent.length <= 24, String(R.sent.length));
  assert.equal(R.S.lines.length && !R.S.lines[0].prov ? 1 : 0, 0, 'the last is not evaluated yet');
  await R.pass(60000);
  assert.equal(R.S.eng.thinking, false); assert.equal(R.S.eng.src, 'syntaks');
});
await test('a 429 is never "unavailable": the search is asked again after the server\'s wait', async () => {
  let k = 0;
  const R = rig({ reply: (r, answer) => k++ ? answer(r.tps) : { refused: 7 } });
  R.at(6); await R.pass(3000);
  assert.ok(!R.S.eng.down); assert.equal(R.sent.length, 1);
  await R.pass(5000);
  assert.equal(R.sent.length, 2); assert.equal(R.S.eng.src, 'syntaks'); assert.equal(R.S.eng.thinking, false);
});
await test('a failure: one silent retry 2 s later, then the solver and "isn\'t answering" (never Tiltak on 6×6)', async () => {
  const R = rig({ reply: () => ({ error: 'engine failed' }) });
  R.at(6); await R.pass(1500);
  assert.equal(R.sent.length, 1); assert.ok(!R.S.eng.down);
  await R.pass(1500);
  assert.equal(R.sent.length, 2); assert.equal(R.S.eng.src, 'solver'); assert.equal(R.S.eng.down, true);
  assert.ok(!R.tilt.some((x) => x !== 'stop'));
});
await test('two searches at once at most: a third stops the oldest not shown', async () => {
  const R = rig({ reply: () => undefined });
  for (const i of [6, 5, 4]) { R.at(i); await R.pass(600); }
  assert.equal(R.aborted.length, 1); assert.equal(R.aborted[0], R.sent[0].tps);
});
await test('the engine off (kept in this browser): nothing is asked, whatever is stepped through', async () => {
  for (const size of [5, 6]) {
    const R = rig({ size, plies: ['a1', 'e5', 'c3', 'd4', 'c4'], stored: { on: false }, prefetch: true });
    for (const i of [4, 3, 2]) { R.at(i); await R.pass(1500); }
    assert.equal(R.sent.length, 0); assert.ok(!R.tilt.some((x) => x !== 'stop')); assert.deepEqual(R.S.lines, []);
  }
});
await test('stepping carries what is known: the rest of the line played, one ply on; the move taken back, one ply up', async () => {
  const R = rig({ reply: () => undefined });
  R.at(6); await R.pass(500);
  R.sent[0].done({ engine: 'syntaks', depth: 10, lines: [{ move: 'b4', pv: ['b4', 'e4', 'b3'], winProb: 0.7, mate: null, depth: 10 }] }); await R.pass(10);
  R.at(7);
  assert.equal(R.S.lines[0].move, 'e4'); assert.equal(R.S.lines[0].prov, true); assert.ok(R.S.eng.thinking, 'and still searched');
  const p = R.S.lines[0].ev.p;
  R.at(6); await R.pass(500); R.at(5);
  assert.deepEqual([R.S.lines[0].move, R.S.lines[0].pv[1]], ['d3', 'b4']);
  assert.ok(p > 0 && p < 1);
});
await test('a losing move carried up says nothing of the position before it: no verdict, no chain of it, and the engine\'s own answer outranks it', async () => {
  const R = rig({ reply: () => undefined });
  R.at(6); await R.pass(500);
  R.sent[0].done({ engine: 'syntaks', depth: 10, lines: [{ move: 'b4', pv: ['b4'], winProb: 1, mate: 3, depth: 10 }] }); await R.pass(10);
  const won = R.S.lines[0].ev.kind === 'win';
  R.at(5);
  assert.equal(R.S.lines[0].ev.kind, won ? 'loss' : 'win');
  if (won) { R.at(4); assert.ok(!R.S.lines.length, 'not carried further'); }
  assert.ok(won, 'the case is the one meant');
  R.at(5); await R.pass(900);
  R.sent.at(-1).done({ engine: 'syntaks', depth: 10, lines: [{ move: 'e2', pv: ['e2'], winProb: 0.5, mate: null, depth: 10 }] }); await R.pass(10);
  assert.equal(R.S.lines[0].move, 'e2');
  assert.match(view, /!onlyLoss\(l1\) \? l1\.ev/);
});
await test('your lines: several are kept, the same move enters its line again, and the solution follows from the fork', async () => {
  const R = rig(), { S } = R, off = R.official();
  await R.ana.explored([...off.slice(0, 4), 'e5']);
  await R.ana.explored([...off.slice(0, 4), 'e5', 'a5']);
  await R.ana.explored([...off.slice(0, 4), 'b6']);
  await R.ana.explored([...off.slice(0, 4), 'e5']);
  assert.deepEqual(S.tries, [{ at: 4, moves: ['e5', 'a5'] }, { at: 4, moves: ['b6'] }]);
  assert.equal(S.branch, S.tries[0]); assert.equal(S.view, 5);
  await R.ana.back();
  assert.deepEqual([S.onBranch, S.view], [false, 4]);
  await R.ana.explored(off.slice(0, 5));
  assert.equal(S.onBranch, false); assert.equal(S.tries.length, 2);
  assert.match(fn('viewPly'), /!\(ana && i <= S\.branch\.at\)/, 'stepped back to the fork: the solution again');
});

// ---------- its drawing, at source level ----------
await test('the rows and the list are edited in place: innerHTML only to build (mount), and for the list when its moves change', () => {
  const body = (name) => { const i = view.indexOf(`function ${name}(`); return view.slice(i, view.indexOf('\n  function ', i + 5)); };
  for (const name of ['draw', 'drawGauge', 'drawRows', 'drawArrows']) assert.doesNotMatch(body(name), /innerHTML/, name);
  assert.match(body('drawList'), /if \(ui\.listKey !== key\) \{/);
  assert.equal([...body('drawList').matchAll(/\.innerHTML = /g)].length, 2);
  assert.match(body('drawList'), /const key = JSON\.stringify\(\[official, S\.tries, S\.misses\]\);/, 'not the current move');
});
await test('the Threats toggle: off with every puzzle, the button or x, road threats only, "No road threats" with none', () => {
  assert.equal([...view.matchAll(/\bS\.thr = /g)].length, 1, 'S.thr is written only by toggleThreats');
  assert.doesNotMatch(code(app), /\bS\.thr = /);
  assert.doesNotMatch(app.match(/const s = S = \{[^\n]*\n[^\n]*\n[^\n]*/)[0], /\bthr\b/, 'a new puzzle: off');
  assert.match(view, /threatGroups\(roadThreats\(sol\.threats, cur\.g\), cur\.size\)/);
  assert.match(view, /short: 'No road threats'/);
  assert.doesNotMatch(view, /threatens: /, 'no words for a win on flats');
  assert.match(view, /if \(!S\.thr \|\| !sol \|\| cur\.over\) return null;/);
});
await test('the keys: only solved, in this view, unmodified, not in a field, not while a move waits for Confirm, not held', () => {
  const k = view.slice(view.indexOf('function keydown'), view.indexOf('let listening'));
  assert.match(k, /if \(!ui \|\| e\.defaultPrevented \|\| e\.ctrlKey \|\| e\.metaKey \|\| e\.altKey \|\| d\.pend\(\) \|\| !S \|\| S !== ui\.S \|\| S\.status !== 'solved'\) return;/);
  assert.match(k, /closest\?\.\('input, select, textarea, \[contenteditable\]'\) \|\| \$\('#view-puzzle'\)\.classList\.contains\('hidden'\)\) return;/);
  assert.match(k, /if \(e\.repeat\) return;/);
  assert.match(k, /n: \(\) => d\.justLocked\(\) \|\| d\.loadNext\(\)/, 'Next keeps its locks');
  assert.match(k, /e\.key === ' ' && t\?\.closest\?\.\('button, a, select, summary'\)/);
  assert.match(fn('start'), /ana\?\.leave\(\);/, 'the next puzzle: all of it gone');
});
await test('the panel\'s boxes are fixed sizes, and every rule is the view\'s own', () => {
  const ana = readFileSync(new URL('../public/analysis.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(ana, /\.ana-h \{[^}]* height: 44px; \}/);
  assert.match(ana, /\.eng\.ana \.ana-row\.ln \{[^}]* height: 32px; min-height: 0;/);
  assert.match(ana, /\.ana-thr\.threat \{[^}]* height: 22px; margin: -22px 0 0;/);
  assert.match(ana, /\.puzzle-page\.ana-on \.ana-res \{[^}]* height: 38px; \}/);
  assert.match(ana, /\.thr-t\[aria-pressed="true"\] \{ color: var\(--bad\)/);
  assert.doesNotMatch(ana, /\.row\b/, 'no rule for production\'s row');
  assert.doesNotMatch(ana.slice(0, ana.indexOf('.ana-prog')), /\.eng\.ana\.ana \{[^}]*background/, 'no panel of its own');
  for (const part of ana.matchAll(/(?:^|[{}])\s*([^@{}]+?)\s*(?=\{)/g)) for (const sel of part[1].split(',')) if (!/^(from|to|\d+%)$/.test(sel.trim())) assert.match(sel.trim(), /^(\.eng\.ana|\.ana-|\.puzzle-page\.ana-on)/, 'the view\'s own: ' + sel);
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /\.chip\b|\.lns\b|\.ana-/, 'the view\'s rules are analysis.css\'s alone');
  assert.match(app, /\nconst anaCss = \(\) => [^\n]*document\.head\.append\([^\n]*'\.\/analysis\.css' \+ new URL\(import\.meta\.url\)\.search/);
});

await test('the analysis view off (window.TINUE_ANALYSIS false): the one engine row, nothing more', () => {
  // fail closed: on only where config.js says true (development, the static build). A config.js without the line (a browser may still hold an
  // old one, cached, beside the new app.js) means off.
  const decl = app.match(/^const ANALYSIS = ([^\n]*);$/m);
  assert.ok(decl, 'const ANALYSIS in app.js');
  const on = (cfg) => new Function('window', `return (${decl[1]});`)(cfg);
  assert.equal(on({}), false, 'no TINUE_ANALYSIS in config.js: off');
  assert.equal(on({ TINUE_ANALYSIS: false }), false);
  assert.equal(on({ TINUE_ANALYSIS: 'false' }), false);
  assert.equal(on({ TINUE_ANALYSIS: true }), true);
  // the view's module is asked for only with the flag; without it (or if it can't be fetched) ana is null, and every hand-off
  // in app.js is behind it
  assert.match(code(app), /\nlet ana = null, anaReady = null;\n[\s\S]*?\nconst loadAna = \(\) => anaReady \|\|= Promise\.all\(\[import\('\.\/analysis-view\.js'\), anaCss\(\)\]\)\.then\([\s\S]*?\}\)\.catch\(\(e\) => \{ anaReady = null; console\.warn\(e\); \}\);/);
  // asked for after the page has loaded, idle, or at the first puzzle finished; never by the page's first modules
  assert.match(app, /\nif \(ANALYSIS\) \{\n  const soon = \(\) => \(globalThis\.requestIdleCallback \|\| setTimeout\)\(loadAna\);\n  if \(document\.readyState === 'complete'\) soon\(\); else addEventListener\('load', soon, \{ once: true \}\);\n\}/);
  assert.equal([...code(app).matchAll(/\bloadAna\b/g)].length, 3, 'asked for nowhere else');
  assert.match(app, /if \(ANALYSIS && !ana\) \{[^\n]*\n    const s = S, come = loadAna\(\)/);
  assert.doesNotMatch(app, /from '\.\/(analysis-view|syntaks-analysis)\.js'/);
  assert.equal([...code(app).matchAll(/analysis-view/g)].length, 1, 'named once');
  assert.equal([...code(app).matchAll(/\bana = /g)].length, 2, 'set only there');
  for (const m of code(app).matchAll(/(.{0,12})\bana\.\w+/g)) assert.match(m[0], /(if \(ana\) (return )?|ana && |= )?ana\./);
  for (const l of code(app).split('\n')) if (/\bana\.\w+/.test(l)) assert.ok(/if \(ana\b|ana\?\.|^ {4}ana\.mount\(/.test(l) || /ana = m\.createAnalysis/.test(l), 'guarded: ' + l);
  assert.match(app, /if \(ana && S\.status === 'solved'\) \{\n {4}ana\.mount\(/);
  const all = ENGINE.map(fn).join('');
  assert.doesNotMatch(code(app), /engine\.lines\(|pinnedAt|pickCandidates|data-thr|data-line/, 'off: no tactics facts, no pinned moves, no candidates, no Threats');
  assert.match(fn('runEngine'), /^async function runEngine\(\) \{\n {2}if \(!S \|\| S\.status !== 'solved'\) return;\n {2}if \(ana\) return ana\.show\(\);/);
  assert.match(fn('showLine'), /showLineOn\(board, S, line, idx, ptnFor, \{ prefix: !!ana \}\)/);
  assert.doesNotMatch(all, /ANALYSIS/);
  const row = fn('engineRow');
  assert.doesNotMatch(row, /chip|data-line|threat|thr|tag/, 'one row: no chips, no line rows, no threats or Threats button, no tags');
  assert.match(row, /> 0\.995 \? '&gt;99'/, 'never 100% for an estimate');
  assert.match(row, /data-pv="0\.\$\{k\}"/, 'line 1\'s moves play as before (playPV(0, k))');
  // PTN Ninja ↗: the nav button is production's too (Sasha, 2026-11-22), once the puzzle is over and only then (the link
  // carries the solution); the info row's link stays the analysis view's
  const nav = app.match(/const nav = `<div class="nav">[^\n]*/)[0];
  assert.match(nav, /\$\{S\.status === 'solved' \|\| missLink\(S\) \? '<a class="navlink" data-ninja target="_blank" rel="noopener"/, 'the ↗ in the nav, after the puzzle or a sent miss only');
  assert.doesNotMatch(nav, /ANALYSIS/);
  assert.match(app, /\$\{ANALYSIS \? ' · <a data-ninja [^\n]*PTN Ninja ↗<\/a>' : ''\}<\/dd>/, 'off: no PTN Ninja ↗ in the info row');
  assert.match(app, /const missLink = \(s\) => s\.resultSent && \(s\.status === 'retry' \|\| s\.status === 'play'\);/, 'a miss: only once its result is sent');
  assert.match(fn('refreshNinja'), /if \(!S \|\| S\.placeholder \|\| !\(S\.status === 'solved' \|\| missLink\(S\)\)\) return;\n  loadLz\(\);/, 'no href, and no lz-string, before the result');
  // the serverAnalyze URL for one line is production's, byte for byte (main's: ?tps=&komi=)
  assert.match(fn('serverAnalyze'), /\/api\/analyze\?tps=\$\{encodeURIComponent\(tps\)\}&komi=\$\{komi\}\$\{lines > 1 \? '&lines=' \+ lines : ''\}/);
  // local development: on; the static build writes it
  assert.match(readFileSync(new URL('../public/config.js', import.meta.url), 'utf8'), /^window\.TINUE_ANALYSIS = true;$/m);
  const sh = readFileSync(new URL('./build-static.sh', import.meta.url), 'utf8');
  assert.match(sh, /^if \[ "\$\{ANALYSIS:-1\}" = 1 \]; then printf "window\.TINUE_ANALYSIS = true;\\n" >> "\$OUT\/config\.js"; else printf "window\.TINUE_ANALYSIS = false;\\n" >> "\$OUT\/config\.js"; fi$/m);
  assert.doesNotMatch(readFileSync(new URL('./build-beta.sh', import.meta.url), 'utf8'), /ANALYSIS=/, 'the beta has what every build has');
});

console.log(`\nOK: ${n} analysis source tests`);
