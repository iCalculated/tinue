// Rush duels, the pure part (node tests it: scripts/test-duel.mjs): the server's clock read from request timing, the
// countdown, how often to ask, who won, and the words. public/duel.js owns the screen; the rooms are server/duel.js's.
import { clockText, bonusAt, RUSH_MS, WRONG_MS } from './rush-rules.js';

export const COUNT_MS = 5000; // server/duel.js COUNT_MS
export const CODE = /^[\w-]{16}$/;
const KEEP = 8, KEEP_MS = 60e3;

// ---------- the server's clock ----------
// Only performance.now() and the server's own `now` are used: the device's wall clock may be minutes off, or jump.
// A sample: asked at t0, answered at t1 (both performance.now()), the server's now. The one with the shortest round
// trip is the least wrong: by half of it at most.
export function addSample(list, { t0, t1, now }) {
  return [...list, { rtt: t1 - t0, off: now - (t0 + t1) / 2, at: t1 }].filter((s) => t1 - s.at < KEEP_MS).slice(-KEEP);
}
export const offsetOf = (list) => (list.length ? list.reduce((a, b) => (b.rtt < a.rtt ? b : a)).off : null);
// The latest round trips' longest: what the server's lead has to cover.
export const rttOf = (list) => Math.round(Math.max(0, ...list.slice(-3).map((s) => s.rtt)));
// When go is, on performance.now(): re-read with every sample until FREEZE_MS before it, then kept (a late correction
// would make the count jump).
export const FREEZE_MS = 1000;
export function goPerf(goAt, off, now, was = null) {
  if (was != null && was - now < FREEZE_MS) return was;
  return Math.max(now, goAt - off);
}
// The count at `left` ms before go: null ("Get ready") until COUNT_MS is left, then 5..1, then 0 (go).
export const countAt = (left) => (left > COUNT_MS ? null : left > 0 ? Math.ceil(left / 1000) : 0);

// ---------- polling ----------
// where: wait | lobby | load | run | done (doneFor: ms since the result). fails: polls lost in a row. 400 ms while the
// puzzles load, 1 s in a duel, slower alone and after the result; a hidden page asks rarely unless it is playing.
export function pollDelay({ where, hidden = false, fails = 0, doneFor = 0 }) {
  if (fails) return [1000, 2000, 3000][fails - 1] ?? 5000;
  if (hidden && where !== 'run') return 5000;
  if (where === 'load') return 400;
  if (where === 'wait') return 1500;
  if (where === 'done') return doneFor < 120e3 ? 2000 : 5000;
  return 1000;
}

// ---------- progress and result ----------
// The run so far as a string, one mark a puzzle finished (server/duel.js): the puzzle on the board isn't one.
export const marksOf = (results) => results.filter((r) => !r.unfinished && !r.skipped).map((r) => (r.solved ? '1' : '0')).join('');
// Solved, then fewer mistakes, then a draw: 1 the first won, -1 the second, 0 a draw. by: what decided it.
export function outcome(a, b) {
  if (a.score !== b.score) return { win: a.score > b.score ? 1 : -1, by: 'score' };
  if (a.errors !== b.errors) return { win: a.errors < b.errors ? 1 : -1, by: 'errors' };
  return { win: 0, by: null };
}
export const headText = (win) => (win > 0 ? 'You won' : win < 0 ? 'You lost' : 'Draw');
export const leftText = (run) => (run?.over === 'left' ? (run.never ? 'Didn’t start' : 'Left') : '');
// The other player in the strip while you play (and where the time is, a word instead when there is one).
export function stripText(o, now, goAt) {
  const r = o?.run;
  if (!r) return { name: o?.name ?? 'Guest', score: 0, errors: 0, time: '' };
  const time = r.over === 'left' ? leftText(r) : r.over ? 'Finished' : o.here === 'lost' || o.here === 'away' ? 'Reconnecting…'
    : !r.began ? (now > goAt + 2000 ? 'Starting late' : clockText(r.left)) : r.paused ? '‖ ' + clockText(r.left) : clockText(r.left);
  return { name: o.name ?? 'Guest', score: r.score, errors: r.errors, time };
}

