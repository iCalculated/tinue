// Syntaks in this browser for the analysis view (the beta's: analysis-view.js): several lines, live, one search at a time.
// The engine (the file play-on uses, through the browser's cache) is fetched and compiled once; syntaks/analysis-worker.js
// runs it in a worker of its own. Play-on's worker (syntaks.js) is not touched.
//
//   const local = createLocal({ later, drop });
//   if (local.supports(6, 2)) await local.load();   // the only thing that downloads
//   local.go({ tps, komi, lines: 3, ms, nodes }, { onLines, onDone, onFail });   // replaces the search running
//   local.stop();      // that search says no more, and ends (a short search at most runs on)
//   local.release();   // and its worker and memory go (go makes another)
// onLines and onDone get the server's answer (server/syntaks.js shape: White's view), with kns on the last.
import { canonPTN } from './shared/ptn.js';
import * as play from './syntaks.js';

// The worker's two files, kept with the engine: a worker ended in a long search is replaced without the network.
const v = import.meta.url.match(/\?v=[\w.]+/)?.[0] || '', FILES = [new URL('./syntaks/worker.js' + v, import.meta.url), new URL('./syntaks/analysis-worker.js' + v, import.meta.url)];
let workerURL = null;
async function script(signal) {
  const texts = await Promise.all(FILES.map(async (u) => { const r = await fetch(u, { signal }); if (!r.ok) throw new Error(u.pathname + ': HTTP ' + r.status); return r.text(); }));
  workerURL ||= URL.createObjectURL(new Blob([texts.join('\n;')], { type: 'text/javascript' }));
}
// HANG: a search this long past its limit is stuck. DEAF: so is a worker that doesn't answer. SLOW: nodes/ms, twice running (a phone so slow ends several plies below the server), or once under VERY. FAILS: before
// the page gives up. LONG: when a search's long part begins, and CALM: not so soon after a worker was ended in one (its
// memory takes a moment to go). STALL: a download without a byte. WAIT: for play-on's own. RETRY, TRIES: after a failed one.
const HANG = 4000, DEAF = 2000, SLOW = 150, VERY = 60, FAILS = 2, LONG = 380, CALM = 3000, STALL = 8000, WAIT = 60e3, RETRY = 60e3, TRIES = 3;

// Engine numbers are the side to move's; the page speaks from White's side, as the server does.
export function shape({ infos, depth, nodes, ms }, tps, lines) {
  const white = tps.split(' ')[1] !== '2', sgn = white ? 1 : -1;
  const line = (i) => {
    const wdl = i.wdl && (white ? i.wdl : i.wdl.slice().reverse()), mate = i.mate == null ? null : sgn * i.mate;
    return { scoreCp: i.cp == null ? null : sgn * i.cp, mate, winProb: mate != null ? (mate > 0 ? 1 : 0) : wdl ? (wdl[0] + wdl[1] / 2) / 1000 : null, wdl, pv: i.pv.slice(0, 12).map(canonPTN) };
  };
  const r = { engine: 'syntaks', side: white ? 'white' : 'black', ...line(infos[0]), best: infos[0].pv[0] ? canonPTN(infos[0].pv[0]) : null, depth, nodes, ms };
  if (lines > 1) {
    r.lines = infos.slice(0, lines).map((i) => { const l = line(i); return { move: l.pv[0] ?? null, ...l, depth: i.depth }; });
    r.multipv = r.lines.length > 1;
  }
  return r;
}

// Its bytes are watched: none for STALL and it is given up. (A stuck request would also hold up play-on's own for the same
// file: the browser's cache makes the second wait for the first.) What came stays in the browser's cache where it can resume.
export async function download(signal, moving) {
  const [res] = await Promise.all([fetch(play.wasmURL, { signal }), workerURL || script(signal)]);
  if (!res.ok) throw new Error('syntaks.wasm: HTTP ' + res.status);
  moving();
  const body = res.body?.pipeThrough && typeof TransformStream === 'function' ? res.body.pipeThrough(new TransformStream({ transform(x, c) { moving(); c.enqueue(x); } })) : res.body;
  const wasm = (res.headers.get('content-type') || '').includes('wasm'), seen = body ? new Response(body, { headers: { 'content-type': wasm ? 'application/wasm' : 'application/octet-stream' } }) : res;
  return WebAssembly.compileStreaming && wasm ? WebAssembly.compileStreaming(seen) : WebAssembly.compile(await seen.arrayBuffer());
}

