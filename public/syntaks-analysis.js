// Syntaks in this browser for the analysis view (the beta's: analysis-view.js): several lines, live, one search at a time.
// The engine (the file play-on uses, through the browser's cache) is fetched and compiled once; syntaks/analysis-worker.js
// runs it in a worker of its own. Play-on's worker (syntaks.js) is not touched.
//
//   const local = createLocal({ later, drop });
//   if (local.supports(6, 2)) await local.load();   // the only thing that downloads
//   local.go({ tps, komi, lines: 3, ms, nodes }, { onLines, onDone, onFail });   // replaces the search running
//   local.stop();      // that search says no more
//   local.release();   // and its worker and memory go (go makes another)
// onLines and onDone get the server's answer (server/syntaks.js shape: White's view), with kns on the last.
import { canonPTN } from './shared/ptn.js';
import * as play from './syntaks.js';

const workerURL = new URL('./syntaks/analysis-worker.js' + (import.meta.url.match(/\?v=[\w.]+/)?.[0] || ''), import.meta.url);
const HANG = 4000, SLOW = 60, FAILS = 2; // a search this long past its limit is stuck; nodes/ms; failures before the page gives up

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

async function download() {
  const res = await fetch(play.wasmURL);
  if (!res.ok) throw new Error('syntaks.wasm: HTTP ' + res.status);
  return WebAssembly.compileStreaming && (res.headers.get('content-type') || '').includes('wasm') ? WebAssembly.compileStreaming(res) : WebAssembly.compile(await res.arrayBuffer());
}

export function createLocal({ later, drop, get = download, spawn = () => new Worker(workerURL), engine = play, nav = globalThis.navigator || {} }) {
  let state = 'idle', loading = null, module = null, worker = null, run = null, seq = 0, fails = 0, slow = false;
  const end = () => { if (run) drop(run.t); run = null; };
  function release() {
    end();
    if (worker) { worker.onmessage = worker.onerror = null; worker.terminate(); worker = null; }
  }
  // Any failure, the worker's or a search's: its instance isn't trusted again.
  function fail(why) {
    const r = run;
    release();
    if (++fails >= FAILS) { state = 'failed'; module = null; }
    r?.onFail(new Error(why));
  }
  function open() {
    const w = worker = spawn();
    w.onerror = (e) => { if (worker === w) fail('syntaks worker: ' + (e.message || 'failed')); };
    w.onmessage = ({ data }) => {
      if (worker !== w || data.type === 'ready') return;
      if (data.type === 'error' && data.id == null) return fail(data.error);
      if (data.id !== run?.id) return; // (a search left)
      if (data.type === 'error') return fail(data.error);
      const r = run, done = data.type === 'done';
      if (done && !data.infos.length) return fail('syntaks gave no evaluation');
      if (done) { end(); if (data.kns != null) slow = data.kns < SLOW; }
      (done ? r.onDone : r.onLines)(shape(data, r.tps, r.lines), data.kns);
    };
    w.postMessage({ type: 'init', module });
  }
  return {
    // Not where data is to be saved, or on a phone with little memory (an instance is 88 MB): the server answers there.
    supports: (size, komi) => state !== 'failed' && engine.supports(size, komi) && !nav.connection?.saveData && !/2g/.test(nav.connection?.effectiveType || '') && !(nav.deviceMemory < 2),
    status: () => state, // 'idle' | 'loading' | 'ready' | 'failed'
    slow: () => slow,    // too slow here to be asked first
    busy: () => !!run,
    load() {
      if (loading) return loading;
      state = 'loading';
      // (play-on fetching it now: then the browser's cache answers)
      loading = (engine.status() === 'loading' ? engine.load().catch(() => {}) : Promise.resolve()).then(get).then((m) => { module = m; state = 'ready'; }, (e) => { state = 'failed'; throw e; });
      loading.catch(() => {});
      return loading;
    },
    go({ tps, komi = 0, lines = 3, ms = 3000, nodes = 3e6 }, on) {
      end();
      const id = ++seq;
      run = { id, tps, lines, ...on, t: later(() => { if (run?.id === id) fail('syntaks worker: no answer'); }, ms + HANG) };
      try {
        if (!worker) open();
        worker.postMessage({ type: 'go', id, tps, halfKomi: Math.round(komi * 2), lines, ms, nodes });
      } catch (e) { fail(String(e.message || e)); }
    },
    stop() { if (!run) return; end(); worker?.postMessage({ type: 'stop' }); },
    release,
  };
}