// ---------- when each puzzle was finished ----------
// A run's timing, as its page reports it beside its marks: { s: when it began, t: one [at, clock, combo] a mark (when that
// puzzle was finished, the clock left and the combo after it), e: when the run ended, or null }. Times are whole ms from go
// (engine pauses included: the lanes are in real time). ends: performance.now() at each finish; go: the same clock's.
export const TIMING_MAX = 30 * 60e3;
export function timingOf(results, ends, { go, began, end = null }) {
  const list = results.filter((r) => !r.unfinished && !r.skipped).slice(0, 100), ms = (p) => Math.max(0, Math.round(p - go));
  if (go == null || began == null || ends.length < list.length || list.some((r) => !Number.isFinite(r.clock) || !Number.isInteger(r.combo))) return null;
  const t = list.map((r, k) => [ms(ends[k]), Math.round(r.clock), r.combo]);
  return { s: ms(began), t, e: end == null ? null : Math.max(ms(end), t.at(-1)?.[0] ?? ms(began)) };
}
const gained = (from, to) => { let b = 0; for (let c = from + 1; c <= to; c++) b += bonusAt(c); return b; };
// Such a timing read back (the server's check, and the page's): whole numbers, one row a mark, times that only go forward and
// none past max, a combo that grows with a solve and is 0 at a miss, a clock no higher than the bonuses make it. Else null.
export function cleanTiming(x, marks, max = TIMING_MAX) {
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi, top = Math.min(max, TIMING_MAX);
  if (!x || typeof x !== 'object' || typeof marks !== 'string' || !Array.isArray(x.t) || x.t.length !== marks.length || marks.length > 100 || !int(x.s, 0, top)) return null;
  let at = x.s, left = RUSH_MS, combo = 0;
  const t = [];
  for (let i = 0; i < x.t.length; i++) {
    const row = x.t[i];
    if (!Array.isArray(row) || row.length !== 3) return null;
    const ok = marks[i] === '1', [a, clock, c] = row;
    if (!int(a, at, top) || !int(c, 0, 20000) || (ok ? c <= combo || c > combo + 200 : c !== 0)) return null;
    if (!int(clock, 0, left + gained(combo, c) + 5)) return null;
    at = a; left = clock; combo = c; t.push([a, clock, c]);
  }
  if (x.e != null && !int(x.e, at, top)) return null;
  return { s: x.s, t, e: x.e ?? null };
}

