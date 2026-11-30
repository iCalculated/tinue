// A stand-in for Syntaks in tests: TEI with shared/tak.js and no search. A win in one is "mate 1"; anything else is even,
// with a little that depends on the position and the komi. The first argument picks a fault:
// noexclude (ignores excludemoves), nosearchmoves, dead (exits on go), hang (never answers), garbage, bound (only bounds),
// excluded (answers an excluded move), nooption.
import readline from 'node:readline';
import { Game } from '../../shared/tak.js';

const mode = process.argv[2] || '';
let g = null, hk = 4, tps = '';
const out = (s) => process.stdout.write(s + '\n');
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const w = l.trim().split(/\s+/);
  if (w[0] === 'tei') { for (const o of ['HalfKomi', 'Hash', 'Threads', 'MultiPV', 'MateScores', 'HumanWDL']) if (mode !== 'nooption' || o !== 'HumanWDL') out(`option name ${o} type spin`); out('teiok'); }
  else if (w[0] === 'isready') out('readyok');
  else if (w[0] === 'quit') process.exit(0);
  else if (w[0] === 'setoption' && w[2] === 'HalfKomi') hk = +w[4];
  else if (w[0] === 'position') { tps = w.slice(2).join(' '); }
  else if (w[0] === 'go') {
    if (mode === 'dead') process.exit(1);
    if (mode === 'hang') return;
    if (mode === 'garbage') { out('info depth x score cp'); return out('bestmove z9'); }
    g = Game.fromTPS(tps, hk / 2);
    const at = (k) => { const i = w.indexOf(k); if (i < 0) return []; const r = []; for (let j = i + 1; j < w.length && !/^(excludemoves|searchmoves)$/.test(w[j]); j++) r.push(g.canon(w[j])); return r; };
    const ex = new Set(mode === 'noexclude' ? [] : at('excludemoves')), only = mode === 'nosearchmoves' ? [] : at('searchmoves');
    if (mode === 'excluded' && at('excludemoves').length) return out('bestmove ' + at('excludemoves')[0]);
    const all = g.legalMoves(), ms = all.filter((m) => { const p = g.moveToPTN(m); return !ex.has(p) && (!only.length || only.includes(p)); });
    if (!ms.length) return out('bestmove 0000');
    const win = ms.find((m) => { const u = g.apply(m), r = g.result(); g.undo(u); return r && r.winner === g.toMove; });
    const d = (g.toMove === 1 ? -1 : 1) * hk * 5, best = g.moveToPTN(win || ms[0]);
    const line = win ? 'score mate 1' : `score cp ${d} wdl ${500 + d} 0 ${500 - d}`;
    out(`info depth 1 seldepth 1 time 1 nodes ${w[2]} nps 1000 ${mode === 'bound' ? line.replace(/wdl.*/, 'lowerbound') : line} hashfull 0 pv ${best}`);
    out('bestmove ' + best);
  }
});
