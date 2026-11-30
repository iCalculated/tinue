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
  const el = () => ({ classList: { add() {}, remove() {}, toggle() {} }, dataset: {}, style: {}, textContent: '', innerHTML: '', value: '', setAttribute() {}, focus() {} });
  const $ = (s) => { if (!els.has(s)) els.set(s, el()); return els.get(s); };
  globalThis.document = { hidden: false, querySelector: $, addEventListener: (k, f) => { listen.doc[k] = f; } };
  globalThis.window = { addEventListener: (k, f) => { listen.win[k] = f; }, scrollTo() {} };
  globalThis.location = { origin: 'http://x' };
  const ss = {}; globalThis.sessionStorage = { getItem: (k) => ss[k] ?? null, setItem: (k, v) => { ss[k] = v; } };
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), store = {};
  const net = { up: W.up || 0, down: W.down || 0, cut: false, dropLeave: false }, board = { up: W.board !== false };
  let s = null, section = null, run = null, hooks = null, began = null, counting = false, retries = 0, given = null;
  const K = { $, R, esc: (x) => x, token: () => null, gid: () => W.gid, section: (x) => { section = x; }, SAYS: { stopped: 'STOPPED', load: 'LOAD' }, flash() {}, say() {}, base: () => '/beta/', home() {},
    frameReady: async () => board.up, frameUp: () => board.up, retry() { retries++; }, borrowed: () => true, showRun: async () => { counting = true; },
    store: { get: (k, d) => store[k] ?? d, set: (k, v) => { store[k] = v; }, del: (k) => { delete store[k]; } },
    begin(puzzles, h) { began = performance.timeOrigin + performance.now(); hooks = h; given = puzzles; run = { run: R.newRun('rush'), puzzles }; R.startClock(run.run, performance.now()); return run; },
    result: (x) => ({ ...R.resultBody(x.run, 0, {}), playedAt: Date.now() }), timedOut: () => false, end() { run = null; },
    async api(path, body) {
      if (net.cut || (net.dropLeave && body.op === 'leave')) { await sleep(20); throw new TypeError('network'); }
      await sleep(net.up);
      const r = await (await fetch(W.base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
      await sleep(net.down);
      if (net.cut) throw new TypeError('network');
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
    solve: (n) => { for (let i = 0; i < n; i++) { const p = given[run.run.results.length]; R.correct(run.run, 1); R.finish(run.run, { id: p.id, solved: true, ms: 1000, mv: [], sym: 0 }); } hooks.progress(run); },
    end: () => { R.end(run.run, performance.now()); run.ended = true; hooks.ended(run); },
    boardDies: () => { const x = run; board.up = false; x.boardDown = true; hooks.left(x); R.end(x.run, performance.now()); x.ended = true; hooks.ended(x); },
    state: () => ({ s, section, began, counting, retries, playing: D.playingNow?.(), running: !!run, screen: tags($('#rush-duel').innerHTML), html: $('#rush-duel').innerHTML, wait: $('#duel-wait').textContent, ready: $('#duel-ready').textContent, rematch: { text: $('#duel-rematch').textContent, disabled: $('#duel-rematch').disabled }, boardLine: tags($('#duel-board').innerHTML), live: tags($('#duel-live').innerHTML) }),
  };
  parentPort.on('message', async ({ id, c, a }) => { try { parentPort.postMessage({ id, r: await cmds[c](...a) }); } catch (e) { parentPort.postMessage({ id, e: e.stack }); } });
}
