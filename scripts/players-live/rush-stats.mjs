// Rush and Streak runs for the players-live page (/rush.json): who plays, and the latest runs with their puzzles and
// moves, so the page can draw trajectories, think time and solve rate against puzzle rating. Read-only and cheap:
// one pass over rush_runs, one grouped over rush_puzzles and one over duel_results, then three range reads over the latest
// RUNS runs. Columns are those documented at the top of server/rush.js and in server/duel.js; one an older database lacks
// reads as NULL. Never a token, email or address column; a gid only as its first eight characters; never a duel's room code.
//
// Arrays keep the body small (a run has ~40 puzzles and ~70 moves):
//   run.pz[pos] = [puzzle_id, puzzle_rating, state, ms, clock_ms, combo, hidden, wrong]
//       state: 1 solved, 0 missed, 2 skipped, 3 unfinished (an abandoned run's last puzzle, or a move left open)
//   run.mv[i]   = [pos, n, first_ms, ms, at_ms, clock_ms, weight, correct, ptn, check_v, paused_ms, open, credit,
//                  final_v, check_ms, held_ms]   (trailing nulls dropped)
//   run.po[i]   = [pos, n, proven, cap, ending, paused_ms, moves in the play-out]
//   run.duel    = [pair, opponent, their kind, their score, 1 if they left early] (null: a solo run). pair: a number both
//       runs of a round share, made up for this body. The opponent's four are null when their result isn't there.
//   all[i]      = [t, player's place in players, kind, puzzles finished, time played ms, score, run id]: every run, for the
//       day's figures. kind: 0 Rush, 1 Streak, 2 duel, 3 a duel left early. Time played: PUZZLE_MS at most a puzzle (longer
//       is somebody gone), less the clock's engine pauses. A duel run that isn't a Rush run (left, or both seats one
//       player's) comes from duel_results, minus its pair for an id, at most once; one flagged there is left out, as an implausible solo run
//       is refused. A left one mostly has no times stored: its puzzles count, its time is 0.
const RUNS = 200; // runs sent in full; the players table counts every run
export const PUZZLE_MS = 600e3;
const TABLES = ['rush_runs', 'rush_puzzles', 'rush_moves', 'rush_playouts'];

export const rushReady = (d) => TABLES.every((t) => table(d, t));
const firstId = (d) => d.prepare('SELECT id FROM rush_runs ORDER BY id DESC LIMIT 1 OFFSET ?').get(RUNS - 1)?.id ?? 0;

