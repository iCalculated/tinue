// A live Rush duel (#/rush/<code>): the lobby, the countdown, the other player's strip and the result. The run itself is
// Rush's (rush.js duelKit), on the board and by the rules of a solo one; the room is the server's (server/duel.js), asked
// by short polls: one request at a time, one every second or so. What a poll says is absolute (the whole progress), so a
// lost one costs nothing. Nothing here is rated. The run goes to Recent runs as a solo one does (keepRun), and counts for
// the bests when the server says so (post).
import * as D from './duel-rules.js';
import { resultView } from './duel-result.js';

const URL_ = '/api/rush/duel';
const QUEUE = 'duelQueue', QUEUE_MAX = 5; // finished runs not taken yet (own key: see build-static.sh DUEL; the beta and the real page share storage)
// This page load: the room takes a run from one page only.
const rand = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const PAGE = rand(8);
let memGid = null; // (a browser without storage is the same guest for as long as the page is open)

let K = null; // rush.js's page (duelKit)
// The duel open here: { code, seat, s: the room as last heard, samples, fails, lastOk, want, wantEp (Ready), have, set:
// { round, puzzles }, play: null | 'count' | 'run' | 'ended', round, goP, run, key (the screen shown), board, ... }
let C = null;
let timer = 0, flight = null, again = false;
let asked = 0; // polls sent by this page, whatever the duel: the server takes only a later one than the last it heard

export const code = () => C?.code ?? null;
// A run (or its countdown) is on: #/rush is this duel's page meanwhile (rush.js enter).
export const playingNow = () => !!C && playing();
export function mount(kit) {
  K = kit;
  window.addEventListener('online', () => { flushQueue(); soon(); });
  let hidAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hidAt = performance.now(); return soon(); }
    if (C && performance.now() - hidAt > 5000) C.samples = []; // (its clock may have stopped while it slept)
    soon();
  });
  // A page closed in the middle of a run says so (rush.js abandon); one closed before it begins gives its seat back.
  window.addEventListener('pagehide', () => { if (C && starting()) send('leave', {}, true, true); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) soon(); });
  flushQueue();
}
const starting = () => C.play === 'count' || C.s?.phase === 'load';

