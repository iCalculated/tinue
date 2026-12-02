// The analysis after a puzzle (app.js ANALYSIS fetches this module only then): the engines' lines, the chances (White, draw,
// Black) in a bar and a gauge beside the board, arrows over it, your own lines in the move list, and the keys. Two halves: what is asked of the engines, and
// when (positions, the cache, the searches), which runs without a page (scripts/test-pagesym.mjs); and the drawing, a
// skeleton built once a puzzle (mount) and after that only edited in place, so nothing moves but its contents.
// The line model and what it says are analysis.js's. Behaviour after Lichess's and Gaelet's analysis; no code of theirs.
import { Game, colorOf, typeOf } from './shared/tak.js';
import { syntaksBoard } from './shared/judge.js';
import { legalPrefix } from './playon.js';
import { moveSquares } from './lines.js';
import { noWinText } from './engine.js';
import { fromSyntaks, fromTiltak, fromChild, endLine, quickLine, mergeLines, pickCandidates, pinnedAt, threatGroups, chipLabel, shares, numberedPV, ptnParts,
  fitRows, childLine, parentLine, onlyLoss, betterEntry, roadThreats, arrowsFor, boardPlace, triesTree, shapesSvg, moveShape, lostLine } from './analysis.js';
import { picture, pictureHTML } from './rush-look.js';
import { createLocal } from './syntaks-analysis.js';

// A step within QUICK ms of the last is one of a run: nothing is asked until STILL ms after its last. The server takes 30
// new searches a minute from a player: at most BUDGET here, so it never has to refuse one. Syntaks here waits only NEAR. KEPT:
// how long its worker stays with nothing to do (the page hidden, the engine off).
const QUICK = 400, STILL = 200, NEAR = 80, KEPT = 10e3, MISS_MS = 1000, BUDGET = 24, MINUTE = 60e3, SWAP = 250, SAY = 1200, PVS = 12, STAY = { preventScroll: true };
const TAG_WORDS = { puzzle: 'the puzzle’s move', yours: 'your move', played: 'played in the game' };
const listAnd = (xs) => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs.at(-1);

