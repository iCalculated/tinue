// Rush duels, the pure part (node tests it: scripts/test-duel.mjs): the server's clock read from request timing, the
// countdown, how often to ask, who won, and the words. public/duel.js owns the screen; the rooms are server/duel.js's.
import { clockText, bonusAt, RUSH_MS } from './rush-rules.js';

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
export const TIMING_MAX = 20 * 60e3; // server/duel.js HARD_MS: no run is longer
const MOVES_MAX = 60; // a puzzle's own moves at the very most
const MIN_MS = 200; // the least a puzzle takes (its board takes no input for rush.js LOCK_MS; server/rush.js MIN_PLAY_MS)
const SLACK_MS = 60e3; // past its clock a run may go on: an engine's pauses, the bonuses on the puzzle it ended on
// The most a clock can show after n puzzles (a bonus is 1 s a move at most).
export const clockMax = (n) => Math.min(TIMING_MAX, RUSH_MS + 10e3 * (n + 1));
export function timingOf(results, ends, { go, began, end = null }) {
  const list = results.filter((r) => !r.unfinished && !r.skipped).slice(0, 100), ms = (p) => Math.max(0, Math.round(p - go));
  if (go == null || began == null || ends.length < list.length || list.some((r) => !Number.isFinite(r.clock) || !Number.isInteger(r.combo))) return null;
  const t = list.map((r, k) => [ms(ends[k]), Math.round(r.clock), r.combo]);
  return { s: ms(began), t, e: end == null ? null : Math.max(ms(end), t.at(-1)?.[0] ?? ms(began)) };
}
const gained = (from, to) => { let b = 0; for (let c = from + 1; c <= to; c++) b += bonusAt(c); return b; };
// The bonuses a (clean) timing's puzzles from the n-th on earned: what they can put a run past an earlier clock.
export const gainsOf = (tm, n) => tm.t.slice(n).reduce((b, [, , c], k) => b + gained(c ? tm.t[n + k - 1]?.[2] ?? 0 : 0, c), 0);
// Such a timing read back (the server's check, and the page's): whole numbers, one row a mark, times that only go forward and
// none past max, no puzzle quicker than one can be, a combo that grows with a solve and is 0 at a miss, a clock no higher than the bonuses make it. Else null.
// An end is kept no later than the clock at the last puzzle allows (and SLACK_MS).
export function cleanTiming(x, marks, max = TIMING_MAX) {
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi, top = Math.min(max, TIMING_MAX);
  if (!x || typeof x !== 'object' || typeof marks !== 'string' || !Array.isArray(x.t) || x.t.length !== marks.length || marks.length > 100 || !int(x.s, 0, top)) return null;
  let at = x.s, left = RUSH_MS, combo = 0;
  const t = [];
  for (let i = 0; i < x.t.length; i++) {
    const row = x.t[i];
    if (!Array.isArray(row) || row.length !== 3) return null;
    const ok = marks[i] === '1', [a, clock, c] = row;
    if (!int(a, at + MIN_MS, top) || !int(c, 0, 20000) || (ok ? c <= combo || c > combo + MOVES_MAX : c !== 0)) return null;
    if (!int(clock, 0, Math.min(left + gained(combo, c) + 5, clockMax(i + 1)))) return null;
    at = a; left = clock; combo = c; t.push([a, clock, c]);
  }
  if (x.e != null && !int(x.e, at, top)) return null;
  return { s: x.s, t, e: x.e == null ? null : Math.min(x.e, at + left + SLACK_MS) };
}
// A run's end where its page gave none (heard at: when the room heard it was over, ms from go): the clock run out, or then.
export const endOf = (tm, at) => { const last = tm.t.at(-1), from = last ? last[0] : tm.s; return Math.min(TIMING_MAX, Math.max(from, Math.min(at, from + (last ? last[1] : RUSH_MS)))); };

