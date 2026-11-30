// Stage 5: checks that share nothing with the solver that proved the puzzle: Syntaks at 8M nodes (gate8M, as old
// verify.mjs), Syntaks or the Rust prover on the keys (confirmKeys), and a replay of the row by the rules (validateRow).
//   node scripts/miner/verify.mjs --batch DIR [--dump FILE]     check a whole batch; exit 1 on any problem
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Game, winningMoves } from '../../shared/tak.js';
import { halfKomi } from './engine.mjs';
import { isMain, msg, openRo, pidCpu } from './util.mjs';
import { argOf, makeConfig } from './config.mjs';
import { cleanRow, getRow } from './dump.mjs';
import { replay } from './detect.mjs';

const CHECK_PROOF = fileURLToPath(new URL('../../deep/check-proof.mjs', import.meta.url));
const INNER_NODES = 1e7;
const DUMP_CAP = 64 << 20;

// A win the tree lacks, one shorter than it, or at the first move any other win at all. -> { flags: [kind], searches }
export async function gate8M(p, search, cfg) {
  const hk = halfKomi(p.komi), go = (tps, o) => search(cfg.gate.hash, tps, hk, cfg.gate.nodes, o), flags = [];
  let searches = 1;
  if (p.tree === 'win') { // one ply: the keys are exact by the rules
    const g = Game.fromTPS(p.tps, p.komi), legal = g.legalMoves().map((m) => g.moveToPTN(m)), keys = winningMoves(g.clone(), 1).moves;
    const s = keys.length < legal.length ? await go(p.tps, { exclude: keys }) : null;
    if (s?.mate > 0) flags.push('slower');
    return { ok: !flags.length, flags, searches: s ? 1 : 0 };
  }
  const root = await go(p.tps);
  if (root.mate > 0 && 2 * root.mate - 1 < p.plies) flags.push('shorter');
  const g = Game.fromTPS(p.tps, p.komi);
  for (let node = p.tree, R = p.plies, depth = 0; !flags.length && node && node !== 'win' && R >= 3; R -= 2, depth++) {
    const keys = Object.keys(node);
    if (R >= 7 || depth === 0) {
      const ks = new Set(keys.map((k) => g.canon(k)));
      if (g.legalMoves().some((m) => !ks.has(g.moveToPTN(m)))) {
        const s = await go(g.toTPS(), { exclude: keys }); searches++;
        if (s.mate > 0 && 2 * s.mate - 1 <= R) flags.push(depth ? 'missingKeyDeep' : 'missingKey');
        else if (s.mate > 0 && !depth) flags.push('slower');
      }
    }
    const v = node[keys[0]];
    if (!v) break;
    g.play(keys[0]); g.play(v.r); node = v.n;
  }
  return { ok: !flags.length, flags, searches };
}

// Run a program with its output to a file (capped); never throws for the program's own failure. onCpu: its CPU ms at the end.
function runTo(bin, args, outFile, cwd, onCpu) {
  return new Promise((res) => {
    const c = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'], env: {}, cwd }), fd = fs.openSync(outFile, 'w', 0o600);
    let n = 0, cpu = 0, over = false;
    const t = setInterval(() => { cpu = Math.max(cpu, pidCpu(c.pid)); }, 500);
    c.stdout.on('data', (b) => { n += b.length; if (n > DUMP_CAP) { over = true; c.kill('SIGKILL'); } else fs.writeSync(fd, b); });
    c.on('error', () => {});
    c.on('close', (code) => { clearInterval(t); fs.closeSync(fd); onCpu?.(cpu); res(code === 0 && !over); });
  });
}
export async function proveWithDeep({ tps, hk, and, q, p }, cfg, work, onCpu) {
  const inF = path.join(work, 'deep-in.txt'), outF = path.join(work, 'deep-out.txt'), chkF = path.join(work, 'deep-chk.txt');
  fs.writeFileSync(inF, `${tps}|${hk}\n`, { mode: 0o600 });
  try {
    if (!(await runTo(cfg.deepBin, ['prove', inF, `and=${and}`, `q=${q}`, `p=${p}`, `nodes=${cfg.confirm.deepNodes}`, 'dump=1', `lp=${cfg.confirm.lp}`], outF, work, onCpu))) return null;
    if (!(await runTo(process.execPath, ['--no-warnings', '--max-old-space-size=512', CHECK_PROOF, outF], chkF, work, onCpu))) return null;
    const m = /^0\tok\t(\d+)\t/.exec(fs.readFileSync(chkF, 'utf8'));
    return m ? +m[1] : null;
  } finally { for (const f of [inF, outF, chkF]) fs.rmSync(f, { force: true }); }
}
// Each key (the first only at 5 plies or fewer: the set there is exact brute force) wins within the plies, says another solver.
export async function confirmKeys(p, search, cfg, work, onCpu) {
  const hk = halfKomi(p.komi), g = Game.fromTPS(p.tps, p.komi);
  if (p.plies === 1) {
    const r = await search(cfg.pre.hash, p.tps, hk, 200000);
    return r.exact && r.mate === 1 ? { ok: true, confirm: [{ key: r.bestCanon, by: 'syntaks' }] } : { ok: false, confirm: [] };
  }
  const all = Object.keys(p.tree), keys = p.plies <= 5 ? all.slice(0, 1) : all, confirm = [];
  if (keys.length > 12) return { ok: false, confirm };
  for (const key of keys) {
    const r = await search(cfg.confirm.hash, p.tps, hk, cfg.confirm.nodes, { searchmoves: [key] });
    let by = r.exact && r.mate > 0 && 2 * r.mate - 1 <= p.plies ? 'syntaks' : null;
    if (!by && cfg.deepBin && fs.existsSync(cfg.deepBin)) {
      const u = g.apply(g.parseMove(key)), tps = g.toTPS(); g.undo(u);
      const len = await proveWithDeep({ tps, hk, and: 1, q: p.plies <= 5 ? 1 : 0, p: p.plies - 1 }, cfg, work, onCpu);
      if (len != null && len + 1 <= p.plies) by = 'deep';
    }
    confirm.push({ key, by });
    if (!by) return { ok: false, confirm };
  }
  return { ok: true, confirm };
}