// ---------- asking ----------
const guest = () => (K.token() ? {} : { guest: { gid: K.gid() || (memGid ||= rand(16)) } });
const call = (body, opts = {}) => K.api(URL_, { page: PAGE, ...guest(), ...body }, { quiet: true, timeout: 8000, ...opts });
function send(op, more = {}, keepalive = false, closing = false) {
  if (!C?.seat) return;
  const body = { op, code: C.code, seat: C.seat, ...more };
  call(body, { keepalive }).catch(() => {});
  if (closing) K.beacon?.(URL_, { page: PAGE, ...guest(), ...body }); // (both: the server takes either, or the two)
}
// A new room (or the one of one's own still waiting): { code, ... } as join answers, or { says }.
export async function create() {
  const t0 = performance.now(), r = await call({ op: 'create', ...lastCode() });
  if (r?.code) return { ...r, t0, t1: performance.now() };
  return { says: r?.error === 'unknown route' ? D.SAYS.off : r?.error === 'busy' ? D.SAYS.busy : /^Too many/.test(r?.error || '') ? r.error : D.SAYS.fail };
}
// The page that plays a run holds a lock for as long as it lives, and its id is kept for the browser's other pages. A fresh
// page of this duel that finds that lock free knows the run's page is gone (closed, reloaded, crashed): it tells the room,
// which needn't wait out the silence. One that is only another tab finds it taken. (The id goes before the lock does.)
const LOCK = 'tinue.duel.', PLAYS = 'duelPage';
let held = null;
function hold(on) {
  if (on === !!held) return;
  if (!on) { try { if (K.store.get(PLAYS, null)?.page === PAGE) K.store.del(PLAYS); } catch {} held.free(); held = null; return; }
  const h = held = { off: false, free() { h.off = true; h.done?.(); } }, code = C.code;
  try { navigator.locks?.request(LOCK + PAGE, () => { if (h.off) return; K.store.set(PLAYS, { code, page: PAGE }); return new Promise((r) => { h.done = r; }); }).catch(() => {}); } catch {}
}
async function deadPage(c) {
  try {
    const x = K.store.get(PLAYS, null);
    if (x?.code !== c.code || typeof x.page !== 'string' || x.page === PAGE || !navigator.locks) return null;
    return await Promise.race([navigator.locks.request(LOCK + x.page, { ifAvailable: true }, (l) => (l ? x.page : null)), new Promise((r) => setTimeout(r, 500, null))]);
  } catch { return null; }
}
const lastCode = () => { try { const x = JSON.parse(sessionStorage.getItem('tinue.duel')); return x?.code ? { code: x.code } : {}; } catch { return {}; } };
// The room just created, on screen.
export function show(r) { fresh(r.code); heard(r, r.t0, r.t1); next(); }
export function open(c) {
  fresh(c);
  try { const x = JSON.parse(sessionStorage.getItem('tinue.duel')); if (x?.code === c) C.seat = x.seat; } catch {}
  screen('loading', '<h1 tabindex="-1">Duel</h1><p class="muted" id="duel-load">Loading…</p>');
  poll();
}
function fresh(c) {
  C = { code: c, seat: null, s: null, samples: [], fails: 0, lastOk: performance.now(), want: false, wantEp: -1, have: 0, set: null, play: null, round: 0, key: null, board: false, joined: false };
  clearTimeout(timer); flight = null; again = false;
}
function soon(ms = 0) {
  if (!C) return;
  if (flight) { again = true; return; }
  clearTimeout(timer); timer = setTimeout(poll, ms);
}
function next() {
  if (!C || C.stop) return;
  const s = C.s, where = C.play === 'run' || C.play === 'ended' || C.play === 'count' ? (s?.phase === 'done' ? 'done' : 'run') : s?.phase === 'lobby' && !s.seats.every(Boolean) ? 'wait' : s?.phase ?? 'lobby';
  clearTimeout(timer);
  timer = setTimeout(poll, again ? 50 : C.wait429 || D.pollDelay({ where, hidden: document.hidden, fails: C.fails, doneFor: C.doneP ? performance.now() - C.doneP : 0 }));
  again = false;
}
async function poll() {
  if (!C || C.stop || flight) return;
  const c = C, me = flight = {};
  let t0 = performance.now();
  clearTimeout(timer);
  let r = null;
  try {
    const back = !playing() && (!c.joined || c.s?.elsewhere), first = back ? await sendOwn(c) : 'sent';
    const dead = back && first === 'sent' ? await deadPage(c) : null, gone = dead ? { dead } : {};
    if (C !== c || flight !== me) return;
    if (first === 'net' && c.fails < 30) throw first; // (no network: a poll lost)
    t0 = performance.now();
    r = await call(c.joined ? { op: 'poll', code: c.code, seat: c.seat, n: ++asked, hidden: document.hidden, rtt: D.rttOf(c.samples), board: c.board && K.frameUp(),
      ...(c.s ? { ep: c.s.ep } : {}), ...(c.s && c.wantEp === c.s.ep ? { ready: c.want } : {}), ...(c.have ? { have: c.have } : {}), ...gone, ...quitBody(c), ...progressBody() }
      : { op: 'join', code: c.code, ...gone, ...(c.seat ? { seat: c.seat } : {}) });
  } catch {}
  if (flight === me) flight = null;
  if (C !== c) return;
  if (c.play === 'run') try { K.tick?.(); } catch (e) { console.warn(e); } // (a hidden tab's own interval may come once a minute: its clock still runs out on time)
  if (C !== c) return;
  try { heard(r, t0, performance.now()); } catch (e) { console.warn(e); }
  next();
}
function heard(r, t0, t1) {
  const c = C, e = r?.error;
  if (!r || e) {
    c.wait429 = /^Too many/.test(e || '') ? 2000 : 0;
    if (e === 'seat' && !c.rejoined) { c.joined = false; c.rejoined = performance.now(); again = true; return; } // (the seat was given up: ask for one again)
    if (e === 'seat' && performance.now() - c.rejoined > 10e3) c.rejoined = 0;
    const why = e === 'unknown route' ? 'off' : e === 'seat' ? 'gone' : D.SAYS[e] && e !== 'busy' && e !== 'fail' ? e : null;
    if (why && !playing()) { if (why === 'off' && c.played) { c.fails++; return lost('off'); } return over(why); }
    c.fails++;
    if (c.fails > 2 && c.key === 'loading' && document.querySelector('#duel-load')) document.querySelector('#duel-load').textContent = 'Can’t reach the server. Trying again…';
    return refresh();
  }
  c.fails = 0; c.wait429 = 0; c.lastOk = t1; c.joined = true; c.rejoined = 0;
  c.samples = D.addSample(c.samples, { t0, t1, now: r.now });
  if (r.seat) { c.seat = r.seat; try { sessionStorage.setItem('tinue.duel', JSON.stringify({ code: c.code, seat: c.seat })); } catch {} }
  c.s = r; c.heardAt = t1;
  flushQueue(10e3);
  drive();
}
const playing = () => C.play === 'run' || C.play === 'count';
const me = () => C.s.seats[C.s.me], you = () => C.s.seats[1 - C.s.me];
const serverNow = () => { const off = D.offsetOf(C.samples); return off == null ? C.s.now : performance.now() + off; };

