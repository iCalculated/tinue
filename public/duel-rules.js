// Rush duels, the pure part (node tests it: scripts/test-duel.mjs): the server's clock read from request timing, the
// countdown, how often to ask, who won, and the words. public/duel.js owns the screen; the rooms are server/duel.js's.
import { clockText } from './rush-rules.js';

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
export const SAYS = {
  full: 'This duel is full.', gone: 'This duel is over or doesn’t exist.', idle: 'This duel expired.', cancelled: 'The duel was cancelled.',
  off: 'Duels aren’t available right now.', busy: 'Too many duels right now. Try again soon.', fail: 'Couldn’t start a duel. Try again.',
  elsewhere: 'You’re playing this duel in another tab.',
  rounds: 'That’s all the rounds in this duel. Start a new one.',
};
// What the last change in the lobby was, as a line there.
export const noteText = (n) => (!n ? '' : n.k === 'left' ? `${n.name ?? 'Guest'} left.` : n.k === 'lost' ? `${n.name ?? 'Guest'} lost connection. Press Ready to try again.` : n.k === 'empty' ? 'No puzzles to play right now.' : n.k === 'busy' ? 'Too many duels right now. Try again soon.' : '');
