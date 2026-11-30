// The nightly miner (DRY RUN only: it writes state.db, status.json and batch directories, nothing else).
//   node scripts/miner/mine.mjs --config FILE                        a run: new games until done, runSecs, OFF or SIGTERM
//   ... --status [--max-age-hours 50]    print status.json; exit 1 if the last success or the last good fetch is too old, or games were newly quarantined
//   ... --preflight                      try the engine and the known list; mine nothing (exit 75: a run is under way)
//   ... --retry ID                       give a quarantined game another chance
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { METHOD, argOf, flagOf, loadConfig } from './config.mjs';
import { atomicWrite, failpoint, groupCpu, isMain, isOff, msg, readJson, setTesting, sha256File } from './util.mjs';
import { cleanRow, dumpFile, eligible, getRow, MAX_NOTATION, openDump } from './dump.mjs';
import { replay } from './detect.mjs';
import { readKnown } from './known.mjs';
import { Busy, State } from './state.mjs';
import { codeRev, recoverBatches, seal } from './batch.mjs';
import { preflight } from './preflight.mjs';

const ONE = fileURLToPath(new URL('one.mjs', import.meta.url)); // (the release this process started from, whatever `current` says now)
const FD3_CAP = 8 << 20;
export const statusFile = (cfg) => path.join(cfg.stateDir, 'status.json');

// One game in a child process group. -> { kind: 'done'|'error'|'starved'|'stopped'|'run', result?, error?, cpu }
export function runGame(row, cfg, { knownSha, knownNow, test, deadline, stopping, pollMs }) {
  return new Promise((resolve) => {
    // Its own directory, and its own CPU limit (inherited by the engine), a little over ours: it holds if we die.
    const work = fs.mkdtempSync(path.join(cfg.stateDir, 'work', `g${row.id}-`));
    const c = spawn('/bin/sh', ['-c', 'ulimit -t "$0" && exec "$@"', String(cfg.gameCpu + Math.ceil(pollMs / 500)), process.execPath, '--no-warnings', `--max-old-space-size=${cfg.childHeapMB}`, ONE, cfg.stateDir], { detached: true, stdio: ['pipe', 'ignore', 'pipe', 'pipe'], cwd: work,
      env: test ? { PATH: process.env.PATH, MINER_POISON: process.env.MINER_POISON || '' } : { PATH: '/usr/local/bin:/usr/bin:/bin' } });
    const t0 = Date.now();
    let cpu = 0, ext = 0, buf = '', got = 0, last = null, err = '', why = null;
    const kill = (w) => { why ||= w; try { process.kill(-c.pid, 'SIGKILL'); } catch { try { c.kill('SIGKILL'); } catch { /* gone */ } } };
    const sample = () => { if (c.pid) cpu = Math.max(cpu, groupCpu(c.pid) + ext); };
    if (c.pid && process.platform === 'linux') try { fs.writeFileSync(`/proc/${c.pid}/oom_score_adj`, '1000'); } catch { /* not ours to set */ }
    const poll = setInterval(() => {
      if (stopping() || isOff(cfg) || Date.now() > deadline) return kill('stopped');
      sample();
      if (cpu > cfg.gameCpu * 1000) return kill('cpu');
      if (Date.now() - t0 > cfg.gameWall * 1000) kill(cpu < 0.25 * (Date.now() - t0) ? 'starved' : 'wall');
    }, pollMs);
    c.on('error', (e) => { err ||= msg(e); why ||= 'spawn'; });
    c.stdin.on('error', () => {});
    c.stdin.write(JSON.stringify({ row, cfg, knownSha, knownNow, test }) + '\n'); // held open: its end tells the child we are gone
    c.stderr.setEncoding('latin1').on('data', (d) => { err = (err + d).slice(-2048); });
    c.stdio[3].setEncoding('utf8').on('data', (d) => {
      got += d.length;
      if (got > FD3_CAP) return kill('output too large');
      buf += d;
      const a = buf.split('\n'); buf = a.pop();
      for (const l of a) {
        let o; try { o = JSON.parse(l); } catch { kill('garbage'); return; }
        if (o?.hb) { if (Number.isFinite(o.ext)) ext = Math.max(ext, o.ext); } else if (o && typeof o === 'object') last = o;
      }
    }).on('error', () => {});
    runGame.kill = () => kill('stopped');
    failpoint('spawned');
    c.on('close', async (code, sig) => {
      clearInterval(poll); runGame.kill = null;
      try { process.kill(-c.pid, 'SIGKILL'); } catch { /* the group is gone */ }
      try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* emptied at the next start */ }
      const r = last?.result;
      if (!r && !why) await new Promise((f) => setTimeout(f, 250)); // (a SIGTERM sent to everything at once: let ours arrive before this is called an error)
      if (why === 'stopped' || stopping()) { if (!(r && r.id === row.id && !why)) return resolve({ kind: 'stopped', cpu }); }
      if (why === 'starved') return resolve({ kind: 'starved', error: 'starved: no CPU until the wall limit', cpu });
      if (why) return resolve({ kind: 'error', error: why === 'cpu' ? 'over the CPU limit' : why === 'wall' ? 'over the wall limit' : why === 'spawn' ? err : why, cpu });
      if (r && r.id === row.id) return resolve({ kind: 'done', result: r, cpu: Math.max(cpu, r.cpu || 0) });
      if (last?.run) return resolve({ kind: 'run', error: String(last.error).slice(0, 300), cpu });
      if (last?.error) return resolve({ kind: last.starved ? 'starved' : 'error', error: String(last.error).slice(0, 300), cpu });
      resolve({ kind: 'error', error: `child ended (${sig || code}) without a result ${err.slice(-120)}`.trim(), cpu });
    });
  });
}
const emptyWork = (cfg) => { const w = path.join(cfg.stateDir, 'work'); fs.mkdirSync(w, { recursive: true, mode: 0o750 }); for (const f of fs.readdirSync(w)) fs.rmSync(path.join(w, f), { recursive: true, force: true }); };

