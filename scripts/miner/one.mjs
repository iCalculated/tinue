// One game in one process (the parent spawns it, bounds it and kills it). Stdin: one JSON line, then held open: its end
// means the parent is gone. fd 3: JSON lines, {hb, ext} while working, then {result} or {error, starved?, run?}.
import fs from 'node:fs';
import path from 'node:path';
import { Game } from '../../shared/tak.js';
import { altsAt, buildSolution, findTinue, hiddenWins, lostBefore } from './prove.mjs';
import { candidates, replay, scanGame } from './detect.mjs';
import { altMax, altOf, decide, pre0Of, shorterThan } from './screen.mjs';
import { confirmKeys, gate8M, validateRow } from './verify.mjs';
import { Engines, Starved, halfKomi } from './engine.mjs';
import { posOf, readKnown } from './known.mjs';
import { isMain, msg } from './util.mjs';

const selfMs = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

// CPU per stage: this process plus the engine, taken where a stage ends. Helpers (deep, check-proof) are booked to deep.
export class Clock {
  constructor(eng) { this.eng = eng; this.ms = { scan: 0, prove: 0, dfpn: 0, syn: 0, gate: 0, deep: 0 }; this.last = this.now(); }
  now() { return selfMs() + this.eng.cpu(); }
  total() { return this.now() + this.ms.deep; }
  to(stage) { const n = this.now(); this.ms[stage] += n - this.last; this.last = n; }
}

export async function mineGame(row, cfg, known, { eng, work, beat = () => {} }) {
  const search = (...a) => eng.search(...a), clock = new Clock(eng);
  const out = { id: row.id, komi: row.komi / 2, plies: 0, evals: 0, cands: [], puzzle: null, side: null, reject: null, truncated: false };
  const finish = (reject) => { if (reject) out.reject = reject; out.stageCpu = Object.fromEntries(Object.entries(clock.ms).map(([k, v]) => [k, Math.round(v)])); out.cpu = Math.round(clock.total()); return out; };
  let G;
  try { G = replay(row); } catch (e) { return finish(msg(e)); }
  out.plies = G.moves.length;
  const p = await scanGame(G, search, cfg, () => beat('scan'));
  clock.to('scan');
  out.evals = p.filter((x) => x != null).length;
  const cands = candidates(p, cfg);
  out.nCands = cands.length;
  for (const c of cands.slice(0, cfg.scan.maxCands)) {
    const rec = { ...c, tps: G.tps[c.ply] }, t0 = Date.now();
    out.cands.push(rec);
    beat('cand');
    const puzzle = await tryCand(rec, row, G, cfg, known, { search, clock, work, beat });
    rec.ms = Date.now() - t0;
    if (puzzle) { out.puzzle = puzzle.row; out.side = puzzle.side; return finish(null); }
    if (clock.total() > cfg.gameSoftCpu * 1000) { out.truncated = true; return finish('truncated'); }
  }
  return finish(cands.length ? 'no turning point' : 'no candidates');
}