export function createLocal({ later, drop, now = () => performance.now(), get = download, spawn = () => new Worker(workerURL), engine = play, nav = globalThis.navigator || {} }) {
  let state = 'idle', loading = null, tries = 0, again = -1e9, stuckT = null, cut = null, yielded = false;
  let module = null, worker = null, run = null, seq = 0, fails = 0, slow = false, lag = 0;
  let sent = 0, deafT = null, longTo = 0, killed = -1e9; // messages sent; unheard for DEAF; when the long search running ends; a worker last ended in one
  const end = () => { if (run) drop(run.t); run = null; };
  const hears = () => { drop(deafT); deafT = null; };
  function away() { // the worker, not the search
    hears(); longTo = 0;
    if (worker) { worker.onmessage = worker.onerror = null; worker.terminate(); worker = null; }
  }
  function release() { end(); away(); }
  // Any failure, the worker's or a search's: its instance isn't trusted again. One of a search left: the search running
  // now begins again on another.
  function fail(why, stale = false) {
    const r = run;
    away();
    if (++fails >= FAILS) { state = 'failed'; module = null; } else if (stale && r) return post(r);
    end();
    r?.onFail(new Error(why));
  }
  // Told something, a worker answers at once, or after one short search. (Late timers: a sleep, a busy page; it gets one more.)
  const tell = (m) => {
    worker.postMessage({ ...m, n: ++sent });
    if (deafT == null) listen();
  };
  function listen(more) { const w = worker; deafT = later(() => { if (worker !== w) return; if (!more) return listen(true); fail('syntaks worker: silent'); }, more ? 500 : DEAF); }
  // In a long search nothing is heard: the worker is ended, unless it is about to stop by itself.
  function cutLong() {
    if (!worker || longTo - now() < 150) return;
    killed = now();
    away();
  }
  function open() {
    const w = worker = spawn();
    w.onerror = (e) => { if (worker === w) fail('syntaks worker: ' + (e.message || 'failed')); };
    w.onmessage = ({ data }) => {
      if (worker !== w) return;
      if (data.type !== 'heard' || data.n === sent) hears(); else { hears(); listen(); }
      if (data.type === 'ready' || data.type === 'heard') return;
      if (data.type === 'error') return fail(data.error, data.id != null && data.id !== run?.id);
      if (data.type === 'long') { // (begun before it heard of the next: that one gets another worker)
        longTo = now() + data.ms;
        if (data.id !== run?.id) { const r = run; cutLong(); if (r && !worker) post(r); }
        return;
      }
      if (data.id !== run?.id) return; // (a search left)
      const r = run, done = data.type === 'done';
      if (done && !data.infos.length) return fail('syntaks gave no evaluation');
      if (done) { longTo = 0; end(); if (data.kns != null) { lag = data.kns < SLOW ? lag + 1 : 0; slow = lag > 1 || data.kns < VERY; } }
      (done ? r.onDone : r.onLines)(shape(data, r.tps, r.lines), data.kns);
    };
    w.postMessage({ type: 'init', module });
  }
  function post(r) {
    try {
      if (!worker) open();
      const long = Math.max(LONG, Math.round(killed + CALM - now())), ms = r.ms + long - LONG; // (made to wait, it still has all its time)
      drop(r.t); r.t = later(() => { if (run === r) fail('syntaks worker: no answer'); }, ms + HANG);
      tell({ type: 'go', id: r.id, tps: r.tps, halfKomi: Math.round(r.komi * 2), lines: r.lines, ms, nodes: r.nodes, long });
    } catch (e) { fail(String(e.message || e)); }
  }
  // play-on or a free game asks for the engine: its download alone
  engine.beforeLoad?.add(() => { if (cut) { yielded = true; cut.abort(); } });
  const until = (p, ms) => new Promise((ok, no) => { const t = later(() => no(new Error('syntaks.wasm: still loading elsewhere')), ms); p.then((x) => { drop(t); ok(x); }, (e) => { drop(t); no(e); }); });
  async function fetched() {
    // (play-on fetching it now: then the browser's cache answers)
    if (engine.status() === 'loading') await until(engine.load().catch(() => {}), WAIT);
    yielded = false;
    const c = cut = new AbortController(), moving = () => { drop(stuckT); if (cut === c) stuckT = later(() => c.abort(), STALL); };
    moving();
    try {
      return await new Promise((ok, no) => { c.signal.addEventListener('abort', () => no(new Error('syntaks.wasm: stopped'))); get(c.signal, moving).then(ok, no); });
    } catch (e) {
      drop(stuckT); cut = null;
      if (!yielded) throw e;
    } finally { drop(stuckT); if (cut === c) cut = null; }
    await null;
    return fetched();
  }
  return {
    // Asked for nowhere data is to be saved, nor on a phone with little memory (an instance is 88 MB): the server answers
    // there. Once it is here, the connection doesn't matter.
    supports: (size, komi) => state !== 'failed' && engine.supports(size, komi) && (state !== 'idle' || !nav.connection?.saveData && !/2g/.test(nav.connection?.effectiveType || '') && !(nav.deviceMemory < 2) && now() >= again),
    status: () => state, // 'idle' | 'loading' | 'ready' | 'failed'
    slow: () => slow,    // too slow here to be asked first
    busy: () => !!run,
    // A download that fails is asked for again at a later step, a minute on, then four; three in all.
    load() {
      if (loading) return loading;
      state = 'loading';
      const p = loading = fetched().then((m) => { module = m; state = 'ready'; }, (e) => {
        loading = null; state = ++tries < TRIES ? 'idle' : 'failed'; again = now() + RETRY * 4 ** (tries - 1);
        throw e;
      });
      p.catch(() => {});
      return p;
    },
    go({ tps, komi = 0, lines = 3, ms = 3400, nodes = 3e6 }, on) {
      end();
      cutLong();
      run = { id: ++seq, tps, komi, lines, ms, nodes, ...on, t: null };
      post(run);
    },
    stop() {
      if (!run) return;
      end();
      cutLong();
      if (worker) try { tell({ type: 'stop' }); } catch (e) { fail(String(e.message || e)); }
    },
    release,
  };
}
