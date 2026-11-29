// Proofs with the repository's own solvers, exactly as scripts/mine-swing.mjs and score-swing.mjs call them
// (hiddenWins, laterNodes, nearFlat are score-swing's; that file loads Tiltak on import, so they are copied).
import { Game } from '../../shared/tak.js';
import { analyze } from '../../shared/analyze.js';
import { analyzeDeep } from '../../shared/deep.js';
import { TinueSearch, shortestTinue, threatMoves } from '../../shared/pns.js';
import { Starved } from './engine.mjs';

const DEADLINE_MS = 300e3;
const cpuMs = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

// df-pn first: cheap, and it says which of the two exact analysers to ask. -> { st } or { reject }
export function findTinue(tps, komi, cfg) {
  const st = shortestTinue(Game.fromTPS(tps, komi), 15, { maxNodes: cfg.pns.nodes, pv: false });
  if (st.result !== 'proved') return { reject: st.result === 'unknown' ? 'pns budget' : 'no tinue' };
  if (st.plies > 5 && !st.exact) return { reject: 'pns budget' };
  return { st };
}
export function buildSolution(tps, komi, st, line, cfg) {
  const shallow = (plies, maxPlies) => analyze(tps, { plies, maxPlies, line, komi, maxNodes: 1.5e7 });
  if (st.plies <= 5) return shallow(st.plies, st.plies);
  const c0 = cpuMs();
  const a = analyzeDeep(tps, { komi, line, maxPlies: 15, rootNodes: cfg.pns.nodes, totalNodes: 1e6, quietCheckNodes: 2e6, quietFinalNodes: 1e7, deadline: Date.now() + DEADLINE_MS });
  if (!a.ok && a.reason === 'deadline' && cpuMs() - c0 < DEADLINE_MS / 2) throw new Starved('deep analysis starved');
  return !a.ok && /shallow \(quiet\)/.test(a.reason) ? shallow(a.quietPlies, 5) : a;
}
const dfpn = (g, att, maxNodes, fullDefense = false) => {
  const s = new TinueSearch(g.clone(), { maxNodes, fullDefense }); s.att = att;
  try { return s.solve(Infinity) ? 'proved' : 'disproved'; } catch (e) { if (e.message === 'budget') return 'unknown'; throw e; }
};
// Does every loser move at prevTps still lose to a tinuë of att?
export const lostBefore = (prevTps, komi, att, cfg) => dfpn(Game.fromTPS(prevTps, komi), att, cfg.pns.nodes);

// Threat moves outside `wins` that also force a win, confirmed with full defence. first: stop at the first.
export function hiddenWins(g, att, wins, cfg, { first = false } = {}) {
  const alts = []; let unk = 0;
  for (const mv of threatMoves(g)) {
    const m = g.moveToPTN(mv);
    if (wins.has(m)) continue;
    const u = g.apply(mv), h = g.result() ? null : g.clone();
    g.undo(u);
    if (!h) continue;
    let r = dfpn(h, att, cfg.pns.nodes);
    if (r === 'proved' && dfpn(h, att, cfg.pns.confirmNodes, true) !== 'proved') r = 'unknown';
    if (r === 'proved') { alts.push(m); if (first) break; } else if (r === 'unknown') unk++;
  }
  return { alts, unk };
}
const LATER_CAP = 40;
function laterNodes(g0, tree, left0) {
  const out = [];
  const walk = (g, node, path, left) => {
    for (const [m, v] of Object.entries(node)) {
      if (out.length >= LATER_CAP) return;
      if (!v?.n || v.n === 'win' || left - 2 < 3 || !v.r) continue;
      const h = g.clone(); h.play(m); h.play(v.r);
      out.push([[...path, m, v.r], v.n, h]);
      walk(h, v.n, [...path, m, v.r], left - 2);
    }
  };
  walk(g0, tree, [], left0);
  return out;
}
// 5-ply only: slower wins at later attacker moves, keyed by the moves played so far.
export function altsAt(tps, komi, tree, plies, cfg) {
  const g = Game.fromTPS(tps, komi), later = laterNodes(g, tree, plies), at = {};
  let unk = 0;
  for (const [path, node, h] of later) {
    const x = hiddenWins(h, g.toMove, new Set(Object.keys(node).map((k) => h.canon(k))), cfg);
    if (x.alts.length) at[path.join(' ')] = x.alts;
    unk += x.unk;
  }
  return { at: Object.keys(at).length ? at : null, unk, capped: later.length >= LATER_CAP };
}
// A flat count is near at this position: at komi 0 its evaluation at komi 2 cannot be trusted alone.
export function nearFlat(tps, komi) {
  const g = Game.fromTPS(tps, komi);
  return Math.min(g.stones[1] + g.caps[1], g.stones[2] + g.caps[2]) <= 4 || g.board.filter((s) => !s.length).length <= 3;
}