export function createAnalysis(d) {
  const { board, engine, tiltak, esc, colorName } = d;
  const now = d.now || (() => performance.now()), later = d.later || ((f, ms) => setTimeout(f, ms)), drop = d.drop || ((t) => clearTimeout(t));
  const local = d.local || createLocal({ later, drop, now }), doc = d.doc || globalThis.document;
  const off = !!d.store && d.store.get('anaEngine', true) === false;
  let on = !off;      // the engine switch (l), kept in this browser
  let cur = null;     // the position shown (posOf)
  let lastStep = -1e9, startT = null, idleT = null, swapT = null, lastSwap = 0;

  // ---------- positions and what is known of them ----------
  const cache = new Map(); // key -> { sol, eng: { src, lines, depth, done, ... }, inh: lines carried from a neighbour, ev: an evaluation carried without its move, fails }
  const entry = (key) => {
    let e = cache.get(key);
    if (e) cache.delete(key); else e = {};
    cache.set(key, e);
    if (cache.size > 300) cache.delete(cache.keys().next().value);
    return e;
  };
  const canonG = new Map();
  const canon = (n, m) => { if (!canonG.has(n)) canonG.set(n, new Game(n)); return canonG.get(n).canon(m); };
  function posOf(line, at, onBranch) {
    const s = d.S(), plies = line.slice(0, at), g = d.gameAt(plies), over = g.result(), komi = s.p.komi || 0;
    const tree = d.treePlies(), pins = over ? [] : pinnedAt({ official: d.officialLine(), histLen: s.hist.length, at, onBranch, solver: s.solver, mover: g.toMove, misses: s.misses, tree });
    // after a move of the puzzle's own line by its solver: the other side's proven loss (no search)
    const left = !onBranch && !over && at > s.hist.length ? tree[at - 1 - s.hist.length] : null;
    const lost = left > 1 && g.toMove !== s.solver ? { kind: 'loss', n: Math.ceil(left / 2) - 1, proven: true } : null;
    return { lost, s, plies, path: plies.join(' '), g, over, mover: g.toMove, size: s.p.size, komi, pins, key: [s.p.size, komi, s.p.sym || 0, g.toTPS()].join('|') };
  }
  const isCur = (P) => cur === P && d.S() === P.s;
  // The position shown, if it is this one (key): a search answers for the position, whichever visit began it.
  const shownAt = (key) => (cur?.key === key && cur.s === d.S() ? cur : null);
  const got = (key) => { if (shownAt(key)) { merge(); draw(); } };
  // Another view on screen (Rush): nothing is asked for this one.
  const away = () => !!globalThis.document?.querySelector('#view-puzzle')?.classList.contains('hidden');

  // ---------- the position on the board ----------
  // Called at every step (before the board is told) and at every redraw; the same position again only redraws.
  function show() {
    const S = d.S();
    if (!S || S.placeholder || S.status !== 'solved') return;
    const line = d.shownLine(), at = S.view ?? line.length;
    if (cur?.s === S && S.evalKey === line.slice(0, at).join(' ')) { draw(); return; }
    const prev = cur?.s === S ? cur : null, was = prev && !prev.over ? S.lines : [];
    closePeek();
    const P = cur = posOf(line, at, !!(S.onBranch && S.branch && at > S.branch.at));
    S.evalKey = P.path; S.eval = P.over ? { kind: 'over', winner: P.over.winner, how: P.over.kind } : null;
    S.sel = 0; S.selUser = false; S.pins = P.pins; S.posG = P.over ? null : P.g;
    if (prev) S.stepped = true;
    const quick = now() - lastStep < QUICK;
    lastStep = now();
    drop(startT); drop(idleT); drop(paceT); paced = 0;
    if (tj && tj.key !== P.key) { tj = null; tiltak.stop(); }
    if (here !== P.key) halt();
    if (on) bring(P);
    if (P.over) { S.eng = null; S.lines = []; S.sol = null; draw(); idle(); return; }
    const e = entry(P.key);
    if (prev) inherit(prev, P, was, e);
    lastSwap = -1e9; // (the first other order may come at once)
    merge(); draw();
    if (quick) startT = later(() => start(P), runsHere(P) ? NEAR : STILL); else start(P);
  }
  // What a neighbour already says of this position: the rest of the line whose first move was just played; or, a step
  // back, the move just taken back with what the position after it was worth.
  function inherit(prev, P, was, e) {
    const a = prev.plies, b = P.plies, starts = (x, y) => x.length === y.length + 1 && y.every((m, i) => m === x[i]);
    let l = null;
    if (starts(b, a)) { const from = was.find((x) => x.move === b.at(-1)); l = from && from.ev.kind !== 'pending' ? childLine(from) : null; if (l?.ev.proven && l.ev.kind === 'loss') e.lost = l.ev; }
    else if (starts(a, b)) { const m = a.at(-1), pr = proofOf(prev); l = pr ? parentLine({ ...was[0], ev: pr }, m) : prev.over ? { ...endLine(m, prev.over, P.mover), prov: true, up: true } : was[0] && !onlyLoss(was[0]) ? parentLine(was[0], m) : null; }
    if (!l || e.eng?.done) return;
    if (!l.move) e.ev = l.ev;
    else if (!e.inh?.length || l.ev.proven || (l.depth ?? 0) >= (e.inh[0].depth ?? 0)) e.inh = [l, ...(e.inh || []).filter((x) => x.ev.proven && x.move !== l.move)];
  }
  // What is proven of the position itself, for its mover, whatever the lines say (a proof outranks an engine's estimate):
  // our solver's wins in 1 and 2 and its tinuë, the puzzle's own line (P.lost), a proven win the move here was.
  function proofOf(P) {
    const e = entry(P.key), sol = e.sol, win = sol?.wins1?.length ? 1 : sol?.wins3?.length ? 2 : 0;
    if (P.over) return null;
    return win ? { kind: 'win', n: win, proven: true } : sol?.tinue ? { kind: 'loss', n: 1, proven: true } : P.lost || e.lost || null;
  }
  // Where every move is proven to lose, each line as such (lostLine): its quickest answer, worked out once a move.
  function lost(P, lines) {
    const e = entry(P.key), memo = e.lostBy ||= new Map();
    return lines.map((l) => {
      if (l.ev.kind === 'loss' && l.ev.proven) return l;
      if (!memo.has(l.move)) memo.set(l.move, lostLine(P.g, l, P.mover, P.s.x.back));
      return { ...l, ...memo.get(l.move) };
    });
  }
  // S.lines (the rows: exactly what they show), S.sol and S.eng from what is known of the position shown. A line you picked
  // stays picked by its move. Another order waits for the pointer, the preview and SWAP (keepRows).
  function merge() {
    const S = d.S(), P = cur, e = entry(P.key), eng = e.eng;
    const planned = syntaksBoard(P.size, P.komi) ? 'syntaks' : tiltak.supports(P.size, P.komi) ? 'tiltak' : 'solver';
    S.sol = e.sol || null;
    S.eng = !on ? { thinking: false, src: null, lines: [] } : eng ? { ...eng, thinking: !eng.done && !eng.more && !eng.failed } : { thinking: true, src: planned, where: here === P.key || planned === 'syntaks' && runsHere(P) && !jobs.has(P.key) ? 'browser' : null, lines: [] };
    const was = S.selUser ? S.lines[S.sel]?.move : null;
    const isLost = proofOf(P)?.kind === 'loss', as = (ls) => (isLost ? lost(P, ls) : ls);
    const lines = on ? fitRows(mergeLines(as(base(e)), S.sol, as(S.pins.filter((p) => !p.tags.includes('played'))).concat(S.pins.filter((p) => p.tags.includes('played'))), 3, (m) => canon(P.size, m)), ui?.docked ? 2 : 3) : [];
    S.lines = on ? keepRows(P.path, S.lines || [], lines) : [];
    S.sel = was == null ? 0 : Math.max(0, S.lines.findIndex((l) => l.move === was));
  }
  // The rows as they were, where another order may not show yet, with any empty ones filled; held or previewed, the lines
  // themselves stay as well (a click plays what is under it).
  let order = { path: null, moves: '' };
  function keepRows(path, was, next) {
    const frozen = peek || held?.path === path, moves = next.map((l) => l.move).join(' ');
    if (ui && order.path === path && was.length && (frozen || (moves !== order.moves && now() - lastSwap < SWAP))) {
      if (!frozen) { drop(swapT); swapT = later(() => { if (cur && !cur.over) got(cur.key); }, SWAP); }
      const at = (m) => next.find((l) => l.move === m), kept = was.map((l) => (!frozen && at(l.move)) || l);
      next = [...kept, ...next.filter((l) => !kept.some((k) => k.move === l.move))].slice(0, Math.max(was.length, next.length));
    } else if (order.path === path && was.length && !(moves + ' ').startsWith(order.moves + ' ')) lastSwap = now();
    order = { path, moves: next.map((l) => l.move).join(' ') };
    return next;
  }
  // The engine's lines, or while its search is shallower than what a neighbour handed on, that first; a proof handed on always.
  function base(e) {
    const own = e.eng?.lines || [], inh = e.inh || [];
    if (!own.length) return inh;
    if (!e.eng.done && (own[0].depth ?? 0) < (inh[0]?.depth ?? 0)) return [...inh, ...own.map((l) => ({ ...l, mpv: null }))];
    return [...own, ...inh.filter((l) => l.ev.proven)];
  }

  // ---------- asking ----------
  function start(P) {
    if (!isCur(P) || away()) return;
    if (on || P.s.thr) facts(P);
    if (!on) return;
    const e = entry(P.key);
    if (e.eng?.done) { misses(P); return idle(); }
    search(P);
  }
  function search(P) {
    if (syntaksBoard(P.size, P.komi)) ask6(P);
    else if (tiltak.supports(P.size, P.komi)) runTiltak(P);
    else runSolver(P, false);
  }
  // Our solver's facts (tactics worker, ~20 ms): the wins in 1 and 2, the threats, its verdict on the pinned moves. (The
  // worker sees the puzzle's own orientation, like every engine: pagesym.js toServer.)
  function facts(P) {
    const e = entry(P.key);
    if (e.sol && P.pins.every((p) => e.sol.pinned && p.move in e.sol.pinned)) return;
    engine.lines({ ...d.enginePos(P.plies), pinned: P.pins.map((p) => P.s.x.back(p.move)) }).then((r) => {
      if (r) { e.sol = P.s.x.facts(r); got(P.key); if (shownAt(P.key) && e.eng?.done) idle(); }
      else if (shownAt(P.key) && !away()) later(() => { const C = shownAt(P.key); if (C) facts(C); }, 50); // (a newer request took its place)
    }, () => {});
  }
  // 6×6, Syntaks: in this browser once its engine is here (asked for at the first such puzzle analysed, never sooner), else
  // the server: meanwhile, where it can't run, where it runs too slowly. A request already on its way is let answer.
  function ask6(P) {
    bring(P);
    if (jobs.has(P.key) || !runsHere(P)) askServer(P); else askHere(P);
  }
  const bring = (P) => { if (syntaksBoard(P.size, P.komi) && local.status() === 'idle' && !doc?.hidden && local.supports(P.size, P.komi)) local.load().then(come, come); };
  const canHere = (P) => local.status() === 'ready' && local.supports(P.size, P.komi) && !entry(P.key).noLocal, runsHere = (P) => canHere(P) && !local.slow();
  // (its engine came, or never will: the position shown is searched here unless the server has it already)
  function come() {
    const P = cur;
    if (!P || P.s !== d.S() || P.over || away()) return;
    if (on && runsHere(P) && !jobs.has(P.key)) { drop(paceT); paced = 0; start(P); }
    merge(); draw();
  }
  let here = null, freeT = null; // the key Syntaks is searching here
  const halt = () => { here = null; local.stop(); };
  const letGo = () => { halt(); drop(freeT); freeT = later(() => local.release(), KEPT); };
  function askHere(P) {
    const s = P.s, x = s.x, e = entry(P.key);
    if (here === P.key || doc?.hidden || away() || s.status !== 'solved' || s.playOn || s.free) return;
    here = P.key; drop(freeT);
    if (shownAt(P.key)) { drop(paceT); paced = 0; merge(); draw(); }
    const take = (done) => (r) => {
      if (here !== P.key || e.eng?.done) return;
      r = x.analysis(r);
      const lines = r.lines.filter((l) => legalPrefix(P.g, [l.move]).length).map((l, i) => fromSyntaks(l, P.mover, i));
      if (lines[0]?.move !== r.lines[0].move) return local.release(), fail();
      if (done) here = null;
      const eng = { src: 'syntaks', where: 'browser', lines, multipv: r.multipv, depth: r.depth, nodes: r.nodes, ms: r.ms, done };
      keep(P, done && e.eng?.where && e.eng.depth > r.depth ? { ...e.eng, done } : eng); // (an earlier visit went deeper)
      if (done && shownAt(P.key)) { misses(cur); idle(); }
    };
    const fail = () => { here = null; e.noLocal = true; const P2 = shownAt(P.key); if (P2 && on) askServer(P2); };
    local.go({ tps: x.tps(P.g.toTPS(), P.komi), komi: P.komi, lines: 3 }, { onLines: take(false), onDone: take(true), onFail: fail });
  }
  const keep = (P, eng) => { const e = entry(P.key); e.eng = betterEntry(e.eng?.failed ? null : e.eng, eng); got(P.key); };

  // Syntaks on the server. A search begun is let finish into the cache when you step on; a third stops the oldest.
  const jobs = new Map(); // key (+ '|' + the move, for a miss's) -> AbortController
  const sent = [];
  let heldTo = 0, paced = 0, paceT = null, downAt = -1e9;
  const wait = () => { while (sent.length && sent[0] <= now() - MINUTE) sent.shift(); return Math.max(heldTo - now(), sent.length < BUDGET ? 0 : sent[0] + MINUTE - now()); };
  const read = async (r) => { const b = await r.json(); return r.status === 429 ? { refused: +r.headers?.get?.('retry-after') || 10 } : b; };
  function post(id, tps, komi, lines) {
    const ctl = new AbortController(), mine = () => jobs.get(id) === ctl, go = () => {
      jobs.set(id, ctl); sent.push(now());
      return d.serverAnalyze(tps, komi, lines, ctl, read).then((r) => { if (mine()) jobs.delete(id); if (r?.refused) heldTo = now() + r.refused * 1000; return r; },
        (err) => { if (mine()) jobs.delete(id); if (ctl.signal.aborted) return { gone: true }; throw err; });
    };
    if (jobs.size < 2) return go();
    const old = [...jobs.keys()].find((k) => !k.startsWith(cur?.key)) ?? jobs.keys().next().value;
    jobs.get(old).abort(); jobs.delete(old); jobs.set(id, ctl);
    return new Promise((r) => later(r, 80)).then(() => { // (the server counts it until it hears)
      if (mine() && on && cur && id.startsWith(cur.key) && !away()) return go();
      if (mine()) jobs.delete(id);
      return { gone: true };
    });
  }
  function askServer(P, pre = false) {
    if (jobs.has(P.key)) return;
    const w = wait();
    if (w > 0) { // out of budget: say so, and ask by itself when the minute opens
      if (pre || !isCur(P)) return;
      if (canHere(P)) return askHere(P);
      paced = now() + w;
      const tick = () => { if (!isCur(P) || !on) return; if (now() < paced) { draw(); paceT = later(tick, 1000); return; } paced = 0; askServer(P); };
      drop(paceT); paceT = later(tick, Math.min(1000, w)); draw();
      return;
    }
    const e = entry(P.key), x = P.s.x;
    const failed = () => {
      const P2 = shownAt(P.key);
      if (!P2 || !on) return;
      if (canHere(P2)) return askHere(P2);
      const again = !e.fails && now() - downAt > 30e3;
      e.fails = (e.fails || 0) + 1;
      if (again) { drop(paceT); paceT = later(() => { if (isCur(P2) && on) askServer(P2); }, 2000); return; }
      downAt = now(); e.fails = 0;
      runSolver(P2, true);
    };
    post(P.key, x.tps(P.g.toTPS(), P.komi), P.komi, 3).then((r) => {
      if (r.gone) return;
      const P2 = shownAt(P.key);
      if (r.refused) { if (P2 && on) askServer(P2); return; }
      r = x.analysis(r);
      if (r?.engine !== 'syntaks') return failed();
      e.fails = 0; downAt = -1e9;
      keep(P, { src: 'syntaks', lines: (r.lines ?? [r]).map((l, i) => fromSyntaks(l, P.mover, i)), multipv: !!r.multipv, depth: r.depth, ms: r.ms, done: true });
      if (P2) misses(P2);
      idle();
    }, failed);
  }
  // Your misses Syntaks's lines don't have: each judged exactly first (quickLine: it ends the game, or hands over a win
  // in 1: nothing to search); the first that needs a search gets one of its own, once you stay here a moment.
  function misses(P) {
    const e = entry(P.key);
    if (e.eng?.src !== 'syntaks') return;
    let ask = null;
    for (const p of P.pins.filter((x) => x.tags.includes('yours') && !e.eng.lines.some((l) => l.move === x.move))) {
      const c = P.g.clone();
      try { c.play(p.move); } catch { continue; }
      const q = quickLine(c, p.move, P.mover, P.s.x.back);
      if (q) { e.eng = { ...e.eng, lines: [...e.eng.lines, q] }; got(P.key); } else ask ||= { move: p.move, c };
    }
    if (!ask) return;
    drop(startT);
    const send = () => {
      const id = P.key + '|' + ask.move;
      if (!isCur(P) || !on || jobs.has(id)) return;
      const add = (r) => { e.eng = { ...e.eng, lines: [...e.eng.lines, fromChild(P.s.x.answer(r), ask.move, P.mover)] }; got(P.key); idle(); };
      if (runsHere(P)) {
        if (here || doc?.hidden || away() || P.s.status !== 'solved') return;
        here = P.key; drop(freeT);
        const end = (f) => (r) => { if (here !== P.key) return; here = null; f(r); };
        return local.go({ tps: P.s.x.tps(ask.c.toTPS(), P.komi), komi: P.komi, lines: 1, ms: MISS_MS }, { onLines() {}, onDone: end(add), onFail: end(() => { e.noLocal = true; send(); }) });
      }
      if (wait() > 0) { startT = later(send, wait()); return; }
      post(id, P.s.x.tps(ask.c.toTPS(), P.komi), P.komi, 1).then((r) => {
        if (r?.refused) { if (shownAt(P.key) && on) misses(cur); return; }
        if (r?.engine !== 'syntaks') return; // (busy: the solver's verdict stays)
        add(r);
      }, () => {});
    };
    startT = later(send, 400);
  }
  // Tiltak in this browser (never on 6×6: tiltak.js supports): line 1 streamed, painted at most every 250 ms, then a short
  // search of each candidate (its runner-ups seen in the stream, the solver's wins, your miss): 2 on a mouse, 1 on a phone.
  // By time (ms), never by nodes, so tiltak.stop() ends it at once.
  let tj = null;
  function runTiltak(P) {
    if (tj?.key === P.key) return;
    const job = tj = { key: P.key }, mine = () => tj === job, x = P.s.x, tps = (g) => x.tps(g.toTPS(), P.komi), runnerUps = [];
    let painted = 0;
    const part = (r, more) => ({ src: 'tiltak', lines: [fromTiltak(r, P.mover)], depth: r.depth, nodes: r.nodes, ms: r.timeMs, ...more });
    const fail = () => { if (mine()) { tj = null; const P2 = shownAt(P.key); if (P2 && on) runSolver(P2, true); } };
    tiltak.analyze({ tps: tps(P.g), size: P.size, komi: P.komi, ms: 2000, onInfo: (r) => {
      if (!mine()) return;
      r = x.answer(r);
      const m = r.pv?.[0];
      if (m && r.nodes >= 300 && !runnerUps.includes(m)) runnerUps.push(m);
      const e = entry(P.key);
      e.eng = betterEntry(e.eng?.failed ? null : e.eng, part(r));
      if (now() - painted > 250) { painted = now(); got(P.key); }
    } }).then(async (r) => {
      if (!mine()) return;
      r = r && x.answer(r);
      if (!r || (!r.pv?.length && r.winProb == null)) return fail();
      const e = entry(P.key), l1 = fromTiltak(r, P.mover);
      const cands = pickCandidates({ line1: l1.move, solver: e.sol, pinned: shownAt(P.key)?.pins ?? P.pins, runnerUps, max: d.finePointer.matches ? 2 : 1 });
      const eng = e.eng = part(r, { more: cands.length > 0 });
      got(P.key);
      for (const m of cands) {
        const c = P.g.clone();
        try { c.play(m); } catch { continue; }
        let cl = quickLine(c, m, P.mover, x.back); // (ends the game or hands over a win in 1: Tiltak would only say "0%")
        if (!cl) {
          const cr = await tiltak.analyze({ tps: tps(c), size: P.size, komi: P.komi, ms: 600 }).catch(() => null);
          if (!mine()) return;
          if (!cr) continue;
          cl = fromChild(x.answer(cr), m, P.mover);
        }
        eng.lines.push({ ...cl, cand: true });
        got(P.key);
      }
      eng.more = false; eng.done = true; tj = null;
      got(P.key); idle();
    }, fail);
  }
  // Boards neither engine plays, and failures (down: the header says so): the solver's forced-win line, 9 plies.
  async function runSolver(P, down) {
    const r = d.fromEngine(P.s, await engine.analyze({ ...d.enginePos(P.plies), maxPlies: 9 }));
    if (!r || !shownAt(P.key)) return;
    const win = r.kind === 'win' && r.pv?.length, part = entry(P.key).eng;
    if (down && part?.where && !part.done) { part.done = true; return got(P.key); } // (what Syntaks found here before it failed)
    entry(P.key).eng = { src: 'solver', down, failed: down, done: !down, none: r.kind === 'none' ? noWinText(r, colorName(r.side)) : null,
      lines: win ? [{ move: r.pv[0], pv: r.pv, ev: { kind: 'win', n: Math.ceil(r.plies / 2), proven: true }, src: 'solver', tags: [] }] : [] };
    got(P.key);
    if (!down) idle();
  }
  // Nothing asked for a moment: the positions you are likeliest to go to next (the one before the last move, then the
  // puzzle's first, once you have stepped; only the first with Tiltak, which is this machine's own processor).
  function idle() {
    drop(idleT);
    if (d.prefetch === false) return;
    idleT = later(() => {
      const S = d.S();
      if (!on || !cur || cur.s !== S || S.status !== 'solved' || globalThis.document?.hidden || away() || jobs.size || tj || here || (S.pre ||= new Set()).size > 1) return;
      if (!cur.over && !entry(cur.key).sol) return; // (the solver's facts of the position shown first: they come back here)
      const line = d.officialLine(), server = syntaksBoard(S.p.size, S.p.komi || 0);
      for (const at of server && S.stepped ? [line.length - 1, S.hist.length] : [line.length - 1]) {
        if (at < 0 || S.pre.has(at)) continue;
        S.pre.add(at);
        const P = posOf(line, at, false);
        if (P.over || entry(P.key).eng?.done) continue;
        facts(P);
        if (server) { if (!runsHere(P)) askServer(P, true); } else if (tiltak.supports(P.size, P.komi)) runTiltak(P);
        return;
      }
    }, 300);
  }

  // ---------- your lines ----------
  // Each line you play is kept (S.tries, its longest form) until the next puzzle; S.branch is the one you are in. full: the
  // plies from the start. Along the solution it is the solution; a line played before is entered again.
  function enter(full) {
    const S = d.S(), official = d.officialLine();
    let at = 0;
    while (at < full.length && full[at] === official[at]) at++;
    if (at === full.length) { S.onBranch = false; S.view = at >= official.length ? null : at; return; }
    const moves = full.slice(at), has = (a, b) => b.every((m, i) => a[i] === m), T = S.tries ||= [];
    let t = T.find((x) => x.at === at && has(x.moves, moves));
    if (!t) {
      t = T.find((x) => x.at === at && x.moves.length < moves.length && has(moves, x.moves));
      if (t) t.moves = moves; else T.push(t = { at, moves });
    }
    S.branch = t; S.onBranch = true; S.view = moves.length < t.moves.length ? full.length : null;
  }
  const go = async (full) => { const S = d.S(); enter(full); show(); await d.showLine(d.shownLine(), full.length); if (d.S() === S) d.afterExplore(); };
  // The puzzle is over: the board usually has the whole solution already.
  function opened() {
    const S = d.S(), official = d.officialLine(), bs = board.snaps;
    if (S.loadedKey == null && board.state === 'up' && bs.length === official.length + 1 && official.every((m, i) => bs[i + 1].ptn === m)) S.loadedKey = official.join(' ');
  }
  // A legal move made on the board: full ends with it.
  function explored(full) {
    const bs = board.snaps;
    d.S().loadedKey = bs.length === full.length + 1 && board.cur === full.length && bs.at(-1).ptn === full.at(-1) ? full.join(' ') : null; // (the board has it already: it animates)
    return go(full);
  }
  // Moves of a line played from the position shown (app.js playPV). One at the end of the board's own line is played there.
  async function play(line, at, moves) {
    const S = d.S(), full = [...line.slice(0, at), ...moves];
    const end = moves.length === 1 && S.loadedKey === line.slice(0, at).join(' ') && board.cur === at && board.snaps?.length === at + 1;
    if (end) { S.loadedKey = full.join(' '); board.append(moves[0]); }
    if (end || moves.length > 1) return go(full);
    // (one move from inside the board's line: the line up to here first, unseen, then the move as a step)
    const key = full.join(' '), still = () => d.S() === S && cur?.path === key;
    enter(full); show();
    const to = d.shownLine();
    if (to.length > full.length) { // (a line the board may not have)
      if (S.loadedKey !== to.join(' ')) { S.loadedKey = null; if (!await d.showLine(to, at)) return; await board._drawn; }
      if (!still()) return;
      await d.showLine(to, full.length);
    } else {
      S.loadedKey = null;
      if (!await d.showLine(line.slice(0, at), at) || !still()) return;
      S.loadedKey = key;
      await board.append(moves[0]);
    }
    if (d.S() === S) d.afterExplore();
  }
  // Back to where your line left the solution (not its end, a finished game where no move can be played).
  function back() {
    const S = d.S();
    if (S.branch && S.onBranch) return go(d.officialLine().slice(0, S.branch.at));
  }
  function forget(at, first) {
    const S = d.S(), gone = (t) => t.at === at && t.moves[0] === first, shown = S.onBranch && S.branch && gone(S.branch);
    S.tries = S.tries.filter((t) => !gone(t));
    if (shown) return back().then(() => { S.branch = null; draw(); });
    if (S.branch && gone(S.branch)) S.branch = null;
    draw();
  }

  // ---------- drawing ----------
  let ui = null;
  const $ = (s) => document.querySelector(s);
  const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  // (each writes only what differs, so nothing is laid out or announced for nothing)
  const text = (el, t) => { if (el && el._t !== t) { el._t = t; el.textContent = t; } };
  const html = (el, h) => { if (el && el._t !== h) { el._t = h; el.innerHTML = h; } };
  // (who says so: its link stays the same element, as its title and the depth after it change several times a second)
  const credit = (el, h) => {
    if (!el || el._t === h) return;
    el._t = h;
    const t = document.createElement('template'), a = el.firstChild;
    t.innerHTML = h;
    const b = t.content.firstChild;
    if (a?.nodeName !== 'A' || b?.nodeName !== 'A' || a.getAttribute('href') !== b.getAttribute('href')) return el.replaceChildren(t.content);
    for (const x of b.attributes) attr(a, x.name, x.value);
    text(a, b.textContent);
    while (a.nextSibling) a.nextSibling.remove();
    b.remove(); el.append(t.content);
  };
  const hide = (el, h) => { if (el && el.hidden !== h) el.hidden = h; };
  const attr = (el, k, v) => { if (el && v == null) el.removeAttribute(k); else if (el && el.getAttribute(k) !== String(v)) el.setAttribute(k, v); };
  const css = (el, k, v) => { if (!el) return; if (k[0] !== '-') { if (el.style[k] !== v) el.style[k] = v; } else if (el.style.getPropertyValue(k) !== v) el.style.setProperty(k, v); };
  const cls = (el, c) => { if (el && el.className !== c) el.className = c; };
  const mvHtml = (ptn) => ptnParts(ptn).map((x) => x.c === 'q' ? esc(x.t) : `<i class="${x.c}">${esc(x.t)}</i>`).join('');
  const STEPS = '<button data-step="first" title="Start" aria-label="Start">⏮</button><button data-step="prev" title="Back (←)" aria-label="Back">◀</button><button data-step="next" title="Forward (→)" aria-label="Forward">▶</button><button data-step="last" title="Current position" aria-label="Current position">⏭</button>';
  const SWITCH = '<button type="button" class="ana-sw" role="switch" aria-label="Engine" title="Engine (l)"><i></i></button>';
  const THREATS = '<button type="button" class="thr-t" data-thr aria-label="Threats" title="The opponent’s threats (x)">';
  const row = (i) => `<div class="ana-row ln" data-line="${i}"><button class="chip" data-line="${i}"></button><span class="pvline">`
    + Array.from({ length: PVS }, (_, k) => `<span class="mn" hidden></span><button class="pvm" data-pv="${i}.${k}" hidden></button>`).join('') + '</span><span class="tag" hidden></span><span class="ana-msg" hidden></span></div>';
  // The skeleton, built once a puzzle (and again when the dock comes or goes), then only edited. Its pieces for this
  // puzzle: the panel (#moves), the gauge beside the board and the marks over it; leave() takes them away.
  function mount({ docked, head, note, urgent }) {
    const S = d.S(), mv = $('#moves');
    if (!ui || ui.S !== S || ui.docked !== docked || !ui.eng.isConnected) {
      const focus = mv.contains(document.activeElement) ? document.activeElement.dataset.step : null;
      leave();
      const rows = `<div class="ana-rows" role="group" aria-label="Engine lines">${(docked ? [0, 1] : [0, 1, 2]).map(row).join('')}</div>`;
      const say = '<span class="ana-say" aria-live="polite"></span>', bar = '<span class="ana-bar" role="img"><i class="d"></i><i class="w"></i><b class="w"></b><b class="d"></b><b class="b"></b><b class="m"></b></span>';
      const backB = '<button type="button" class="link back ana-back" data-act2="back">Back to the solution</button>';
      const list = '<div class="mscroll" role="group" aria-label="Moves"><div class="mtable"></div></div>';
      mv.innerHTML = docked
        ? `${list}<div class="dock ana-dock">${bar}<div class="dock-res ana-res"><span class="ana-head"></span><p class="ana-st"></p><button class="primary" data-act="next">Next puzzle</button></div>`
          + `<div class="eng-slot"><div class="eng ana docked">${rows}${say}</div></div><div class="ana-tape"><div class="ana-strip"></div>${backB.replace('Back to the solution', 'Solution')}</div>`
          + `<div class="nav">${STEPS}${SWITCH}${THREATS}Threats</button><a class="navlink zen-only" data-ninja target="_blank" rel="noopener" title="Open this line in PTN Ninja" aria-label="Open this line in PTN Ninja">↗</a></div></div>`
        : `<div class="eng-slot"><div class="eng ana"><div class="ana-h">${SWITCH}<span class="ana-vd"><b class="vd"></b><small class="vds"></small></span><span class="ana-src"></span>${THREATS}Threats</button><i class="ana-prog"></i></div>${bar}${rows}${say}</div></div>`
          + `${list}<p class="threat ana-thr"></p><div class="nav">${STEPS}<a class="navlink" data-ninja target="_blank" rel="noopener" title="Open this line in PTN Ninja" aria-label="Open this line in PTN Ninja">↗</a>${backB}</div>`;
      const wrap = $('#board-wrap'), gauge = Object.assign(document.createElement('div'), { className: 'ana-gauge', innerHTML: '<i class="d"></i><i class="w"></i>' }), ov = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      gauge.setAttribute('aria-hidden', 'true'); // (the bar says it)
      ov.setAttribute('class', 'tb-ov ana-ov'); ov.setAttribute('aria-hidden', 'true');
      wrap.append(gauge); $('#board').append(ov);
      const q = (s) => mv.querySelector(s), all = (s) => [...mv.querySelectorAll(s)];
      ui = { S, docked, gauge, ov, eng: q('.eng.ana'), head: q('.ana-head'), st: q('.ana-st'), vd: q('.vd'), vds: q('.vds'), src: q('.ana-src'), prog: q('.ana-prog'), thr: q('[data-thr]'), sw: q('.ana-sw'), thrP: q('.ana-thr'), say: q('.ana-say'),
        bar: q('.ana-bar'), fills: [gauge, q('.ana-bar')].map((el) => [...el.querySelectorAll('i')]), nums: ['w', 'd', 'b', 'm'].map((c) => q(`.ana-bar b.${c}`)), back: q('.ana-back'), list: q('.mtable'), scroll: q('.mscroll'), strip: q('.ana-strip'),
        rows: all('.ana-row').map((el) => ({ el, chip: el.querySelector('.chip'), pv: [...el.querySelectorAll('.pvm')], mn: [...el.querySelectorAll('.mn')], tag: el.querySelector('.tag'), msg: el.querySelector('.ana-msg') })) };
      $('#view-puzzle').classList.add('ana-on');
      listen();
      d.fitDock();
      const dock = q('.dock');
      if (dock && typeof ResizeObserver === 'function') { ui.ro = new ResizeObserver(() => d.fitDock()); ui.ro.observe(dock); }
      if (typeof ResizeObserver === 'function') { ui.roB = new ResizeObserver(() => { if (!ui) return; ui.w = $('#board').clientWidth; ui.bw = ui.bar.clientWidth; drawArrows(); drawNums(); }); ui.roB.observe($('#board')); ui.roB.observe(ui.bar); }
      ui.w = $('#board').clientWidth; ui.bw = ui.bar.clientWidth;
      if (focus) q(`[data-step="${focus}"]`)?.focus();
      if (cur?.s === S && !cur.over) merge();
    }
    ui.note = note; ui.urgent = urgent;
    if (ui.head) html(ui.head, head);
    show();
  }
  function leave() {
    if (!ui) return;
    closePeek();
    ui.gauge.remove(); ui.ov.remove(); ui.ro?.disconnect(); ui.roB?.disconnect();
    ui = null;
    $('#view-puzzle').classList.remove('ana-on');
    $('.ana-keys')?.close();
  }
  // (leaving the puzzle: nothing of it may go on or be drawn)
  function left() {
    leave();
    drop(freeT); here = null; local.release();
    cur = null; tj = null; held = null; park = false; order = { path: null, moves: '' };
    for (const t of [startT, idleT, paceT, swapT]) drop(t);
    for (const c of jobs.values()) c.abort();
    jobs.clear();
  }

  // Who says so, and where it ran.
  function syntaksSrc(e) {
    const s = d.SRC.syntaks?.(e.nodes ? ` (${e.nodes} nodes, ${Math.round(e.ms || 0)} ms)` : '') || '', load = local.status() === 'loading';
    return (e.where ? s.replace('running on the puzzle server', 'running in your browser') : load ? s.replace('puzzle server', 'puzzle server; its engine (about 10 MB, once) is loading to run here') : s) + (load ? ' · loading' : '');
  }
  // The panel's words for the position: its verdict (vd; said: for a screen reader; sub: what kind of verdict it is), who says
  // so, White's chance (p; solid: no more than a guess if not) and the shares of White, draw and Black (sh: analysis.js shares)
  function verdict() {
    const S = d.S(), P = cur, e = S.eng || {}, l1 = S.lines[0], busy = on && (e.thinking || e.more);
    if (P.over) {
      const w = P.over.winner, vd = w ? `${colorName(w)} won` : 'Draw';
      return { vd, sub: 'game over', p: w ? +(w === 1) : 0.5, sh: { parts: [+(w === 1), +!w, +(w === 2)], pct: null, words: vd }, solid: true, said: vd };
    }
    if (!on) return { vd: 'Engine off', sub: 'turn on for chances', p: null, src: '' };
    const pr = proofOf(P), ev = pr && !(pr.kind === 'win' && l1?.ev.kind === 'win' && l1.ev.n <= pr.n) ? pr : l1 && l1.ev.kind !== 'pending' && !onlyLoss(l1) ? l1.ev : entry(P.key).eng?.done ? null : entry(P.key).ev || null;
    const guess = l1?.prov || !l1, src = paced > now() ? `Syntaks in ${Math.ceil((paced - now()) / 1000)} s`
      : e.down ? `No answer <button type="button" class="link" data-retry>Retry</button>`
      : e.src === 'syntaks' ? syntaksSrc(e) + (e.depth && !(ev?.kind === 'win' || ev?.kind === 'loss') ? ` · depth ${e.depth}` : '')
      : e.src === 'solver' ? d.SRC.solver('').replace('>solver<', '>Solver<') : (d.SRC[e.src]?.(e.nodes ? ` (${e.nodes} nodes, ${Math.round(e.ms || 0)} ms)` : '') || '') + (e.depth && !(ev?.kind === 'win' || ev?.kind === 'loss') ? ` · depth ${e.depth}` : ''); // (a mate's depth says nothing)
    if (!ev) return { vd: e.none ? (/inconclusive/i.test(e.none) ? 'No win found' : 'No forced win') : '…', sub: !e.none && busy ? 'thinking' : '', p: null, src, busy };
    const who = (me) => colorName(me ? P.mover : 3 - P.mover), p = d.whiteChance(ev, P.mover), sh = shares(ev, P.mover), c = chipLabel(ev, P.mover);
    const vd = ev.kind === 'win' ? `${who(true)} wins in ${ev.n}` : ev.kind === 'loss' ? `${who(false)} wins${ev.n ? ` in ${ev.n}` : ''}`
      : ev.kind === 'nowin' ? `No forced win in ${ev.n}` : c.side ? `${colorName(c.side)} ${c.text}` : c.text[0].toUpperCase() + c.text.slice(1);
    const human = ev.kind === 'prob' && !!ev.wdl && !ev.exact;
    const sub = human ? 'human chances' : ev.proven || ev.exact ? 'proven' : ev.kind === 'prob' ? 'engine’s estimate' : ev.kind === 'nowin' ? '' : 'forced win';
    return { vd: vd + (busy && !ev.proven ? '…' : ''), sub, said: ev.kind === 'prob' && sh ? sh.words : vd, p, sh, human, ev, solid: !guess || ev.proven, src, busy };
  }
  // The opponent's road threats (the solver's, exact): { moves, short, long }, or null while nothing is known
  function threats() {
    const S = d.S(), sol = S.sol;
    if (!S.thr || !sol || cur.over) return null;
    const moves = threatGroups(roadThreats(sol.threats, cur.g), cur.size), them = colorName(3 - cur.mover);
    if (!moves.length) return { moves, short: 'No road threats', long: '' };
    return sol.tinue ? { moves, short: `Tinuë by ${them}: ${moves.join(' ')}`, long: `${them} has tinuë: ${listAnd(moves)}.` }
      : { moves, short: `Tak by ${them}: ${moves.join(' ')}`, long: `${them} threatens a road: ${listAnd(moves)}.` };
  }
  let held = null, peek = null; // a pointer down on the rows ({ path }, the position it went down on); the preview open: the rows wait (keepRows)
  function draw() {
    const S = d.S();
    if (!ui || ui.S !== S || cur?.s !== S || S.evalKey !== cur.path) return;
    const v = verdict(), t = threats();
    if (ui.vd) { text(ui.vd, v.vd); text(ui.vds, v.sub); credit(ui.src, cur.over ? '' : v.src); cls(ui.prog, 'ana-prog' + (v.busy && !(paced > now()) ? ' on' : '')); }
    attr(ui.sw, 'aria-checked', on);
    attr(ui.thr, 'aria-pressed', !!S.thr);
    if (ui.thr.disabled !== !!cur.over) ui.thr.disabled = !!cur.over;
    if (ui.thrP) { text(ui.thrP, t?.short || ''); attr(ui.thrP, 'title', t?.long || ''); cls(ui.thrP, 'threat ana-thr' + (t && !t.moves.length ? ' none' : '')); ui.list.classList.toggle('thr', !!t); }
    if (ui.st) { // (the phone's one line: what matters most)
      const st = ui.urgent ? ui.note : t ? `<span class="${t.moves.length ? 'threat' : ''}">${esc(t.short)}</span>` : ui.note || (cur.over ? '' : !on ? 'Engine off' : v.human ? (v.src || '').replace('</a>', '</a> · human chances') : v.src);
      credit(ui.st, st || ''); attr(ui.st, 'title', ui.st.textContent);
    }
    // (emptied at a new position and said a moment later, so equal words are announced again)
    // Said once it is final, or after SAY where it isn't yet; then again only if the final words differ.
    if (ui.sayAt !== cur.path) { ui.sayAt = cur.path; ui.saidFor = null; drop(ui.sayT); ui.sayT = null; text(ui.say, ''); }
    if (v.solid && v.said && ui.saidFor !== v.said) {
      const u = ui, at = cur.path, final = !v.busy || v.ev?.proven, say = () => { u.sayT = null; if (ui !== u || u.sayAt !== at || cur?.path !== at) return; const w = verdict(); if (w.solid && w.said) text(u.say, u.saidFor = w.said); };
      if (final) { drop(u.sayT); u.sayT = later(say, 60); u.saidFor = v.said; } else if (u.saidFor == null && u.sayT == null) u.sayT = later(say, SAY);
    }
    drawGauge(v);
    drawRows();
    drawArrows(t);
    drawList(v);
    d.refreshNinja && ninjaSoon();
  }
  let ninjaT = null;
  const ninjaSoon = () => { ninjaT ??= later(() => { ninjaT = null; d.refreshNinja(); }, 120); }; // (not put off by each redraw: an engine's many would leave the link at an older step)
  // The chances, White's part first (from the bottom of the gauge, from the left of the bar): two fills each, scaled, so
  // nothing is laid out; nothing known (or the engine off), both are a plain track: no part of it is anybody's.
  function drawGauge(v) {
    if (v.sh) ui.sh = v.sh;
    const [w, dr] = ui.sh?.parts || [0.5, null], place = boardPlace(board.look, cur.size), g = ui.gauge, at = [w + (dr || 0), w];
    const dim = !v.sh ? '0' : v.solid ? '1' : '0.6';
    cls(g, 'ana-gauge' + (v.sh ? '' : ' none')); cls(ui.bar, 'ana-bar' + (v.sh ? '' : ' none'));
    ui.fills.forEach((fs, k) => fs.forEach((f, i) => { css(f, 'transform', `scale${k ? 'X' : 'Y'}(${+at[i].toFixed(3)})`); css(f, 'opacity', dim); }));
    css(g, 'top', (place ? 100 * place.top * place.ratio : 0).toFixed(3) + '%'); css(g, 'height', (place ? 100 * place.ratio : 100).toFixed(3) + '%');
    ui.now = v.sh ? v : null; // (what the numbers say)
    const label = !v.sh ? (on ? 'Not evaluated yet' : 'Engine off') : v.human ? `Human chances: ${v.sh.words}` : v.sh.words;
    attr(ui.bar, 'aria-label', label); attr(ui.bar, 'title', v.human ? label + '. Syntaks’s estimate of how games between people end from here.' : label);
    drawNums();
  }
  // Each part's number, where it fits (the bar's title has them all); in the dock, which has no words beside it, a win's words.
  function drawNums() {
    const v = ui.now, sh = v?.sh, bw = ui.bw || 300, [w, dr, b] = sh?.parts || [], pct = sh?.pct || [];
    const put = (el, t, part, pad) => { const fits = !!t && part * bw >= t.length * 7 + pad; if (fits) text(el, t); css(el, 'visibility', fits ? 'visible' : 'hidden'); };
    put(ui.nums[0], pct[0], w, 7); put(ui.nums[1], pct[1], dr, -1); put(ui.nums[2], pct[2], b, 7);
    if (pct[1]) css(ui.nums[1], 'transform', `translateX(${(100 * (w + dr / 2 - 0.5)).toFixed(2)}%)`);
    const m = ui.docked && sh && !sh.pct ? sh.words : '';
    text(ui.nums[3], m); cls(ui.nums[3], 'm' + (b ? ' on2' : ''));
  }
  // The rows: same boxes always, S.lines as merge left it (what they show is what a click plays).
  // The keyboard's place in them: where its button goes, the row's first move, or line 1's, or Forward, and back to line 1's
  // first move when one comes (park).
  let park = false;
  const inRows = () => document.activeElement?.closest?.('.eng.ana .ana-row') || null;
  function refocus(was) {
    const pv0 = (r) => (r && !r.pv[0].hidden ? r.pv[0] : null), a = document.activeElement, fwd = document.querySelector('#moves [data-step="next"]');
    if (was && (a.hidden || a.disabled || a === document.body)) { const b = pv0(ui.rows.find((r) => r.el === was)) || pv0(ui.rows[0]); if (b) b.focus(STAY); else { fwd?.focus(STAY); park = true; } }
    else if (park && a !== fwd) park = false;
    else if (park && pv0(ui.rows[0])) { park = false; ui.rows[0].pv[0].focus(STAY); }
  }
  function drawRows() {
    const S = d.S(), P = cur, focused = inRows();
    const keyed = d.finePointer.matches, e = S.eng || {};
    const msgs = P.over ? [d.overText(), `Step back (${keyed ? '←' : '◀'}) to explore`] : on && !S.lines.length && e.none ? ['No forced win found'] : [];
    ui.rows.forEach((r, i) => {
      const l = msgs.length ? null : S.lines[i], c = l && chipLabel(l.ev, P.mover);
      cls(r.el, 'ana-row ln' + (l ? (i === S.sel ? ' sel' : '') + (l.prov && !l.ev.proven ? ' guess' : '') : ' empty'));
      cls(r.chip, 'chip' + (l ? ` s${c.side}${l.ev.proven ? ' pr' : ''}${l.ev.kind === 'prob' && !l.ev.exact ? ' wd' : ''}` : ''));
      text(r.chip, l ? c.text : '');
      if (r.chip.disabled !== !l) r.chip.disabled = !l;
      hide(r.chip, !!msgs.length);
      const sh = l && shares(l.ev, P.mover), words = !l ? '' : (sh ? sh.words : c.text) + (l.ev.proven ? ', proven' : '');
      css(r.chip, '--w', sh?.pct ? (100 * sh.parts[0]).toFixed(1) + '%' : ''); css(r.chip, '--d', sh?.pct ? (100 * (sh.parts[0] + (sh.parts[1] || 0))).toFixed(1) + '%' : '');
      attr(r.chip, 'aria-pressed', l ? i === S.sel : null); attr(r.chip, 'title', l ? words : null); // (an empty chip says nothing)
      attr(r.chip, 'aria-label', l ? `${l.move}${l.tags.map((t) => TAG_WORDS[t] ? ', ' + TAG_WORDS[t] : '').join('')}: ${words}` : null);
      const pv = l ? numberedPV(l.pv.slice(0, PVS), P.g.ply) : [];
      for (let k = 0; k < PVS; k++) {
        const m = pv[k];
        hide(r.mn[k], !m?.num); hide(r.pv[k], !m);
        if (m) { if (m.num) text(r.mn[k], m.num); html(r.pv[k], mvHtml(m.ptn)); }
      }
      const tag = l && ['yours', 'puzzle', 'played'].find((t) => l.tags.includes(t));
      hide(r.tag, !tag); if (tag) { text(r.tag, tag); cls(r.tag, 'tag ' + tag); }
      hide(r.msg, !msgs[i]); text(r.msg, msgs[i] || '');
    });
    refocus(focused);
  }
  // The marks over PTN Ninja's frame (which draws none of its own), where the board's place in it is known; else line 1's squares.
  function drawArrows(t = threats()) {
    const S = d.S();
    if (!ui || cur?.s !== S || S.evalKey !== cur.path) return;
    const place = boardPlace(board.look, cur.size, ui.w), M = board.frameM?.(), lines = S.lines;
    const list = cur.over || onlyLoss(lines[0]) && !t ? [] : arrowsFor(lines, t?.moves, peek ? peek.L : S.sel, cur.g), over = place && M;
    html(ui.ov, over ? shapesSvg(list, cur.size, M) : '');
    if (over) {
      attr(ui.ov, 'viewBox', `0 0 ${cur.size} ${cur.size}`);
      const k = place.k, pc = (x) => (100 * x).toFixed(3) + '%'; // (k < 1: a small frame, whose board stands in from its edges)
      css(ui.ov, 'top', pc((1 - k) / 2 + k * place.top * place.ratio)); css(ui.ov, 'height', pc(k * place.ratio));
      css(ui.ov, 'left', pc((1 - k) / 2)); css(ui.ov, 'width', pc(k));
    }
    board.shapes?.(over || !lines[0] || onlyLoss(lines[0]) ? [] : [{ role: 'best', sqs: moveSquares(lines[0].move) }]);
  }

  // ---------- the move list ----------
  let nodes = [];
  function tries(startPly) {
    const S = d.S(), official = d.officialLine(), tree = triesTree(S.tries);
    nodes = [];
    const tok = (at, k, first) => {
      const ply = startPly + at + k.path.length - 1, num = ply % 2 === 0 ? `${ply / 2 + 1}.` : first ? `${(ply - 1) / 2 + 1}…` : '';
      nodes.push([...official.slice(0, at), ...k.path]);
      return `<span class="ana-tok">${num ? `<span class="num">${num}</span>` : ''}<span class="mv" data-t="${nodes.length - 1}">${esc(k.ptn)}</span></span> `;
    };
    const seq = (at, kids, first) => {
      if (!kids.length) return '';
      const [k, ...alts] = kids;
      return tok(at, k, first) + alts.map((a) => `<span class="ana-par">(</span>${seq(at, [a], true)}<span class="ana-par">)</span> `).join('') + seq(at, k.kids, alts.length > 0);
    };
    return (at) => (tree.get(at) || []).map((k) => ({ at, first: k.ptn, html: seq(at, [k], true) }));
  }
  const worth = (el, [val, words]) => { el.dataset.v = val; if (!el.matches('.unplayed')) el.title = words; }; // (its own title stays)
  function drawList(v) {
    const S = d.S(), official = d.officialLine(), startPly = S.hist.length ? 0 : Game.fromTPS(S.p.tps).ply;
    const key = JSON.stringify([official, S.tries, S.misses]);
    if (ui.listKey !== key) {
      ui.listKey = key; ui.lit = null;
      const rowsAt = tries(startPly), x = (r) => `<button type="button" class="link ana-x" data-x="${r.at}|${esc(r.first)}" title="Remove this line" aria-label="Remove this line">×</button>`;
      ui.list.innerHTML = d.listRows(-1, (at) => rowsAt(at).map((r) => `<div class="mrow branch ana-try">${r.html}${x(r)}</div>`).join(''));
      if (ui.strip) ui.strip.innerHTML = official.map((m, i) => {
        const ply = startPly + i, num = ply % 2 === 0 ? `${ply / 2 + 1}.` : i ? '' : `${(ply - 1) / 2 + 1}…`;
        return `<span class="ana-tok">${num ? `<span class="num">${num}</span>` : ''}<span class="mv ${i < S.hist.length ? 'past' : S.moves[i - S.hist.length].me ? 'me ok' : 'opp'}" data-i="${i + 1}">${esc(m)}</span></span> `
          + rowsAt(i + 1).map((r) => `<span class="ana-par">(</span>${r.html}<span class="ana-par">)</span> `).join('');
      }).join('');
      if (ui.strip && rowsAt(0).length) ui.strip.insertAdjacentHTML('afterbegin', rowsAt(0).map((r) => `<span class="ana-par">(</span>${r.html}<span class="ana-par">)</span> `).join(''));
      ui.els = new Map();
      for (const el of document.querySelectorAll('#moves .mv[data-i], #moves .mv[data-t]')) {
        const p = (el.dataset.i ? official.slice(0, +el.dataset.i) : nodes[+el.dataset.t]).join(' ');
        ui.els.set(p, [...(ui.els.get(p) || []), el]);
      }
      for (const [p, val] of S.vals || []) for (const el of ui.els.get(p) || []) worth(el, val);
    }
    // what a visited position was worth, small beside its move: White's wins, the bar's number (its title has all three)
    if (v.ev && v.solid && !cur.over && v.ev.kind !== 'nowin') {
      const val = v.ev.exact ? '½' : v.ev.kind === 'prob' ? v.sh.pct[0].replace('%', '') : '#' + v.ev.n, old = (S.vals ||= new Map()).get(cur.path);
      if (old?.[0] !== val || old[1] !== v.sh.words) { S.vals.set(cur.path, [val, v.sh.words]); for (const el of ui.els.get(cur.path) || []) worth(el, [val, v.sh.words]); }
    }
    if (ui.lit !== cur.path) {
      for (const el of ui.els.get(ui.lit) || []) el.classList.remove('cur');
      const els = ui.els.get(cur.path) || [];
      for (const el of els) el.classList.add('cur');
      const first = ui.lit == null, smooth = !first && !still() && now() - (ui.litAt ?? -1e9) > QUICK;
      ui.lit = cur.path; ui.litAt = now();
      for (const box of [ui.scroll, ui.strip]) if (box) {
        const el = els.find((x) => box.contains(x)), a = box.getBoundingClientRect(), b = el?.getBoundingClientRect();
        if (box === ui.strip) box.scrollTo({ left: b ? box.scrollLeft + b.left - a.left - (a.width - b.width) / 2 : 0, behavior: smooth ? 'smooth' : 'instant' });
        else if (!b) box.scrollTo({ top: 0, behavior: 'instant' });
        else if (b.top < a.top || b.bottom + 8 + (ui.thrP?.textContent ? 22 : 0) > a.bottom) box.scrollTo({ top: box.scrollTop + b.top - a.top - (a.height - b.height) / 2, behavior: smooth ? 'smooth' : 'instant' });
      }
    }
    css(ui.back, 'visibility', S.onBranch ? 'visible' : 'hidden');
  }

  // ---------- the preview: a still board after a line's move ----------
  let peekEl = null, peekT = null, eat = false, lastXY = '';
  function openPeek(L, k, x) {
    const S = d.S(), pv = legalPrefix(d.gameAt(cur.plies), S.lines[L]?.pv) || [];
    if (k >= pv.length || (peek && peek.L === L && peek.k === k)) return;
    const g = cur.g.clone(), n = g.size;
    let shape = null;
    pv.slice(0, k + 1).forEach((m, i) => { if (i === k) shape = moveShape(m, n, g); g.play(m); });
    const cells = [];
    for (let r = n - 1; r >= 0; r--) for (let c = 0; c < n; c++) { const sq = r * n + c; cells.push({ sq: g.sqName(sq), stack: g.board[sq].map((p) => ({ color: colorOf(p), type: typeOf(p) })) }); }
    const to = shape.kind === 'place' ? [shape.sq] : shape.drops.map((x) => x.sq);
    peek = { L, k, pv };
    if (!peekEl) { peekEl = Object.assign(document.createElement('div'), { className: 'ana-peek' }); document.body.append(peekEl); }
    peekEl.innerHTML = pictureHTML(picture({ size: n, cells, tint: { sqs: shape.kind === 'place' ? to : [shape.from, ...to], prim: to }, marks: [] }, board.frameM?.() || undefined))
      + (ui.docked ? `<b>${esc(numberedPV(pv, cur.g.ply)[k].num || '')} ${esc(pv[k])}</b>` : '');
    const box = ui.scroll.getBoundingClientRect(), top = ui.eng.getBoundingClientRect().top;
    if (ui.docked || box.width < 240 || innerWidth <= 860) Object.assign(peekEl.style, { left: Math.max(8, Math.min(innerWidth - 176, (x ?? innerWidth / 2) - 84)) + 'px', top: '', bottom: innerHeight - ($('#moves .dock')?.getBoundingClientRect().top ?? top) + 8 + 'px' });
    else { // over the list, on the side of it where the current move isn't
      const m = ui.scroll.querySelector('.mv.cur')?.getBoundingClientRect(), w = peekEl.offsetWidth, right = box.right - w;
      Object.assign(peekEl.style, { left: (!m || m.right + 6 <= right ? right : Math.min(box.left, m.left - 6 - w)) + 'px', top: box.top + 'px', bottom: '' });
    }
    for (const r of ui.rows) r.pv.forEach((b, i) => b.classList.toggle('on', r === ui.rows[L] && i === k));
    drawArrows();
  }
  function closePeek(redraw) {
    drop(peekT); peekT = null;
    if (!peek) return;
    peek = null; peekEl?.remove(); peekEl = null;
    if (!ui) return;
    for (const r of ui.rows) for (const b of r.pv) b.classList.remove('on');
    if (redraw) { if (cur && !cur.over) merge(); draw(); }
  }
  const pvAt = (el) => { const b = el?.closest?.('.eng.ana [data-pv]'); return b ? b.dataset.pv.split('.').map(Number) : null; };

  // ---------- the panel's buttons, the pointer, the keys ----------
  function setEngine(v) {
    on = v;
    d.store?.set('anaEngine', on);
    drop(startT); drop(idleT); drop(paceT); paced = 0; closePeek();
    if (!on) { tj = null; tiltak.stop(); letGo(); for (const c of jobs.values()) c.abort(); jobs.clear(); }
    if (cur.over) return draw();
    merge(); draw();
    if (on) start(cur);
  }
  function toggleThreats() {
    const S = d.S();
    S.thr = !S.thr;
    if (S.thr && !cur.over) facts(cur);
    draw();
    if (S.thr && ui?.thrP) { ui.lit = null; drawList(verdict()); } // (the line covers the list's foot: the current move stays in sight)
  }
  // A click in #moves: true if it was one of ours (app.js has the steps, the moves of the solution and Next).
  function click(ev) {
    const S = d.S(), t = ev.target;
    if (!ui || S.status !== 'solved') return false;
    if (eat) { eat = false; return true; }
    const onPath = pressed; pressed = null;
    if (ev.detail && t.closest('.ana-row') && onPath != null && onPath !== cur.path) return true; // (pressed on another position's row)
    const L = (() => { const r = t.closest('[data-line]'); return r ? +r.dataset.line : null; })();
    if (t.closest('[data-act2="back"]')) back();
    else if (t.closest('[data-thr]')) toggleThreats();
    else if (t.closest('.ana-sw')) setEngine(!on);
    else if (t.closest('[data-retry]')) { const e = entry(cur.key); e.eng = null; e.fails = 0; downAt = -1e9; merge(); draw(); start(cur); }
    else if (t.closest('[data-x]')) { const [at, first] = t.closest('[data-x]').dataset.x.split('|'); forget(+at, first); }
    else if (t.closest('[data-t]')) go(nodes[+t.closest('[data-t]').dataset.t]);
    else if (t.closest('[data-pv]')) { const at = pvAt(t), kb = inRows(); closePeek(); d.playPV(...at); if (kb && ui) toFirst(); }
    else if (t.closest('.ana-st')) t.closest('.ana-st').classList.toggle('open');
    else if (L != null && S.lines[L]) {
      if (L === S.sel && t.closest('.chip')) d.playPV(L, 0);
      else { S.sel = L; S.selUser = true; draw(); }
    } else return L != null;
    return true;
  }
  // (Enter again steps further along: line 1's first move, or Forward until there is one)
  function toFirst() { const b = ui.rows[0].pv[0]; if (!b.hidden) b.focus(STAY); else { document.querySelector('#moves [data-step="next"]')?.focus(STAY); park = true; } }
  const KEYS = [['← →', 'a move back or forward (Shift: half a move)'], ['↑ ↓', 'the first position, the last'], ['l', 'engine on or off'], ['Space', 'play the engine’s best move'], ['x', 'the opponent’s road threats'],
    ['f', 'turn the board'], ['n', 'next puzzle'], ['z', 'zen mode'], ['Esc', 'back to the solution']];
  function help() {
    let dlg = $('.ana-keys');
    if (!dlg) {
      dlg = Object.assign(document.createElement('dialog'), { className: 'ana-keys', innerHTML: `<h2>Keys</h2><dl>${KEYS.map(([k, w]) => `<dt>${k}</dt><dd>${w}</dd>`).join('')}</dl><form method="dialog"><button>Close</button></form>` });
      document.body.append(dlg);
      dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    }
    if (dlg.open) dlg.close(); else dlg.showModal();
  }
  function keydown(e) {
    const S = d.S(), t = e.target;
    if (!ui || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || d.pend() || !S || S !== ui.S || S.status !== 'solved') return;
    if (t?.closest?.('input, select, textarea, [contenteditable]') || $('#view-puzzle').classList.contains('hidden')) return;
    const open = $('.ana-keys')?.open;
    if (open && e.key !== '?') return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); return d.navTo(e.key === 'ArrowUp' ? 0 : Infinity); }
    if (e.repeat) return;
    const act = { l: () => setEngine(!on), x: () => cur.over || toggleThreats(), n: () => d.justLocked() || d.loadNext(), f: () => dispatchEvent(new KeyboardEvent('keydown', { key: '-', cancelable: true })),
      ' ': () => S.lines[0] && S.lines[0].ev.kind !== 'pending' && !onlyLoss(S.lines[0]) && d.playPV(0, 0), Escape: () => peek ? closePeek(true) : back(), '?': help }[e.key];
    if (!act || (e.key === ' ' && t?.closest?.('button, a, select, summary'))) return;
    e.preventDefault(); act();
  }
  // The page hidden: nothing runs here; back, what is shown goes on.
  function seen() {
    if (doc.hidden) return letGo();
    if (on) drop(freeT);
    if (cur && cur.s === d.S() && !cur.over && on) come();
  }
  let listening = false, pressed = null;
  const release = () => { if (!held) return; held = null; if (peek) closePeek(); if (ui && cur && cur.s === d.S() && !cur.over) merge(); draw(); };
  function listen() {
    if (listening) return;
    listening = true;
    doc.addEventListener('visibilitychange', seen);
    addEventListener('keydown', keydown);
    // the board turned (PTN Ninja's keys or ours): ninja.js has stored it by now
    addEventListener('message', (e) => { if (ui && e.source === board.iframe?.contentWindow && e.data?.action === 'SET_UI' && e.data.value?.boardTransform) queueMicrotask(() => drawArrows()); });
    const mv = $('#moves');
    const touch = (e) => e.pointerType !== 'mouse';
    let down = null;
    mv.addEventListener('pointermove', (e) => {
      if (!ui || e.clientX + ',' + e.clientY === lastXY) return; // (a move the pointer made, not one the page made under it)
      lastXY = e.clientX + ',' + e.clientY;
      if (touch(e)) {
        if (!down) return;
        if (!peek) { if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 8) { drop(peekT); down = null; release(); } return; }
        const at = pvAt(document.elementFromPoint(e.clientX, down.y));
        if (at && at[0] === peek.L) openPeek(...at, e.clientX);
        return;
      }
      const at = e.buttons ? null : pvAt(e.target);
      if (!at) return peek && !e.buttons && e.target.closest('.pvline') === ui.rows[peek.L].el.querySelector('.pvline') ? undefined : closePeek(true); // (between two moves of its line: it stays)
      if (peek) return openPeek(...at);
      drop(peekT); peekT = later(() => openPeek(...at), 60);
    });
    mv.addEventListener('pointerdown', (e) => {
      eat = false; pressed = null;
      if (!ui || !e.target.closest('.ana-row') || !cur) return;
      held = { path: cur.path }; pressed = cur.path;
      if (!touch(e)) return closePeek();
      const at = pvAt(e.target);
      down = { x: e.clientX, y: e.clientY };
      if (at) { drop(peekT); peekT = later(() => { if (down) { openPeek(...at, e.clientX); if (peek) eat = true; } }, 250); }
    });
    const up = () => { down = null; drop(peekT); if (held) later(release, 0); };
    for (const k of ['pointerup', 'pointercancel']) addEventListener(k, up);
    mv.addEventListener('pointerleave', (e) => { if (!touch(e)) closePeek(true); });
    mv.addEventListener('contextmenu', (e) => { if (e.target.closest('.ana-row') && matchMedia('(pointer: coarse)').matches) e.preventDefault(); });
    for (const k of ['scroll', 'blur']) addEventListener(k, () => closePeek(true));
    // another view (Rush) and back: nothing runs meanwhile
    let was = away();
    new MutationObserver(() => {
      if (away() === was) return;
      was = !was;
      if (!cur || cur.s !== d.S()) return;
      if (!was) { if (ui && !cur.over && on && !entry(cur.key).eng?.done) start(cur); return; }
      closePeek();
      for (const t of [startT, idleT, paceT]) drop(t);
      paced = 0; tj = null; tiltak.stop(); halt(); local.release();
      for (const c of jobs.values()) c.abort();
      jobs.clear();
    }).observe($('#view-puzzle'), { attributes: true, attributeFilter: ['class'] });
  }

  return { mount, show, opened, leave: left, click, explored, play, back, cache, setEngine, seen };
}