// ---------- what the room says, acted on ----------
function drive() {
  const s = C.s, mine = me();
  if (C.wantEp !== s.ep) C.want = false;
  hold(!s.elsewhere && (s.phase === 'load' || (s.phase === 'run' && !mine.run?.over && (!!C.play || C.set?.round === s.round))));
  if (s.out && C.round === s.round && playing() && !C.run?.gone) stopped();
  if (s.elsewhere && !playing() && (C.play !== 'ended' || C.taken)) { if (s.phase === 'closed') return over(s.why || 'gone'); return message('elsewhere', D.SAYS.elsewhere); }
  if (s.phase !== 'done') C.doneP = 0; else C.doneP ||= performance.now();
  if (s.phase === 'closed') {
    if (playing()) return refresh();
    C.stop = true;
    if (s.seats.every((x) => x?.run?.over)) return result();
    return over(s.why || 'gone');
  }
  if (s.phase === 'wait' || s.phase === 'lobby') { if (C.play) dropBoard(); return lobby(); }
  if (s.phase === 'load') {
    if (C.play) dropBoard();
    if (Array.isArray(s.set) && C.have !== s.round) { C.set = { round: s.round, puzzles: s.set }; C.have = s.round; again = true; delete s.set; }
    return lobby();
  }
  if ((s.phase === 'run' || s.phase === 'done') && C.round === s.round && C.play === 'run' && mine.run.never) { dropBoard(); C.play = 'ended'; } // (too late: it can't count)
  if (s.phase === 'run') {
    C.played = true;
    if (C.round === s.round && C.play === 'run') return strip();
    if (C.round === s.round && C.play === 'count') { if (mine.run.over) { dropBoard(); C.play = 'ended'; return watch(); } return strip(); }
    if (mine.run.over || C.set?.round !== s.round || (C.play === 'ended' && C.round === s.round)) return watch();
    return count();
  }
  // done
  C.played = true;
  if (C.round === s.round && C.play === 'run') return strip(); // (called left while it was quiet: the next poll says otherwise)
  if (C.play === 'count') { dropBoard(); C.play = 'ended'; }
  result();
}
// What is on screen again, without news (a poll lost, a second gone by).
function refresh() { if (!C?.s) return; if (playing()) strip(); else if (C.key === 'watch') watch(); }

// ---------- the countdown ----------
async function count() {
  const c = C, g = c.s.goAt;
  c.play = 'count'; c.round = c.s.round; c.goP = null; c.said = null; c.key = 'run'; c.late = c.down = c.asking = c.taken = false;
  const run = $('#rush-run');
  run.classList.add('duel'); $('#duel-bar').classList.remove('hidden');
  clock('');
  strip();
  K.showRun();
  clock('');
  $('#rush-note').textContent = 'Get ready…';
  clearInterval(c.countT);
  c.countT = setInterval(() => tickCount(c, g), 40);
  tickCount(c, g);
}
const $ = (s) => document.querySelector(s);
const clock = (t) => { const el = $('#rush-clock-t'); if (el.textContent !== t) el.textContent = t; };
const LATE = 2000;
function tickCount(c, g) {
  if (C !== c || c.play !== 'count') return clearInterval(c.countT);
  const now = performance.now(), off = D.offsetOf(c.samples);
  if (off != null) c.goP = D.goPerf(g, off, now, c.goP);
  if (c.goP == null) return;
  const n = D.countAt(c.goP - now);
  if (n !== c.said) {
    c.said = n;
    clock(n ? String(n) : '');
    if (n && n <= 3 || n === 5) K.say(n === 5 ? 'Starting in 5' : String(n));
  }
  if (n !== 0 || document.hidden) return; // (a hidden page starts when it is looked at again, with a full clock)
  if (!K.frameUp()) { // (the board went: it is loaded again, and the run starts late)
    if (!c.late) { c.late = true; $('#rush-note').textContent = K.SAYS.stopped + ' Loading it again…'; K.retry(); }
    return;
  }
  // Well past go (it was hidden, asleep, or its board was gone): not before the room has been heard from since.
  if (now - c.goP > LATE && !(c.heardAt > c.goP + LATE && now - c.heardAt < 5000)) { if (!c.asking) { c.asking = true; $('#rush-note').textContent = 'Connecting…'; soon(); } return; }
  if (!K.borrowed()) { K.showRun(); return; }
  clearInterval(c.countT);
  c.play = 'run'; c.gone = false; c.beganP = now; c.ends = []; c.endP = null;
  c.run = K.begin(c.set.puzzles, { progress: (x) => { while (c.ends.length < x.run.results.length) c.ends.push(performance.now()); if (C === c) soon(Math.max(0, 500 - (performance.now() - (c.sentP || 0)))); }, left: (s, closing) => left(c, s, closing), ended: (s) => ended(c, s) });
  K.flash('Go', 'good', true); K.say('Go');
  soon();
}
// The room ended this page's run (its player came back on another page, or it was unheard of for too long): it stops here,
// told why (elsewhere) or by the result. What it had is kept by the room, not shown.
function stopped() {
  const c = C, x = c.run;
  if (x && !x.ended) { x.gone = 'left'; c.gone = true; K.R.end(x.run, performance.now()); keepRec(c, x); keepRun(c, x); sendResult(c, x); x.ended = true; }
  dropBoard(); c.play = 'ended'; c.taken = true;
}
// The board back, and the run screen as it was for solo runs.
function dropBoard() { clearInterval(C.countT); C.play = null; C.run = null; K.end(); plain(); }
function plain() { $('#rush-run')?.classList.remove('duel'); $('#duel-bar')?.classList.add('hidden'); }

