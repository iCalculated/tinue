// Development only (not installed): the miner's parts against an earlier run's verdicts. No network, no site database.
//   node scripts/miner/calibrate.mjs MODE --ref DIR --fx games.db --out DIR [--bin SYNTAKS] [--deep DEEP] [--secs 420] [--nodes N]
// rule      decide() on every reference sidecar row      validate  the row check on the fixture games' shipped rows
// prove     prove.mjs at the reference positions         screen    pre0/alt at the reference positions with a syn6 verdict
// scan      detector recall at --nodes                   full      the whole miner over the fixture games, resumable
// compare   full's batches against the reference
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Game } from '../../shared/tak.js';
import { argOf, makeConfig } from './config.mjs';
import { altMax, altOf, decide, pre0Of, shorterThan } from './screen.mjs';
import { buildSolution, findTinue } from './prove.mjs';
import { candidates, replay, scanGame } from './detect.mjs';
import { cleanRow, eligible, getRow, openDump, validateDump } from './dump.mjs';
import { Engines } from './engine.mjs';
import { validateRow } from './verify.mjs';
import { run } from './mine.mjs';
import { sha256File } from './util.mjs';

const mode = process.argv[2], REF = argOf('ref'), FX = argOf('fx'), OUT = argOf('out'), secs = +argOf('secs', 420), t0 = Date.now();
const jl = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const late = () => Date.now() - t0 > secs * 1000;
const dir = (d) => { fs.mkdirSync(d, { recursive: true }); return d; };
const cfg = makeConfig({ stateDir: dir(path.join(OUT, 'state')), rawDir: dir(path.join(OUT, 'raw')), batchDir: dir(path.join(OUT, 'batches')), known: path.join(OUT, 'known.tsv'), offFile: path.join(OUT, 'OFF'),
  syntaks: argOf('bin', '/nonexistent/syntaks'), deepBin: argOf('deep', ''), cursorBase: 868000, runSecs: secs, scan: { nodes: +argOf('nodes', 200000) } });
dir(path.join(cfg.stateDir, 'work'));
if (!fs.existsSync(path.join(cfg.rawDir, 'games.db'))) fs.copyFileSync(FX, path.join(cfg.rawDir, 'games.db'));
fs.writeFileSync(path.join(cfg.rawDir, 'meta.json'), JSON.stringify({ sha256: sha256File(path.join(cfg.rawDir, 'games.db')), ...validateDump(path.join(cfg.rawDir, 'games.db')), fetchedAt: null }));
const dump = openDump(cfg), gids = eligible(dump.db, cfg).map((r) => r.id);
const side = new Map([...jl(`${REF}/ps6-le5-side.jsonl`), ...jl(`${REF}/ps6-ge7-side.jsonl`)].map((s) => [s.id, s]));
const pz = new Map([...jl(`${REF}/puzzles-ps6/ps6-le5.jsonl`), ...jl(`${REF}/puzzles-ps6ge7/ps6-ge7-pass.jsonl`)].map((p) => [p.id, p]));
const refs = gids.map((g) => pz.get('ps' + g)).filter(Boolean).map((p) => ({ p, s: side.get(p.id) }));
const game = (id) => replay(cleanRow(getRow(dump.db, id), cfg));
const keysOf = (p) => { const g = Game.fromTPS(p.tps, p.komi); return p.tree === 'win' ? g.legalMoves().filter((m) => { const u = g.apply(m), r = g.result(); g.undo(u); return r?.winner === g.toMove; }).map((m) => g.moveToPTN(m)) : Object.keys(p.tree); };
const keys = (t) => (t === 'win' ? 'win' : Object.keys(t).sort().join(' '));
const resume = async (name, items, id, f) => { // one JSON line per item, skipping those there
  const file = path.join(OUT, name), done = new Set(fs.existsSync(file) ? jl(file).map((o) => o.id) : []);
  for (const it of items) { if (done.has(id(it))) continue; if (late()) break; fs.appendFileSync(file, JSON.stringify({ id: id(it), ...(await f(it)) }) + '\n'); }
  const all = jl(file); console.log(`${name}: ${all.length} of ${items.length}`); return all;
};
const withEngine = async (f) => { const e = new Engines(cfg, path.join(cfg.stateDir, 'work')); try { return await f((...a) => e.search(...a), e); } finally { e.close(); } };
console.log(`${gids.length} fixture games, ${refs.length} reference puzzles, ${refs.filter((r) => r.s.syn6).length} with syn6, ${refs.filter((r) => r.s.turn === 1).length} turn=1`);

