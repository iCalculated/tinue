// Stage 7: finished games become an immutable batch directory. The name is taken in state.db first, the directory is
// built beside it and renamed, and only then is the batch marked sealed: a crash anywhere is repaired by recoverBatches.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { failpoint, fsyncDir, sha256File, writeSynced } from './util.mjs';
import { isKnown, posOf } from './known.mjs';
import { validateRow, verifyManifest } from './verify.mjs';

const REVISION = new URL('../../REVISION', import.meta.url);
export const codeRev = () => { try { return fs.readFileSync(REVISION, 'utf8').trim().slice(0, 64) || 'dev'; } catch { return 'dev'; } };
const jl = (a) => a.map((o) => JSON.stringify(o) + '\n').join('');
const add = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };
const sum = (a) => a.reduce((x, y) => x + y, 0);
const freeze = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) freeze(f); else fs.chmodSync(f, 0o440); } fs.chmodSync(d, 0o550); };
const thaw = (d) => { try { fs.chmodSync(d, 0o750); for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) thaw(path.join(d, e.name)); } catch { /* gone */ } };
const wipe = (d) => { thaw(d); fs.rmSync(d, { recursive: true, force: true }); };

// A new batch for finished games that have none. -> its name, or null if there is nothing to seal. ctx: { known, moves(id) }
export function seal(state, cfg, ctx) {
  const names = [];
  for (;;) {
    // one batch, one provenance: what mined its games, not what seals them
    const next = state.get("SELECT json_extract(result, '$.prov') prov FROM games WHERE state = 'done' AND batch IS NULL ORDER BY id LIMIT 1");
    if (!next) break;
    const base = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
    let name = base;
    for (let i = 2; state.get('SELECT 1 x FROM batches WHERE name = ?', name) || fs.existsSync(path.join(cfg.batchDir, name)); i++) name = `${base}-${i}`;
    state.tx(() => {
      state.run('INSERT INTO batches(name, created, known, run) VALUES (?, ?, ?, ?)', name, Date.now(), ctx.known.sha256, state.get('SELECT j FROM provs WHERE id = ?', next.prov).j);
      state.run("UPDATE games SET batch = ? WHERE id IN (SELECT id FROM games WHERE state = 'done' AND batch IS NULL AND json_extract(result, '$.prov') = ? ORDER BY id LIMIT ?)", name, next.prov, cfg.maxBatchGames);
    });
    failpoint('batch-row');
    build(state, cfg, ctx, name);
    names.push(name);
  }
  return names;
}
// Batches whose row is there but not their directory (or not marked): finish them. -> notes for status and report
export function recoverBatches(state, cfg, ctx) {
  const notes = [], rows = state.all('SELECT name, sealed FROM batches ORDER BY name'), mine = new Set(rows.map((r) => r.name));
  for (const { name, sealed } of rows) {
    if (sealed) continue;
    const dir = path.join(cfg.batchDir, name);
    if (fs.existsSync(dir)) {
      let ok = false; try { ok = !verifyManifest(dir).bad.length; } catch { /* not whole */ }
      if (ok) { freeze(dir); state.run('UPDATE batches SET sealed = 1 WHERE name = ?', name); notes.push(`sealed ${name} after a crash`); continue; }
      let to = path.join(cfg.batchDir, `.bad-${name}`); for (let i = 2; fs.existsSync(to); i++) to = path.join(cfg.batchDir, `.bad-${name}-${i}`);
      fs.chmodSync(dir, 0o750); fs.renameSync(dir, to); notes.push(`${name} was corrupt: moved to ${path.basename(to)} and rebuilt`);
    } else notes.push(`rebuilt ${name} after a crash`);
    build(state, cfg, { ...ctx, notes: [...(ctx.notes || []), ...notes] }, name);
  }
  for (const f of fs.readdirSync(cfg.batchDir)) {
    if (f.startsWith('.tmp-')) wipe(path.join(cfg.batchDir, f));
    else if (!f.startsWith('.') && !mine.has(f)) notes.push(`${f} is not in state.db: left alone`);
  }
  return notes;
}

