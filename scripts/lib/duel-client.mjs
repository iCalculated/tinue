// The real public/duel.js in a worker thread, with a stand-in page (DOM, board, run screen) and a network that can be slow
// or cut: what scripts/test-duel.mjs plays duels with against a real server, without a browser.
//   const c = duelClient({ base, gid, up, down }); await c.create(); await c.open(code); await c.ready(); await c.state();
import { Worker, isMainThread, parentPort, workerData as W } from 'node:worker_threads';
import * as R from '../../public/rush-rules.js';

export function duelClient(o) {
  const w = new Worker(new URL(import.meta.url), { workerData: { duel: true, ...o } }), wait = new Map();
  let id = 0, dead = null;
  w.on('message', (m) => { const x = wait.get(m.id); wait.delete(m.id); m.e ? x[1](new Error(m.e)) : x[0](m.r); });
  w.on('error', (e) => { dead = e; for (const x of wait.values()) x[1](e); });
  return new Proxy({}, { get: (_, k) => (k === 'then' ? undefined : k === 'stop' ? () => w.terminate() : (...a) => new Promise((r, j) => {
    if (dead) return j(dead);
    const i = ++id, to = setTimeout(() => { wait.delete(i); j(new Error('the page hangs: ' + String(k))); }, 5000);
    wait.set(i, [(v) => { clearTimeout(to); r(v); }, (e) => { clearTimeout(to); j(e); }]);
    w.postMessage({ id: i, c: k, a });
  })) });
}