// ---------- the run ----------
function progressBody(c = C) {
  if (!c.run || (c.play !== 'run' && c.play !== 'ended')) return {};
  const run = c.run.run, R = K.R;
  c.sentP = performance.now();
  return { p: { round: c.round, began: true, marks: D.marksOf(run.results).slice(0, 100), timing: timing(c), combo: run.bestCombo, left: Math.round(R.timeLeft(run, performance.now())), paused: run.pausedAt != null && !run.over, age: Math.round(performance.now() - c.beganP), ...(c.play !== 'ended' ? {} : c.gone ? { gone: true } : { end: true }) } };
}
// Here in a round it can't play (opened again, its leave lost on the way): said, or the room would wait for its run.
function quitBody(c) {
  const s = c.s, r = s?.seats[s.me]?.run;
  return r && (s.phase === 'run' || s.phase === 'done') && !c.play && c.set?.round !== s.round && r.over !== 'done' ? { quit: s.round } : {};
}
// (what D.timingOf reads: its times are from go, on performance.now())
function timing(c, run = c.run.run) {
  const over = run.over || c.gone || c.play === 'ended';
  return D.timingOf(run.results, c.ends, { go: c.goP, began: c.beganP, end: !over ? null : run.over ? run.endedAt : c.endP ||= performance.now() });
}
// The other player, over the board: a name, a score and a time, and nothing that moves.
function strip() {
  const el = $('#duel-bar');
  if (!el || !C.s) return;
  const o = D.stripText(you(), serverNow(), C.s.goAt ?? Infinity);
  const dead = C.fails > 0 && performance.now() - C.lastOk > 5000;
  const html = dead ? '<span class="duel-bar-msg">No connection</span>'
    : `<span class="duel-bar-name">${K.esc(o.name)}</span><span><b>${o.score}</b> ✓</span><span><b>${o.errors}</b> ✗</span><span class="duel-bar-time">${K.esc(o.time)}</span>`;
  if (el.innerHTML !== html) el.innerHTML = html;
}
// The page is being left (or closed) in the middle of a run, or in its end beat.
function left(c, s, closing = false) {
  if (s.ended || K.timedOut(s)) { s.gone = 'ended'; s.ended = true; c.gone = false; c.play = 'ended'; keepRec(c, s); keepRun(c, s); sendResult(c, s, true); if (closing) K.beacon?.(URL_, { page: PAGE, ...guest(), op: 'poll', code: c.code, seat: c.seat, n: ++asked, ...progressBody(c) }); return; } // (its clock had run out: a finished run)
  s.gone = 'left';
  c.gone = true; keepRec(c, s); keepRun(c, s);
  const body = { op: 'leave', code: c.code, seat: c.seat, ...progressBody(c) };
  call(body, { keepalive: true }).catch(() => {});
  if (closing) K.beacon?.(URL_, { page: PAGE, ...guest(), ...body });
}
// The run's end beat is over (or the board died: told to the room as left). Kept and sent whatever is on screen by now.
function ended(c, s) {
  c.play = 'ended'; keepRec(c, s); keepRun(c, s);
  if (!s.gone) sendResult(c, s, C !== c);
  if (C !== c) return;
  c.key = null;
  plain();
  if (s.boardDown) c.down = true;
  drive();
  soon();
}
// Finished, waiting for the other.
function watch() {
  const s = C.s, o = you(), mine = C.run && C.round === s.round ? { score: C.run.run.score, errors: C.run.run.errors } : me().run;
  const lost = o.here !== 'on' && !o.run.over;
  if (C.key !== 'watch') {
    screen('watch', `<h1 tabindex="-1" id="duel-h"></h1>
      <p class="rush-err" id="duel-why"></p><table class="duel-table" id="duel-live"></table><p class="muted" id="duel-wait" role="status"></p>
      <div class="rush-row"><button type="button" id="duel-back">Back</button></div>`);
    $('#duel-back').onclick = () => K.home();
  }
  const r = me().run; // (not over, and not played here: quitBody)
  text('#duel-h', C.down ? 'Your run ended' : r.over === 'left' ? (r.never ? 'You didn’t start' : 'You left') : r.over || C.round === s.round ? 'Time’s up' : 'You left');
  if (C.down) $('#duel-why').textContent = K.SAYS.stopped;
  set('#duel-live', `<tr><th></th><th scope="col">Solved</th><th scope="col">Mistakes</th><th scope="col">Time left</th></tr>
    <tr>${who(me(), true)}<td>${mine.score}</td><td>${mine.errors}</td><td>–</td></tr>
    <tr>${who(o)}<td>${o.run.score}</td><td>${o.run.errors}</td><td>${K.esc(D.stripText(o, serverNow(), s.goAt ?? Infinity).time)}</td></tr>`);
  text('#duel-wait', C.fails && performance.now() - C.lastOk > 5000 ? 'No connection. Trying again…' : lost ? `Waiting for ${nameOf(o)}’s result…` : o.run.over ? '' : `${nameOf(o)} is still playing.`);
}
const nameOf = (x) => x?.name ?? 'Guest';
const who = (x, mine = false, sub = '') => `<th scope="row"><span class="duel-name">${K.esc(nameOf(x))}</span>${mine ? ' <em>you</em>' : ''}${sub ? `<small>${K.esc(sub)}</small>` : ''}</th>`;

