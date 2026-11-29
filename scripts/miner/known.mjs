// The puzzles the site already has. As a program (user tinue, its own unit): id and tps of every puzzle of a database
// BACKUP (a standalone file, never the live database) into one TSV. As a module: readKnown, which refuses a bad list.
//   node scripts/miner/known.mjs --db FILE --out FILE [--max-age-hours 26]
import fs from 'node:fs';
import crypto from 'node:crypto';
import { atomicWrite, isMain, msg, openRo } from './util.mjs';
import { argOf } from './config.mjs';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const posOf = (tps) => tps.trim().split(/\s+/).slice(0, 2).join(' ');
// The position's eight rotations and reflections, as posOf writes them. (Only the side looked up is turned.)
export function imagesOf(tps) {
  const [board, side] = posOf(tps).split(' ');
  let g = board.split('/').map((r) => r.split(',').flatMap((c) => (c === 'x' ? ['x'] : /^x\d$/.test(c) ? Array(+c[1]).fill('x') : [c])));
  const out = [], row = (r) => (r.join() + ',').replace(/(?:x,)+/g, (m) => (m.length > 2 ? `x${m.length / 2},` : m)).slice(0, -1), text = (b) => b.map(row).join('/') + ' ' + side;
  for (let i = 0; i < 4; i++) { out.push(text(g), text(g.map((r) => r.slice().reverse()))); g = g[0].map((_, c) => g.map((r) => r[c]).reverse()); }
  return out;
}
export const isKnown = (k, tps) => k.tps.has(tps) || imagesOf(tps).some((p) => k.pos.has(p));
export const gidOf = (id) => { const m = /^p[a-z]*(\d+)(-\d+)?$/.exec(id); return m ? +m[1] : null; };

export function exportKnown({ db: file, out, maxAgeHours = 26, now = Date.now() }) {
  const st = fs.statSync(file);
  if (now - st.mtimeMs > maxAgeHours * 3600e3) throw new Error('the backup is too old');
  const head = Buffer.alloc(20), fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, head, 0, 20, 0); } finally { fs.closeSync(fd); }
  if (head[18] === 2 || head[19] === 2) throw new Error('a WAL database: not a standalone backup');
  const db = openRo(file), rows = [];
  let bad = 0;
  try {
    for (const r of db.prepare('SELECT id, tps FROM puzzles').iterate()) {
      if (typeof r.id !== 'string' || !ID.test(r.id) || typeof r.tps !== 'string' || !r.tps || /[\0-\x1f\x7f]/.test(r.tps)) { bad++; continue; }
      rows.push(`${r.id}\t${r.tps}`);
    }
  } finally { db.close(); }
  if (bad) throw new Error(`${bad} rows with a bad id or tps`);
  if (!rows.length) throw new Error('no puzzles');
  atomicWrite(out, `# tinue-known v1 ${new Date(now).toISOString()} ${st.mtime.toISOString()}\n${rows.join('\n')}\n# end ${rows.length}\n`, 0o640);
  return rows.length;
}

export function readKnown(file, cfg, now = Date.now()) {
  const buf = fs.readFileSync(file), lines = buf.toString('utf8').split('\n');
  const h = /^# tinue-known v1 (\S+) (\S+)$/.exec(lines[0]), e = /^# end (\d+)$/.exec(lines.at(-2) || '');
  if (!h || !e || lines.at(-1) !== '') throw new Error('known list: not whole');
  const body = lines.slice(1, -2), at = Date.parse(h[1]), src = Date.parse(h[2]);
  if (+e[1] !== body.length) throw new Error('known list: wrong count');
  if (!Number.isFinite(at) || !Number.isFinite(src) || now - at > cfg.knownMaxAgeHours * 3600e3 || at - now > 3600e3) throw new Error('known list: too old');
  if (body.length < cfg.knownMin) throw new Error('known list: too short');
  const tps = new Set(), pos = new Set(), gids = new Set();
  for (const l of body) {
    const t = l.indexOf('\t');
    if (t < 0 || !ID.test(l.slice(0, t))) throw new Error('known list: bad line');
    tps.add(l.slice(t + 1)); pos.add(posOf(l.slice(t + 1)));
    const g = gidOf(l.slice(0, t)); if (g != null) gids.add(g);
  }
  return { tps, pos, gids, count: body.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), at: h[1] };
}

if (isMain(import.meta.url)) {
  const db = argOf('db'), out = argOf('out');
  if (!db || !out) { console.error('usage: known.mjs --db FILE --out FILE [--max-age-hours 26]'); process.exit(2); }
  try { console.log(`known: ${exportKnown({ db, out, maxAgeHours: +argOf('max-age-hours', 26) })} puzzles`); } catch (e) { console.error('known: ' + msg(e)); process.exit(1); }
}
