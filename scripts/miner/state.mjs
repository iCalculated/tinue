// state.db: the ledger of games and batches. Only the parent opens it, exclusively, for the life of the process: that is
// also the lock against a second run (the OS drops it whatever way the process dies).
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { METHOD } from './config.mjs';

export class Busy extends Error {}
const J = (o) => JSON.stringify(o);

export class State {
  constructor(cfg) {
    this.db = new DatabaseSync(path.join(cfg.stateDir, 'state.db'), { allowExtension: false });
    try { this.db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; COMMIT'); }
    catch (e) { this.db.close(); if (/busy|locked/i.test(e.message)) throw new Busy('another run holds the state'); throw e; }
    this.tx(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS games(id INTEGER PRIMARY KEY, state TEXT NOT NULL, tries INT NOT NULL DEFAULT 0, starved INT NOT NULL DEFAULT 0, updated INT, error TEXT, cpu INT, result TEXT, batch TEXT);
        CREATE TABLE IF NOT EXISTS batches(name TEXT PRIMARY KEY, created INT NOT NULL, sealed INT NOT NULL DEFAULT 0, known TEXT, run TEXT);
        CREATE TABLE IF NOT EXISTS provs(id INTEGER PRIMARY KEY, j TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
        INSERT OR IGNORE INTO meta VALUES ('schema', '1'), ('method', '${METHOD}')`);
    });
    if (this.meta('schema') !== '1') throw new Error('state.db: unknown schema');
    if (this.meta('method') !== String(METHOD)) this.setMeta('method', String(METHOD));
  }
  tx(f) { this.db.exec('BEGIN IMMEDIATE'); try { const r = f(); this.db.exec('COMMIT'); return r; } catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* not open */ } throw e; } }
  all(q, ...a) { return this.db.prepare(q).all(...a); }
  get(q, ...a) { return this.db.prepare(q).get(...a); }
  run(q, ...a) { return Number(this.db.prepare(q).run(...a).changes); }
  meta(k) { return this.get('SELECT v FROM meta WHERE k = ?', k)?.v ?? null; }
  setMeta(k, v) { this.run('INSERT INTO meta VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v); }
  close() { this.db.close(); }

  // what mines a game from here on (engine, dump, code, configuration): kept with each result, as `prov`
  mining(o) { const j = J(o); this.run('INSERT OR IGNORE INTO provs(j) VALUES (?)', j); this.prov = this.get('SELECT id FROM provs WHERE j = ?', j).id; }
  ids() { return new Set(this.all('SELECT id FROM games').map((r) => r.id)); }
  errors(maxTries) { return this.all("SELECT id FROM games WHERE state = 'error' AND tries < ? ORDER BY updated, id", maxTries).map((r) => r.id); }
  begin(id) { this.run("INSERT INTO games(id, state, tries, updated) VALUES (?, 'running', 1, ?) ON CONFLICT(id) DO UPDATE SET state = 'running', tries = tries + 1, updated = excluded.updated, error = NULL", id, Date.now()); }
  done(id, result) {
    this.run("INSERT INTO games(id, state, tries, updated, cpu, result) VALUES (?, 'done', 0, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state = 'done', updated = excluded.updated, cpu = excluded.cpu, result = excluded.result, error = NULL", id, Date.now(), result.cpu || 0, J({ ...result, prov: this.prov }));
  }
  // starved: not the game's fault, up to maxStarved times. -> the row's state afterwards
  fail(id, error, { starved = false, cpu = 0 }, cfg) {
    return this.tx(() => {
      const r = this.get('SELECT tries, starved FROM games WHERE id = ?', id);
      const s = r.starved + (starved ? 1 : 0), free = starved && s < cfg.maxStarved, tries = r.tries - (free ? 1 : 0), state = tries >= cfg.maxTries ? 'quarantined' : 'error';
      this.run('UPDATE games SET state = ?, tries = ?, starved = ?, updated = ?, error = ?, cpu = ? WHERE id = ?', state, tries, s, Date.now(), error, Math.round(cpu), id);
      return { state, free, tries };
    });
  }
  // stopped before it finished: as if it had not started
  unbegin(id) { this.tx(() => { this.run("UPDATE games SET tries = tries - 1, state = 'error', updated = ? WHERE id = ?", Date.now(), id); this.run('DELETE FROM games WHERE id = ? AND tries <= 0 AND starved = 0', id); }); }
  refund(ids) { this.tx(() => { for (const id of ids) this.run("UPDATE games SET tries = MAX(0, tries - 1), state = 'error' WHERE id = ? AND state IN ('error','quarantined')", id); }); }
  recover(maxTries) { return this.run("UPDATE games SET state = CASE WHEN tries >= ? THEN 'quarantined' ELSE 'error' END, error = 'the run died during this game' WHERE state = 'running'", maxTries); }
  retry(id) { return this.run("UPDATE games SET state = 'error', tries = 0, starved = 0 WHERE id = ? AND state = 'quarantined'", id); }
  count(state) { return this.get('SELECT count(*) n FROM games WHERE state = ?', state).n; }
}