// ---------- the result's lanes ----------
// A player's lane, from their run in the room's answer (marks, timing): { start, end, over, timed, blocks: [{ i, from, to,
// ok, combo, clock }] }, ms from go. null: no timing for a run with puzzles. One without puzzles may have an empty lane.
export function laneOf(run) {
  if (typeof run?.marks !== 'string') return null;
  const tm = cleanTiming(run.timing, run.marks);
  if (!tm) return run.marks ? null : { start: 0, end: 0, over: run.over, timed: false, blocks: [] };
  let from = tm.s;
  const blocks = tm.t.map(([to, clock, combo], i) => { const b = { i, from, to, ok: run.marks[i] === '1', combo, clock }; from = to; return b; });
  return { start: tm.s, end: tm.e ?? (run.over === 'done' ? endOf(tm, Infinity) : from), over: run.over, timed: true, blocks };
}
// Both lanes ([mine, theirs]) and the axis's end; null when either is missing, or there is nothing to show.
export function lanesOf(a, b) {
  const l = [laneOf(a), laneOf(b)];
  return l.every(Boolean) && l.some((x) => x.blocks.length) ? { lanes: l, end: Math.max(1000, ...l.map((x) => x.end)) } : null;
}
// The first player's alone, the other's lane empty (not known yet).
export function lanesSoFar(a) {
  const l = laneOf(a) ?? { start: 0, end: 0, over: a.over, timed: false, blocks: [] };
  return { lanes: [l, { start: 0, end: 0, over: null, timed: false, blocks: [] }], end: l.end > 1000 ? l.end : RUSH_MS };
}
// A combo's shade: 0 to 4, a step at each of the bonuses (5, 12, 20, 30), so it means the same in every duel.
export const SHADES = [5, 12, 20, 30];
export const shadeOf = (combo) => SHADES.filter((a) => combo >= a).length;
// Where a lane's blocks are drawn, W px wide: [{ x, w }], each from where its puzzle began to where it was finished, in
// order, none over another. A block too thin to see gets a least width, taken from its neighbours (a mistake more than a
// solve, the last one most), so a run of quick puzzles is a few px off at most and nothing is hidden.
export function layout(blocks, end, W) {
  let need = blocks.map((b, k) => (k === blocks.length - 1 ? 4 : b.ok ? 1.5 : 3));
  const sum = need.reduce((a, b) => a + b, 0);
  if (sum > W) need = need.map((m) => m * W / sum);
  const out = [];
  let x = 0;
  blocks.forEach((b, k) => { const l = Math.max(x, b.from / end * W), r = Math.max(l + need[k], b.to / end * W); out.push({ x: l, w: r - l }); x = r; });
  for (let k = out.length - 1, lim = W; k >= 0; k--) { // (past the end: back in, the last ones first)
    const o = out[k], r = Math.min(o.x + o.w, lim), l = Math.max(0, Math.min(o.x, r - need[k]));
    out[k] = { x: l, w: r - l }; lim = l;
  }
  return out;
}
// The block at x px, or the nearest within slack px of it: its place in the list, or -1.
export function blockAt(boxes, x, slack = 0) {
  let best = -1, d = slack;
  boxes.forEach((o, k) => { const away = x < o.x ? o.x - x : x >= o.x + o.w ? x - o.x - o.w : -1; if (away < 0 || away <= d && (best < 0 || away < d)) { best = k; d = away; } });
  return best;
}
// Where the panel goes: r the lanes' box { top, bottom } on screen, at the middle px of the block, vw and vh the screen. Under
// the lanes, or over them where there is more room: { below, pic: the picture's side (0: no space for one), row: picture
// and words side by side, w, left }, or null: no room at all. has: there is a picture. more: the height of what stands under
// the words (a pinned one's button).
export function panelAt(r, mid, vw, vh, has = true, more = 0) {
  const under = vh - r.bottom - 14, over = r.top - 14, below = under >= 258 || under >= over, room = below ? under : over;
  let row = vw >= 500 || room < 350 + more, pic = Math.min(240, room - 18);
  if (!row) pic = Math.min(240, room - 122 - more);
  if (row) pic = Math.min(pic, vw - 16 - 18 - 10 - 148);
  if (pic < 80 || !has) { pic = 0; row = false; }
  if (room < 120) return null;
  const w = Math.min(vw - 16, row ? pic + 18 + 10 + 180 : Math.max(pic, 180) + 18);
  return { below, pic, row, w, left: Math.max(8, Math.min(vw - 8 - w, mid - w / 2)) };
}
// The axis's labels (ms): round steps, eight at most, none so near the end that its text would stick out.
export function ticksOf(end) {
  const step = [5, 10, 15, 30, 60, 120, 300, 600].map((s) => s * 1000).find((s) => end / s <= 8) ?? 600e3, out = [];
  for (let t = 0; t <= end * 0.95; t += step) out.push(t);
  return out;
}
export const tickText = (ms) => `${Math.floor(ms / 60e3)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
// A player's row on puzzle i: { k: 'solved' | 'missed' | 'unfinished' (on their board when the run ended) | 'none', ms?, combo?, clock? }.
export function rowOf(run, lane, i) {
  const m = run?.marks?.[i], b = lane?.blocks[i];
  if (m != null) return { k: m === '1' ? 'solved' : 'missed', ...(b ? { ms: b.to - b.from, combo: b.combo, clock: b.clock } : {}) };
  return { k: lane?.timed && i === lane.blocks.length && lane.end > (lane.blocks.at(-1)?.to ?? lane.start) ? 'unfinished' : 'none' };
}
// Who was faster at a puzzle: 1 the first row, -1 the second, 0 neither (not both solved it, a tie as shown, or no times).
export function faster(a, b) {
  if ([a, b].some((r) => r.k !== 'solved' || r.ms == null)) return 0;
  return Math.sign(Math.round(b.ms / 100) - Math.round(a.ms / 100));
}
// A player's readout over their lane: [number, word] each, the last the other way round.
export const countsOf = (run) => [[run.score, 'solved'], [run.errors, run.errors === 1 ? 'mistake' : 'mistakes'], ...(run.combo == null ? [] : [['best combo', run.combo]])];
export const SAYS = {
  full: 'Duel full.', gone: 'Duel not found.', idle: 'Duel expired.', cancelled: 'Duel cancelled.',
  off: 'Duels unavailable.', busy: 'Too busy. Try again soon.', fail: 'Couldn’t start a duel. Try again.',
  elsewhere: 'Open in another tab.',
  rounds: 'No more rounds. Start a new duel.',
};
// What the last change in the lobby was, as a line there.
export const noteText = (n) => (!n ? '' : n.k === 'left' ? `${n.name ?? 'Guest'} left.` : n.k === 'lost' ? `${n.name ?? 'Guest'} lost connection.` : n.k === 'empty' ? 'No puzzles to play right now.' : n.k === 'busy' ? 'Too busy. Try again soon.' : '');