// Cheap first; the first failure is the reason (rec.reject) and the end. -> { row, side } or null
async function tryCand(rec, row, G, cfg, known, { search, clock, work, beat }) {
  const { komi } = G, i = rec.ply, tps = G.tps[i], prevTps = G.tps[i - 1], line = G.moves.slice(i);
  const no = (why, extra) => { Object.assign(rec, { reject: why }, extra); return null; };
  if (known.tps.has(tps) || known.pos.has(posOf(tps))) return no('dup');
  const t = findTinue(tps, komi, cfg);
  clock.to('prove');
  if (t.reject) return no(t.reject);
  rec.pns = t.st.plies;
  const g = Game.fromTPS(tps, komi), S = g.toMove;
  const lost = lostBefore(prevTps, komi, S, cfg);
  clock.to('dfpn'); beat('dfpn');
  if (lost === 'proved') return no('lost');
  rec.pre0_p = await pre0Of({ prevTps, komi }, search, cfg);
  clock.to('syn'); beat('syn');
  if (decide({ plies: 3, pre0: rec.pre0_p, alt: 0 }, cfg).length) return no('pre0');
  const a = buildSolution(tps, komi, t.st, line, cfg);
  clock.to('prove'); beat('prove');
  if (!a.ok) return no(a.reason || 'not proved');
  rec.plies = a.plies;
  const wins1 = a.tree === 'win' ? g.legalMoves().filter((m) => { const u = g.apply(m), r = g.result(); g.undo(u); return r && r.winner === S; }).map((m) => g.moveToPTN(m)) : null;
  const keys = wins1 || Object.keys(a.tree).map((k) => g.canon(k)), wins = new Set(keys);
  const h = hiddenWins(g, S, wins, cfg, { first: true });
  clock.to('dfpn'); beat('dfpn');
  if (h.alts.length) return no(a.plies === 1 ? 'slow1' : 'alts');
  const alt = await altOf({ tps, prevTps, komi, plies: a.plies, keys }, search, cfg);
  clock.to('syn'); beat('syn');
  rec.alt_p = alt.alt;
  if (alt.slower.length) return no('slower', { why: alt.slower });
  if (decide({ plies: a.plies, pre0: rec.pre0_p, alt: alt.alt }, cfg).length) return no('alt');
  const shorter = await shorterThan({ tps, komi, plies: a.plies }, search, cfg);
  clock.to('syn'); beat('gate');
  if (shorter) return no('shorter');
  const base = { tps, komi, plies: a.plies, tree: a.tree };
  let gate = { ok: true, searches: 0 };
  if (a.plies >= 3) { gate = await gate8M(base, search, cfg); clock.to('gate'); beat('gate'); }
  if (!gate.ok) return no('gate:' + gate.flags[0]);
  const conf = await confirmKeys(base, search, cfg, work, (ms) => { clock.ms.deep += ms; });
  clock.to('gate'); beat('gate');
  if (!conf.ok) return no('unconfirmed', { why: conf.confirm });
  const at = a.plies === 5 ? altsAt(tps, komi, a.tree, a.plies, cfg) : { at: null, unk: 0 };
  clock.to('dfpn');

  const winner = /^(R|F|1)-0$/.test(row.result) ? 1 : /^0-(R|F|1)$/.test(row.result) ? 2 : 0;
  let found = false; try { found = wins.has(g.canon(G.moves[i])); } catch { /* the game stopped here */ }
  const id = 'psn' + row.id;
  const swing = { pre0: rec.pre0_p, pre2: null, pre4: null, lostBefore: lost, alt: alt.alt, alts: [], altsAt: at.at, esc: null };
  const pz = {
    id, size: 6, tps, komi, plies: a.plies, tree: a.tree, tags: a.tags, rating: a.rating,
    source: 'PlayTak', sourceRef: `https://api.playtak.com/v1/games-history/ptn/${row.id}`,
    meta: {
      gameId: row.id, date: row.date, white: row.player_white, black: row.player_black, ratingWhite: row.rating_white, ratingBlack: row.rating_black,
      ply: i, prevTps, lastMove: G.moves[i - 1], gameLine: G.moves.slice(i, i + a.plies),
      rootWins: a.rootWins, nodes: a.nodes, factors: a.factors, mainLine: a.mainLine, ...(a.prover ? { prover: a.prover, attNodes: a.attNodes } : {}),
      history: G.moves.slice(0, i),
      screen: { pre0: rec.pre0_p, lostBefore: lost, alt: alt.alt, altMove: alt.altMove, turn: 1, trigger: rec.trig, pS: rec.pS, found, wonGame: winner === S ? 1 : winner ? 0 : 0.5, gameResult: row.result, nodes: cfg.scan.nodes, engine: 'syntaks' },
    },
    turn: 1, swing,
  };
  const bad = validateRow(pz, G.moves);
  clock.to('gate');
  if (bad.length) return no('invalid:' + bad[0]);
  const side = { ...swing, id, size: 6, plies: a.plies, turn: 1, altMove: alt.altMove, altsUnk: h.unk + (at.unk || 0), ...(at.capped ? { altsAtCapped: true } : {}),
    syn6: { pre0_p: rec.pre0_p, alt_p: alt.alt, evalKomi: komi === 0 ? 2 : komi, hk: halfKomi(komi), komiClamped: false, slower6: [], why: [] },
    gate: { ok: true, searches: gate.searches }, confirm: conf.confirm, thr: altMax(a.plies, cfg), v: 'psn1' };
  rec.emitted = true;
  return { row: pz, side };
}

if (isMain(import.meta.url)) {
  const send = (o) => { try { fs.writeSync(3, JSON.stringify(o) + '\n'); } catch { process.exit(1); } };
  let eng = null, buf = '', begun = false;
  const gone = () => { eng?.close(); process.exit(3); };
  const main = async (input) => {
    const { row, cfg, knownSha, knownNow, test } = input, work = path.join(cfg.stateDir, 'work');
    const poison = test && new RegExp(`(?:^|,)${row.id}:(\\w+)`).exec(process.env.MINER_POISON || '')?.[1]; // (tests only)
    if (poison === 'loop') for (;;);
    if (poison === 'exit') process.abort();
    if (poison === 'garbage') { fs.writeSync(3, 'not json\n'); process.exit(0); }
    if (poison === 'throw') throw new Error('poison');
    if (poison === 'idle') await new Promise((r) => setTimeout(r, 3600e3));
    if (poison === 'flood') for (const s = 'x'.repeat(1 << 20) + '\n'; ;) fs.writeSync(3, s);
    const known = readKnown(cfg.known, cfg, knownNow); // (its age was judged once, when the run began)
    if (known.sha256 !== knownSha) return send({ error: 'the known list changed during the run', run: true });
    eng = new Engines(cfg, work);
    const result = await mineGame(row, cfg, known, { eng, work, beat: (hb) => send({ hb, ext: Math.round(eng.exitedMs) }) });
    send({ result });
  };
  process.stdin.setEncoding('utf8').on('data', (d) => {
    buf += d; const n = buf.indexOf('\n');
    if (begun || n < 0) return;
    begun = true;
    Promise.resolve().then(() => main(JSON.parse(buf.slice(0, n))))
      .catch((e) => send({ error: msg(e), starved: e instanceof Starved }))
      .finally(() => { eng?.close(); process.exit(0); });
  }).on('end', gone).on('error', gone);
}
