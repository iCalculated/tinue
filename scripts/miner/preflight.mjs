// Before any game: does this Syntaks do what the miner asks of it (excludemoves and searchmoves are not in every build)?
// A build that fails a probe stops the run: the rule must not quietly become another rule.
import fs from 'node:fs';
import path from 'node:path';
import { Game } from '../../shared/tak.js';
import { Syntaks } from './engine.mjs';
import { proveWithDeep } from './verify.mjs';
import { msg, sha256File } from './util.mjs';

// White plays f4 (flat or capstone) for a road; nothing else wins at once. FLATTISH: an even position, no win near.
export const ROAD1 = 'x2,2,x3/x,2,x4/1,1,1,1,1,x/x3,2,x2/x2,2,x3/x6 1 7';
export const FLATTISH = '2,x4,1/x6/x2,1,2,x2/x2,2,1,x2/x6/x6 1 4';

export async function preflight(cfg, state = null) { try { return await probe(cfg, state); } catch (e) { throw new Error('preflight: ' + msg(e)); } }

async function probe(cfg, state) {
  const work = path.join(cfg.stateDir, 'work'), say = (m) => { throw new Error(m); };
  fs.mkdirSync(work, { recursive: true, mode: 0o750 });
  if (!fs.existsSync(cfg.syntaks)) say('no engine');
  const sha = sha256File(cfg.syntaks), warnings = [];
  const e = new Syntaks({ bin: cfg.syntaks, hash: 64, cwd: work, nps: cfg.nps });
  try {
    await e.init();
    const g = Game.fromTPS(ROAD1), wins = g.legalMoves().filter((m) => { const u = g.apply(m), r = g.result(); g.undo(u); return r?.winner === 1; }).map((m) => g.moveToPTN(m));
    const a = await e.search(ROAD1, 4, 20000);
    if (a.mate !== 1 || !wins.includes(a.bestCanon)) say('it misses a road in one');
    const b = await e.search(ROAD1, 4, 20000, { exclude: wins });
    if (b.none || b.mate === 1) say('excludemoves does not work');
    const c = await e.search(ROAD1, 4, 20000, { searchmoves: ['a1'] });
    if (c.none || c.mate === 1) say('searchmoves does not work');
    const lo = await e.search(FLATTISH, -4, 20000), hi = await e.search(FLATTISH, 4, 20000);
    if (lo.p == null || hi.p == null || lo.p === hi.p) say('HalfKomi does not change the evaluation');
    const s = await e.search(FLATTISH, 4, 200000), golden = JSON.stringify({ best: s.bestCanon, p: s.p, mate: s.mate, nodes: s.nodes });
    const had = state?.meta('golden:' + sha);
    if (had != null && had !== golden) say('the same engine gives another answer than before');
    if (state && had == null) { state.setMeta('golden:' + sha, golden); warnings.push('first run with this engine build'); }
  } finally { e.kill(); }
  let deep = null;
  if (cfg.deepBin && fs.existsSync(cfg.deepBin)) {
    const len = await proveWithDeep({ tps: ROAD1, hk: 4, and: 0, q: 0, p: 3 }, cfg, work).catch(() => null);
    if (len === 1) deep = { sha256: sha256File(cfg.deepBin) }; else warnings.push('deep does not work: running without it');
  } else if (cfg.deepBin) warnings.push('no deep binary: running without it');
  return { engine: { sha256: sha }, deep, warnings };
}