// ---------- the result ----------
function result() {
  const s = C.s, a = me(), b = you(), o = D.outcome(a.run, b.run), key = 'result' + s.round;
  // Painted once a round; what polls change is written in its place (the panel, an open dialog and the focus stay).
  if (C.key !== key) {
    screen(key, `<div class="duel-res"><h1 tabindex="-1" id="duel-h">${D.headText(o.win)}</h1><div id="duel-notes"></div><div class="duel-vs" id="duel-vs"></div>
      <p class="muted flush" id="duel-sent" role="status"></p>
      <div class="rush-row"><button type="button" class="primary" id="duel-rematch">Rematch</button>${cards() ? '<button type="button" id="duel-share">Share</button>' : ''}<button type="button" id="duel-back">Back</button></div>
      <p class="rush-err board" id="duel-board"></p><p class="muted" id="duel-wait" role="status"></p>
      <div id="duel-run"></div><h2 id="duel-cards-h" class="hidden">Puzzles</h2><ol class="rush-cards" id="duel-cards"></ol><dialog class="rush-dlg" id="duel-look" aria-labelledby="duel-look-h"></dialog></div>`);
    $('#duel-rematch').onclick = () => ready();
    if ($('#duel-share')) $('#duel-share').onclick = () => share($('#duel-share'), link(s.round));
    $('#duel-back').onclick = () => K.home();
    C.view = resultView(K);
  }
  text('#duel-h', D.headText(o.win));
  if (!s.prov) K.tellDuel({ id: runId(C, s.round), ...(a.run.over === 'left' ? { left: true } : {}), s: [a.run.score, b.run.score], ...(b.name ? { name: b.name } : {}) });
  set('#duel-notes', `${C.nb?.round === s.round ? `<p class="rush-newbest flush" role="status">${K.R.newBestText(C.nb.nb)}</p>` : ''}${o.by === 'errors' ? '<p class="muted flush">Decided on mistakes.</p>' : ''}${s.prov ? b.run.over === 'left' ? `<p class="muted flush">${K.esc(nameOf(b))} lost connection. Score may change.</p>` : '' : ''}${C.down ? `<p class="rush-err">${K.esc(K.SAYS.stopped)}</p>` : ''}`);
  set('#duel-vs', [[a, 'you', 'You'], [b, 'them', nameOf(b)]].map(([x, cls, name]) => `<div class="${cls}"><span class="duel-name">${K.esc(name)}</span><b>${x.run.score}<span class="sr-only"> solved</span></b>${D.leftText(x.run) ? `<small>${D.leftText(x.run)}</small>` : ''}</div>`).join(''));
  // (provisional: this player's own run and puzzles; the other's lane waits, and is filled in when it is known)
  const own = s.prov ? s.own ?? ownRun() : null, run = own ? { ...a.run, ...own, ids: undefined } : a.run, ids = own?.ids ?? s.ids ?? [];
  try { C.view.update({ runs: [run, b.run], names: ['You', nameOf(b)], ids, puzzles: puzzlesOf(ids, run), wait: !!s.prov }); } catch (e) { console.warn(e); } // (the scores and Rematch stand without it)
  if ($('#duel-share')) $('#duel-share').disabled = !s.card; // (until its link shows the result)
  const gone = s.phase === 'closed' || b.here === 'gone' || b.here === 'away', rb = $('#duel-rematch');
  const up = C.board && K.frameUp();
  if (!gone && !s.off) boardCheck();
  rb.disabled = gone || !!s.off || (!up && !C.want); rb.textContent = C.want && up ? 'Rematch ✓' : up || gone || s.off || C.boardBad ? 'Rematch' : 'Loading board…';
  rb.setAttribute('aria-pressed', C.want);
  text('#duel-wait', s.phase === 'closed' ? D.SAYS[s.why] || D.SAYS.idle : s.off ? D.SAYS.off : b.here === 'gone' ? `${nameOf(b)} left.` : b.here === 'away' ? (s.prov && b.run.over === 'left' ? '' : `${nameOf(b)} is away.`) : C.want ? `Waiting for ${nameOf(b)}…` : b.ready ? `${nameOf(b)} wants a rematch.` : noteLine(s));
  text('#duel-sent', queued().some((x) => x.body.seat === C.seat && x.body.round === s.round) ? 'Saved here. Will send when online.' : '');
  boardLine();
}
// (as s.own, from this page: a server from before has none)
function ownRun() {
  const c = C;
  if (!c.run || c.round !== c.s.round) return null;
  const marks = D.marksOf(c.run.run.results).slice(0, 100);
  return { marks, combo: c.run.run.bestCombo, timing: timing(c), ids: c.run.run.results.slice(0, marks.length).map((x) => x.id) };
}
// What the cards are drawn from: this player's own record of a puzzle (rush-rules.js recordOf: the move they played, as they
// saw it), else the puzzle as the round handed it out, else its id alone. The record is kept for this tab (a reload); the
// puzzles are asked of the room again if they went with the page (it gives them once both are done).
const RUN = 'tinue.duelRun';
function keepRec(c, s) {
  try { c.rec = { code: c.code, round: c.round, rec: K.R.recordOf(s.run, s.puzzles, Date.now()) }; sessionStorage.setItem(RUN, JSON.stringify(c.rec)); } catch {}
}
// The run in Recent runs, once a round and seat: finished, or left with what was finished. Its scores and the other's name
// come with the final result (result()). One the board ended isn't kept, as a solo one isn't.
const runId = (c, round) => `${c.code.slice(0, 8)}/${round}/${c.s.me}`;
function keepRun(c, s) {
  if (s.boardDown) return;
  try {
    const run = { ...s.run, results: s.gone === 'left' ? s.run.results.filter((x) => !x.unfinished) : s.run.results };
    K.R.end(run, performance.now());
    K.saveDuel({ ...K.R.recordOf(run, s.puzzles, Date.now()), duel: { id: runId(c, c.round), ...(s.gone === 'left' ? { left: true } : {}) } });
  } catch (e) { console.warn(e); }
}
function puzzlesOf(ids, mine) {
  const c = C, r = c.s.round;
  if (c.rec?.round !== r) { c.rec = { round: r }; try { const x = JSON.parse(sessionStorage.getItem(RUN)); if (x?.code === c.code && x.round === r && K.R.validRecord(x.rec)) c.rec = x; } catch {} }
  const own = new Map((c.rec.rec?.puzzles ?? []).map((p) => [p.id, p]));
  const out = (c.round === r && c.run?.puzzles) || (c.set?.round === r && c.set.puzzles) || (c.pics?.round === r && c.pics.list) || [], set = new Map(out.map((p) => [p?.id, p]));
  const list = ids.map((id, i) => {
    if (own.has(id)) return own.get(id);
    const p = set.get(id), m = mine.marks?.[i];
    if (typeof p?.tps !== 'string') return { id };
    let answer = null; // (of one they finished; one they never reached is still theirs to solve)
    if (m != null) try { answer = K.R.answerAt(p); } catch {}
    return { id, rating: p.rating, solved: m === '1', skipped: true, nomove: true, ms: 0, answer, size: p.size, tps: p.tps, komi: p.komi || 0, ...(p.last ? { last: p.last } : {}), sym: p.sym ?? 0 };
  });
  if (list.some((p) => p.tps == null)) askPics(r, ids.length);
  return list;
}
// (again when the other's late result brings more of them; when it has none to give, ever less often)
async function askPics(round, n) {
  const c = C, w = c.pics?.round === round ? c.pics : null, now = performance.now();
  if (w && (w.busy || w.list?.length >= n)) return;
  const tries = w && w.n >= n ? w.tries : 0, gap = [3e3, 30e3, 120e3][tries - 1] ?? 300e3;
  const again_ = () => { if (C === c && c.key === 'result' + round && c.s.round === round) result(); };
  if (w && tries && now - w.at < gap) return;
  const p = c.pics = { round, n, busy: true, list: w?.list ?? null, tries: tries + 1, at: now };
  let r = null;
  try { r = await call({ op: 'poll', code: c.code, seat: c.seat, pics: round }); } catch {}
  p.busy = false;
  if (Array.isArray(r?.pics) && r.pics.length) { p.list = r.pics; again_(); }
  if (c.stop && !(p.list?.length >= n)) setTimeout(again_, ([3e3, 30e3, 120e3][tries] ?? 300e3) + 100); // (else the next poll)
}
// The server stopped taking duels under us: the own score is all there is.
function lost(why) {
  const r = C.run?.run;
  message(why, D.SAYS[why], r ? `<p class="rush-hero"><span>Solved</span><b>${r.score}</b></p>` : '');
}