// ---------- the result's lanes ----------
// A player's lane, from their run in the room's answer (marks, timing): { start, end, over, word, timed, blocks: [{ i, from,
// to, ok, combo, clock, solved: how many by then }] }, ms from go. null: no timing for a run with puzzles. One without puzzles
// may have an empty lane.
export function laneOf(run) {
  if (typeof run?.marks !== 'string') return null;
  const tm = cleanTiming(run.timing, run.marks), word = leftText(run);
  if (!tm) return run.marks ? null : { start: 0, end: 0, over: run.over, word, timed: false, blocks: [] };
  let from = tm.s, solved = 0;
  const blocks = tm.t.map(([to, clock, combo], i) => { const ok = run.marks[i] === '1', b = { i, from, to, ok, combo, clock, solved: solved += ok ? 1 : 0 }; from = to; return b; });
  const last = blocks.at(-1), end = tm.e ?? (run.over === 'done' ? from + (last ? last.clock : RUSH_MS) : from);
  return { start: tm.s, end, over: run.over, word, timed: true, blocks };
}
// Both lanes ([mine, theirs]) and the axis's end; null when either is missing, or there is nothing to show.
export function lanesOf(a, b) {
  const l = [laneOf(a), laneOf(b)];
  return l.every(Boolean) && l.some((x) => x.blocks.length) ? { lanes: l, end: Math.max(1000, ...l.map((x) => x.end)) } : null;
}
// What a lane says at t: { solved, combo, left: the clock (null: none), word: in its place }. Inside a block the clock falls
// evenly by what that puzzle used of it, so an engine's pause, wherever in it, is never shown as clock lost.
export function laneAt(lane, t) {
  const k = lane.blocks.findLastIndex((b) => b.to <= t), b = lane.blocks[k], n = lane.blocks[k + 1];
  const at = { solved: b?.solved ?? 0, combo: b?.combo ?? 0, left: null, word: '' };
  if (!lane.timed) return { ...at, word: lane.word };
  const from = b ? b.to : lane.start, clock = b ? b.clock : RUSH_MS, past = Math.max(0, t - from), fall = (used, span) => Math.max(0, clock - (span > 0 ? used * Math.min(1, past / span) : 0));
  if (n) { const span = n.to - n.from; return { ...at, left: fall(Math.min(span, Math.max(0, clock + (n.ok ? gained(at.combo, n.combo) : -WRONG_MS) - n.clock)), span) }; }
  if (lane.over !== 'done' && t >= lane.end) return { ...at, word: lane.word || 'Left' };
  const tail = lane.end - from; // (run out, give or take the moment between the clock's reading and the finish)
  return { ...at, left: fall(tail > clock - 500 && lane.over === 'done' ? clock : Math.min(clock, tail), tail) };
}
// A combo's shade: 0 to 4, a step at each of the bonuses (5, 12, 20, 30), so it means the same in every duel.
export const SHADES = [5, 12, 20, 30];
export const shadeOf = (combo) => SHADES.filter((a) => combo >= a).length;
// The block under t. minMs: what the least width drawn is worth, so a thin one can be hit where it is seen.
export function blockAt(lane, t, end, minMs = 0) {
  let best = null;
  for (const b of lane.blocks) {
    const from = Math.min(b.from, end - minMs), to = Math.max(b.to, from + minMs);
    if (t >= from && (t < to || t >= end && to >= end) && (!best || b.to - b.from < best.to - best.from)) best = b;
  }
  return best;
}
// The axis's labels (ms): round steps, eight at most, none so near the end that its text would stick out.
export function ticksOf(end) {
  const step = [5, 10, 15, 30, 60, 120, 300, 600].map((s) => s * 1000).find((s) => end / s <= 8) ?? 600e3, out = [];
  for (let t = 0; t <= end * 0.95; t += step) out.push(t);
  return out;
}
export const tickText = (ms) => `${Math.floor(ms / 60e3)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
// The times the replay stops at under reduced motion: every puzzle finished, by either, and the end.
export const stopsOf = (L) => [...new Set([...L.lanes.flatMap((l) => l.blocks.map((b) => b.to)), L.end])].sort((a, b) => a - b);
// A player's row on puzzle i: { k: 'solved' | 'missed' | 'unfinished' (on their board when the run ended) | 'none', ms?, combo?, clock? }.
export function rowOf(run, lane, i) {
  const m = run?.marks?.[i], b = lane?.blocks[i];
  if (m != null) return { k: m === '1' ? 'solved' : 'missed', ...(b ? { ms: b.to - b.from, combo: b.combo, clock: b.clock } : {}) };
  return { k: lane?.timed && i === lane.blocks.length && lane.end > (lane.blocks.at(-1)?.to ?? lane.start) ? 'unfinished' : 'none' };
}
// Who was faster at a puzzle: 1 the first row, -1 the second, 0 neither (a tie as shown, or no times). A miss isn't a time.
export function faster(a, b) {
  const s = (r) => (r.k === 'solved' && r.ms != null ? Math.round(r.ms / 100) : Infinity), x = s(a), y = s(b);
  return x === y ? 0 : x < y ? 1 : -1;
}
export const countText = (run) => `${run.errors} mistake${run.errors === 1 ? '' : 's'}${run.combo == null ? '' : `, best combo ${run.combo}`}`;
export const SAYS = {
  full: 'This duel is full.', gone: 'This duel is over or doesn’t exist.', idle: 'This duel expired.', cancelled: 'The duel was cancelled.',
  off: 'Duels aren’t available right now.', busy: 'Too many duels right now. Try again soon.', fail: 'Couldn’t start a duel. Try again.',
  elsewhere: 'You’re playing this duel in another tab.',
  rounds: 'That’s all the rounds in this duel. Start a new one.',
};
// What the last change in the lobby was, as a line there.
export const noteText = (n) => (!n ? '' : n.k === 'left' ? `${n.name ?? 'Guest'} left.` : n.k === 'lost' ? `${n.name ?? 'Guest'} lost connection. Press Ready to try again.` : n.k === 'empty' ? 'No puzzles to play right now.' : n.k === 'busy' ? 'Too many duels right now. Try again soon.' : '');