if (mode === 'rule') {
  let n = 0, same = 0;
  for (const s of side.values()) if (s.syn6) { n++; const why = decide({ plies: s.plies, pre0: s.syn6.pre0_p, alt: s.syn6.alt_p, slower: s.syn6.slower6, shorter: s.broken === 1 || s.syn6.why.includes('shorter') }, cfg); if ((why.length ? 0 : 1) === s.turn) same++; else console.log(s.id, s.turn, why, s.syn6); }
  console.log(`rule: ${same} of ${n}`);
} else if (mode === 'validate') {
  let bad = 0;
  for (const { p, s } of refs) {
    const G = game(p.meta.gameId), row = { ...p, id: 'psn' + p.meta.gameId, turn: 1, swing: { pre0: 0.1, alt: 0.1, alts: [] }, tags: p.tags.filter((t) => t !== 'tak'), meta: { ...p.meta, history: G.moves.slice(0, p.meta.ply) } };
    const b = validateRow(row, G.moves); if (b.length) { bad++; console.log(p.id, s.turn, b); }
  }
  console.log(`validate: ${bad} bad of ${refs.length}`);
} else if (mode === 'prove') {
  const all = await resume('prove.jsonl', refs, (r) => r.p.id, ({ p }) => {
    const G = game(p.meta.gameId), c0 = process.cpuUsage().user, f = findTinue(p.tps, p.komi, cfg);
    const a = f.st ? buildSolution(p.tps, p.komi, f.st, G.moves.slice(p.meta.ply), cfg) : { ok: false, reason: f.reject };
    return { refPlies: p.plies, plies: a.ok ? a.plies : null, reason: a.reason ?? null, rootSame: a.ok && keys(a.tree) === keys(p.tree), treeSame: a.ok && JSON.stringify(a.tree) === JSON.stringify(p.tree), cpu: (process.cpuUsage().user - c0) / 1e6 };
  });
  const le5 = all.filter((r) => r.refPlies <= 5);
  for (const r of all) if (r.plies !== r.refPlies || !r.treeSame) console.log(JSON.stringify(r));
  console.log(`plies ${all.filter((r) => r.plies === r.refPlies).length}/${all.length}, root keys ${all.filter((r) => r.rootSame).length}/${all.length}, whole tree at 5 plies or fewer ${le5.filter((r) => r.treeSame).length}/${le5.length}`);
} else if (mode === 'screen') {
  const items = refs.filter((r) => r.s.syn6);
  const all = await withEngine((search, e) => resume('screen.jsonl', items, (r) => r.p.id, async ({ p, s }) => {
    const c0 = e.cpu(), x = { tps: p.tps, prevTps: p.meta.prevTps, komi: p.komi, plies: p.plies, keys: keysOf(p) };
    const pre0 = await pre0Of(x, search, cfg), a = await altOf(x, search, cfg), shorter = await shorterThan(x, search, cfg);
    const why = decide({ plies: p.plies, pre0, alt: a.alt, slower: a.slower, shorter }, cfg);
    return { komi: p.komi, plies: p.plies, turn: why.length ? 0 : 1, refTurn: s.turn, pre0, refPre0: s.syn6.pre0_p, alt: a.alt, refAlt: s.syn6.alt_p, why, refWhy: s.syn6.why, thr: altMax(p.plies, cfg), cpu: e.cpu() - c0 };
  }));
  const q = (a, f) => { const s = a.filter((x) => x != null).map(Math.abs).sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(f * s.length))]; };
  const dp = all.map((r) => (r.pre0 == null || r.refPre0 == null ? null : r.pre0 - r.refPre0)), da = all.map((r) => (r.alt == null || r.refAlt == null ? null : r.alt - r.refAlt));
  for (const [i, r] of all.entries()) if (r.turn !== r.refTurn || Math.abs(dp[i]) > 0.02 || Math.abs(da[i]) > 0.02) console.log(JSON.stringify(r));
  console.log(`turn ${all.filter((r) => r.turn === r.refTurn).length}/${all.length}; |dpre0| median ${q(dp, 0.5)} p95 ${q(dp, 0.95)}; |dalt| median ${q(da, 0.5)} p95 ${q(da, 0.95)}`);
} else if (mode === 'scan') {
  const all = await withEngine((search, e) => resume(`scan-${cfg.scan.nodes}.jsonl`, refs, (r) => r.p.id, async ({ p, s }) => {
    const G = game(p.meta.gameId), c0 = e.cpu(), pp = await scanGame(G, search, cfg), c = candidates(pp, cfg);
    return { gid: p.meta.gameId, turn: s.turn, ply: p.meta.ply, hit: c.slice(0, cfg.scan.maxCands).some((x) => x.ply === p.meta.ply), hit60: candidates(pp, { ...cfg, scan: { ...cfg.scan, gate: 0.6 } }).slice(0, cfg.scan.maxCands).some((x) => x.ply === p.meta.ply), cands: c.length, pre0: pp[p.meta.ply - 1] == null ? null : 1 - pp[p.meta.ply - 1], pS: pp[p.meta.ply], cpu: e.cpu() - c0 };
  }));
  for (const [n, f] of [['all', () => true], ['turn=1', (r) => r.turn === 1], ['even', (r) => r.gid % 2 === 0], ['odd', (r) => r.gid % 2 === 1]]) { const a = all.filter(f); console.log(`${n}: hit ${a.filter((r) => r.hit).length} (gate 0.60: ${a.filter((r) => r.hit60).length}) of ${a.length}`); }
  console.log(`cands/game ${(all.reduce((x, r) => x + r.cands, 0) / all.length).toFixed(1)}, cpu s/game ${(all.reduce((x, r) => x + r.cpu, 0) / all.length / 1000).toFixed(1)}`);
  for (const r of all) if (r.turn === 1 && !r.hit) console.log('missed', JSON.stringify(r));
} else if (mode === 'full') {
  const mine = new Set(gids), extra = argOf('known-all') ? 1 : 0; // --known-all 1: also the fixture games' own positions (acceptance A4: nothing known may come out)
  const list = jl(`${REF}/puzzles-ps6/ps6-le5.jsonl`).concat(jl(`${REF}/puzzles-ps6ge7/ps6-ge7-pass.jsonl`)).filter((p) => !mine.has(p.meta.gameId)).map((p) => `${p.id}\t${p.tps}`);
  if (extra) for (const { p } of refs) list.push(`known-${p.id}\t${p.tps}`);
  fs.writeFileSync(cfg.known, `# tinue-known v1 ${new Date().toISOString()} ${new Date().toISOString()}\n${list.join('\n')}\n# end ${list.length}\n`);
  const only = argOf('ids') ? new Set(argOf('ids').split(',').map(Number)) : null;
  dump.db.close();
  process.exit(await run(cfg, { only }));
} else if (mode === 'compare') {
  const st = new DatabaseSync(path.join(cfg.stateDir, 'state.db'), { readOnly: true }), G = new Map(st.prepare('SELECT id, state, result, error FROM games').all().map((r) => [r.id, r]));
  let games = 0, yes = 0, same = 0, shared = 0, plies = 0, root = 0, turn = 0, cpu = [], t1 = 0, stage = {};
  for (const r of G.values()) if (r.result) { const x = JSON.parse(r.result); cpu.push(x.cpu / 1000); for (const [k, v] of Object.entries(x.stageCpu)) stage[k] = (stage[k] || 0) + v / 1000; }
  for (const { p, s } of refs) {
    const r = G.get(p.meta.gameId); if (!r?.result) { if (r) console.log(p.id, r.state, r.error); continue; }
    const x = JSON.parse(r.result), c = x.cands.find((y) => y.tps === p.tps); games++;
    if (s.turn === 1) { t1++; if (x.puzzle) yes++; if (x.puzzle?.tps === p.tps) same++; }
    if (c?.plies) { shared++; if (c.plies === p.plies) plies++; }
    if (c) { const t = c.emitted ? 1 : 0; if (t === s.turn) turn++; else console.log('TURN', p.id, `komi ${p.komi} ref turn ${s.turn} (${s.syn6 ? JSON.stringify(s.syn6) : 'no syn6: pre0 ' + s.pre0 + ' alt ' + s.alt + ' lost ' + s.lostBefore}) mine`, JSON.stringify({ ...c, tps: undefined })); }
    if (x.puzzle?.tps === p.tps) { if (keys(x.puzzle.tree) === keys(p.tree)) root++; else console.log('ROOT', p.id, keys(p.tree), '|', keys(x.puzzle.tree)); }
    if (s.turn === 1 && !c) console.log('NOT REACHED', p.id, `ref ply ${p.meta.ply}`, x.puzzle ? `took ply ${x.puzzle.meta.ply} first` : x.reject, JSON.stringify(x.cands.map((y) => [y.ply, y.reject])));
    if (s.turn !== 1 && x.puzzle && x.puzzle.tps !== p.tps) console.log('NEW turn=1 in a ref turn=0 game', p.id, `ply ${x.puzzle.meta.ply} (ref ${p.meta.ply})`, JSON.stringify(x.side.syn6));
  }
  const at = refs.filter(({ p }) => { const r = G.get(p.meta.gameId); return r?.result && JSON.parse(r.result).cands.some((y) => y.tps === p.tps); }).length;
  console.log(`${G.size} games with a row, ${cpu.length} done; ref games done ${games}; ref turn=1 done ${t1}: puzzle ${yes}, same position ${same}`);
  console.log(`positions reached ${at}: turn agrees ${turn}; proven by both ${shared}: plies agree ${plies}; emitted at the ref position: root keys agree ${root}`);
  cpu.sort((a, b) => a - b);
  console.log(`cpu s/game mean ${(cpu.reduce((a, b) => a + b, 0) / cpu.length).toFixed(1)} median ${cpu[cpu.length >> 1]?.toFixed(1)} p95 ${cpu[Math.floor(cpu.length * 0.95)]?.toFixed(1)} max ${cpu.at(-1)?.toFixed(1)}; per stage ${JSON.stringify(Object.fromEntries(Object.entries(stage).map(([k, v]) => [k, +(v / cpu.length).toFixed(1)])))}`);
  for (const [id, r] of G) if (!pz.has('ps' + id) && r.result) { const x = JSON.parse(r.result); if (x.puzzle) console.log('NEW (no ref puzzle)', id, 'ply', x.puzzle.meta.ply, `${x.puzzle.plies} plies komi ${x.komi}`, JSON.stringify(x.side.syn6)); }
} else { console.error('unknown mode'); process.exit(2); }