// ---------- the lobby ----------
// Its address, as chat apps can show it (server/duel-card.js): on a page whose host has the API's pages too (tinue.me and
// its beta, a dev server); elsewhere the page's own.
const cards = () => { try { const api = window.TINUE_API; return !api || new URL(api).hostname === 'api.' + location.hostname; } catch { return false; } };
const link = (round = 0) => location.origin + K.base() + (cards() ? 'duel/' + C.code + (round ? '/' + round : '') : '#/rush/' + C.code);
function ready() {
  C.want = !C.want; C.wantEp = C.s.ep;
  if (C.key === 'lobby') lobby(); else result();
  soon();
}
function boardCheck() {
  if (C.badP && performance.now() - C.badP < 900) return;
  if (C.checking || (C.board || C.boardBad) && C.board === K.frameUp()) return; // (a board that is down: asked again once it is up, or at Retry)
  const c = C;
  c.checking = true; c.board = false;
  K.frameReady().then((ok) => { c.checking = false; if (C !== c) return; c.board = ok; c.boardBad = !ok; c.badP = ok ? 0 : performance.now(); if (c.key === 'lobby') lobby(); else if (c.key?.startsWith('result') && c.s.phase !== 'load') result(); soon(); });
}
const noteLine = (s) => D.noteText(s.note);
function lobby() {
  const s = C.s, waiting = !s.seats.every(Boolean), key = waiting ? 'wait' : 'lobby';
  if (C.key !== key) {
    screen(key, `<h1 tabindex="-1">Duel</h1><p id="duel-note" role="status"></p>` + (waiting ? `
      <div class="duel-link"><input id="duel-url" readonly aria-label="Link" value="${K.esc(link())}"><button type="button" class="primary" id="duel-copy">Copy link</button>${canShare() ? '<button type="button" id="duel-share">Share</button>' : ''}</div>
      <p class="muted">Waiting…</p>` : `
      <ul class="duel-rows" id="duel-rows"></ul><p class="rush-err board" id="duel-board"></p>`) + `
      <p class="muted rush-small">Most solved wins, then fewer mistakes. Not rated.</p>
      <div class="rush-row">${waiting ? '' : '<button type="button" class="primary rush-go" id="duel-ready">Ready</button>'}<button type="button" id="duel-leave">${s.host ? 'Cancel' : 'Leave'}</button></div>`);
    $('#duel-leave').onclick = () => { send('leave', {}, true); hold(false); C = null; clearTimeout(timer); K.home(); };
    if (waiting) {
      const u = $('#duel-url'), b = $('#duel-copy');
      u.onfocus = () => u.select();
      b.onclick = () => copy(b, link(), u);
      if ($('#duel-share')) $('#duel-share').onclick = () => navigator.share({ url: link() }).catch(() => {});
    } else $('#duel-ready').onclick = ready;
  }
  text('#duel-note', noteLine(s));
  boardCheck();
  if (waiting) return;
  const load = s.phase === 'load';
  set('#duel-rows', [s.me, 1 - s.me].map((i) => {
    const x = s.seats[i], mine = i === s.me, up = mine ? C.board && K.frameUp() : x.board, rdy = mine && C.wantEp === s.ep ? C.want : x.ready;
    const st = !mine && x.here === 'lost' ? 'Reconnecting…' : !mine && x.here === 'away' ? 'Away' : load ? 'Get ready…' : !up ? 'Loading board…' : rdy ? 'Ready' : 'Board ready';
    return `<li class="${rdy || load ? 'on' : ''}"><span><span class="duel-name">${K.esc(nameOf(x))}</span>${mine ? ' <em>you</em>' : ''}</span><span class="duel-st">${st}</span></li>`;
  }).join(''));
  const b = $('#duel-ready'), up = C.board && K.frameUp();
  b.disabled = load || !!s.off || (!up && !C.want); b.setAttribute('aria-pressed', C.want);
  b.textContent = load ? 'Get ready…' : C.want ? 'Ready ✓' : up || C.boardBad ? 'Ready' : 'Loading board…';
  if (s.off) text('#duel-note', D.SAYS.off);
  boardLine();
}
// A board that isn't there, said under the rows (or the result), with a way to try again.
function boardLine() {
  if (C.boardBad !== C.boardSaid) {
    C.boardSaid = C.boardBad;
    $('#duel-board').innerHTML = C.boardBad ? `<span>${K.esc(K.SAYS.load)}</span><button type="button" id="duel-retry">Retry</button>` : '';
    if (C.boardBad) $('#duel-retry').onclick = () => { C.boardBad = C.boardSaid = false; C.badP = 0; $('#duel-board').innerHTML = ''; K.retry(); boardCheck(); };
  }
}
// Copied, said on the button. u: the field it stands in (selected where there is no clipboard to write to).
async function copy(b, url, u = null) {
  const was = b.dataset.was ||= b.textContent;
  let ok = false;
  try { await navigator.clipboard.writeText(url); ok = true; } catch {
    const f = u ?? Object.assign(document.createElement('input'), { value: url, readOnly: true });
    if (!u) b.after(f);
    f.focus(); f.select(); try { ok = document.execCommand('copy'); } catch {}
    if (!u) { f.remove(); b.focus(); }
  }
  b.textContent = ok ? 'Copied' : was;
  setTimeout(() => { b.textContent = was; }, 2000);
}
const share = (b, url) => (canShare() ? navigator.share({ url }).catch(() => {}) : copy(b, url));
const canShare = () => !!navigator.share && !!window.matchMedia?.('(pointer: coarse)').matches;