// The row against the rules alone; moves: the game's moves in PTN (at least up to the puzzle). -> a list of problems.
export function validateRow(row, moves, { exact = true } = {}) {
  const bad = [], need = (c, w) => { if (!c) bad.push(w); };
  try {
    need(/^psn\d{1,15}$/.test(row.id) && row.id === 'psn' + row.meta.gameId, 'id');
    need(row.size === 6 && row.source === 'PlayTak', 'size'); need(Number.isInteger(row.plies) && row.plies % 2 === 1 && row.plies >= 1 && row.plies <= 15, 'plies');
    need(Number.isFinite(row.rating) && row.rating >= 500 && row.rating <= 3500, 'rating');
    need(Array.isArray(row.tags) && row.tags.every((t) => /^[A-Za-z0-9]+$/.test(t)) && !row.tags.includes('tak'), 'tags');
    need(row.turn === 1 && row.swing && Number.isFinite(row.swing.pre0) && Number.isFinite(row.swing.alt) && Array.isArray(row.swing.alts) && !row.swing.alts.length, 'swing');
    need(Math.abs(row.komi) <= 3.5 && Number.isInteger(row.komi * 2), 'komi');
    const js = JSON.stringify(row); need(js.length < 1 << 20, 'row size'); need(JSON.stringify(JSON.parse(js).tree) === JSON.stringify(row.tree), 'json');
    const m = row.meta, g = new Game(6), prev = new Game(6); g.komi = prev.komi = row.komi;
    need(Number.isInteger(m.ply) && m.ply >= 3 && moves.length >= m.ply, 'ply'); if (bad.length) return bad;
    for (let i = 0; i < m.ply; i++) { if (g.result()) { bad.push('game already over'); return bad; } g.play(moves[i]); if (i < m.ply - 1) prev.play(moves[i]); }
    need(g.toTPS() === row.tps, 'tps'); need(prev.toTPS() === m.prevTps, 'prevTps'); need(!g.result(), 'over'); need(m.lastMove === moves[m.ply - 1], 'lastMove');
    need(JSON.stringify(m.history) === JSON.stringify(moves.slice(0, m.ply)), 'history');
    const line = moves.slice(m.ply, m.ply + row.plies); need(JSON.stringify(m.gameLine) === JSON.stringify(line), 'gameLine');
    const A = g.toMove, wins1 = (h) => h.legalMoves().some((x) => { const u = h.apply(x), r = h.result(); h.undo(u); return r && r.winner === A; });
    let depth = 0, budget = INNER_NODES;
    // an inner node against brute force: every key, nothing shorter (so the reply stored is a longest one); as far as the budget goes
    const inner = (h, node, R, at) => {
      if (!exact || row.plies > 7 || R === row.plies || R < 3 || R > 5 || budget <= 0) return;
      try {
        const w = winningMoves(h.clone(), R, { maxNodes: budget }), s = winningMoves(h.clone(), R - 2, { maxNodes: budget });
        budget -= w.nodes + s.nodes;
        need(w.moves.sort().join(' ') === Object.keys(node).sort().join(' '), `inner key set at '${at}'`); need(!s.moves.length, `shorter inner win at '${at}'`);
      } catch (e) { if (e.message !== 'budget') throw e; budget = 0; }
    };
    const walk = (h, node, R, at) => {
      if (bad.length > 4) return;
      depth = Math.max(depth, row.plies - R + 1);
      if (node === 'win') { need(wins1(h), `no win in one at '${at}'`); return; }
      if (!node || typeof node !== 'object' || !Object.keys(node).length) { bad.push(`empty node at '${at}'`); return; }
      for (const [k, v] of Object.entries(node)) {
        let mv; try { mv = h.parseMove(k); } catch { bad.push(`unreadable key at '${at}'`); continue; }
        if (h.moveToPTN(mv) !== k || !h.isLegal(mv)) { bad.push(`illegal key at '${at}'`); continue; }
        const x = h.clone(); x.apply(x.parseMove(k)); const r = x.result();
        if (v === null) { need(r && r.winner === A, `null child without a win at '${at}'`); continue; }
        if (r || R < 3) { bad.push(`key past the end at '${at}'`); continue; }
        let rm; try { rm = x.parseMove(v.r); } catch { bad.push(`unreadable reply at '${at}'`); continue; }
        if (!x.isLegal(rm)) { bad.push(`illegal reply at '${at}'`); continue; }
        x.apply(rm);
        if (x.result()) { bad.push(`reply ends the game at '${at}'`); continue; }
        walk(x, v.n, R - 2, `${at} ${k} ${v.r}`.trim());
      }
      if (!bad.length) inner(h, node, R, at);
    };
    need((row.plies === 1) === (row.tree === 'win'), 'tree for one ply');
    walk(g, row.tree, row.plies, ''); need(depth === row.plies, 'tree depth');
    need(Array.isArray(m.mainLine) && m.mainLine.length === row.plies, 'mainLine length');
    const h = g.clone();
    let node = row.tree;
    for (let i = 0; i < m.mainLine.length; i++) {
      h.play(m.mainLine[i]);
      const r = h.result();
      if (i === m.mainLine.length - 1 ? !(r && r.winner === A) : r) { bad.push('mainLine result'); break; }
      if (i % 2 === 0) { if (node !== 'win') { if (!Object.hasOwn(node, m.mainLine[i])) { bad.push('mainLine off the tree'); break; } node = node[m.mainLine[i]]; } }
      else if (node && node.r !== undefined) { if (node.r !== m.mainLine[i]) { bad.push('mainLine reply'); break; } node = node.n; }
    }
    if (exact && row.plies <= 5 && !bad.length) {
      const BIG = { maxNodes: 4e7 }; // (more than the analyser may use, so this never runs out first)
      const want = winningMoves(g.clone(), row.plies, BIG).moves.sort().join(' ');
      if (row.tree !== 'win') need(Object.keys(row.tree).sort().join(' ') === want, 'key set'); else need(want !== '', 'key set');
      need(row.plies === 1 || !winningMoves(g.clone(), row.plies - 2, BIG).moves.length, 'shorter win');
    }
  } catch (e) { bad.push('error ' + msg(e)); }
  return bad;
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const lines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
export function verifyManifest(dir) {
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')), bad = [];
  if (m.dryRun !== true || m.version !== 1) bad.push('manifest header');
  const have = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name))).filter((f) => f !== 'manifest.json').sort();
  if (JSON.stringify(have) !== JSON.stringify(Object.keys(m.files).sort())) bad.push('file list');
  for (const [f, x] of Object.entries(m.files)) {
    if (path.isAbsolute(f) || f.split('/').includes('..') || !have.includes(f)) { bad.push(f); continue; }
    const b = fs.readFileSync(path.join(dir, f));
    if (sha(b) !== x.sha256 || b.length !== x.bytes || b.toString('utf8').split('\n').length - 1 !== x.lines) bad.push(f);
  }
  return { m, bad };
}
export function verifyBatch(dir, dump = null) {
  const { m, bad } = verifyManifest(dir), files = Object.keys(m.files);
  const pf = files.find((f) => /^puzzles\/psn-\d{8}\.jsonl$/.test(f)), sf = files.find((f) => /^psn-\d{8}\.jsonl$/.test(f));
  if (!pf || !sf) return { bad: [...bad, 'no puzzle file'], rows: 0 };
  const rows = lines(path.join(dir, pf)), side = new Map(lines(path.join(dir, sf)).map((s) => [s.id, s]));
  if (side.size !== rows.length) bad.push('sidecar count');
  const db = dump ? openRo(dump) : null, ids = new Set(), tps = new Set();
  for (const r of rows) {
    if (ids.has(r.id) || tps.has(r.tps)) bad.push(`duplicate ${r.id}`);
    ids.add(r.id); tps.add(r.tps);
    let moves = [...r.meta.history, ...r.meta.gameLine];
    if (db) { try { moves = replay(cleanRow(getRow(db, r.meta.gameId), makeConfig({}))).moves; } catch (e) { bad.push(`${r.id}: ${msg(e)}`); continue; } }
    for (const b of validateRow(r, moves)) bad.push(`${r.id}: ${b}`);
    const s = side.get(r.id);
    if (!s || s.turn !== 1) { bad.push(`${r.id}: sidecar`); continue; }
    for (const k of Object.keys(r.swing)) if (JSON.stringify(s[k] ?? null) !== JSON.stringify(r.swing[k])) bad.push(`${r.id}: swing.${k} differs from the sidecar`);
  }
  db?.close();
  return { bad, rows: rows.length };
}
if (isMain(import.meta.url)) {
  const dir = argOf('batch');
  if (!dir) { console.error('usage: verify.mjs --batch DIR [--dump FILE]'); process.exit(2); }
  let r;
  try { r = verifyBatch(dir, argOf('dump')); } catch (e) { r = { bad: [msg(e)], rows: 0 }; }
  for (const b of r.bad) console.error('verify: ' + b);
  console.log(`verify: ${r.rows} puzzles, ${r.bad.length} problems`);
  process.exit(r.bad.length ? 1 : 0);
}