const table = (d, t) => !!d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
const columns = (d, t) => new Set(d.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
const sel = (d, t, list) => { const has = columns(d, t); return list.split(', ').map((c) => (has.has(c) ? c : `NULL AS ${c}`)).join(', '); };
const RUN = 'id, user_id, gid, mode, score, moves, errors, best_combo, ms, user_rating, ts, abandoned, played_at, late, input, confirm, width, paused_ms, duel';
const PUZZLE = 'run_id, pos, puzzle_id, solved, skipped, ms, wrong, clock_ms, combo, puzzle_rating, hidden, unfinished';
const MOVE = 'run_id, pos, n, first_ms, ms, at_ms, clock_ms, weight, correct, ptn, check_v, paused_ms, open, credit, final_v, check_ms, held_ms';
const PLAYOUT = 'run_id, pos, n, proven, cap, ending, paused_ms, CASE WHEN json_valid(moves) THEN json_array_length(moves) END len';

const DUEL = 'code, round, seat, player, score, over, marks, flags, played_at, ts, puzzle_ms, paused_ms';
const runSql = (d) => `SELECT ${sel(d, 'rush_runs', RUN)} FROM rush_runs ORDER BY id`;
const doneSql = (d) => { // each run's finished puzzles, and its time on all it was shown
  const has = columns(d, 'rush_puzzles'), off = ['skipped', 'unfinished'].filter((c) => has.has(c)).map((c) => `COALESCE(${c}, 0) = 0`).join(' AND ') || '1';
  return `SELECT run_id, SUM(${off}) n, SUM(MIN(MAX(ms, 0), ${PUZZLE_MS})) ms FROM rush_puzzles GROUP BY run_id ORDER BY run_id`;
};
const duelSql = (d) => (table(d, 'duel_results') ? `SELECT ${sel(d, 'duel_results', DUEL)} FROM duel_results ORDER BY code, round, seat` : null);
const puzzleSql = (d) => `SELECT ${sel(d, 'rush_puzzles', PUZZLE)} FROM rush_puzzles WHERE run_id >= ? ORDER BY run_id, pos`;
const moveSql = (d) => `SELECT ${sel(d, 'rush_moves', MOVE)} FROM rush_moves WHERE run_id >= ? ORDER BY run_id, pos, n`;

// What the stamp reads: [sql, ...params] for every column rushStats reads, so an in-place edit is a new body too.
export function rushFeeds(d, usersSql) {
  if (!rushReady(d)) return [];
  const from = firstId(d);
  return [[usersSql], [runSql(d)], [doneSql(d)], ...(duelSql(d) ? [[duelSql(d)]] : []), [puzzleSql(d), from], [moveSql(d), from],
    [`SELECT ${PLAYOUT} FROM rush_playouts WHERE run_id >= ? ORDER BY run_id, pos, n`, from]];
}

// users: Map(id -> { id, name, gid? }), as the page's other data labels players.
export function rushStats(d, users) {
  if (!rushReady(d)) return { at: Date.now(), total: 0, shown: 0, players: [], runs: [], all: [] };
  const byGid = new Map();
  for (const u of users.values()) if (u.gid) byGid.set(u.gid, u);
  // A run is its token's user; a tokenless browser's run joins that player once a token arrives (users.gid).
  const whoOf = (r) => {
    const u = r.user_id != null ? users.get(r.user_id) : byGid.get(r.gid);
    if (u) return { player: u.name || (u.gid ? 'guest ' + u.gid.slice(0, 8) : 'guest u' + u.id), kind: u.name ? 'account' : 'guest' };
    return { player: r.gid ? 'guest ' + r.gid.slice(0, 8) : r.user_id != null ? 'user ' + r.user_id : 'guest', kind: 'guest' };
  };
  const who = new Map(), known = (r) => { const k = r.user_id ?? 'g' + r.gid; if (!who.has(k)) who.set(k, whoOf(r)); return who.get(k); };
  const from = firstId(d), runs = [], all = [], byId = new Map(), players = new Map();
  const playerOf = (w, t) => {
    if (!players.has(w.player)) players.set(w.player, { ...w, i: players.size, last: 0, duels: 0, rush: { runs: 0, left: 0, best: null, bestT: null }, streak: { runs: 0, left: 0, best: null, bestT: null } });
    const p = players.get(w.player);
    p.last = Math.max(p.last, t);
    return p;
  };
  const done = new Map();
  for (const p of d.prepare(doneSql(d)).iterate()) done.set(p.run_id, p);
  const played = (ms, paused) => Math.max(0, Math.round((ms || 0) - Math.max(0, paused || 0)));
  // a duel's seats, round by round, as a Rush run or else as the duel has it; the key never leaves here
  const rounds = new Map(), counted = new Set();
  const sit = (key, seat, x) => {
    if (!rounds.has(key)) rounds.set(key, { pair: rounds.size + 1, seats: [null, null] });
    return (rounds.get(key).seats[seat] ??= x);
  };
  const keyOf = (duel) => /^(.+\/\d+)\/([01])$/.exec(duel)?.slice(1);
  let total = 0;
  for (const r of d.prepare(runSql(d)).iterate()) {
    total++;
    const w = known(r), t = r.played_at ?? r.ts, mode = r.mode === 'streak' ? 'streak' : 'rush', duel = r.duel != null, at = duel ? keyOf(r.duel) : null;
    const p = playerOf(w, t), m = p[mode], f = done.get(r.id);
    if (r.abandoned) m.left++;
    else { m.runs++; if (m.best == null || r.score > m.best) { m.best = r.score; m.bestT = t; } } // a run left unfinished never counts for a best
    if (duel) { p.duels++; counted.add(r.duel); if (at) sit(at[0], +at[1], { ...w, score: r.score, left: 0 }); }
    all.push([t, p.i, mode === 'streak' ? 1 : duel ? 2 : 0, f?.n ?? 0, played(f?.ms, r.paused_ms), r.score, r.id]);
    if (r.id < from) continue;
    const run = { id: r.id, ...w, mode, score: r.score, moves: r.moves, errors: r.errors, combo: r.best_combo, ms: r.ms, paused: r.paused_ms,
      t, posted: r.ts, left: r.abandoned ? 1 : 0, late: r.late ? 1 : 0, ur: r.user_rating == null ? null : Math.round(r.user_rating),
      input: r.input, width: r.width, confirm: r.confirm, duel: duel ? at ?? [] : null, pz: [], mv: [], po: [] };
    runs.push(run); byId.set(r.id, run);
  }
  if (duelSql(d)) for (const r of d.prepare(duelSql(d)).iterate()) {
    if (counted.has(`${r.code}/${r.round}/${r.seat}`)) continue;
    const marks = String(r.marks ?? ''), left = r.over === 'left' ? 1 : 0, id = String(r.player ?? ''), score = marks.split('1').length - 1;
    const w = known(id[0] === 'u' ? { user_id: +id.slice(1), gid: null } : { user_id: null, gid: id.slice(1) });
    sit(`${r.code}/${r.round}`, r.seat, { ...w, score: r.score ?? score, left });
    if (r.flags || !marks) continue;
    let ms = 0;
    try { for (const v of JSON.parse(r.puzzle_ms ?? '[]')) if (Number.isFinite(v)) ms += Math.min(Math.max(v, 0), PUZZLE_MS); } catch { /* no times */ }
    const t = r.played_at ?? r.ts, p = playerOf(w, t);
    if (left) p.rush.left++;
    all.push([t, p.i, left ? 3 : 2, marks.length, played(ms, r.paused_ms), score, -rounds.get(`${r.code}/${r.round}`).pair]);
  }
  for (const run of runs) if (run.duel) {
    const [key, seat] = run.duel, g = rounds.get(key), o = g?.seats[1 - seat];
    run.duel = [g?.pair ?? null, o?.player ?? null, o?.kind ?? null, o?.score ?? null, o?.left ?? null];
  }
  for (const p of d.prepare(puzzleSql(d)).iterate(from)) {
    const run = byId.get(p.run_id); if (!run || !(p.pos >= 0)) continue;
    while (run.pz.length < p.pos) run.pz.push(null);
    run.pz[p.pos] = [p.puzzle_id, p.puzzle_rating == null ? null : Math.round(p.puzzle_rating), p.unfinished ? 3 : p.skipped ? 2 : p.solved ? 1 : 0,
      p.ms, p.clock_ms, p.combo, p.hidden ? 1 : 0, p.wrong];
  }
  for (const m of d.prepare(moveSql(d)).iterate(from)) {
    const run = byId.get(m.run_id); if (!run) continue;
    const a = [m.pos, m.n, m.first_ms, m.ms, m.at_ms, m.clock_ms, m.weight, m.correct, m.ptn, m.check_v, m.paused_ms, m.open, m.credit, m.final_v, m.check_ms, m.held_ms];
    while (a.length && a.at(-1) == null) a.pop();
    run.mv.push(a);
  }
  for (const o of d.prepare(`SELECT ${PLAYOUT} FROM rush_playouts WHERE run_id >= ? ORDER BY run_id, pos, n`).iterate(from))
    byId.get(o.run_id)?.po.push([o.pos, o.n, o.proven, o.cap, o.ending, o.paused_ms, o.len]);
  return { at: Date.now(), total, shown: runs.length, players: [...players.values()].map(({ i, ...p }) => p), runs, all };
}
