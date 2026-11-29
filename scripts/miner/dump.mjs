// The PlayTak dump: untrusted input. Opened read only and immutable, checked before it replaces the last one, and every
// value of a game is checked before anything uses it.
import fs from 'node:fs';
import path from 'node:path';
import { openRo } from './util.mjs';

const COLS = ['id', 'date', 'size', 'player_white', 'player_black', 'notation', 'result', 'rating_white', 'rating_black', 'unrated', 'komi', 'pieces', 'capstones', 'opening'];
export const MAX_NOTATION = 20000;
export const dumpFile = (cfg) => path.join(cfg.rawDir, 'games.db');

// full: also every page (quick_check); the mining run only re-checks the magic and the schema.
export function validateDump(file, { full = true } = {}) {
  const fd = fs.openSync(file, 'r'), b = Buffer.alloc(16);
  try { fs.readSync(fd, b, 0, 16, 0); } finally { fs.closeSync(fd); }
  if (b.toString('latin1') !== 'SQLite format 3\0') throw new Error('not an SQLite file');
  const db = openRo(file);
  try {
    if (full) { const q = Object.values(db.prepare('PRAGMA quick_check(1)').get() || {})[0]; if (q !== 'ok') throw new Error('quick_check failed'); }
    const t = db.prepare("SELECT type, sql FROM sqlite_master WHERE name = 'games' COLLATE NOCASE").all();
    if (t.length !== 1 || t[0].type !== 'table' || typeof t[0].sql !== 'string' || /\bVIRTUAL\b/i.test(t[0].sql)) throw new Error('games is not one plain table');
    if (db.prepare("SELECT count(*) n FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'games' COLLATE NOCASE").get().n) throw new Error('games has triggers');
    const have = new Map(db.prepare('PRAGMA table_xinfo(games)').all().map((c) => [c.name, c]));
    for (const c of COLS) { if (!have.has(c)) throw new Error(`games has no column ${c}`); if (have.get(c).hidden) throw new Error(`games.${c} is generated`); }
    const s = db.prepare('SELECT count(*) n, max(id) m FROM games').get();
    if (!(s.n > 0) || !Number.isSafeInteger(s.m)) throw new Error('games is empty');
    return { count: s.n, maxId: s.m };
  } finally { db.close(); }
}
export function openDump(cfg) {
  const file = dumpFile(cfg);
  if (!fs.existsSync(file)) throw new Error('no games dump yet (fetch.mjs)');
  const info = validateDump(file, { full: false });
  return { db: openRo(file), ...info, file };
}

// mine-swing's filters for 6x6 (scripts/mine-swing.mjs), any result.
const WHERE = `size = 6 AND notation != '' AND unrated = 0 AND opening = 'swap' AND pieces IN (-1, 30) AND capstones IN (-1, 1)
  AND result IN ('F-0','0-F','1-0','0-1','1/2-1/2','R-0','0-R') AND player_white NOT LIKE 'Guest%' AND player_black NOT LIKE 'Guest%'
  AND typeof(id) = 'integer' AND MIN(rating_white, rating_black) >= ?`;
export function eligible(db, cfg, { backlog = false } = {}) {
  return db.prepare(`SELECT id, length(notation) len FROM games WHERE ${WHERE} AND id ${backlog ? '<=' : '>'} ? ORDER BY id ${backlog ? 'DESC' : 'ASC'}`)
    .all(cfg.minRating, cfg.cursorBase).map((r) => ({ id: r.id, len: r.len }));
}
export const getRow = (db, id) => db.prepare(`SELECT id, date, notation, result, komi, player_white, player_black, rating_white, rating_black FROM games WHERE id = ? AND length(notation) <= ${MAX_NOTATION}
  AND length(player_white) <= 200 AND length(player_black) <= 200`).get(id);

const TOKEN = /^(P [A-F][1-6]( [CW])?|M [A-F][1-6] [A-F][1-6]( [1-6]){1,5})$/;
// -> a clean copy of the row, or throws 'bad row: why'. (ptnFromServer takes only a spread's direction, so a distance that
// is not the number of drops would silently become another legal move.)
export function cleanRow(row, cfg) {
  const bad = (w) => { throw new Error('bad row: ' + w); };
  const int = (v, lo, hi, w) => (Number.isSafeInteger(v) && v >= lo && v <= hi ? v : bad(w));
  const name = (v) => (typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').slice(0, 40) : bad('name'));
  if (!row) bad('missing or oversized');
  if (typeof row.notation !== 'string' || row.notation.length > MAX_NOTATION) bad('notation');
  const toks = row.notation.split(',');
  if (toks.length > cfg.maxMoves) bad('too many moves');
  for (const t of toks) {
    if (!TOKEN.test(t)) bad('move');
    if (t[0] !== 'M') continue;
    const [, a, b, ...d] = t.split(' '), dx = Math.abs(a.charCodeAt(0) - b.charCodeAt(0)), dy = Math.abs(a.charCodeAt(1) - b.charCodeAt(1));
    if ((dx && dy) || dx + dy !== d.length || d.reduce((s, x) => s + +x, 0) > 6) bad('spread');
  }
  if (!/^(?:[RF1]-0|0-[RF1]|1\/2-1\/2)$/.test(String(row.result))) bad('result');
  int(row.komi, -7, 7, 'komi range');
  return { id: int(row.id, 1, 2 ** 50, 'id'), date: int(row.date, 0, 2 ** 52, 'date'), notation: row.notation, result: row.result, komi: row.komi,
    player_white: name(row.player_white), player_black: name(row.player_black), rating_white: int(row.rating_white, 0, 5000, 'rating'), rating_black: int(row.rating_black, 0, 5000, 'rating') };
}
