// Stage 4: is it a turning point? The syn6 rule (Syntaks only): attacker's chance before the mistake (pre0), best chance
// without the winning moves (alt), slower wins, shorter wins. An unknown value fails. Komi 0 is evaluated at komi 2
// (both, and the larger counts, near a flat ending); wins are always judged at the real komi.
import { Game } from '../../shared/tak.js';
import { halfKomi, view } from './engine.mjs';
import { nearFlat } from './prove.mjs';

export const altMax = (plies, cfg) => (plies === 1 ? cfg.alt.max1 : cfg.alt.max);
// The decision from the numbers alone, as old assemble.py wrote it: [] = a turning point.
export function decide({ plies, pre0, alt, slower = [], shorter = false }, cfg) {
  const why = [];
  if (pre0 == null || pre0 > cfg.pre.max) why.push('pre0');
  if (alt == null || alt >= altMax(plies, cfg)) why.push('alt');
  if (slower.length) why.push('slower');
  if (shorter) why.push('shorter');
  return why;
}
const maxOf = (a, b) => (a == null || b == null ? null : Math.max(a, b));

export async function pre0Of({ prevTps, komi }, search, cfg) {
  const at = async (hk) => view(await search(cfg.pre.hash, prevTps, hk, cfg.pre.nodes), false);
  if (komi !== 0) return at(halfKomi(komi));
  const p = await at(4);
  return p != null && p <= cfg.pre.max && nearFlat(prevTps, komi) ? maxOf(p, await at(0)) : p;
}
// -> { alt, altMove, slower: [{m, plies}], altNone, calMates }. keys: the solution's first moves (canonical).
export async function altOf({ tps, prevTps, komi, plies, keys }, search, cfg) {
  const g = Game.fromTPS(tps, komi), legal = g.legalMoves().map((m) => g.moveToPTN(m)), hk = halfKomi(komi);
  const loop = async (halfk, max, onMate) => {
    const excl = keys.map((k) => g.canon(k));
    for (let i = 0; i < max; i++) {
      const not = new Set(excl.map((m) => g.canon(m)));
      if (!legal.some((m) => !not.has(m))) return { none: true };
      const r = await search(cfg.alt.hash, tps, halfk, cfg.alt.nodes, { exclude: excl });
      if (r.none) throw new Error('alt: no line with moves left');
      if (r.mate > 0) { if ((await onMate(r)) === false) return { p: null }; excl.push(r.best); continue; }
      return { p: view(r, true), move: r.bestCanon };
    }
    return { p: null };
  };
  const slower = [], calMates = [];
  const a = await loop(hk, cfg.alt.extra + 1, (r) => { slower.push({ m: r.bestCanon, plies: 2 * r.mate - 1 }); return false; }); // (one slower win already rejects)
  const out = { alt: a.none ? (komi === 0 ? null : 0) : a.p, altMove: a.move ?? null, slower, altNone: !!a.none, calMates };
  if (komi !== 0 || slower.length || a.none) return out;
  // White's win at komi 2 (Black's points) is a win at komi 0 all the same; Black's may be the komi's doing: asked again without it.
  const c = await loop(4, cfg.alt.k0searches, async (r) => {
    const x = g.toMove === 1 ? r : await search(cfg.alt.hash, tps, 0, cfg.alt.nodes, { searchmoves: [r.best] });
    if (x.mate > 0) { slower.push({ m: r.bestCanon, plies: 2 * x.mate - 1 }); return false; }
    calMates.push(r.bestCanon);
  });
  if (slower.length) return out;
  const c4 = c.none ? null : c.p;
  out.alt = nearFlat(prevTps, komi) ? maxOf(c4, a.p) : c4;
  out.altMove = c.move ?? null; out.altNone = !!c.none;
  return out;
}
export async function shorterThan({ tps, komi, plies }, search, cfg) {
  if (plies < 5) return false;
  const r = await search(cfg.root.hash, tps, halfKomi(komi), cfg.root.nodes);
  return r.mate > 0 && 2 * r.mate - 1 < plies;
}
