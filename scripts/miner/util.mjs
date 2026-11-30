// Small things every stage uses: atomic files, hashes, CPU clocks, read-only databases, the off-switch, test failpoints.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const fsyncDir = (d) => { const fd = fs.openSync(d, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } };
export function writeSynced(file, data, mode = 0o640) {
  const fd = fs.openSync(file, 'w', mode);
  try { fs.writeFileSync(fd, data); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
// The new contents or the old, never half: a temporary file in the same directory, renamed.
export function atomicWrite(file, data, mode = 0o640) {
  const tmp = `${file}.tmp${process.pid}`;
  try { writeSynced(tmp, data, mode); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  fsyncDir(path.dirname(file));
}
export function sha256File(file) {
  const h = crypto.createHash('sha256'), fd = fs.openSync(file, 'r'), b = Buffer.allocUnsafe(1 << 20);
  try { for (let n; (n = fs.readSync(fd, b, 0, b.length, null));) h.update(b.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest('hex');
}
export const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
export const isOff = (cfg) => { try { fs.lstatSync(cfg.offFile); return true; } catch (e) { return e.code !== 'ENOENT' && e.code !== 'ENOTDIR'; } };
export const msg = (e) => String(e?.message || e).replace(/[^\x20-\x7e]/g, '?').slice(0, 300);
export const isMain = (url) => { try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(url)); } catch { return false; } };

// Untrusted or foreign database, read only: immutable (no -wal, -shm or lock file is made), no schema code runs.
export function openRo(file) {
  const u = pathToFileURL(file); u.search = '?immutable=1';
  const db = new DatabaseSync(u, { readOnly: true, allowExtension: false });
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA cell_size_check=ON; PRAGMA mmap_size=0; PRAGMA query_only=ON');
  return db;
}

// CPU milliseconds of processes by group (the parent's view of a game) or by id (the child's view of its engine).
const psMs = (t) => { const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(t); return m ? 1000 * ((+(m[1] || 0) * 24 + +(m[2] || 0)) * 3600 + +m[3] * 60 + +m[4]) : 0; };
const TICK = 10; // USER_HZ is 100 on every Linux this runs on
function procStat(pid) {
  const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'), f = s.slice(s.lastIndexOf(')') + 2).split(' '); // f[0] = state
  return { pgrp: +f[2], ms: (+f[11] + +f[12]) * TICK };
}
export function pidCpu(pid) {
  if (!pid) return 0;
  if (process.platform === 'linux') { try { return procStat(pid).ms; } catch { return 0; } }
  return psMs(spawnSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' }).stdout?.trim() || '');
}
export function groupCpu(pgid) {
  if (process.platform === 'linux') {
    let ms = 0;
    for (const d of fs.readdirSync('/proc')) if (/^\d+$/.test(d)) try { const s = procStat(d); if (s.pgrp === pgid) ms += s.ms; } catch { /* gone */ }
    return ms;
  }
  const r = spawnSync('ps', ['-A', '-o', 'pgid=,time='], { encoding: 'utf8', maxBuffer: 1 << 24 });
  let ms = 0;
  for (const l of (r.stdout || '').split('\n')) { const m = /^\s*(\d+)\s+(\S+)/.exec(l); if (m && +m[1] === pgid) ms += psMs(m[2]); }
  return ms;
}
// Tests only (--allow-test-url): die at a named point, as a power cut would.
let testing = false;
export const setTesting = (v) => { testing = v; };
export const failpoint = (name) => { if (testing && process.env.MINER_FAILPOINT === name) process.kill(process.pid, 'SIGKILL'); };