// ---------- screens ----------
function screen(key, html) {
  if (C) { closeView(C); C.key = key; C.boardSaid = undefined; }
  if (K.borrowed()) K.end();
  plain();
  K.section('rush-duel');
  $('#rush-duel').innerHTML = html;
  window.scrollTo?.(0, 0);
  $('#rush-duel h1')?.focus({ preventScroll: true });
}
const set = (sel, html) => { const el = $(sel); if (el && el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; } };
const text = (sel, t) => { const el = $(sel); if (el && el.textContent !== t) el.textContent = t; };
function message(key, t, more = '') {
  if (C.key === key) return;
  screen(key, `<h1 tabindex="-1">Duel</h1><p role="status">${K.esc(t)}</p>${more}<div class="rush-row"><button type="button" class="primary" id="duel-back">Back</button></div>`);
  $('#duel-back').onclick = () => { C = null; clearTimeout(timer); K.home(); };
}
// (a dialog left open in a hidden page would keep the whole page from taking clicks)
function closeView(c) { c.view?.stop(); c.view = null; const d = $('#duel-look'); if (d?.open) d.close(); }
function over(why) { hold(false); if (C.play) dropBoard(); C.stop = true; clearTimeout(timer); message(why, D.SAYS[why] || D.SAYS.gone); }
// Another page (rush.js leave): nothing more is asked. A seat taken but not played is given back; the first player keeps
// the room while waiting (they may be off to send the link).
export function leave() {
  if (!C) return;
  const s = C.s;
  if (starting() || (s?.phase === 'lobby' && !s.host) || (s?.phase === 'done' && C.play !== 'run')) send('leave', {}, true);
  clearInterval(C.countT); clearTimeout(timer); closeView(C); hold(false);
  C = null;
  plain();
}

