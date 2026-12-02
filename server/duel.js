// Duels: two players, one set of 6×6 Rush puzzles, each on their own clock (public/duel.js). Not rated. Kept in the duel_*
// tables, which no solo route reads; and a finished run is a Rush run like any other (rush.js keepDuel: bests, Top scores)
// when the solo rules take it and nothing about it is flagged, its round was played, and its seat wasn't final as left.
// A throwaway second seat could see a round's puzzles first; nothing here stops that. Both seats of one player never count.
//
// POST /api/rush/duel          { op: create | join | poll | leave, ... }   (codes, tokens and gids in the body only)
// POST /api/rush/duel/result   a finished run, as POST /api/rush/result's body, with { code, seat, round } -> { id: round, and
//                              best, newBest as there: only to the player whose run it is, once, when it counts }
// TINUE_CONTEST=1 opens create and join (and new rounds). Off: they are unknown routes; a room in progress goes on and
// its results are taken.
//
// A room is authoritative here. It lives in memory (rooms) and is written to duel_rooms at every transition; progress
// (what each poll reports) is written at most every FLUSH_MS, for all rooms in one transaction, and at SIGTERM. A poll
// carries its run's whole progress, so a restart loses nothing that the next poll doesn't bring back.
//   phase  wait   a seat is empty            load   both ready: the puzzles are out, each page says when it has them
//          lobby  both seats taken           run    goAt is set: the countdown, then the two runs
//          closed                            done   both runs are over (Rematch: load again)
// A seat: { k, player ('u<id>' | 'g<gid>'), page, n, seen, hidden, ready, board, rtt, have, gone, run, from, twin }. from: the first
// round it can play (a seat freed and taken again has no part in the rounds before). twin: the other seat's k, once that
// one's account was signed in here too. page: the page
// load that plays it; another page with the same seat is told "elsewhere". run: this round's, { page, began, marks,
// combo, left, leftAt, paused, timing (duel-rules.js timingOf, or none), over: null | 'done' | 'left', auto, endedAt, final }. marks: "1101", solved or missed in
// order: the score and the mistakes (a miss ends its puzzle). auto: called left for silence only, so a poll of its page undoes
// it (the result meanwhile is provisional: each sees their own marks only) until that page is known to be gone (quit, below):
// another page has the seat, or says so with { dead: the page } (its lock is free: duel.js), or the page itself says it plays nothing (quit).
// owner: the seat whose Cancel closes the lobby.
// A round that is final (both runs over, neither only quiet: finalOf) has its card in duel_cards: the two players, and their
// marks, best combos and timing, what its link shows (server/duel-card.js reads it with glance) after the room has gone on or is gone.
// Everything in a run is the browser's word: bounded, never judged. duel_results.flags says what looks off; the duel's
// result stands all the same, and nothing of it is shown: the run only doesn't count as a Rush run.
import crypto from 'node:crypto';
import { GID_RE } from './common.js';
import { planRun, cleanRun, MAX_PUZZLES } from './rush.js';
import { RUSH_MS } from '../public/rush-rules.js';
import { cleanTiming, clockMax, endOf, gainsOf, outcome } from '../public/duel-rules.js';

export const SET_LEN = 100, SET_CHARS = 400e3;
export const COUNT_MS = 5000; // the countdown both see
export const LEFT_MS = 20e3; // without a poll: left
const LOST_MS = 6e3, LOST_HIDDEN_MS = 15e3, FREE_MS = 120e3, LOAD_MS = 15e3, LATE_MS = 60e3, HARD_MS = 20 * 60e3;
const IDLE_MS = 30 * 60e3, SIT_MS = 60 * 60e3, FRESH_MS = 12e3, REPLACE_MS = 10 * 60e3, FLUSH_MS = 5000;
const PICS_MAX = 8, PICS_MS = 600e3; // how often a seat gets a round's puzzles again (a page that was reloaded), in how long
const DAY = 864e5, MAX_ROOMS = 500, MAX_OPEN = 3, MIN_MARK_MS = 200;
// What one client can make this store: rounds a room, rooms open and rounds started per address, and sets in all (a set is
// ~80 KB, SET_CHARS at most).
const CARD_DAYS = 365, MAX_CARDS = 20000; // a round's card is kept so long, and so many (~4 KB each at most): the latest
export const MAX_ROUNDS = 50, MAX_IP_ROOMS = 20, MAX_IP_STARTS = 120, MAX_SETS = 1000;
const BUSY = Symbol('busy');
const CODE = /^[\w-]{16}$/, PAGE = /^[\w-]{8,24}$/, TOKEN = /^([0-9a-z]{1,12}\.[\w-]{12})\.([\w-]{22})$/, MARKS = /^[01]{0,100}$/;
const b64 = (n) => crypto.randomBytes(n).toString('base64url');
const ones = (s) => s.split('1').length - 1;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v) => (Number.isFinite(v) ? v : 0);