export async function run(cfg, { test = false, only = null } = {}) {
  setTesting(test);
  const startedAt = new Date().toISOString(), t0 = Date.now(), pollMs = Math.max(50, Math.min(5000, cfg.gameWall * 250));
  const prev = readJson(statusFile(cfg), {}) || {};
  const S = { version: 1, startedAt, updatedAt: startedAt, running: false, lastSuccess: prev.lastSuccess ?? null, lastError: prev.lastError ?? null, pending: prev.pending ?? { new: null, error: null, backlog: null },
    quarantined: prev.quarantined ?? 0, quarantinedAt: prev.quarantinedAt ?? null, truncated: prev.truncated ?? 0, lastBatch: prev.lastBatch ?? null, fetch: null, known: prev.known ?? null, dump: prev.dump ?? null, engineSha256: prev.engineSha256 ?? null, off: false, notes: [] };
  const write = () => { S.updatedAt = new Date().toISOString(); const f = readJson(path.join(cfg.rawDir, 'fetch.json')); S.fetch = f ? { at: f.at, ok: f.ok, okAt: f.okAt ?? null, error: f.error } : null; atomicWrite(statusFile(cfg), JSON.stringify(S, null, 1) + '\n'); };
  if (isOff(cfg)) { S.off = true; write(); console.log('miner: off'); return 0; }
  let state = null, stop = false, done = 0, ended = 'finished', code = 0;
  const onSig = () => { stop = true; runGame.kill?.(); };
  try { state = new State(cfg); } catch (e) {
    if (e instanceof Busy) { console.log('miner: ' + e.message); return 0; }
    S.lastError = { at: startedAt, msg: msg(e) }; write(); console.error('miner: ' + msg(e)); return 1;
  }
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, onSig);
  let dump = null;
  try {
    S.running = true; write();
    const known = readKnown(cfg.known, cfg, t0);
    S.known = { at: known.at, count: known.count };
    const ino = () => fs.statSync(dumpFile(cfg), { throwIfNoEntry: false })?.ino, was = ino();
    dump = openDump(cfg);
    const dumpSha = sha256File(dump.file), dm = readJson(path.join(cfg.rawDir, 'meta.json')); // (meta may be of another file: a fetch killed between its two renames)
    if (ino() !== was) throw new Error('the dump was replaced while it was being opened');
    S.dump = { maxId: dump.maxId, fetchedAt: dm?.sha256 === dumpSha ? dm.fetchedAt : null };
    emptyWork(cfg);
    const pf = await preflight(cfg, state);
    S.engineSha256 = pf.engine.sha256; S.notes.push(...pf.warnings);
    const runCfg = pf.deep ? cfg : { ...cfg, deepBin: '' };
    const lost = state.recover(cfg.maxTries); if (lost) S.notes.push(`${lost} game(s) were running when the last run died`);
    state.mining({ engine: pf.engine, deep: pf.deep, dump: { sha256: dumpSha, maxId: dump.maxId }, code: codeRev(), method: METHOD, node: process.version, config: cfg });
    const ctx = { known, notes: S.notes,
      moves: (id) => { try { return replay(cleanRow(getRow(dump.db, id), cfg)).moves; } catch { return null; } } };
    S.notes.push(...recoverBatches(state, cfg, ctx));
    const fresh = eligible(dump.db, cfg), have = state.ids();
    const news = fresh.filter((r) => !have.has(r.id) && (!only || only.has(r.id))), errs = state.errors(cfg.maxTries);
    const back = cfg.backlog ? eligible(dump.db, cfg, { backlog: true }).filter((r) => !have.has(r.id)).slice(0, cfg.backlogMax) : [];
    const lens = new Map([...fresh, ...back].map((r) => [r.id, r.len]));
    const count = () => { S.pending = { new: Math.max(0, news.length - ni), error: state.count('error'), backlog: Math.max(0, back.length - bi) }; const q = state.count('quarantined'); if (q > S.quarantined) S.quarantinedAt = new Date().toISOString(); S.quarantined = q;
      S.truncated = state.get("SELECT count(*) n FROM games WHERE json_extract(result, '$.truncated') = 1").n; };
    let ni = 0, ei = 0, bi = 0, streak = [], starvedRow = 0, mined = 0, tried = 0, first = false;
    const failed = []; // (the tries that counted)
    const deadline = t0 + cfg.runSecs * 1000;
    const nextId = () => (ni < news.length ? news[ni++].id : ei < errs.length ? errs[ei++] : bi < back.length ? back[bi++].id : null);
    count(); write();
    for (;;) {
      if (stop) { ended = 'stopped'; break; }
      if (isOff(cfg)) { ended = 'off'; S.off = true; break; }
      if (Date.now() > deadline) { ended = 'deadline'; break; }
      const id = nextId();
      if (id == null) break;
      let row = null, reject = null, unread = null;
      if (known.gids.has(id)) reject = 'known game';
      else {
        let raw = null;
        try { raw = (lens.get(id) ?? 0) > MAX_NOTATION ? null : getRow(dump.db, id); } catch (e) { unread = 'unreadable row: ' + msg(e); } // (a disk may recover: tried again)
        if (!unread) try { row = cleanRow(raw, cfg); } catch (e) { reject = msg(e); }
      }
      if (reject) { state.done(id, { id, komi: null, plies: 0, evals: 0, cands: [], puzzle: null, side: null, reject, stageCpu: {}, cpu: 0 }); done++; continue; }
      state.begin(id);
      failpoint('running');
      tried++;
      const r = unread ? { kind: 'error', error: unread, cpu: 0 } : await runGame(row, runCfg, { knownSha: known.sha256, knownNow: t0, test, deadline, stopping: () => stop, pollMs });
      failpoint('result');
      if (r.kind === 'done') { state.done(id, r.result); failpoint('done'); done++; mined++; streak = []; starvedRow = 0; if (done % 10 === 0) { count(); write(); } continue; }
      if (r.kind === 'stopped') { state.unbegin(id); ended = isOff(cfg) ? 'off' : stop ? 'stopped' : 'deadline'; S.off = ended === 'off'; break; }
      if (r.kind === 'run') { state.unbegin(id); throw new Error(r.error); }
      const f = state.fail(id, r.error, { starved: r.kind === 'starved', cpu: r.cpu }, cfg);
      console.error(`miner: game ${id}: ${msg(r.error)} (${f.state}${f.free ? ', not counted' : ''})`);
      if (r.kind === 'starved') { if (++starvedRow >= 2) { ended = 'starved'; S.lastError = { at: new Date().toISOString(), msg: 'starved: the host gives the miner no CPU' }; code = 1; break; } } else starvedRow = 0;
      if (!f.free) { streak.push(id); failed.push(id); first ||= f.tries === 1; }
      if (streak.length >= 5) {
        try { await preflight(runCfg, state); streak = []; } // the engine is fine: these games are at fault
        catch (e) { state.refund(mined ? streak.slice(-5) : failed); throw new Error(`5 games failed in a row and then ${msg(e)}`); }
      }
      count(); write();
    }
    // Not one game mined and five or more failed, one of them for the first time (games left over from a better night only
    // count): it is the miner, whatever preflight says. They keep their tries.
    const allBad = !mined && failed.length >= 5 && first;
    if (allBad) state.refund(failed);
    count();
    seal(state, cfg, ctx);
    if (allBad) throw new Error(`every game failed (${failed.length}), the engine is well; the last: ${msg(state.get('SELECT error FROM games WHERE id = ?', failed.at(-1))?.error)}`);
    if (code === 0 && (mined || !tried) && (ended === 'finished' || (ended === 'deadline' && done))) S.lastSuccess = new Date().toISOString();
  } catch (e) {
    S.lastError = { at: new Date().toISOString(), msg: msg(e) }; code = 1; ended = 'error';
    console.error('miner: ' + msg(e));
  }
  S.running = false;
  try { S.lastBatch = state.get('SELECT name FROM batches WHERE sealed = 1 ORDER BY created DESC, rowid DESC LIMIT 1')?.name ?? null; } catch { /* as it was */ }
  try { write(); } catch (e) { console.error('miner: ' + msg(e)); code = 1; }
  try { dump?.db.close(); } catch { /* closed */ }
  state.close();
  for (const s of ['SIGTERM', 'SIGINT']) process.off(s, onSig);
  console.log(`miner: ${ended}; ${done} games, pending ${S.pending.new}, batch ${S.lastBatch ?? '-'}, ${Math.round((Date.now() - t0) / 1000)} s`);
  return code;
}

