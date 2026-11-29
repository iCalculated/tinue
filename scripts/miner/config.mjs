// The miner's configuration (ops/miner/miner.json): every key, its default and its range. An unknown key, a wrong type or
// a value out of range is an error, never ignored. scan/pre/alt/root/gate are the method: changing one means METHOD + 1.
import fs from 'node:fs';
import path from 'node:path';

export const METHOD = 1;
const P = (d, empty) => ({ d, path: true, empty }), N = (d, min, max, frac) => ({ d, min, max, frac }), HOUR = 3600;
const SPEC = {
  stateDir: P('/var/lib/tinue-miner/state'), rawDir: P('/var/lib/tinue-miner/raw'), batchDir: P('/var/lib/tinue-miner/batches'),
  known: P('/var/lib/tinue-miner-known/known.tsv'), offFile: P('/etc/tinue-miner/OFF'),
  syntaks: P('/opt/syntaks/syntaks'), deepBin: P('/opt/tinue-miner/bin/deep', true),
  url: { d: 'https://playtak.com/games_anon.db.gz' }, userAgent: { d: 'puzzle-miner/1' },
  gzCap: N(2 ** 30, 1, 2 ** 34), dbCap: N(2 ** 32, 1, 2 ** 35), minFreePct: N(15, 0, 90), fetchSecs: N(1200, 1, 2 * HOUR),
  cursorBase: N(880521, 0, 2 ** 40), backlog: { d: false }, backlogMax: N(200, 0, 1e6), minRating: N(1500, 0, 5000), maxMoves: N(600, 10, 2000),
  runSecs: N(18000, 1, 24 * HOUR), gameWall: N(2400, 1, 6 * HOUR), gameCpu: N(1200, 1, 6 * HOUR), gameSoftCpu: N(600, 1, 6 * HOUR),
  maxStarved: N(3, 1, 20), maxTries: N(3, 1, 20), childHeapMB: N(1024, 128, 8192), maxBatchGames: N(2000, 1, 1e5),
  knownMaxAgeHours: N(72, 0, 1e4, true), knownMin: N(1000, 1, 1e7),
  scan: { nodes: N(200000, 1, 1e8), hash: N(64, 1, 1024), gate: N(0.70, 0, 1, true), jump: N(0.30, 0, 1, true), maxCands: N(12, 1, 100) },
  pre: { nodes: N(1e6, 1, 1e9), hash: N(64, 1, 1024), max: N(0.50, 0, 1, true) },
  alt: { nodes: N(2e6, 1, 1e9), hash: N(64, 1, 1024), max1: N(0.70, 0, 1, true), max: N(0.65, 0, 1, true), extra: N(6, 0, 50), k0searches: N(4, 1, 50) },
  root: { nodes: N(4e6, 1, 1e9), hash: N(64, 1, 1024) },
  gate: { nodes: N(8e6, 1, 1e9), hash: N(256, 1, 1024) },
  confirm: { nodes: N(2e6, 1, 1e9), hash: N(256, 1, 1024), deepNodes: N(1e7, 1, 1e10), lp: N(21, 10, 24) },
  pns: { nodes: N(30000, 1, 1e8), confirmNodes: N(300000, 1, 1e9) },
  nps: N(20000, 1, 1e9),
};
const leaf = (s) => Object.hasOwn(s, 'd');

function build(spec, given, at) {
  if (given === null || typeof given !== 'object' || Array.isArray(given)) throw new Error(`config: ${at || 'file'} is not an object`);
  for (const k of Object.keys(given)) if (!Object.hasOwn(spec, k)) throw new Error(`config: unknown key ${at}${k}`);
  const out = {};
  for (const [k, s] of Object.entries(spec)) {
    const name = at + k, has = Object.hasOwn(given, k);
    if (!leaf(s)) { out[k] = build(s, has ? given[k] : {}, name + '.'); continue; }
    const v = has ? given[k] : s.d;
    if (typeof v !== typeof s.d) throw new Error(`config: ${name} must be a ${typeof s.d}`);
    if (typeof v === 'number' && (!Number.isFinite(v) || v < s.min || v > s.max || (!s.frac && !Number.isInteger(v)))) throw new Error(`config: ${name} = ${v} out of range`);
    if (typeof v === 'string' && /[\0-\x1f\x7f]/.test(v)) throw new Error(`config: ${name} has control characters`);
    if (s.path && !(s.empty && v === '') && !path.isAbsolute(v)) throw new Error(`config: ${name} must be an absolute path`);
    out[k] = v;
  }
  return Object.freeze(out);
}
export const makeConfig = (o) => build(SPEC, o, '');
export function loadConfig(file) {
  let o;
  try { o = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`config: ${e.message}`); }
  return makeConfig(o);
}
export const argOf = (k, d = null) => { const i = process.argv.indexOf('--' + k); return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : d; };
export const flagOf = (k) => process.argv.includes('--' + k);
