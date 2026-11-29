// Stage 3: where a game may have turned (scripts/mine-swing.mjs's two triggers, with Syntaks evaluations).
import { Game } from '../../shared/tak.js';
import { ptnFromServer } from '../../shared/ptn.js';
import { halfKomi } from './engine.mjs';

const r4 = (x) => (x == null ? null : +x.toFixed(4));
export const hkScan = (komi) => (komi === 0 ? 4 : halfKomi(komi)); // komi 0 is evaluated at komi 2, as the screen does; proofs use the real komi

export function replay(row) {
  const komi = row.komi / 2, moves = row.notation.split(',').map(ptnFromServer), g = new Game(6);
  g.komi = komi;
  const tps = [g.toTPS()], over = [false];
  for (const m of moves) {
    if (over.at(-1)) throw new Error('bad game: play after the end');
    try { g.play(m); } catch { throw new Error('bad game: illegal move'); }
    tps.push(g.toTPS()); over.push(!!g.result());
  }
  return { komi, moves, tps, over };
}
// p[i] for the side to move, null where unknown. search(hash, tps, hk, nodes) -> engine result
export async function scanGame(G, search, cfg, beat = () => {}) {
  const p = new Array(G.tps.length).fill(null), hk = hkScan(G.komi);
  for (let i = 2; i < G.tps.length; i++) if (!G.over[i]) { p[i] = (await search(cfg.scan.hash, G.tps[i], hk, cfg.scan.nodes)).p; if (i % 10 === 0) beat(); }
  return p;
}
export function candidates(p, cfg) {
  const out = [];
  for (let i = 3; i < p.length; i++) {
    if (p[i] == null || p[i - 1] == null) continue;
    const pre0 = 1 - p[i - 1];
    if (pre0 > cfg.scan.gate + 1e-9) continue;
    const trig = (p[i] - pre0 >= cfg.scan.jump - 1e-9 ? 'A' : '') + (p[i + 1] != null && p[i - 1] - p[i + 1] >= cfg.scan.jump - 1e-9 ? 'B' : '');
    if (trig) out.push({ ply: i, trig, pre0: r4(pre0), pS: r4(p[i]) });
  }
  return out;
}
