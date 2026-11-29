// Stage 1: the PlayTak games dump, if it changed. The only module that uses the network. It writes rawDir only; the last
// good games.db is replaced by a rename, after every check, and any failure leaves it as it was and the next night free.
//   node scripts/miner/fetch.mjs --config FILE [--accept-shrink] [--allow-test-url]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { argOf, flagOf, loadConfig } from './config.mjs';
import { atomicWrite, failpoint, fsyncDir, isMain, isOff, msg, readJson, setTesting, sha256File } from './util.mjs';
import { dumpFile, validateDump } from './dump.mjs';

const counter = (cap, what) => { let n = 0; const t = new Transform({ transform(b, _, cb) { n += b.length; cb(n > cap ? new Error(`${what} over the size cap`) : null, b); } }); t.total = () => n; return t; };
const header = (v) => (typeof v === 'string' && /^[\x20-\x7e]{1,200}$/.test(v) ? v : null);

// What the file it replaces held; a damaged one has no say (its meta, if any, still does).
const lastGood = (file, meta) => { try { return validateDump(file, { full: false }); } catch { return Number.isFinite(meta?.maxId) && Number.isFinite(meta?.count) ? meta : null; } };

export async function fetchDump(cfg, { acceptShrink = false, testUrl = false } = {}) {
  const dir = cfg.rawDir, file = dumpFile(cfg), part = file + '.part', metaFile = path.join(dir, 'meta.json');
  const url = new URL(cfg.url);
  if (url.protocol !== 'https:' && !(testUrl && url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw new Error('the url must be https');
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.part') || /\.tmp\d+$/.test(f)) fs.rmSync(path.join(dir, f), { force: true });
  const old = fs.existsSync(file) ? fs.statSync(file).size : 0, vfs = fs.statfsSync(dir), need = old ? Math.min(old * 2, cfg.dbCap) : cfg.dbCap;
  if ((vfs.bavail * vfs.bsize - need) / (vfs.blocks * vfs.bsize) < cfg.minFreePct / 100) throw new Error('not enough free disk');
  const meta = readJson(metaFile), trust = !!(old && meta?.sha256 && meta.sha256 === sha256File(file)); // (a crash between the two renames: fetch it again)
  const headers = { 'User-Agent': cfg.userAgent, 'Accept-Encoding': 'identity' };
  if (trust && header(meta.etag)) headers['If-None-Match'] = meta.etag;
  if (trust && header(meta.lastModified)) headers['If-Modified-Since'] = meta.lastModified;
  const r = await fetch(url, { redirect: 'error', headers, signal: AbortSignal.timeout(cfg.fetchSecs * 1000) });
  const stop = async (m) => { await r.body?.cancel().catch(() => {}); throw new Error(m); };
  if (r.status === 304 && trust) { await r.body?.cancel(); return { changed: false }; }
  if (r.status !== 200) await stop(`HTTP ${r.status}`);
  if (+(r.headers.get('content-length') || 0) > cfg.gzCap) await stop('download over the size cap');
  if (r.headers.get('content-encoding') && r.headers.get('content-encoding') !== 'identity') await stop('unexpected content-encoding');
  if (!r.body) throw new Error('empty answer');
  const gz = counter(cfg.gzCap, 'download'), un = counter(cfg.dbCap, 'database');
  try {
    await pipeline(Readable.fromWeb(r.body), gz, zlib.createGunzip(), un, fs.createWriteStream(part, { mode: 0o640, flush: true }));
    const now = validateDump(part), ref = trust ? meta : old ? lastGood(file, meta) : null;
    if (ref && !acceptShrink && (now.maxId < ref.maxId || now.count < 0.9 * ref.count)) throw new Error(`the dump shrank: ${now.count} games to ${now.maxId}, had ${ref.count} to ${ref.maxId}`);
    const m = { etag: header(r.headers.get('etag')), lastModified: header(r.headers.get('last-modified')), sha256: sha256File(part), bytes: un.total(), gzBytes: gz.total(), ...now, fetchedAt: new Date().toISOString() };
    failpoint('fetch-checked');
    fs.renameSync(part, file); fsyncDir(dir);
    failpoint('fetch-renamed');
    atomicWrite(metaFile, JSON.stringify(m) + '\n');
    return { changed: true, ...now };
  } finally { fs.rmSync(part, { force: true }); }
}

if (isMain(import.meta.url)) {
  let cfg;
  try { cfg = loadConfig(argOf('config')); } catch (e) { console.error(msg(e)); process.exit(2); }
  if (isOff(cfg)) { console.log('fetch: off'); process.exit(0); }
  const testUrl = flagOf('allow-test-url'); setTesting(testUrl);
  const metaOut = path.join(cfg.rawDir, 'fetch.json'), prev = readJson(metaOut), okAt = prev?.okAt ?? null, now = () => new Date().toISOString();
  // (written first, so that a fetch killed on the way is on record)
  try { atomicWrite(metaOut, JSON.stringify({ at: now(), okAt, ok: false, changed: false, error: 'started, did not finish' }) + '\n'); } catch (e) { console.error('fetch: ' + msg(e)); process.exit(1); }
  let out;
  try { out = { ok: true, ...(await fetchDump(cfg, { acceptShrink: flagOf('accept-shrink'), testUrl })), error: null }; }
  catch (e) { out = { ok: false, changed: false, error: msg(e.cause ? `${msg(e)}: ${msg(e.cause)}` : e) }; }
  try { atomicWrite(metaOut, JSON.stringify({ at: now(), okAt: out.ok ? now() : okAt, ...out }) + '\n'); } catch (e) { console.error('fetch: ' + msg(e)); process.exit(1); }
  console.log(`fetch: ${out.ok ? (out.changed ? `new dump, ${out.count} games to ${out.maxId}` : 'unchanged') : out.error}`);
  process.exit(out.ok ? 0 : 1);
}