export function createDuel(db, { kit, now = () => Date.now(), on = process.env.TINUE_CONTEST === '1' } = {}) {
  db.exec(`
CREATE TABLE IF NOT EXISTS duel_rooms (code TEXT PRIMARY KEY, state TEXT NOT NULL, open INTEGER NOT NULL, played INTEGER NOT NULL, created INTEGER NOT NULL, touched INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS duel_rooms_touched ON duel_rooms(open, touched);
CREATE TABLE IF NOT EXISTS duel_sets ( -- a round's puzzles as both players got them (frozen)
  code TEXT NOT NULL, round INTEGER NOT NULL, ts INTEGER NOT NULL, puzzles TEXT NOT NULL, PRIMARY KEY (code, round));
CREATE INDEX IF NOT EXISTS duel_sets_ts ON duel_sets(ts);
CREATE TABLE IF NOT EXISTS duel_results (
  code TEXT NOT NULL, round INTEGER NOT NULL, seat INTEGER NOT NULL,
  player TEXT NOT NULL,            -- 'u<users.id>' or 'g<gid>'
  score INTEGER NOT NULL, errors INTEGER NOT NULL, moves INTEGER, best_combo INTEGER, ms INTEGER, paused_ms INTEGER,
  over TEXT NOT NULL,              -- done | left
  marks TEXT NOT NULL,             -- "1101": solved or missed, in the set's order
  puzzle_ms TEXT, env TEXT, build INTEGER,
  flags TEXT,                      -- what looks off (shape, gap, fast, below, rewrite); never shown, nothing refused
  go_at INTEGER, began_at INTEGER, played_at INTEGER, ts INTEGER NOT NULL,
  PRIMARY KEY (code, round, seat));
CREATE TABLE IF NOT EXISTS duel_cards ( -- a final round, as its link shows it: { p: [players], r: [{ m, c, o, n?, t? }] } (cardOf)
  code TEXT NOT NULL, round INTEGER NOT NULL, ts INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (code, round));
CREATE INDEX IF NOT EXISTS duel_cards_ts ON duel_cards(ts);`);
  const q = {
    room: db.prepare('SELECT state FROM duel_rooms WHERE code = ?'),
    put: db.prepare('INSERT OR REPLACE INTO duel_rooms (code, state, open, played, created, touched) VALUES (?,?,?,?,?,?)'),
    putSet: db.prepare('INSERT OR REPLACE INTO duel_sets (code, round, ts, puzzles) VALUES (?,?,?,?)'),
    set: db.prepare('SELECT puzzles FROM duel_sets WHERE code = ? AND round = ?'),
    sets: db.prepare('SELECT puzzles FROM duel_sets WHERE code = ? ORDER BY round'),
    res: db.prepare('SELECT player, over, played_at, marks, flags, go_at FROM duel_results WHERE code = ? AND round = ? AND seat = ?'),
    putRes: db.prepare(`INSERT OR REPLACE INTO duel_results (code, round, seat, player, score, errors, moves, best_combo, ms, paused_ms, over, marks, puzzle_ms, env, build, flags, go_at, began_at, played_at, ts)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    user: db.prepare('SELECT id, name FROM users WHERE id = ?'),
    stale: db.prepare('SELECT code FROM duel_rooms WHERE open = 1 AND touched < ? LIMIT 200'),
    dropRooms: db.prepare('DELETE FROM duel_rooms WHERE code IN (SELECT code FROM duel_rooms WHERE open = 0 AND ((played = 0 AND touched < ?) OR touched < ?) LIMIT 200)'),
    dropSets: db.prepare('DELETE FROM duel_sets WHERE rowid IN (SELECT rowid FROM duel_sets WHERE ts < ? ORDER BY ts LIMIT 200)'),
    dropSet: db.prepare('DELETE FROM duel_sets WHERE code = ? AND round = ?'),
    putCard: db.prepare('INSERT INTO duel_cards (code, round, ts, data) VALUES (?,?,?,?) ON CONFLICT (code, round) DO UPDATE SET data = excluded.data'),
    card: db.prepare('SELECT round, data FROM duel_cards WHERE code = ? AND round = ?'),
    cards: db.prepare('SELECT round, data FROM duel_cards WHERE code = ? ORDER BY round'),
    dropCards: db.prepare('DELETE FROM duel_cards WHERE ts < ?'),
    moreCards: db.prepare('DELETE FROM duel_cards WHERE rowid IN (SELECT rowid FROM duel_cards ORDER BY ts DESC LIMIT -1 OFFSET ?)'),
    nSets: db.prepare('SELECT COUNT(*) n FROM duel_sets'),
  };
  const mac = (s) => crypto.createHmac('sha256', kit.key).update(s).digest('base64url').slice(0, 22);
  const seatToken = (room, i) => { const r = now().toString(36) + '.' + b64(9); return `${r}.${mac(`duel|${r}|${room.code}|${i}|${room.seats[i].k}`)}`; };
  // the seat a token is for (its index), or -1
  const seatIndex = (room, tok) => {
    const m = typeof tok === 'string' && tok.length <= 80 && TOKEN.exec(tok);
    if (!m) return -1;
    return room.seats.findIndex((s, i) => s && crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(mac(`duel|${m[1]}|${room.code}|${i}|${s.k}`))));
  };

  // ---------- rooms ----------
  const rooms = new Map();
  let writes = 0; // (counted for the tests)
  // (set: the puzzles, only while they are being handed out; used: ids earlier rounds had; dirty: not written yet; ip: the
  // address that made it, until a restart)
  const stateOf = ({ set, used, dirty, ip, kept, ...r }) => JSON.stringify(r);
  function put(room) { q.put.run(room.code, stateOf(room), room.phase === 'closed' ? 0 : 1, room.played ? 1 : 0, room.created, room.touched); writes++; room.dirty = false; }
  function save(room) { keepCard(room); try { put(room); } catch (e) { room.dirty = true; console.error('duel', e.message); } }
  function flush() {
    const list = [...rooms.values()].filter((r) => r.dirty);
    if (!list.length) return;
    try {
      db.exec('BEGIN');
      try { for (const r of list) put(r); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); for (const r of list) r.dirty = true; throw e; }
    } catch (e) { console.error('duel flush', e.message); }
  }
  function read(code) {
    const row = q.room.get(code);
    if (!row) return null;
    try { return JSON.parse(row.state); } catch { return null; }
  }
  function usedOf(room) {
    if (!room.used) { room.used = new Set(); for (const r of q.sets.all(room.code)) try { for (const p of JSON.parse(r.puzzles)) room.used.add(p.id); } catch {} }
    return room.used;
  }
  // From the database after a restart (or an eviction): its players get the benefit of the doubt, as if just heard from.
  // BUSY: it is there, but there is no space for it now (not "gone": the caller asks again).
  function load(code) {
    const room = read(code);
    if (!room) return null;
    const t = now();
    if (room.phase !== 'closed') for (const s of room.seats) if (s && t - room.touched < IDLE_MS) s.seen = t;
    // (a round that outlasted the time this server was down is only quiet: a result waiting to be sent counts still)
    if (room.phase === 'run' && t > room.goAt + HARD_MS) for (const s of room.seats) if (s?.run && !s.run.over) over(s.run, 'left', t, true);
    if (!makeRoom()) return BUSY;
    rooms.set(code, room);
    return room;
  }
  function makeRoom() {
    if (rooms.size < MAX_ROOMS) return true;
    flush();
    const t = now();
    for (const r of [...rooms.values()].sort((a, b) => a.touched - b.touched)) {
      if (rooms.size < MAX_ROOMS) break;
      if (!r.dirty && (r.phase === 'closed' || t - r.touched > FREE_MS)) rooms.delete(r.code);
    }
    return rooms.size < MAX_ROOMS;
  }
  const newSeat = (player, page, t, round) => ({ k: b64(9), from: round + 1, player, page, n: 0, seen: t, hidden: false, ready: false, board: false, rtt: 0, have: 0, gone: false, run: null });
  const phase = (room, p, t) => { room.phase = p; room.since = t; };
  const unready = (room) => { room.ep++; for (const s of room.seats) if (s) s.ready = false; };
  function close(room, why, t) { phase(room, 'closed', t); room.why = why; room.set = null; save(room); }
  function free(room, i, t, k = 'left') {
    room.note = { k, player: room.seats[i].player };
    room.seats[i] = null;
    room.owner = 1 - i; // (whoever is left has the room now)
    dropSet(room);
    room.set = null; room.goAt = null;
    unready(room);
    for (const s of room.seats) if (s) s.run = null;
    phase(room, 'wait', t); save(room);
  }

  // A round that never began (the load failed, or a player left before go): its puzzles aren't kept.
  function dropSet(room) { if (room.phase === 'load' || room.phase === 'run') try { q.dropSet.run(room.code, room.round); writes++; } catch (e) { console.error('duel set', e.message); } }
  const starts = new Map(); // per address: { n, reset }, an hour each
  function mayStart(ip, t) {
    let w = starts.get(ip);
    if (!w || t >= w.reset) { if (starts.size >= 5000) for (const [k, x] of starts) if (t >= x.reset) starts.delete(k); starts.set(ip, w = { n: 0, reset: t + 3600e3 }); }
    if (w.n >= MAX_IP_STARTS) return false;
    if (q.nSets.get().n >= MAX_SETS) { q.dropSets.run(t - 3600e3); if (q.nSets.get().n >= MAX_SETS) return false; }
    w.n++;
    return true;
  }
  // Both ready: a fresh set, frozen as both will get it.
  function start(room, t, ip) {
    if (room.round >= MAX_ROUNDS) { unready(room); return close(room, 'rounds', t); }
    if (!mayStart(ip, t)) { unready(room); room.note = { k: 'busy' }; return save(room); }
    // (earlier rounds' puzzles are left out as a run's earlier pages are, and no more of them than its request may)
    const used = usedOf(room), draw = (no) => planRun(kit.pool(), 'rush', 0, SET_LEN, no).map((r) => kit.runPuzzle(r.id)).filter(Boolean);
    let set = draw([...used].slice(-MAX_PUZZLES));
    if (set.length < 20) set = draw([]); // (more rounds than the pool has puzzles for)
    while (set.length > 1 && JSON.stringify(set).length > SET_CHARS) set.length = Math.floor(set.length * 0.8);
    unready(room);
    if (!set.length) { room.note = { k: 'empty' }; return save(room); }
    keepCard(room, true); // (the last one, as it stands: from here on it is over for both)
    room.round++; room.note = null; room.goAt = null;
    q.putSet.run(room.code, room.round, t, JSON.stringify(set)); writes++;
    for (const p of set) used.add(p.id);
    room.set = set; room.ids = set.map((p) => p.id);
    for (const s of room.seats) { s.run = null; s.have = 0; s.gone = false; }
    phase(room, 'load', t); save(room);
  }
  function setOf(room, round) { const r = q.set.get(room.code, round); try { return r ? JSON.parse(r.puzzles) : null; } catch { return null; } }

  const silent = (s, t) => t - s.seen;
  const ownerOf = (room) => room.owner ?? 0;
  const waiting = (room) => room.phase === 'lobby' || room.phase === 'done';
  // Everything time brings about, done when the room is next looked at (a poll, or the tick).
  function settle(room, t) {
    if (room.phase === 'closed') return;
    if (t - room.touched > IDLE_MS || (room.phase === 'wait' && t - room.since > IDLE_MS) || (waiting(room) && t - room.since > SIT_MS)) {
      if (room.phase === 'run') { for (const s of room.seats) if (s?.run && !s.run.over) over(s.run, 'left', t, true); ended(room, t); }
      return close(room, 'idle', t);
    }
    const [a, b] = room.seats;
    if (room.phase === 'wait' || waiting(room)) for (const s of room.seats) if (s && silent(s, t) > LEFT_MS && (s.ready || s.board)) { s.ready = s.board = false; room.dirty = true; }
    const other = 1 - ownerOf(room); // (the owner may be off sending the link)
    if (room.phase === 'lobby' && silent(room.seats[other], t) > FREE_MS) return free(room, other, t);
    if (room.phase === 'load') {
      if (a.have === room.round && b.have === room.round) {
        room.goAt = t + COUNT_MS + Math.round(clamp(1.5 * Math.max(a.rtt, b.rtt) + 600, 600, 5000));
        for (const s of room.seats) s.run = { page: s.page, began: null, marks: '', combo: 0, left: RUSH_MS, leftAt: room.goAt, paused: false, over: null, auto: false, endedAt: null, final: false };
        room.set = null; room.played = true;
        phase(room, 'run', t); return save(room);
      }
      if (t - room.since > LOAD_MS) {
        const who = [a, b].find((s) => s.have !== room.round);
        room.note = { k: 'lost', player: who.player }; dropSet(room); room.set = null;
        for (const s of room.seats) s.run = null;
        unready(room); phase(room, 'lobby', t); return save(room);
      }
    }
    if (room.phase === 'run' && t >= room.goAt) {
      let changed = false;
      for (const s of room.seats) {
        const r = s.run;
        if (r.over === 'done' || (r.over && (!r.auto || t > room.goAt + HARD_MS))) continue;
        // (final: far past any run, or a page that is here and hasn't begun: poll; else it is only silence, or a run
        // nobody has heard of yet, and a poll undoes it)
        if (t > room.goAt + HARD_MS) { over(r, 'left', t, false); changed = true; }
        else if (!r.over && (silent(s, t) > LEFT_MS || (r.began == null && t > room.goAt + LATE_MS))) { over(r, 'left', t, true); changed = true; }
      }
      if (changed || room.seats.every((s) => s.run.over)) { ended(room, t); save(room); }
    }
  }
  // A finished run's timing has an end: the page's own, or what the room can tell.
  function sealed(room, r, at = r.endedAt) { if (r.timing && r.timing.e == null) r.timing.e = endOf(r.timing, Math.max(0, at - room.goAt)); }
  // The run's page is gone for good: left, final, ended when it was last heard of. Its player may see the whole result.
  function quit(room, i, t) {
    const r = room.seats[i].run;
    if (room.phase !== 'run' && room.phase !== 'done' || !r || r.over === 'done' || (r.over && !r.auto)) return;
    over(r, 'left', t, false); sealed(room, r, r.leftAt);
    ended(room, t); save(room);
  }
  // Another page of this player has the seat: the run's own, quiet for LEFT_MS, isn't waited for.
  const replaced = (room, i, page, t) => { const s = room.seats[i]; if (s.page === page && s.run?.over && s.run.page !== page) quit(room, i, t); };
  // A fresh page knows that the one playing is gone (the same browser's: duel.js). Before the run: as that one's leave.
  // The seat is its only while it is still the dead page's: of two fresh pages the later keeps it.
  function buried(room, i, dead, page, t) {
    const s = room.seats[i], r = s.run;
    if (typeof dead !== 'string' || dead === page || dead !== (r ?? s).page || r?.over === 'done') return;
    if (room.phase === 'load' || (room.phase === 'run' && t < room.goAt && room.seats.every((x) => x.run.began == null))) { if (on) free(room, i, t); }
    else if (r) { quit(room, i, t); if (s.page === dead) { s.page = page; s.n = 0; s.ready = s.board = false; s.seen = t; } }
  }
  function over(r, how, t, auto) { if (r.over !== how) r.endedAt = t; r.over = how; r.auto = auto; r.paused = false; }
  // Both runs over: the round is done, and each has its row (from progress where no result came yet).
  function ended(room, t) {
    if (room.phase !== 'run' || room.seats.some((s) => !s?.run?.over)) return;
    phase(room, 'done', t); room.doneAt = t;
    room.seats.forEach((s, i) => { if (!s.run.final && !s.run.stored) row(room, i, {}, t); });
  }
  function row(room, i, x, t) {
    const s = room.seats[i], r = s.run, marks = x.marks ?? r.marks;
    try {
      q.putRes.run(room.code, room.round, i, s.player, ones(marks), marks.length - ones(marks), x.moves ?? null, x.combo ?? r.combo, x.ms ?? null, x.paused ?? null, r.over === 'left' && !x.done ? 'left' : 'done', marks,
        x.puzzleMs ?? null, x.env ?? null, x.build ?? null, (x.flags ?? (r.rewrite ? 'rewrite' : null)) || null, room.goAt, r.began, x.playedAt ?? null, t); writes++;
    } catch (e) { console.error('duel result', e.message); }
  }

  // ---------- cards ----------
  // May both runs of the round be seen by anyone: as view's `both`, and (as nobody who looks here is made final by it) a run
  // only called left for silence has had its time to come back.
  const finalOf = (room, t) => (room.phase === 'done' ? room.seats.every((s) => s?.run && !maybeOn(room, s.run, t) && !(s.run.over === 'left' && s.run.auto && t - (room.doneAt ?? t) < REPLACE_MS)) : room.phase === 'closed' && room.seats.every((s) => s?.run?.over));
  const cardOf = (room) => ({ p: room.seats.map((s) => s.player), r: room.seats.map(({ run: r }) => ({ m: r.marks, c: r.combo, o: r.over, ...(r.over === 'left' && r.began == null ? { n: 1 } : {}), ...(r.timing?.t.length === r.marks.length ? { t: endless(room, r) } : {}) })) });
  function keepCard(room, over = false) {
    if (!(over ? room.phase === 'done' && room.seats.every((s) => s?.run?.over) : finalOf(room, now()))) return;
    const data = JSON.stringify(cardOf(room)), was = room.round + data;
    if (room.kept === was) return;
    try { q.putCard.run(room.code, room.round, now(), data); room.kept = was; } catch (e) { console.error('duel card', e.message); }
  }
  const runOf = (x) => ({ marks: x.m, combo: x.c, over: x.o, score: ones(x.m), errors: x.m.length - ones(x.m), ...(x.n ? { never: true } : {}), ...(x.t ? { timing: x.t } : {}) });
  // A duel as anyone with its link may see it (duel-card.js): { state: 'wait' | 'on' | 'final', names, open: is there a room to go
  // to, rounds: [the first's, the second's, draws], and final: round, runs, live: does the duel's page have this round's result }, or null. Nothing is loaded, settled or written.
  function glance(code, round = null) {
    const t = now(), room = rooms.get(code) ?? read(code), here = room?.round >= 1 && finalOf(room, t) ? { round: room.round, ...cardOf(room) } : null;
    const list = q.cards.all(code).map((r) => { try { return { round: r.round, ...JSON.parse(r.data) }; } catch { return null; } }).filter((c) => c?.p && c.r && !(here && c.round === here.round));
    if (here) list.push(here);
    const idle = !room || room.phase === 'closed' || t - room.touched > IDLE_MS, open = !!room && !idle && on;
    const name = (p) => nameOf(p) ?? 'Guest';
    const tally = (p, top) => { const n = [0, 0, 0]; for (const c of list) if (c.round <= top && p.every((x, i) => sameAs(x, c.p[i]))) { const w = outcome(...c.r.map(runOf)).win; n[w > 0 ? 0 : w < 0 ? 1 : 2]++; } return n; };
    const final = (c) => c && { state: 'final', code, open, live: here?.round === c.round, round: c.round, names: c.p.map(name), runs: c.r.map(runOf), rounds: tally(c.p, c.round) };
    if (round != null) { const c = list.find((x) => x.round === round); if (c) return final(c); if (room?.round !== round) return null; }
    if (idle || (room.phase === 'done' && here)) return final(list.at(-1)) ?? null;
    const p = room.seats.map((s) => s?.player ?? null);
    if (p.every(Boolean)) return open || room.phase === 'run' ? { state: 'on', code, open, names: p.map(name), rounds: tally(p, Infinity) } : null;
    const one = p.find(Boolean);
    return open && one ? { state: 'wait', code, open, names: [name(one), null] } : null;
  }

  // ---------- players ----------
  const sameAs = (a, b) => !!a && !!b && kit.resolve(a).key === kit.resolve(b).key;
  const nameOf = (player) => (player[0] === 'u' ? q.user.get(+player.slice(1))?.name ?? null : null);
  const callerOf = (user, b) => (user ? 'u' + user.id : typeof b.guest?.gid === 'string' && GID_RE.test(b.guest.gid) ? 'g' + b.guest.gid : null);
  // A seat's own token, whoever is signed in: a guest who has signed in since becomes that account (one player still);
  // another named account than the seat's is refused.
  function claim(room, i, user) {
    const s = room.seats[i];
    if (!user) return true;
    const me = 'u' + user.id;
    if (s.player === me) return true;
    if (nameOf(s.player) != null) return user.name == null || sameAs(s.player, me);
    const o = room.seats[1 - i];
    if (!sameAs(o?.player, me)) { s.player = me; room.dirty = true; }
    else if (s.twin !== o.k) { s.twin = o.k; room.dirty = true; } // (one player in both: this seat's runs don't count as Rush runs)
    return true;
  }

  // Whose seat a caller's is without its token. A browser id alone is no credential for a named account: signed out, it
  // has only the seats it took as a guest.
  const holds = (s, me) => !!s && (s.player === me || ((me[0] === 'u' || nameOf(s.player) == null) && sameAs(s.player, me)));

  // ---------- answers ----------
  // A run called left for silence that may still be going, out of reach: the clock it last had, and a minute for bonuses
  // and engine pauses. Until then a result is provisional, without the marks and the puzzles.
  const couldEnd = (room, r) => (r.began == null ? room.goAt + LATE_MS + RUSH_MS : r.leftAt + r.left) + 60e3;
  const maybeOn = (room, r, t) => r.over === 'left' && r.auto && t < couldEnd(room, r);
  const here = (s, t) => { const d = silent(s, t); return s.gone ? 'gone' : d > LEFT_MS ? 'away' : d > (s.hidden ? LOST_HIDDEN_MS : LOST_MS) ? 'lost' : 'on'; };
  function view(room, i, page, t, pics = null) {
    const ended = room.phase === 'done' || (room.phase === 'closed' && room.seats.every((s) => s?.run?.over)), mine = room.seats[i];
    const both = ended && (room.phase === 'closed' || !room.seats.some((s) => maybeOn(room, s.run, t)));
    if (both && mine.run.auto) { mine.run.auto = false; room.dirty = true; } // (it has seen the other's puzzles: final)
    const out = { now: t, code: room.code, phase: room.phase, round: room.round, ep: room.ep, me: i, host: i === ownerOf(room), ...(ended && !both ? { prov: true } : {}), ...(on ? {} : { off: true }), ...(room.why ? { why: room.why } : {}),
      ...(room.note ? { note: { k: room.note.k, ...(room.note.player ? { name: nameOf(room.note.player) } : {}) } } : {}),
      ...(mine.page !== page ? { elsewhere: true } : {}), ...(room.phase === 'run' ? { goAt: room.goAt } : {}) };
    out.seats = room.seats.map((s) => s && { name: nameOf(s.player), here: here(s, t), board: s.board, ready: s.ready, ...(s.run ? { run: runView(room, s.run, both, t) } : {}) });
    if (both && room.ids) out.ids = room.ids.slice(0, Math.max(...room.seats.map((s) => s.run.marks.length)));
    // (until then: their own run and its puzzles, nothing of the other's; not in seats and ids, or an older page would draw it)
    if (ended && !both && room.ids) { const { combo, marks, timing } = runView(room, mine.run, true, t); out.own = { combo, marks, ...(timing ? { timing } : {}), ids: room.ids.slice(0, marks.length) }; }
    if (mine.run?.page === page && mine.run.over === 'left' && !mine.run.auto) out.out = true; // (this page's run was ended: it counts no more)
    const ids = out.ids ?? out.own?.ids;
    // (the round's puzzles as both had them, for the result's pictures after a reload: only with the ids, and only so far)
    if (ids && pics === room.round) {
      if (!(mine.pics?.r === room.round && t - mine.pics.at < PICS_MS)) mine.pics = { r: room.round, n: 0, at: t };
      mine.pics.n++;
    }
    if (ids && pics === room.round && mine.pics.n <= PICS_MAX) {
      out.pics = setOf(room, room.round)?.slice(0, ids.length) ?? [];
    }
    if (room.phase === 'load' && mine.page === page && mine.have !== room.round) out.set = (room.set ||= setOf(room, room.round));
    return out;
  }
  // (a run left has its end where it was last heard of; not kept, as a late result may say another)
  const endless = (room, r) => (r.over === 'left' && r.timing.e == null ? { ...r.timing, e: endOf(r.timing, Math.max(0, r.leftAt - room.goAt)) } : r.timing);
  const runView = (room, r, both, t) => ({ began: r.began != null, score: ones(r.marks), errors: r.marks.length - ones(r.marks), paused: r.paused, over: r.over, ...(r.over === 'left' && r.began == null ? { never: true } : {}),
    left: Math.round(r.over ? r.left : r.paused || r.began == null ? r.left : Math.max(0, r.left - (t - r.leftAt))), ...(both ? { combo: r.combo, marks: r.marks, ...(r.timing?.t.length === r.marks.length ? { timing: endless(room, r) } : {}) } : {}) });

  // Progress as a page reports it: only its own run's, only ever further along.
  function progress(room, i, p, page, t) {
    const s = room.seats[i], r = s.run;
    if (!p || typeof p !== 'object' || !r || (room.phase !== 'run' && room.phase !== 'done' && !(room.phase === 'closed' && p.end === true)) || p.round !== room.round || page !== r.page || p.began !== true) return;
    if (r.over === 'done' || (r.over && !r.auto) || t < room.goAt - 5000) return;
    // (first heard of late: taken if the run itself began in time, 10 s for the answer that lets it begin on its way)
    if (r.began == null && t > room.goAt + LATE_MS && !(Number.isFinite(p.age) && p.age >= 0 && t - p.age <= room.goAt + LATE_MS + 10e3)) return;
    if (r.began == null) { r.began = t; r.leftAt = t; }
    const m = p.marks;
    if (typeof m === 'string' && MARKS.test(m) && m.length <= room.ids.length && m.length >= r.marks.length && m.length <= Math.max(0, t - room.goAt + 5000) / MIN_MARK_MS) {
      if (m.startsWith(r.marks)) r.marks = m; else r.rewrite = true;
      if (r.marks === m) r.timing = cleanTiming(p.timing, m, t - room.goAt + 5000) ?? (r.timing?.t.length === m.length ? r.timing : null);
    }
    r.combo = Math.max(r.combo, clamp(Math.round(num(p.combo)), 0, 20000));
    r.left = Math.round(clamp(num(p.left), 0, clockMax(r.marks.length)));
    r.leftAt = t; r.paused = p.paused === true;
    if (r.over) { r.over = null; r.auto = false; r.endedAt = null; if (room.phase === 'done') { unready(room); phase(room, 'run', t); } } // (it was only quiet)
    if (p.gone === true) over(r, 'left', t, false); // (a dead board: said with every poll, as its leave may be lost)
    else if (p.end === true) { over(r, 'done', t, false); sealed(room, r); }
    room.dirty = true;
    if (r.over) { ended(room, t); save(room); }
  }

  // ---------- routes ----------
  async function handle(req, res, url, route, { user, body, json, refuse, ip }) {
    if (route === 'POST /api/rush/duel/result') return result(res, { user, body: await body(req), json, refuse, ip });
    if (route !== 'POST /api/rush/duel') return false;
    let b;
    try { b = await body(req); } catch (e) { if (on) throw e; return false; }
    const t = now(), op = b.op, page = typeof b.page === 'string' && PAGE.test(b.page) ? b.page : null;
    const bad = (code, error) => (json(res, code, { error }), true);
    if (op === 'create') {
      if (!on) return false;
      const me = callerOf(user, b);
      if (!me || !page) return bad(400, 'no player');
      if (refuse('dueljoin:' + ip, 60, 60e3)) return true;
      const mine = [...rooms.values()].filter((r) => r.phase !== 'closed' && r.seats.some((s) => s && !s.gone && holds(s, me)));
      if (typeof b.code === 'string' && CODE.test(b.code) && !rooms.has(b.code)) { const r = load(b.code); if (r && r !== BUSY && r.phase !== 'closed' && r.seats.some((s) => s && !s.gone && holds(s, me))) mine.push(r); } // (its last one, from before a restart)
      for (const r of mine) settle(r, t);
      // One's own room again: where a friend is already, else one still waiting. (They were off sending the link.)
      const friend = (r) => r.phase === 'lobby' && r.seats.some((s) => s && !holds(s, me) && silent(s, t) < FREE_MS);
      let room = mine.find(friend) || mine.find((r) => r.phase === 'wait');
      if (!room) {
        if (refuse('duelnew:' + ip, 30, 600e3) || refuse('duelnew:' + me, 10, 600e3)) return true;
        const open = mine.filter((r) => r.phase !== 'closed').sort((a, c) => a.touched - c.touched);
        if (open.length >= MAX_OPEN) { const old = open.find((r) => r.phase === 'done' || r.phase === 'lobby'); if (!old) return bad(429, 'busy'); close(old, 'idle', t); }
        let here_ = 0;
        for (const r of rooms.values()) if (r.ip === ip && r.phase !== 'closed') here_++;
        if (here_ >= MAX_IP_ROOMS) return bad(429, 'busy');
        if (!makeRoom()) return bad(503, 'busy');
        room = { code: b64(12), round: 0, ep: 0, phase: 'wait', since: t, goAt: null, seats: [newSeat(me, page, t, 0), null], created: t, touched: t, played: false, note: null, owner: 0, ip };
        rooms.set(room.code, room); save(room);
      }
      const i = room.seats.findIndex((s) => holds(s, me)), s = room.seats[i];
      if (s.page !== page) { s.page = page; s.n = 0; }
      s.seen = room.touched = t; s.hidden = s.ready = s.board = false;
      return json(res, 200, { seat: seatToken(room, i), ...view(room, i, page, t) }), true;
    }
    if (!['join', 'poll', 'leave'].includes(op)) return on ? bad(400, 'op') : false;
    // A code not in memory costs a lookup: those are counted (a room known here never is).
    const code = typeof b.code === 'string' && CODE.test(b.code) ? b.code : null;
    let room = code && rooms.get(code);
    if (!room) {
      if (!on && typeof b.seat !== 'string') return false;
      if (refuse('dueljoin:' + ip, 60, 60e3)) return true;
      room = code && load(code);
      if (room === BUSY) return bad(503, 'busy');
      if (!room) return on ? bad(404, 'gone') : false;
    }
    settle(room, t);
    let i = seatIndex(room, b.seat);
    // (a leave is its page's word, whoever the request comes from: a beacon carries no Authorization, perhaps another's cookie)
    if (i >= 0 && op !== 'leave' && !claim(room, i, user)) i = -1;

    if (op === 'join') {
      if (!on && i < 0) return false;
      if (refuse('dueljoin:' + ip, 60, 60e3)) return true;
      const me = callerOf(user, b);
      if (!page || (i < 0 && !me)) return bad(400, 'no player');
      if (i < 0) i = room.seats.findIndex((s) => holds(s, me));
      if (i >= 0) { buried(room, i, b.dead, page, t); if (!room.seats[i]) i = -1; }
      if (i < 0 && !me) return bad(403, 'seat');
      if (room.phase === 'closed') return i >= 0 && room.played ? (json(res, 200, { seat: seatToken(room, i), ...view(room, i, page, t) }), true) : bad(404, 'gone');
      if (i < 0) {
        i = room.seats.findIndex((s) => !s);
        if (i < 0) return bad(409, 'full');
        room.seats[i] = newSeat(me, page, t, room.round); room.note = null;
        if (room.seats.every(Boolean)) { unready(room); phase(room, 'lobby', t); }
        room.touched = t; save(room);
      } else {
        const s = room.seats[i], busy = (room.phase === 'load' || room.phase === 'run') && !s.run?.over;
        if (!busy || s.page === page) { if (s.page !== page) { s.page = page; s.n = 0; } if (!busy) s.ready = s.board = false; s.seen = room.touched = t; s.hidden = false; if (s.gone) { s.gone = false; save(room); } }
        replaced(room, i, page, t);
      }
      return json(res, 200, { seat: seatToken(room, i), ...view(room, i, page, t) }), true;
    }

    if (i < 0) { if (refuse('dueljoin:' + ip, 60, 60e3)) return true; return room.phase === 'closed' ? bad(404, room.why === 'cancelled' ? 'cancelled' : 'gone') : bad(403, 'seat'); }
    if (refuse('duelpoll:' + room.code + i, 240, 60e3)) return true;
    const s = room.seats[i];
    if (!page) return bad(400, 'page');

    if (op === 'leave') {
      const quiet = room.phase === 'done' && s.run?.page === page && s.run.over === 'left' && s.run.auto; // (the round was over without it)
      if (s.page !== page && !(room.phase === 'run' && s.run?.page === page) && !quiet || (b.p && b.p.round !== room.round)) return json(res, 200, { ok: true }), true;
      if (room.phase === 'wait' || (room.phase === 'lobby' && i === ownerOf(room))) close(room, 'cancelled', t);
      else if (room.phase === 'lobby' || room.phase === 'load' || (room.phase === 'run' && t < room.goAt && room.seats.every((x) => x.run.began == null))) free(room, i, t);
      else if (room.phase === 'run' || quiet) {
        progress(room, i, b.p, page, t);
        if (s.run.over !== 'done') quit(room, i, t);
        if (quiet && s.page === page) s.gone = true;
        ended(room, t); save(room);
      } else if (room.phase === 'done') { s.gone = true; s.ready = false; save(room); }
      return json(res, 200, { ok: true }), true;
    }

    // poll. Another page than the seat's: told so, unless that one has gone quiet and isn't in the middle of a run.
    if (s.page !== page) {
      const busy = (room.phase === 'load' || room.phase === 'run') && !s.run?.over;
      if (!busy && silent(s, t) > LOST_MS) { s.page = page; s.n = 0; s.ready = s.board = false; }
      buried(room, i, b.dead, page, t);
      if (!room.seats[i]) return bad(403, 'seat'); // (given up as its page would have: it joins again)
    }
    replaced(room, i, page, t);
    if (s.page === page && room.phase !== 'closed') {
      const n = Number.isInteger(b.n) ? b.n : 0, latest = n > s.n;
      s.seen = t; s.gone = false;
      if (t - room.touched > 60e3) room.dirty = true;
      room.touched = t;
      if (latest) { // (a delayed poll says nothing about now)
        s.n = n; s.hidden = b.hidden === true; s.board = b.board === true;
        if (Number.isFinite(b.rtt)) s.rtt = clamp(Math.round(b.rtt), 0, 10e3);
        if (waiting(room) && b.ep === room.ep && typeof b.ready === 'boolean') s.ready = b.ready && s.board;
        if (room.phase === 'load' && b.have === room.round) s.have = room.round;
      }
      progress(room, i, b.p, page, t);
      const r = s.run;
      if (latest && b.quit === room.round && r?.page === page && t >= room.goAt) quit(room, i, t); // (its page is here, and plays nothing: its leave was lost)
      if ((room.phase === 'run' || room.phase === 'done') && t >= room.goAt && r && r.began == null && r.page === page && (!r.over || r.auto)) {
        if (t > room.goAt + LATE_MS) { over(r, 'left', t, false); ended(room, t); save(room); } // (here, and not begun: too late now)
        else if (r.over) { over(r, null, null, false); if (room.phase === 'done') { unready(room); phase(room, 'run', t); } room.dirty = true; } // (back in time to begin)
      }
      if (room.phase === 'load') settle(room, t);
      else if (waiting(room) && on && room.seats.every((x) => x && x.ready && !x.hidden && !x.gone && silent(x, t) < FRESH_MS)) start(room, t, ip);
    }
    else if (s.page === page) progress(room, i, b.p, page, t); // (closed while nobody could reach it: a run that ended meanwhile is finished, its result to come)
    res.quiet = true; // (server.js: no access-log line; one a second per player would rotate it away)
    return json(res, 200, view(room, i, page, t, b.pics)), true;
  }

  // A finished run. Whatever is off about it is flagged, never refused: only an unknown room, seat or round is (its
  // puzzles are kept 2 days).
  function result(res, { user, body: b, json, refuse, ip }) {
    const bad = () => (json(res, 400, { error: 'bad run' }), true), t = now();
    const code = typeof b.code === 'string' && CODE.test(b.code) ? b.code : null;
    let room = code && rooms.get(code);
    if (!room) { if (refuse('dueljoin:' + ip, 60, 60e3)) return true; room = code && load(code); }
    if (room === BUSY) return json(res, 503, { error: 'busy' }), true;
    if (!room) return bad();
    settle(room, t);
    const i = seatIndex(room, b.seat);
    if (i < 0) { if (refuse('dueljoin:' + ip, 60, 60e3)) return true; return bad(); }
    if (refuse('duelres:' + room.code + i, 20, 600e3)) return true;
    const round = b.round;
    if (!Number.isInteger(round) || round < 1 || round > room.round) return bad();
    const had = q.res.get(room.code, round, i), now_ = round === room.round, s = room.seats[i], r = now_ ? s.run : null;
    // An earlier round is its own player's: not of whoever has the seat since. (from: none on a seat from before it was kept)
    if (!now_ && (s.from == null ? !sameAs(had?.player, s.player) : round < s.from)) return bad();
    if (had?.played_at != null) return json(res, 200, { id: round }), true; // (sent before: the first stands, with its flags)
    if (now_ && (!r || r.began == null && t < room.goAt)) return bad(); // (no run of it was started)
    const goAt = now_ ? room.goAt : had?.go_at ?? null, was = now_ ? r.over === 'left' && !r.auto : had?.over !== 'done'; // (was: final as left)
    const set = setOf(room, round);
    if (!set) return bad();
    const ids = set.map((p) => p.id), byId = new Map(set.map((p) => [p.id, p]));
    let clean = null;
    try { clean = cleanRun({ ...b, mode: 'rush', size: 6, abandoned: undefined }, (id) => byId.has(id), ids, (id) => byId.get(id)); } catch {}
    const flags = [];
    const list = clean ? clean.rows : lenient(b.puzzles, ids);
    const marks = list.filter((x) => !x.unfinished).map((x) => (x.solved ? '1' : '0')).join('');
    if (!clean) flags.push('shape');
    if (list.some((x, k) => x.id !== ids[k])) flags.push('gap');
    const prior = r?.marks ?? had?.marks ?? '';
    if (prior && !marks.startsWith(prior)) flags.push(ones(marks) < ones(prior) ? 'below' : 'rewrite');
    if ((r?.rewrite || (!now_ && had?.flags?.includes('rewrite'))) && !flags.includes('rewrite')) flags.push('rewrite');
    const can = goAt != null ? Math.max(0, t - goAt + 5000) / MIN_MARK_MS : 100; // (as progress: marks by now)
    if (goAt != null && (marks.length > can || (clean && t < goAt + (clean.ms - clean.paused) - 5000))) flags.push('fast');
    const x = { done: true, marks: !clean && prior.length > marks.length ? prior : marks, combo: clean ? clean.bestCombo : r?.combo ?? 0, moves: clean?.moves, ms: clean?.ms, paused: clean?.paused,
      puzzleMs: JSON.stringify(list.map((p) => p.ms)), env: clean ? JSON.stringify(clean.env) : null, build: clean?.build || null, flags: flags.join(','), playedAt: Math.min(t, Math.round(num(clean?.playedAt ?? t))) };
    // A Rush run too, if the solo rules take it. (Before the duel's own row: a repeat after a failure between the two counts
    // it still, and only once. The clock ran from go: real time since is at least the run's, and all its puzzles are in it.)
    const me = user ? 'u' + user.id : null, as = sameAs(s.player, me) ? me : s.player, o = room.seats[1 - i];
    const twin = (o && s.twin === o.k) || (as !== me && sameAs(now_ ? o?.player : q.res.get(room.code, round, 1 - i)?.player, me)); // (whoever posts it has the other seat)
    const counted = clean && !flags.length && !was && !twin && goAt != null && t >= goAt + clean.ms - 5000 && clean.rows.reduce((n, p) => n + p.ms, 0) <= clean.ms + clean.rows.length
      && b.mode === 'rush' && b.size === 6 && (b.abandoned ?? false) === false
      ? kit.keepDuel(clean, { code: room.code, round, seat: i, player: as, goAt, pausedMs: b.paused == null ? null : clean.paused }) : null;
    const answer = { id: round, ...(counted && (me ? as === me : as[0] === 'g') ? { best: counted.best, newBest: counted.newBest } : {}) };
    if (!now_) { // an earlier round's, late: its row only
      db.prepare(`UPDATE duel_results SET over = 'done', marks = ?, score = ?, errors = ?, moves = ?, best_combo = ?, ms = ?, paused_ms = ?, puzzle_ms = ?, env = ?, build = ?, flags = ?, played_at = ?, ts = ? WHERE code = ? AND round = ? AND seat = ?`)
        .run(x.marks, ones(x.marks), x.marks.length - ones(x.marks), x.moves ?? null, x.combo, x.ms ?? null, x.paused ?? null, x.puzzleMs, x.env, x.build, x.flags || null, x.playedAt, t, room.code, round, i);
      try { // (its card too)
        const c = JSON.parse(q.card.get(room.code, round)?.data ?? 'null');
        if (c?.r?.[i]) { const tm = cleanTiming(b.timing, x.marks); c.r[i] = { m: x.marks, c: x.combo, o: 'done', ...(tm ? { t: { ...tm, e: tm.e ?? endOf(tm, Infinity) } } : {}) }; q.putCard.run(room.code, round, t, JSON.stringify(c)); }
      } catch (e) { console.error('duel card', e.message); }
      return json(res, 200, answer), true;
    }
    // Shown too, in place of "left", unless the player said they were leaving or the round was over long ago.
    const shown = !r.over || r.over === 'done' || (r.auto && (room.phase === 'run' || t - (room.doneAt ?? t) < REPLACE_MS));
    if (shown) { const at = r.over === 'left' ? Math.min(t, couldEnd(room, r)) : r.endedAt ?? t; if (r.began == null) r.began = t; if (x.marks.length <= can) { r.timing = late(room, r, b.timing, x.marks, t) ?? (r.marks === x.marks ? r.timing : null); r.marks = x.marks; r.combo = x.combo; } r.final = true; over(r, 'done', t, false); sealed(room, r, at); r.left = 0; }
    else r.stored = true; // (kept as posted: not written over when the round ends)
    row(room, i, shown ? x : { ...x, done: false }, t);
    ended(room, t); save(room);
    return json(res, 200, answer), true;
  }
  // A result's timing: nothing in it is past the run's end; of a run called left for silence, past when it can have ended
  // (what it earned out of reach is added to the clock it last had).
  function late(room, r, timing, marks, t) {
    const tm = cleanTiming(timing, marks, (r.over === 'done' ? r.endedAt : t) - room.goAt + 5000);
    if (!tm || r.over !== 'left') return tm;
    const top = couldEnd(room, r) - room.goAt + gainsOf(tm, r.marks.length);
    if ((tm.t.at(-1)?.[0] ?? tm.s) > top) return null;
    return { ...tm, e: tm.e == null ? null : Math.min(tm.e, Math.floor(top)) };
  }
  // What can be read of a result whose shape was off: its puzzles, in the set's order.
  function lenient(puzzles, ids) {
    const out = [];
    let at = -1;
    for (const p of Array.isArray(puzzles) ? puzzles.slice(0, ids.length) : []) {
      const k = ids.indexOf(p?.id, at + 1);
      if (k < 0 || typeof p.solved !== 'boolean') break;
      at = k; out.push({ id: p.id, solved: p.solved, unfinished: p.unfinished === true, ms: clamp(Math.round(num(p.ms)), 0, 3600e3) });
    }
    return out;
  }

  // ---------- housekeeping ----------
  function sweep() {
    const t = now();
    for (const { code } of q.stale.all(t - IDLE_MS)) {
      const room = rooms.get(code) || read(code);
      if (room) { settle(room, t); if (room.phase !== 'closed') close(room, 'idle', t); }
    }
    q.dropRooms.run(t - DAY, t - 30 * DAY);
    for (let k = 0; k < 5 && q.dropSets.run(t - 2 * DAY).changes; k++);
    q.dropCards.run(t - CARD_DAYS * DAY); q.moreCards.run(MAX_CARDS);
  }
  let ticks = 0;
  function tick() {
    const t = now();
    for (const r of rooms.values()) { settle(r, t); if (r.phase === 'done' && !r.kept?.startsWith(r.round + '{')) keepCard(r); } // (final by the time gone by)
    flush();
    for (const r of [...rooms.values()]) if (!r.dirty && (r.phase === 'closed' ? t - r.since > 60e3 : t - r.touched > 600e3)) rooms.delete(r.code);
    if (ticks++ % 720 === 12) sweep();
  }
  const timer = setInterval(() => { try { tick(); } catch (e) { console.error('duel tick', e.message); } }, FLUSH_MS);
  timer.unref();
  return { handle, glance, flush, tick, sweep, rooms, stop: () => clearInterval(timer), stats: () => ({ rooms: rooms.size, writes }) };
}