if (!isMainThread && W?.duel) {
  const els = new Map(), listen = { doc: {}, win: {} };
  const el = () => ({ classList: { add() {}, remove() {}, toggle() {} }, dataset: {}, style: {}, textContent: '', innerHTML: '', value: '', setAttribute() {}, removeAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], focus() {} });
  const $ = (s) => { if (!els.has(s)) els.set(s, el()); return els.get(s); };
  // a screen drawn anew has none of the last one's elements
  let page = ''; const drawn = {}; Object.defineProperty($('#rush-duel'), 'innerHTML', { get: () => page, set: (h) => { page = h; for (const k of [...els.keys()]) if (k.startsWith('#duel-') && k !== '#duel-bar') els.delete(k); drawn.n = (drawn.n || 0) + 1; } });
  globalThis.document = { hidden: false, querySelector: $, addEventListener: (k, f) => { listen.doc[k] = f; } };
  globalThis.window = { addEventListener: (k, f) => { listen.win[k] = f; }, scrollTo() {} };
  globalThis.location = { origin: 'http://x' };
  const ss = {}; globalThis.sessionStorage = { getItem: (k) => ss[k] ?? null, setItem: (k, v) => { ss[k] = v; } };
  // the browser's locks, as the test says them: taken is the names other pages hold; held is this page's
  const taken = new Set(), held = new Set(); const locks = { async request(name, o, f) { if (typeof o === 'function') { f = o; o = {}; } if (o.ifAvailable) return f(taken.has(name) || held.has(name) ? null : {}); held.add(name); try { return await f({}); } finally { held.delete(name); } } };
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, ...(W.locks === false ? {} : { locks }) }, configurable: true });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), store = {};
  const net = { up: W.up || 0, down: W.down || 0, cut: false, dropLeave: false }, board = { up: W.board !== false };
  let told = 0, counted = [], s = null, beacons = [], stalls = 0, asks = [], cardsDrawn = 0, refreshed = 0, section = null, run = null, last = [], hooks = null, began = null, counting = false, retries = 0, given = null;
  const K = { $, R, esc: (x) => x, token: () => null, gid: () => W.gid, section: (x) => { section = x; }, beacon: (path, b) => { beacons.push(b); if (!net.cut) fetch(W.base + path, { method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: JSON.stringify(b) }).catch(() => {}); return true; }, SAYS: { stopped: 'STOPPED', load: 'LOAD' }, flash() {}, say() {}, base: () => '/beta/', home() {},
    frameReady: async () => board.up, frameUp: () => board.up, retry() { retries++; }, borrowed: () => true, showRun: async () => { counting = true; },
    card: (rec, i, o) => (last = rec.puzzles) && `[${i + 1} ${rec.puzzles[i].tps ? 'picture' : 'no picture'} ${rec.puzzles[i].played ?? rec.puzzles[i].wrong ?? ''} ${o.res(i)} | ${o.extra(i)}]`, lookBack: () => { cardsDrawn++; return Object.assign(() => {}, { refresh() { refreshed++; } }); },
    saveDuel: (rec) => { if (rec.puzzles.length) store.rushHistory = R.addDuel(store.rushHistory, rec); }, tellDuel: (d) => { const l = R.tellDuel(store.rushHistory, d); if (l) { store.rushHistory = l; told++; } }, counted: (r) => { counted.push(r.newBest); },
    pic: () => 'picture', paintTheme() {}, sec: (ms) => (ms / 1000).toFixed(1) + 's',
    store: { get: (k, d) => store[k] ?? d, set: (k, v) => { store[k] = v; }, del: (k) => { delete store[k]; } },
    begin(puzzles, h) { began = performance.timeOrigin + performance.now(); hooks = h; given = puzzles; run = { run: R.newRun('rush'), puzzles }; R.startClock(run.run, performance.now()); return run; },
    result: (x) => ({ ...R.resultBody(x.run, 0, {}), playedAt: Date.now() }), timedOut: () => false, end() { run = null; },
    async api(path, body) {
      if (net.cut || (net.dropLeave && body.op === 'leave')) { await sleep(20); throw new TypeError('network'); }
      if (body.pics) asks.push(body.pics);
      if (W.old) delete body.timing, delete body.p?.timing, delete body.pics; // (a page from before)
      if (net.stall && body.op === 'poll') { stalls++; await sleep(8000); throw new TypeError('AbortError'); } // (a request that never settles, until its timeout)
      await sleep(net.up);
      const r = await (await fetch(W.base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
      await sleep(net.down);
      if (net.cut) throw new TypeError('network');
      if (net.noTps && r.pics) delete r.pics[0].tps;
      if (r.phase) s = r;
      return r;
    } };
  const D = await import('../../public/duel.js');
  D.mount(K);
  const tags = (x) => x.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const freeze = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const cmds = {
    create: async () => { const r = await D.create(); D.show(r); return r.code; }, open: (c) => D.open(c), leave: () => D.leave(),
    ready: () => $(s?.phase === 'done' ? '#duel-rematch' : '#duel-ready').onclick(),
    net: (x) => { Object.assign(net, x); }, board: (x) => { Object.assign(board, x); }, hide: (h) => { document.hidden = h; listen.doc.visibilitychange(); },
    sleep: (ms) => { document.hidden = true; listen.doc.visibilitychange(); setTimeout(() => { freeze(ms); document.hidden = false; listen.doc.visibilitychange(); }, 50); },
    solve: async (n) => { for (let i = 0; i < n; i++) { if (i) await sleep(300); const p = given[run.run.results.length]; R.correct(run.run, 1); R.finish(run.run, { id: p.id, rating: p.rating, solved: true, ms: 1000, mv: [], sym: 0, clock: R.timeLeft(run.run, performance.now()), combo: run.run.combo }); hooks.progress(run); } },
    end: () => { R.end(run.run, performance.now()); run.ended = true; hooks.ended(run); },
    miss: () => { const p = given[run.run.results.length]; R.wrong(run.run, performance.now()); R.finish(run.run, { id: p.id, rating: p.rating, solved: false, ms: 1000, mv: [], sym: 0, wrong: 'a1', at: [], clock: R.timeLeft(run.run, performance.now()), combo: 0 }); hooks.progress(run); },
    taken: (l, on) => { for (const n of l) on ? taken.add(n) : taken.delete(n); }, locks: () => ({ held: [...held], kept: store.duelPage ?? null }), keep: (x) => { store.duelPage = x; }, close: () => { hooks?.left(run, true); net.cut = true; D.leave(); }, beacons: () => beacons, queue: (x) => { if (x) store.duelQueue = x; return store.duelQueue ?? null; },
    tab: () => Object.values(ss), forget: () => { delete ss['tinue.duelRun']; }, rewriteRec: (x) => { ss['tinue.duelRun'] = JSON.stringify({ ...JSON.parse(ss['tinue.duelRun']), ...x }); },
    history: () => ({ list: (store.rushHistory ?? []).map((x) => [R.recentLabel(x, '').replace(/, , /, ', '), x.puzzles.length, R.validRecord(x)]), told, counted }),
    boardDies: () => { const x = run; board.up = false; x.boardDown = true; hooks.left(x); R.end(x.run, performance.now()); x.ended = true; hooks.ended(x); },
    state: () => ({ s, section, began, counting, retries, playing: D.playingNow?.(), running: !!run, screen: tags(page.replace(/<h1[^>]*id="duel-h".*?<\/h1>/, $('#duel-h').textContent) + ['notes', 'vs', 'run', 'cards'].map((k) => $('#duel-' + k).innerHTML).join(' ')), drawn: drawn.n, asks, refreshed, puzzles: last, vs: $('#duel-vs').innerHTML, lanes: $('#duel-run').innerHTML, read: $('#duel-run').innerHTML.split('class="duel-read"').slice(1).map((x) => tags('<i ' + x.split('</div>')[0])), cards: tags($('#duel-cards').innerHTML), html: $('#rush-duel').innerHTML, wait: $('#duel-wait').textContent, ready: $('#duel-ready').textContent, rematch: { text: $('#duel-rematch').textContent, disabled: $('#duel-rematch').disabled }, boardLine: tags($('#duel-board').innerHTML), live: tags($('#duel-live').innerHTML) }),
  };
  parentPort.on('message', async ({ id, c, a }) => { try { parentPort.postMessage({ id, r: await cmds[c](...a) }); } catch (e) { parentPort.postMessage({ id, e: e.stack }); } });
}