function build(state, cfg, ctx, name) {
  const b = state.get('SELECT created, run FROM batches WHERE name = ?', name), run = JSON.parse(b.run || '{}');
  const day = new Date(b.created).toISOString().slice(0, 10).replace(/-/g, '');
  const games = state.all('SELECT id, tries, result FROM games WHERE batch = ? ORDER BY id', name).map((r) => ({ ...JSON.parse(r.result), id: r.id, tries: r.tries }));
  // the last word on duplicates: against the known list as it is now, and everything sealed before
  const tps = new Set(), pos = new Set(), take = (t) => { tps.add(t); pos.add(posOf(t)); }, mine = { tps, pos };
  for (const r of state.all("SELECT json_extract(g.result, '$.puzzle.tps') t FROM games g JOIN batches x ON x.name = g.batch WHERE x.sealed = 1 AND g.batch <> ?", name)) if (r.t) take(r.t);
  const rows = [], side = [], stats = [];
  for (const g of games) {
    let reject = g.reject, p = g.puzzle;
    if (p) {
      if (isKnown(ctx.known, p.tps) || isKnown(mine, p.tps)) { reject = 'dup-final'; p = null; }
      else { const bad = validateRow(p, ctx.moves?.(g.id) || [...p.meta.history, ...p.meta.gameLine]); if (bad.length) { reject = 'invalid:' + bad[0]; p = null; } }
    }
    if (p) { take(p.tps); rows.push(p); side.push(g.side); }
    stats.push({ gameId: g.id, state: 'done', komi: g.komi, plies: g.plies, evals: g.evals, nCands: g.nCands ?? 0, cands: g.cands || [], puzzle: p?.id ?? null, reject: reject ?? null, truncated: !!g.truncated, stageCpu: g.stageCpu || {}, cpu: g.cpu || 0, tries: g.tries });
  }
  const tmp = path.join(cfg.batchDir, '.tmp-' + name);
  wipe(tmp);
  fs.mkdirSync(path.join(tmp, 'puzzles'), { recursive: true, mode: 0o750 });
  const files = {}, put = (f, s) => { writeSynced(path.join(tmp, f), s, 0o640); files[f] = { sha256: crypto.createHash('sha256').update(s).digest('hex'), bytes: Buffer.byteLength(s), lines: s.split('\n').length - 1 }; };
  put(`puzzles/psn-${day}.jsonl`, jl(rows));
  put(`psn-${day}.jsonl`, jl(side));
  put('games.jsonl', jl(stats));
  put('report.md', report(state, run.config, { name, known: ctx.known, rows, side, stats, run, notes: ctx.notes || [] }));
  writeSynced(path.join(tmp, 'manifest.json'), JSON.stringify({ version: 1, name, createdAt: new Date(b.created).toISOString(), dryRun: true, method: run.method, code: run.code, node: run.node,
    engine: run.engine ?? null, deep: run.deep ?? null, dump: run.dump ?? null, known: { sha256: ctx.known.sha256, count: ctx.known.count, at: ctx.known.at }, config: run.config, files }, null, 1) + '\n', 0o640);
  for (const d of ['puzzles', '.']) fsyncDir(path.join(tmp, d));
  failpoint('batch-tmp');
  const dir = path.join(cfg.batchDir, name);
  fs.renameSync(tmp, dir); fsyncDir(cfg.batchDir);
  failpoint('batch-renamed');
  freeze(dir);
  state.run('UPDATE batches SET sealed = 1 WHERE name = ?', name);
  failpoint('batch-sealed');
}