// ---------- results waiting to be sent ----------
// Their own queue, whatever page wrote it: a result goes with its seat's token, so who is signed in doesn't matter.
const readQ = () => { try { return K.store.get(QUEUE, []); } catch { return []; } };
const queued = () => K.R.queueOf(readQ(), Date.now()).slice(-QUEUE_MAX);
const writeQ = (q) => { try { if (q.length) K.store.set(QUEUE, q); else K.store.del(QUEUE); } catch {} };
const without = (run) => queued().filter((x) => x.body.run !== run);
function sendResult(c, s, keepalive = false) {
  if (!s.run.results.length) return; // (nothing finished: the room has it from the polls)
  const body = { ...K.result(s), code: c.code, seat: c.seat, round: c.round, run: c.seat + '|' + c.round, timing: timing(c, s.run) };
  writeQ([...without(body.run), { t: Date.now(), body }].slice(-QUEUE_MAX));
  post(body, keepalive);
}
async function post(body, keepalive = false, timeout) {
  let r = null, failed = false;
  try { r = await K.api(URL_ + '/result', body, { quiet: true, keepalive, timeout }); } catch { failed = true; }
  if (K.R.postOutcome(r, failed) === 'keep') return failed ? null : false;
  writeQ(without(body.run));
  if (r.best) K.counted(r);
  if (C && r.newBest && C.code === body.code) { C.nb = { round: body.round, nb: r.newBest }; if (C.key === 'result' + body.round) result(); }
  if (C) soon();
  return true;
}
// A run finished here and not taken yet goes before this page says the one that played it is gone (or takes its seat): it
// counts, where a run given up for gone is left. 'sent' (or none), 'net' (no network), 'kept' (the server's no, tried later).
async function sendOwn(c) {
  const mine = queued().filter((x) => x.body.code === c.code);
  if (!mine.length) return 'sent';
  if (performance.now() < c.ownP) return 'kept';
  for (const x of mine) { const r = await post(x.body, false, 8000); if (!r) { if (r === false) c.ownP = performance.now() + 15e3; return r === false ? 'kept' : 'net'; } }
  return 'sent';
}
let flushing = false, flushed = -1e9;
async function flushQueue(every = 0) {
  if (flushing || performance.now() - flushed < every || navigator.onLine === false) return;
  flushing = true; flushed = performance.now();
  try { for (const x of queued()) if (!await post(x.body)) break; } finally { flushing = false; }
}