export function status(cfg, maxAgeHours, now = Date.now()) {
  const s = readJson(statusFile(cfg)), age = (t) => now - Date.parse(t), old = (t, h) => !(age(t) <= h * 3600e3 && age(t) >= -3600e3); // (ahead of the clock is no better than old)
  if (isOff(cfg)) return { code: 0, text: 'off\n' + JSON.stringify(s, null, 1) };
  if (!s) return { code: 1, text: 'no status yet' };
  const f = readJson(path.join(cfg.rawDir, 'fetch.json'));
  const bad = [old(s.lastSuccess, maxAgeHours) && 'no success for too long', old(f?.okAt, 50) && 'no good fetch for 50 h', s.quarantinedAt && !old(s.quarantinedAt, maxAgeHours) && `games newly quarantined (${s.quarantined} in all)`].filter(Boolean);
  return { code: bad.length ? 1 : 0, text: (bad.length ? `STALLED: ${bad.join('; ')}` : 'ok') + '\n' + JSON.stringify(s, null, 1) };
}

if (isMain(import.meta.url)) {
  let cfg;
  try { if (!argOf('config')) throw new Error('usage: mine.mjs --config FILE [--status [--max-age-hours N] | --preflight | --retry ID]'); cfg = loadConfig(argOf('config')); } catch (e) { console.error(msg(e)); process.exit(2); }
  const test = flagOf('allow-test-url');
  if (flagOf('status')) { const r = status(cfg, +argOf('max-age-hours', 50)); console.log(r.text); process.exit(r.code); }
  if (flagOf('retry') || flagOf('preflight')) {
    try {
      const state = new State(cfg);
      if (flagOf('retry')) { const n = state.retry(+argOf('retry')); console.log(n ? 'miner: it will be tried again' : 'miner: no such quarantined game'); state.close(); process.exit(n ? 0 : 1); }
      const k = readKnown(cfg.known, cfg), r = await preflight(cfg, state);
      console.log(`preflight: ok, engine ${r.engine.sha256.slice(0, 12)}, deep ${r.deep ? 'yes' : 'no'}, ${k.count} known puzzles${r.warnings.map((w) => '\npreflight: ' + w).join('')}`);
      state.close(); process.exit(0);
    } catch (e) { console.error('miner: ' + msg(e)); process.exit(e instanceof Busy ? 75 : 1); }
  }
  process.exit(await run(cfg, { test }));
}