// Numbers, ids and moves from our own code only: nothing a dump could have written.
function report(state, cfg, { name, rows, side, stats, run, known, notes }) {
  const by = {}, rej = {}, gr = {}, conf = {}, cpu = {}, L = [];
  for (const r of rows) add(by, `${r.plies} ply, komi ${r.komi}`);
  for (const g of stats) { if (g.reject) add(gr, g.reject.replace(/^bad row: .*/, 'bad row').replace(/^invalid:.*/, 'invalid')); for (const c of g.cands) if (c.reject) add(rej, c.reject.replace(/^invalid:.*/, 'invalid')); for (const [k, v] of Object.entries(g.stageCpu)) add(cpu, k, v); }
  for (const s of side) for (const c of s.confirm) add(conf, c.by);
  const cands = stats.flatMap((g) => g.cands), games = stats.filter((g) => g.evals), ms = games.map((g) => g.cpu).sort((a, b) => a - b), s = (x) => (x / 1000).toFixed(1);
  const invalid = [...stats.filter((g) => /^invalid/.test(g.reject || '')).map((g) => `game ${g.gameId}: ${g.reject}`), ...stats.flatMap((g) => g.cands.filter((c) => /^invalid/.test(c.reject || '')).map((c) => `game ${g.gameId} ply ${c.ply}: ${c.reject}`))];
  const table = (o) => { const e = Object.entries(o).sort((a, b) => b[1] - a[1]); return e.length ? e.map(([k, v]) => `| ${k} | ${v} |`).join('\n') : '| none | 0 |'; };
  const near = side.filter((x) => Math.abs(x.syn6.pre0_p - cfg.pre.max) < 0.05 || Math.abs(x.syn6.alt_p - x.thr) < 0.05);
  const q = state.all("SELECT id, state, tries FROM games WHERE state IN ('error','quarantined') ORDER BY id");
  L.push(`# Miner batch ${name}`, '', 'DRY RUN: nothing was imported; importing a turn=1 row serves it immediately.', '',
    'This selection is Syntaks-only; the shipped set also required a Tiltak verdict, so this yields more.', '');
  if (invalid.length) L.push('**BUG: rows that failed the structural check**', '', ...invalid.map((x) => '- ' + x), '');
  L.push(`Games ${stats.length} (mined ${games.length}), positions searched ${sum(stats.map((g) => g.evals || 0))}, candidates ${sum(stats.map((g) => g.nCands))} (tried ${cands.length}), proven ${cands.filter((c) => c.plies).length}, **puzzles ${rows.length}**, truncated ${stats.filter((g) => g.truncated).length}`, '',
    '## Puzzles', '', '| length | n |', '|---|---|', table(by), '', ...(near.length ? ['Near a cutoff:', '', ...near.map((x) => `- ${x.id}: pre0 ${x.syn6.pre0_p} (max ${cfg.pre.max}), alt ${x.syn6.alt_p} (below ${x.thr})`), ''] : []),
    'Confirmed by (keys):', '', '| solver | keys |', '|---|---|', table(conf), '',
    '## Rejects', '', '| candidate | n |', '|---|---|', table(rej), '', '| game | n |', '|---|---|', table(gr), '',
    '## CPU seconds', '', '| stage | total | per game |', '|---|---|---|', ...Object.entries(cpu).map(([k, v]) => `| ${k} | ${s(v)} | ${games.length ? s(v / games.length) : 0} |`),
    `| all | ${s(sum(ms))} | ${games.length ? s(sum(ms) / ms.length) : 0} |`, '', `Per game: mean ${ms.length ? s(sum(ms) / ms.length) : 0}, p95 ${ms.length ? s(ms[Math.min(ms.length - 1, Math.floor(0.95 * ms.length))]) : 0}, max ${ms.length ? s(ms.at(-1)) : 0}`, '',
    '## Errors', '', q.length ? q.map((r) => `- game ${r.id}: ${r.state}, ${r.tries} tries`).join('\n') : 'none', '',
    ...(notes.length ? ['## Notes', '', ...notes.map((n) => '- ' + n), ''] : []),
    '## Provenance', '', `engine ${run.engine?.sha256 ?? '-'}`, `deep ${run.deep?.sha256 ?? '-'}`, `dump ${run.dump?.sha256 ?? '-'} (to game ${run.dump?.maxId ?? '-'})`, `known ${known.sha256} (${known.count} puzzles)`, `code ${run.code}, method ${run.method}, node ${run.node}`, '');
  return L.join('\n');
}
export const engineSha = (f) => (f && fs.existsSync(f) ? sha256File(f) : null);
