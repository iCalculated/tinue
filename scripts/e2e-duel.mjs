// A live Rush duel in two headless Chromes (a profile each), against the real server on a throwaway database of sample
// puzzles with TINUE_CONTEST=1, PTN Ninja's stand-in for the board (scripts/e2e-standin.mjs). Each browser comes in
// through its own proxy here, which can be slow (2 s each way), shortens the run (RUSH_MS in the page's copy of
// rush-rules.js) and counts what is asked. Phases (E2E_PHASES, comma separated; default all):
//   full      create, copy the link, join, ready, countdown in step, the live strip, finish, result, rematch, back
//   slow      one side 2 s each way and its wall clock 5 minutes off, reduced motion on the other: each gets a full clock
//   leave     a player leaves in the countdown: back to waiting; another takes the seat; one closes mid-run; a reload mid-run
//   nav       off the page and back: the Rush tab mid-run, Duel again after leaving the lobby, Start and then Duel, a hidden tab
//   board     PTN Ninja never loads (the lobby), or stops answering mid-run (no Rematch until it is back)
//   restart   the server is restarted mid-run
//   result    the result page: lanes (drag, keys, replay, a finger's scroll), cards, the larger picture, polls, a reload, a rematch
//             under an open picture, and made-up results at each size (long names, 60 and 0, one puzzle, left, no timing, a late start)
//   others    a third player, an unknown link, the switch off (client, then server)
//   boxes     the board's box is the same with every strip text, at 1280x800, 390x844 and 320x568; the screens at each size
//   node scripts/e2e-duel.mjs [shots dir]       ports $E2E_PORT (9581) to +5
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { testServer, ROOT } from './lib/boot.mjs';
import { standin, STANDIN_ARGS, STANDIN_PATTERN } from './e2e-standin.mjs';
import { Game } from '../public/shared/tak.js';

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = process.argv[2] || null, PORT0 = +(process.env.E2E_PORT || 9581);
const PHASES = (process.env.E2E_PHASES || 'full,slow,leave,nav,board,restart,result,others,boxes').split(',');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tinue-e2e-duel-')));
const SAMPLE = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/rush-sym-sample.json'), 'utf8'));
const DB = path.join(tmp, 't.db'), S = testServer(tmp);
let child = null, RUN_MS = 22e3;
const boot = async (on = true) => { child = await S.boot(DB, on ? { TINUE_CONTEST: '1' } : {}); };
const watchdog = setTimeout(() => { console.error('timed out'); bye(2); }, +(process.env.E2E_LIMIT || 1800e3));
const all = [];
function bye(code) { for (const b of all) b.kill(); child?.kill(); setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} process.exit(code); }, 500); }

await boot();
{ await S.stop(child); const d = new DatabaseSync(DB);
  const ins = d.prepare('INSERT INTO puzzles (id, size, tps, plies, tree, source, init_rating, rating, komi, turn) VALUES (?,?,?,?,?,?,?,?,?,1)');
  for (let i = 0; i < 260; i++) { const p = SAMPLE[i % 8]; ins.run('e' + i, 6, p.tps, p.plies, JSON.stringify(p.tree), 't', 1000 + i * 3, 1000 + i * 3, p.komi || 0); }
  d.close(); await boot(); }

// ---------- a browser and its way in ----------
async function browser(k, { slow = 0, skew = 0, calm = false, duel = true } = {}) {
  const b = { slow, duel, name: 'p' + k, reqs: [], errors: [] }, port = PORT0 + 2 * k, dt = port + 1;
  b.base = `http://127.0.0.1:${port}/`;
  const proxy = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    b.reqs.push(req.url);
    const api = req.url.startsWith('/api/');
    if (api && b.slow) await sleep(b.slow);
    if (b.hold && req.url.startsWith(b.hold)) await sleep(3000);
    if (b.cut) return res.destroy();
    const up = http.request({ host: '127.0.0.1', port: S.PORT, method: req.method, path: req.url, headers: { ...req.headers, 'accept-encoding': 'identity', host: `127.0.0.1:${S.PORT}` } }, async (r) => {
      const out = []; for await (const c of r) out.push(c);
      let buf = Buffer.concat(out);
      if (req.url.startsWith('/rush-rules.js')) buf = Buffer.from(buf.toString().replace('RUSH_MS = 180e3', `RUSH_MS = ${RUN_MS}`));
      if (req.url.startsWith('/config.js') && !b.duel) buf = Buffer.from(buf.toString().replace('TINUE_DUEL = true', 'TINUE_DUEL = false'));
      if (b.rewrite && req.url === '/api/rush/duel') { const j = JSON.parse(buf); buf = Buffer.from(JSON.stringify(j.phase ? b.rewrite(j, JSON.parse(Buffer.concat(chunks))) : j)); }
      if (api && b.slow) await sleep(b.slow);
      const h = { ...r.headers, 'cache-control': 'no-store' }; delete h['content-length']; delete h['transfer-encoding']; delete h.etag;
      res.writeHead(r.statusCode, h); res.end(buf);
    });
    up.on('error', () => res.destroy()); up.end(Buffer.concat(chunks));
  });
  await new Promise((r) => proxy.listen(port, '127.0.0.1', r));
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${dt}`, `--user-data-dir=${path.join(tmp, 'chrome' + k + Date.now())}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,800', '--mute-audio', ...STANDIN_ARGS, 'about:blank'], { stdio: 'ignore' });
  b.kill = () => { try { chrome.kill(); } catch {} proxy.closeAllConnections?.(); proxy.close(); };
  all.push(b);
  let target = null;
  for (let i = 0; i < 80 && !target; i++) { try { target = (await (await fetch(`http://127.0.0.1:${dt}/json/list`)).json()).find((x) => x.type === 'page'); } catch {} if (!target) await sleep(150); }
  const attach = async (t) => {
    const ws = new WebSocket(t.webSocketDebuggerUrl), pend = new Map(); let id = 0;
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    const cdp = (method, params = {}) => new Promise((r, j) => { const i = ++id; const to = setTimeout(() => { pend.delete(i); j(new Error('no answer to ' + method)); }, 20e3); pend.set(i, (m) => { clearTimeout(to); m.error ? j(new Error(method + ': ' + m.error.message)) : r(m.result); }); ws.send(JSON.stringify({ id: i, method, params })); });
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { pend.get(m.id)?.(m); pend.delete(m.id); }
      else if (m.method === 'Fetch.requestPaused') standin(cdp, m.params, () => b.mode || 'ok').then((done) => done || cdp('Fetch.continueRequest', { requestId: m.params.requestId }).catch(() => {}));
      else if (m.method === 'Runtime.exceptionThrown') b.errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text); };
    await cdp('Runtime.enable'); await cdp('Page.enable'); await cdp('Fetch.enable', { patterns: [STANDIN_PATTERN] });
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `if (window.top === window) {
      Math.random = () => 0.01; // (every puzzle in its own orientation)
      window.__ev = []; addEventListener('message', (e) => { if (e.origin === 'https://ptn.ninja') window.__ev.push({ t: performance.now(), a: e.data && e.data.action, v: e.data && e.data.value }); }, true);
      ${skew ? `{ const D0 = Date.now.bind(Date); Date.now = () => D0() + ${skew}; }` : ''}
      const f0 = window.fetch; window.fetch = async (u, o) => { const r = await f0(u, o); if (String(u).endsWith('/api/rush/duel')) r.clone().json().then((j) => { if (j.set) window.__set = j.set; if (j.goAt) { window.__goAt = j.goAt; } }).catch(() => {}); return r; };
      window.__seen = []; new MutationObserver(() => { const el = document.querySelector('#rush-clock-t'), t = el && el.getClientRects().length ? el.textContent : null; if (t != null && t !== window.__seen.at(-1)?.t) window.__seen.push({ t, at: performance.timeOrigin + performance.now(), strip: document.querySelector('#rush-strip')?.children.length }); }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });
    }` });
    if (calm) await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    return { ws, cdp };
  };
  const c = await attach(target);
  b.cdp = c.cdp;
  b.ev = async (x) => { const r = await b.cdp('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || r.exceptionDetails.text) + '\n' + x.slice(0, 200)); return r.result?.value; };
  b.until = async (x, what, ms = 25e3) => { const t = Date.now(); while (Date.now() - t < ms) { if (await b.ev(x).catch(() => false)) return; await sleep(40); } throw new Error(`timed out (${b.name}): ${what}; text: ${(await b.text().catch(() => '')).slice(0, 300)}; errors: ${JSON.stringify(b.errors.slice(-3))}`); };
  b.text = () => b.ev(`[...document.querySelectorAll('#view-rush > section')].filter((s) => !s.classList.contains('hidden')).map((s) => s.innerText).join('|')`);
  b.has = (t, ms) => b.until(`[...document.querySelectorAll('#view-rush > section:not(.hidden)')].some((s) => s.innerText.includes(${JSON.stringify(t)}))`, t, ms);
  b.click = async (sel) => { await b.until(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.getClientRects().length && !e.disabled; })()`, 'to click ' + sel);
    const r = await b.ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'center' }); const q = e.getBoundingClientRect(); return { x: q.x + q.width / 2, y: q.y + q.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await b.cdp('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 }); };
  b.mouse = (type, x, y, more = {}) => b.cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: 1, clickCount: 1, ...more });
  b.key = async (key, code = key) => { for (const type of ['keyDown', 'keyUp']) await b.cdp('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: { ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, Escape: 27 }[key] }); };
  b.size = (w, h) => b.cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 700 });
  b.goto = async (hash) => { await b.cdp('Page.navigate', { url: 'about:blank' }); await b.cdp('Page.navigate', { url: b.base + hash }); await b.until(`document.readyState === 'complete' && !!document.querySelector('#view-rush section')`, hash); };
  b.shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const r = await b.cdp('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from(r.data, 'base64')); };
  b.shots3 = async (name) => { for (const [w, h] of SIZES) { await b.size(w, h); await sleep(350); await b.shot(`${name}-${w}`); if (!await b.ev(`document.documentElement.scrollWidth <= innerWidth`)) throw new Error(name + ' scrolls sideways at ' + w); } await b.size(1280, 800); await sleep(200); };
  return b;
}
const SIZES = [[1280, 800], [390, 844], [320, 568]];

// ---------- playing ----------
const legal = (g) => g.legalMoves().map((m) => g.moveToPTN(m));
const winning = (g) => legal(g).find((m) => { const h = g.clone(); h.play(m); return h.result()?.winner === g.toMove; });
const posOf = (p, plies) => { const g = Game.fromTPS(p.tps, p.komi || 0); for (const m of plies) g.play(m); return g; };
async function playable(b, p, plies) {
  const want = posOf(p, plies).toTPS().split(' ')[0];
  await b.until(`(() => { const e = window.__ev, g = e.filter((x) => x.a === 'GAME_STATE').at(-1), ui = e.filter((x) => x.a === 'SET_UI' && x.v && 'disableBoard' in x.v).at(-1);
    return !!g && g.v.tps.split(' ')[0] === ${JSON.stringify(want)} && ui?.v.disableBoard === false; })()`, 'playable ' + want, 15e3);
  await sleep(300); // (LOCK_MS: a new puzzle takes nothing at first)
}
const send = (b, m) => b.ev(`document.querySelector('#board iframe').contentWindow.postMessage({ action: 'INSERT_PLY', value: ${JSON.stringify(m)} }, 'https://ptn.ninja'), 1`);
// the first puzzle on the board solved (or missed); k: how many are done already
async function solve(b, k, wrong = false) {
  const p = (await b.ev('window.__set'))[k];
  let plies = [], node = p.tree;
  for (;;) {
    await playable(b, p, plies);
    const g = posOf(p, plies);
    if (wrong) {
      await send(b, legal(g).find((m) => /^[a-f][1-6]$/.test(m) && !(m in node)));
      for (let i = 0; i < 200 && await b.ev(`document.querySelectorAll('#rush-strip li').length`) === k; i++) { await b.ev(`(() => { const g = document.querySelector('#rush-giveup'); if (g && !g.classList.contains('hidden') && !g.disabled) g.click(); })()`); await sleep(100); }
      break;
    }
    const m = node === 'win' ? winning(g) : Object.keys(node)[0];
    await send(b, m);
    if (node === 'win' || !node[m].r) break;
    plies = [...plies, m, node[m].r]; node = node[m].n;
  }
  await b.until(`document.querySelectorAll('#rush-strip li').length > ${k}`, 'a mark', 20e3);
}
const bar = (b) => b.ev(`document.querySelector('#duel-bar')?.innerText.replace(/\\s+/g, ' ').trim()`);
const onRun = (b) => b.until(`!document.querySelector('#rush-run').classList.contains('hidden') && document.querySelectorAll('#duel-bar:not(.hidden)').length === 1`, 'the run screen', 40e3);
const begun = (b) => b.until(`/^\\d:\\d\\d$/.test(document.querySelector('#rush-clock-t').textContent) && !!document.querySelector('#rush-turn.white, #rush-turn.black')`, 'the run', 40e3);
const ended = (b, ms = RUN_MS + 30e3) => b.until(`!document.querySelector('#rush-duel').classList.contains('hidden')`, 'the end', ms);
const codeOf = (b) => b.ev(`location.hash.split('/')[2]`);
async function pair(a, b) {
  await newRoom(a);
  await b.goto('#/rush/' + await codeOf(a));
  await a.until(`!!document.querySelector('#duel-ready') && !document.querySelector('#duel-ready').disabled`, 'a ready'); await b.until(`!!document.querySelector('#duel-ready') && !document.querySelector('#duel-ready').disabled`, 'b ready');
}
async function newRoom(a) {
  await a.goto('#/rush'); await a.click('#rush-duel-go'); await a.until(`!!document.querySelector('#duel-leave')`, 'a room');
  if (await a.ev(`!document.querySelector('#duel-url')`)) { await a.click('#duel-leave'); await a.click('#rush-duel-go'); } // (an earlier step's lobby, its friend still there)
  await a.has('Send this link');
}
const ready2 = async (a, b) => { await a.click('#duel-ready'); await b.click('#duel-ready'); await onRun(a); await onRun(b); };
const startAt = (b) => b.ev(`(() => { const s = window.__seen; for (let i = s.length - 1; i >= 0; i--) if (/^\\d:\\d\\d$/.test(s[i].t) && /^[1-5]?$/.test(s[i - 1]?.t ?? 'x')) return s[i].at; return null; })()`);
const solo = () => { const d = new DatabaseSync(DB, { readOnly: true }); const r = ['rush_runs', 'rush_lead', 'attempts'].map((t) => d.prepare('SELECT COUNT(*) n FROM ' + t).get().n); d.close(); return r.join(); };

let ok = 0, failed = 0;
const step = async (phase, name, fn) => { if (!PHASES.includes(phase)) return; const t = Date.now(); try { await fn(); ok++; console.log('ok', name, `(${((Date.now() - t) / 1000).toFixed(0)} s)`); } catch (e) { failed++; for (const b of all) b.mode = b.hold = b.cut = null; console.error('FAIL', name, '\n', e.stack); for (const b of all) { await b.shot?.('FAIL-' + phase + '-' + b.name).catch(() => {}); console.error(b.name, b.errors?.slice(-3)); } } };

const A = await browser(0), B = await browser(1);
await step('full', 'a whole duel: link, lobby, countdown in step, live strip, finish, result, rematch, back', async () => {
  const s0 = solo();
  await A.goto('#/rush'); await A.until(`!!document.querySelector('#rush-duel-go')`, 'Duel'); await sleep(400); await A.shots3('1-start');
  await A.click('#rush-duel-go'); await A.has('Send this link to a friend'); await A.has('Waiting for someone to join');
  assert.equal(await A.ev(`document.querySelector('#duel-url').value`), A.base + '#/rush/' + await codeOf(A));
  await A.shots3('2-waiting');
  await A.ev(`Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { window.__copied = t; } } }), 1`); await A.click('#duel-copy'); assert.equal(await A.ev('window.__copied'), A.base + '#/rush/' + await codeOf(A)); await A.has('Copied');
  await B.goto('#/rush/' + await codeOf(A)); await A.has('Board ready'); await B.has('Board ready');
  await B.click('#duel-ready'); await A.until(`[...document.querySelectorAll('.duel-rows li')][1].innerText.includes('Ready')`, 'theirs'); await sleep(300); await A.shots3('3-ready');
  assert.ok(!await A.ev('window.__set') && !await B.ev('window.__set'), 'no puzzles before both are ready');
  await A.ev('window.__seen.length = 0'); await B.ev('window.__seen.length = 0');
  await A.click('#duel-ready'); await onRun(A);
  await A.until(`document.querySelector('#rush-clock-t').textContent === '4'`, '4'); await A.shot('4-countdown-1280');
  await B.until(`document.querySelector('#rush-clock-t').textContent === '3'`, '3', 3000).catch(() => {});
  await begun(A); await begun(B);
  const seen = (await A.ev('window.__seen')).map((x) => x.t); assert.match(seen.join(' '), /5 4 3 2 1 (0:\d\d|3:00|0:\d\d)/, seen.join(' '));
  const [ga, gb] = [await startAt(A), await startAt(B)]; console.log(`   go: ${(gb - ga).toFixed(0)} ms apart`); assert.ok(Math.abs(ga - gb) < 400, 'go in step: ' + (gb - ga));
  assert.deepEqual((await A.ev('window.__set')).map((p) => p.id), (await B.ev('window.__set')).map((p) => p.id));
  const box0 = await A.ev(`JSON.stringify(document.querySelector('#rush-board').getBoundingClientRect())`);
  await solve(A, 0); await B.until(`document.querySelector('#duel-bar').innerText.replace(/\\s+/g, ' ').includes('1 ✓')`, 'their score', 4000); assert.match(await bar(B), /^Guest 1 ✓ 0 ✗ \d:\d\d$/);
  await solve(B, 0); await solve(A, 1);
  await A.shot('5-run-1280'); assert.equal(await A.ev(`JSON.stringify(document.querySelector('#rush-board').getBoundingClientRect())`), box0, 'the board is where it was');
  await ended(A); await ended(B);
  await A.has('You won'); await B.has('You lost'); const t = await A.text(); assert.match(t, /Puzzles/); assert.match(t, /Rematch/);
  await sleep(400); await A.shots3('7-result'); await B.shot('7-result-lost-1280');
  const d = new DatabaseSync(DB, { readOnly: true }); const rows = d.prepare('SELECT seat, score, over, marks, flags, played_at FROM duel_results ORDER BY seat').all(); d.close();
  assert.deepEqual(rows.map((r) => [r.seat, r.score, r.over, r.marks, r.flags]), [[0, 2, 'done', '11', null], [1, 1, 'done', '1', null]]); assert.ok(rows.every((r) => r.played_at));
  // no trace in solo: the server's tables, this browser's history, bests, queue and spares of a duel
  assert.equal(solo(), s0);
  assert.deepEqual(await A.ev(`['rushHistory', 'rushQueue', 'rushBest', 'duelQueue'].map((k) => localStorage.getItem('tinue.' + k))`), [null, null, null, null]);
  // rematch
  const first = (await A.ev('window.__set')).map((p) => p.id);
  await A.click('#duel-rematch'); await B.has('Guest wants a rematch'); await A.has('Waiting for Guest'); await B.shot('8-rematch-1280'); await B.click('#duel-rematch'); await onRun(A); await begun(A); await begun(B);
  const second = (await A.ev('window.__set')).map((p) => p.id); assert.ok(!second.some((x) => first.includes(x)), 'fresh puzzles');
  await solve(A, 0, true); await ended(A); await ended(B); await A.has('You lost'); await A.has('Decided on mistakes');
  await B.click('#duel-back'); await B.until(`location.hash === '#/rush' && !!document.querySelector('#rush-go')`, 'back'); await A.has('Guest left.'); assert.ok(await A.ev(`document.querySelector('#duel-rematch').disabled`));
  // solo works after it, without the strip, its clock waiting for the first move
  await B.click('#rush-go'); await B.until(`!document.querySelector('#rush-run').classList.contains('hidden')`, 'solo'); await sleep(1500);
  assert.ok(await B.ev(`document.querySelector('#duel-bar').classList.contains('hidden') && !document.querySelector('#rush-run').classList.contains('duel')`)); assert.match(await B.ev(`document.querySelector('#rush-note').textContent`), /clock starts with your first move/); await B.ev(`location.hash = '#/'`);
  assert.ok(![...A.reqs, ...B.reqs].some((u) => /duel\?|seat=|code=|gid=/.test(u)), 'nothing in a URL');
});
await step('full', 'finishing first: the other is seen still playing, then the result', async () => {
  await pair(A, B); await ready2(A, B); await begun(A); await begun(B);
  await solve(A, 0, true); await solve(A, 1, true); // (a mistake costs 10 s: A's clock is out first)
  await ended(A); await A.has('Guest is still playing'); await A.shots3('6-waiting-other'); await ended(B); await A.has('Rematch'); await B.has('You won');
});

await step('slow', 'one side 2 s each way with its wall clock 5 min off, the other with reduced motion: both get a full clock and the same puzzles', async () => {
  B.kill(); all.splice(all.indexOf(B), 1); await sleep(500);
  const C = await browser(2, { slow: 0, skew: 300e3 }), D = await browser(1, { calm: true });
  await C.goto('#/rush'); await C.click('#rush-duel-go'); await C.has('Send this link'); C.slow = 2000;
  await D.goto('#/rush/' + await codeOf(C)); await C.until(`!!document.querySelector('#duel-ready') && !document.querySelector('#duel-ready').disabled`, 'c'); await D.click('#duel-ready'); await C.click('#duel-ready');
  await onRun(C); await onRun(D); await begun(D); await begun(C);
  const [gc, gd] = [await startAt(C), await startAt(D)]; console.log(`   go: ${(gc - gd).toFixed(0)} ms apart at 4 s round trips`); assert.ok(Math.abs(gc - gd) < 2500, String(gc - gd));
  for (const x of [C, D]) { const s = (await x.ev('window.__seen')).filter((y) => /^\d:\d\d$/.test(y.t)); assert.ok(s.some((y) => y.t === `0:${RUN_MS / 1000}`), 'a full clock: ' + s.map((y) => y.t).slice(0, 5)); }
  // the same intro waits for both: reduced motion doesn't open a duel's puzzle sooner
  await solve(D, 0); await C.until(`document.querySelector('#duel-bar').innerText.includes('1 ✓') || document.querySelector('#duel-bar').innerText.includes('1\\n✓')`, 'live over a slow line', 9000).catch(async () => assert.match(await bar(C), /^Guest 1 ✓/));
  await ended(C, 60e3); await ended(D, 60e3); await D.has('You won', 30e3); await C.has('You lost', 30e3);
  C.kill(); all.splice(all.indexOf(C), 1); D.kill(); all.splice(all.indexOf(D), 1); await sleep(500);
});
const B2 = all.includes(B) ? B : await browser(1);

await step('leave', 'a leave in the countdown, a close mid-run, a reload mid-run', async () => {
  await pair(A, B2); await ready2(A, B2); await sleep(800);
  await B2.ev(`location.hash = '#/'`); await A.has('Guest left.'); await A.has('Waiting for someone to join'); assert.ok(!await A.ev(`document.querySelector('#board iframe').ninjaOwner?.borrowed`));
  await B2.goto('#/rush/' + await codeOf(A)); await A.until(`!!document.querySelector('#duel-ready') && !document.querySelector('#duel-ready').disabled`, 'again');
  RUN_MS = 60e3; await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(B2, 0);
  await B2.cdp('Page.navigate', { url: 'about:blank' }); await A.until(`document.querySelector('#duel-bar').innerText.includes('Left')`, 'left', 8000); assert.match(await bar(A), /^Guest 1 ✓ 0 ✗ Left$/); await A.shot('5-run-left-1280');
  await ended(A, 90e3); await A.has('You lost'); await A.has('Left');
  // reload: the run ends with the score so far; the page comes back to the duel
  await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(A, 0); const code = await codeOf(A);
  await A.cdp('Page.reload'); await sleep(600); await A.until(`document.readyState === 'complete' && !!document.querySelector('#duel-live')`, 'watching', 15e3); await A.has('You left'); assert.match(await A.text(), /still playing/); assert.equal(await codeOf(A), code); await B2.until(`document.querySelector('#duel-bar').innerText.includes('Left')`, 'left', 8000);
  await ended(B2, 90e3); await B2.has('You lost'); await A.has('You won'); await A.until(`!document.querySelector('#duel-rematch').disabled`, 'Rematch'); await A.click('#duel-rematch'); await B2.has('wants a rematch');
  RUN_MS = 22e3;
});

await step('nav', 'off the page and back: the run goes on at the Rush tab, Duel again is the same room, Start then Duel is the duel, a hidden tab keeps nothing of solo', async () => {
  RUN_MS = 40e3; await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(A, 0); const code = await codeOf(A);
  await A.click('a[href="#/rush"]'); await sleep(800); assert.equal(await codeOf(A), code); assert.ok(await A.ev(`!document.querySelector('#rush-run').classList.contains('hidden') && !document.querySelector('#duel-bar').classList.contains('hidden')`)); await solve(A, 1);
  await A.ev(`Object.defineProperty(document, 'hidden', { value: true, configurable: true }), Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }), document.dispatchEvent(new Event('visibilitychange')), 1`); await sleep(1500);
  assert.deepEqual(await A.ev(`['rushQueue', 'rushHistory'].map((k) => localStorage.getItem('tinue.' + k))`), [null, null]); await A.ev(`delete document.hidden, delete document.visibilityState, document.dispatchEvent(new Event('visibilitychange')), 1`);
  await B2.until(`/2\\s*✓/.test(document.querySelector('#duel-bar').innerText)`, 'still live', 5000); await ended(A, 90e3); await ended(B2, 90e3); await A.has('You won');
  // the creator goes off from the waiting page; the friend joins; Duel again
  RUN_MS = 22e3; await A.goto('#/rush'); await A.click('#rush-duel-go'); await A.has('Send this link'); const c2 = await codeOf(A); await A.ev(`location.hash = '#/'`); await B2.goto('#/rush/' + c2); await B2.has('Board ready'); await B2.has('Away', 30e3);
  await A.ev(`location.hash = '#/rush'`); await A.click('#rush-duel-go'); await A.until(`!!document.querySelector('#duel-ready')`, 'the lobby'); assert.equal(await codeOf(A), c2); await A.until(`!document.querySelector('#duel-ready').disabled`, 'ready'); await ready2(A, B2); await begun(A); await begun(B2); await ended(A); await ended(B2); await A.has('Draw');
  // Start, then Duel while it loads
  await A.goto('#/rush'); await A.ev(`localStorage.removeItem('tinue.rushSpares'), 1`); A.hold = '/api/rush/run'; await A.click('#rush-go'); await A.click('#rush-duel-go'); await A.has('Send this link'); await sleep(4500); assert.match(await A.text(), /Send this link/); assert.ok(await A.ev(`document.querySelector('#rush-run').classList.contains('hidden')`)); A.hold = null;
  await B2.goto('#/rush/' + await codeOf(A)); await A.until(`!!document.querySelector('#duel-ready') && !document.querySelector('#duel-ready').disabled`, 'Ready'); await A.click('#duel-leave'); await B2.has('The duel was cancelled.');
});
await step('board', 'a board that never loads is said in the lobby, with Retry; one that dies mid-run ends that run, and Rematch waits for it', async () => {
  await S.stop(child); await boot(); // (its limits start over: ten new rooms in ten minutes)
  A.mode = 'never'; await newRoom(A); await B2.goto('#/rush/' + await codeOf(A)); await A.until(`!!document.querySelector('#duel-retry')`, 'Retry', 60e3); await A.shot('11-no-board-1280'); assert.ok(await A.ev(`document.querySelector('#duel-ready').disabled`));
  A.mode = 'ok'; await A.click('#duel-retry'); await A.until(`!document.querySelector('#duel-ready').disabled`, 'the board', 30e3); assert.ok(!await A.ev(`!!document.querySelector('#duel-retry')`)); await B2.until(`[...document.querySelectorAll('.duel-rows li')][1].innerText.includes('Board ready')`, 'seen');
  RUN_MS = 60e3; A.mode = 'die:2'; await pair(A, B2); await ready2(A, B2); await A.has('Your run ended', 60e3); A.mode = 'ok'; await B2.until(`document.querySelector('#duel-bar').innerText.includes('Left')`, 'left', 6000); await A.shot('12-board-died-1280');
  await ended(B2, 90e3); await A.until(`!!document.querySelector('#duel-rematch')`, 'the result'); await A.until(`document.querySelector('#duel-rematch').disabled && !!document.querySelector('#duel-retry')`, 'no Rematch yet', 20e3); await A.shots3('13-board-died-result');
  await A.click('#duel-retry'); await A.until(`!document.querySelector('#duel-rematch').disabled`, 'back', 30e3); await A.click('#duel-rematch'); await B2.has('wants a rematch'); await B2.click('#duel-rematch'); await begun(A); RUN_MS = 22e3;
});

await step('restart', 'a restart of the server mid-run, and a cut connection: the runs go on, the result is whole', async () => {
  RUN_MS = 30e3; await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(A, 0);
  await S.stop(child); await sleep(6500); assert.match(await bar(A), /No connection. Your run continues./); await A.shot('5-run-offline-1280'); await solve(B2, 0); await boot();
  await B2.until(`/1\\s*✓/.test(document.querySelector('#duel-bar').innerText)`, 'back', 12e3); await ended(A, 60e3); await ended(B2, 60e3); await A.has('Draw');
  // the other is cut off, the result meanwhile is provisional, and the run still counts
  RUN_MS = 60e3; await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(A, 0); await solve(B2, 0, true); await solve(B2, 1, true); await solve(B2, 2, true); B2.cut = false; await sleep(1200); A.cut = true; await ended(B2, 90e3);
  if (await B2.ev(`!document.querySelector('#duel-rematch')`)) await B2.until(`!!document.querySelector('#duel-rematch')`, 'provisional', 30e3);
  await B2.has('lost connection. The score may still change.', 30e3); assert.ok(!/Puzzles/.test(await B2.text())); await B2.shot('14-provisional-1280'); A.cut = false; await A.has('You won', 60e3); await B2.has('You lost', 30e3); await B2.has('Puzzles'); RUN_MS = 30e3;
  // the end out of reach: the result waits here and is sent when it can be
  await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(A, 0); await sleep(1500); A.cut = true; await ended(A, 60e3); await A.has('No connection', 15e3);
  assert.equal(await A.ev(`JSON.parse(localStorage.getItem('tinue.duelQueue')).length`), 1); A.cut = false; await A.has('You won', 30e3); await A.until(`localStorage.getItem('tinue.duelQueue') == null`, 'sent', 25e3);
  const d = new DatabaseSync(DB, { readOnly: true }); assert.ok(d.prepare('SELECT * FROM duel_results ORDER BY ts DESC').all()[0].moves > 0); d.close(); RUN_MS = 22e3;
});

// ---------- the result page ----------
const read = (b) => b.ev(`[...document.querySelectorAll('.duel-read')].map((x) => x.innerText.replace(/\\s+/g, ' ').trim())`);
const head = (b) => b.ev(`(() => { const l = document.querySelector('#duel-lanes').getBoundingClientRect(), p = document.querySelector('#duel-playhead').getBoundingClientRect(); return (p.left + 1 - l.left) / l.width; })()`);
const lanes = (b) => b.until(`!!document.querySelector('#duel-lanes') && document.querySelectorAll('#duel-cards .rush-card').length > 0`, 'the lanes', 30e3);
const inView = (b, sel) => b.ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
const shown = (b) => b.ev(`document.querySelector('#duel-look').open && document.querySelector('#duel-look h2').textContent`);
// a made-up run by Rush's own rules: pace in seconds a puzzle, the k-th of misses wrong
function madeUp(n, { pace = 5, misses = [], s = 0, over = 'done', stop = 1e9 } = {}) {
  let at = s, clock = 180e3, combo = 0, marks = ''; const t = []; let best = 0, r = 7;
  for (let i = 0; i < n && clock > 0; i++) {
    r = (r * 1103515245 + 12345) % 2147483648; const d = Math.round(pace * 1000 * (0.4 + 0.04 * i) * (0.5 + r / 2147483648));
    if (d >= clock || at + d > stop) break;
    at += d; clock -= d;
    if (misses.includes(i)) { combo = 0; clock = Math.max(0, clock - 10e3); marks += '0'; } else { for (let c = combo + 1; c <= combo + 1 + (i > 14); c++) clock += { 5: 3, 12: 5, 20: 7, 30: 10 }[c] * 1000 || (c > 30 && c % 10 === 0 ? 10e3 : 0); combo += 1 + (i > 14); marks += '1'; }
    best = Math.max(best, combo); t.push([at, clock, combo]);
  }
  return { began: true, score: marks.split('1').length - 1, errors: marks.split('0').length - 1, paused: false, over, left: 0, combo: best, marks, timing: { s, t, e: over === 'done' ? at + clock : at + 1500 } };
}
const PICS = Array.from({ length: 100 }, (_, i) => ({ ...SAMPLE[i % 8], id: 'e' + i, size: 6, rating: 1000 + i * 3 }));
const made = (mine, theirs, { name = null, timing = true, pics = true, here = 'on', run = {} } = {}) => (j, q) => {
  const bare = (r) => { const { timing: x, ...y } = r; return timing ? r : y; }, seats = [];
  seats[j.me] = { ...j.seats[j.me], run: bare(mine) }; seats[1 - j.me] = { ...j.seats[1 - j.me], name, here, run: { ...bare(theirs), ...run } };
  const { prov, why, note, pics: p0, ...rest } = j, ids = PICS.slice(0, Math.max(mine.marks.length, theirs.marks.length)).map((p) => p.id);
  return { ...rest, phase: 'done', seats, ids, ...(q.pics ? { pics: pics ? PICS.slice(0, ids.length) : [] } : {}) };
};
await step('result', 'a real result: both lanes, drag, keys, a finger, replay, the cards and the larger picture; polls change nothing; a reload; a rematch under an open picture', async () => {
  RUN_MS = 22e3; await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2);
  await solve(A, 0); await solve(B2, 0, true); await solve(A, 1); await solve(A, 2, true); await ended(A, 60e3); await ended(B2, 60e3); await lanes(A); await lanes(B2);
  const n = await A.ev(`[...document.querySelectorAll('.duel-lane')].map((l) => l.children.length).join()`); assert.match(n, /^3,[12]$/); assert.match((await read(A))[0], /^2 solved combo 0 0:00$/);
  const vs = (b) => b.ev(`[...document.querySelectorAll('.duel-vs b')].map((x) => x.firstChild.data).join()`); assert.equal(await vs(A), '2,0'); assert.equal(await vs(B2), '0,2');
  // both pages draw the same two runs, each its own first
  const draw = (b) => b.ev(`[...document.querySelectorAll('.duel-lane')].map((l) => [...l.children].map((i) => i.className.replace(/ on| fut/g, '') + i.getAttribute('style')).join())`); assert.deepEqual(await draw(A), (await draw(B2)).reverse());
  // own play in the picture, as the solo review shows it, in the orientation and the corners of this page
  assert.ok(await A.ev(`!!document.querySelector('#duel-cards .rush-card[data-i="2"] .tb-ov .bad')`)); assert.equal(await A.ev(`getComputedStyle(document.querySelector('#duel-cards .rush-pic')).borderRadius`), '0px');
  assert.match(await A.ev(`document.querySelector('#duel-cards .rush-card[data-i="2"]').innerText.replace(/\\s+/g, ' ')`), /You ✗ missed [\d.]+s .*Guest (unfinished|not reached)/);
  // keys
  await A.ev(`document.querySelector('#duel-lanes').focus()`); await A.key('Home'); assert.deepEqual((await read(A))[0], '0 solved combo 0 0:22'); assert.ok(Math.abs(await head(A)) < 0.01); assert.match(await A.ev(`document.querySelector('#duel-lanes').getAttribute('aria-valuetext')`), /^0:00\. You 0 solved, combo 0, 0:22 left\. Guest 0 solved/);
  await A.key('ArrowRight'); assert.equal(await A.ev(`document.querySelector('#duel-lanes').getAttribute('aria-valuenow')`), '2'); assert.equal(await A.ev(`document.querySelectorAll('.duel-lane i.fut').length > 0`), true);
  // drag; polls meanwhile leave it, the focus and the scroll
  const l = await inView(A, '#duel-lanes'), y = l.y + 40; await A.mouse('mousePressed', l.x + 5, y); await A.mouse('mouseMoved', l.x + l.w * 0.3, y); await A.mouse('mouseMoved', l.x + l.w * 0.5, y); await A.mouse('mouseReleased', l.x + l.w * 0.5, y, { buttons: 0 });
  assert.ok(Math.abs(await head(A) - 0.5) < 0.01, String(await head(A))); await A.ev('window.__cards = document.querySelector("#duel-cards").firstElementChild, window.__lanes = document.querySelector("#duel-lanes"), 1'); await sleep(5000);
  assert.ok(Math.abs(await head(A) - 0.5) < 0.01); assert.ok(await A.ev(`window.__cards.isConnected && window.__lanes === document.activeElement`), 'polls repaint nothing');
  // a press on a block: outlined in both lanes and on its card
  const i1 = await inView(A, '.duel-lane.you i[data-i="0"]'); await A.mouse('mousePressed', i1.x + i1.w / 2, i1.y + 10); await A.mouse('mouseReleased', i1.x + i1.w / 2, i1.y + 10, { buttons: 0 });
  assert.deepEqual(await A.ev(`[document.querySelectorAll('.duel-lane i.on').length, document.querySelector('.rush-card.sel').dataset.i, document.querySelector('.rush-card.sel .rush-res').getAttribute('aria-current')]`), [2, '0', 'true']);
  // a card: the larger picture, the playhead where it was finished; Previous, Next, Esc, the focus back
  await A.click('#duel-cards .rush-card[data-i="1"] .rush-res'); assert.equal(await shown(A), 'Puzzle 2 of 3'); assert.match((await read(A))[0], /^2 solved/); assert.match(await A.ev(`document.querySelector('#duel-look').innerText.replace(/\\s+/g, ' ')`), /You ✓ solved [\d.]+s (faster )?combo \d+, 0:\d\d left .*Guest/);
  await sleep(5000); assert.equal(await shown(A), 'Puzzle 2 of 3'); assert.equal(await A.ev('document.activeElement.id'), 'duel-look-x'); await A.click('#duel-look-next'); assert.equal(await shown(A), 'Puzzle 3 of 3'); assert.equal(await A.ev(`document.querySelector('.rush-card.sel').dataset.i`), '2'); assert.match(await A.ev(`document.querySelector('#duel-look').innerText`), /You played/);
  assert.deepEqual(await A.ev(`[document.querySelector('#duel-look a').target, /#\\/puzzle\\/e\\d+\\/0$/.test(document.querySelector('#duel-look a').href)]`), ['_blank', true]);
  await A.key('Escape'); assert.equal(await shown(A), false); await A.until(`document.activeElement.closest('.rush-card')?.dataset.i === '2'`, 'the focus on the card last shown', 2000);
  // replay: to the end in about 12 s, Pause holds it
  await A.ev(`document.querySelector('#duel-lanes').focus()`); await A.key('End'); const t0 = Date.now(); await A.click('#duel-replay'); await sleep(2500); const h1 = await head(A); assert.ok(h1 > 0.1 && h1 < 0.5, String(h1)); assert.equal(await A.ev(`document.querySelector('#duel-replay').textContent`), 'Pause');
  await A.click('#duel-replay'); const h2 = await head(A); await sleep(700); assert.equal(await head(A), h2); assert.equal(await A.ev(`document.querySelector('#duel-replay').textContent`), 'Replay'); await A.click('#duel-replay'); await A.until(`document.querySelector('#duel-replay').textContent === 'Replay'`, 'the end', 15e3); assert.ok(Math.abs(await head(A) - 1) < 0.01); assert.ok(Date.now() - t0 > 11e3 && Date.now() - t0 < 18e3, String(Date.now() - t0));
  await A.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }); await A.click('#duel-replay'); await sleep(300); const seen = new Set(); for (let k = 0; k < 80 && await A.ev(`document.querySelector('#duel-replay').textContent === 'Pause'`); k++) { seen.add((await head(A)).toFixed(3)); await sleep(60); } assert.ok(seen.size >= 3 && seen.size <= 7, [...seen].join()); await A.cdp('Emulation.setEmulatedMedia', { features: [] });
  // a finger: a swipe up from the lanes scrolls and leaves the playhead; sideways drags it
  await A.size(390, 700); await A.cdp('Emulation.setTouchEmulationEnabled', { enabled: true }); await A.ev('window.scrollTo(0, 0)'); await sleep(300); const r = await A.ev(`(() => { const q = document.querySelector('#duel-lanes').getBoundingClientRect(); return { x: q.x, y: q.y, w: q.width }; })()`);
  const was = await head(A); await A.cdp('Input.synthesizeScrollGesture', { x: r.x + r.w / 3, y: r.y + 50, yDistance: -150, gestureSourceType: 'touch', speed: 600 }); await sleep(400); assert.ok(await A.ev('scrollY') > 60, 'scrolled: ' + await A.ev('scrollY')); assert.equal(await head(A), was, 'the playhead stays');
  await A.ev('window.scrollTo(0, 0)'); await sleep(200); for (const [type, x] of [['touchStart', 0.2], ['touchMove', 0.3], ['touchMove', 0.6]]) await A.cdp('Input.dispatchTouchEvent', { type, touchPoints: [{ x: r.x + r.w * x, y: r.y + 50 }] }); await A.cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); assert.ok(Math.abs(await head(A) - 0.6) < 0.02, String(await head(A)));
  await A.cdp('Emulation.setTouchEmulationEnabled', { enabled: false }); await A.size(1280, 800);
  // a reload: the same, the own move too
  const before = await draw(A); await A.cdp('Page.reload'); await sleep(500); await lanes(A); assert.deepEqual(await draw(A), before); assert.ok(await A.ev(`!!document.querySelector('#duel-cards .rush-card[data-i="2"] .tb-ov .bad')`));
  await B2.ev(`sessionStorage.removeItem('tinue.duelRun'), 1`); await B2.cdp('Page.reload'); await sleep(500); await lanes(B2); await B2.until(`document.querySelectorAll('#duel-cards .rush-pic .tb').length === 3`, 'pictures from the room', 10e3);
  assert.ok(![...A.reqs, ...B2.reqs].some((u) => /\/api\/(puzzle|next)\b.*e\d/.test(u)));
  // a rematch while a picture is open: the lobby and the run take the page, nothing stays in the way
  await A.until(`!document.querySelector('#duel-rematch').disabled`, 'Rematch', 30e3); await A.click('#duel-rematch'); await A.click('#duel-cards .rush-card[data-i="0"] .rush-res'); await B2.until(`!document.querySelector('#duel-rematch').disabled`, 'Rematch', 30e3); await B2.click('#duel-rematch'); await onRun(A); assert.ok(!await A.ev(`!!document.querySelector('dialog[open], #duel-look')`)); await begun(A); await solve(A, 0); await ended(A, 60e3); await ended(B2, 60e3);
  // and the page left with one open
  await lanes(A); await A.click('#duel-cards .rush-card[data-i="0"] .rush-res'); await A.ev(`location.hash = '#/'`); await sleep(500); assert.ok(!await A.ev(`!!document.querySelector('dialog[open]')`)); await sleep(300);
});
await step('result', 'made-up results at 1280, 390 and 320: finished, mid-replay, the picture, left, no timing, long names, 60 and 0, one puzzle, a late start, no pictures; no sideways scroll', async () => {
  RUN_MS = 8e3; await pair(A, B2); await ready2(A, B2); await begun(A); await ended(A, 60e3); RUN_MS = 180e3; // (the made-up ones are whole)
  const mine = madeUp(40, { pace: 5, misses: [13] }), theirs = madeUp(40, { pace: 4.6, misses: [9, 14, 17] });
  const set = async (fn, pics = true) => { A.rewrite = fn; await A.ev(`sessionStorage.removeItem('tinue.duelRun'), 1`); await A.cdp('Page.reload'); await sleep(400); await A.until(`document.readyState === 'complete' && !!document.querySelector('#duel-vs b') && document.querySelectorAll('#duel-cards .rush-card').length > 0` + (pics ? ` && !!document.querySelector('#duel-cards .tb')` : ''), 'the result', 20e3); await sleep(500); };
  const wide = () => A.ev(`document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.duel-res *:not(.sr-only):not(.tb-host *)')].every((e) => { const r = e.getBoundingClientRect(); return !r.width || (r.right <= innerWidth + 1 && r.left >= -1); })`);
  const look = async (name) => { for (const [w, h] of SIZES) { await A.size(w, w === 1280 ? 900 : h); await A.ev('window.scrollTo(0, 0)'); await sleep(300); assert.ok(await wide(), name + ' at ' + w); await A.shot(`r-${name}-${w}`); } };
  await set(made(mine, theirs)); await look('finished');
  await A.ev(`document.querySelector('#duel-cards .rush-card[data-i="14"] .rush-res').click(), document.querySelector('#duel-look').close(), 1`); await look('mid');
  await A.ev(`document.querySelector('#duel-cards .rush-card[data-i="9"] .rush-res').click(), 1`); await look('dialog'); assert.ok(await A.ev(`(() => { const r = document.querySelector('#duel-look').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })()`)); await A.ev(`document.querySelector('#duel-look').close(), 1`);
  // a result that changes while it is looked at: what is open, selected and under the playhead stays
  await A.size(1280, 900); await A.ev(`document.querySelector('#duel-cards .rush-card[data-i="3"] .rush-res').click(), 1`); const at = await read(A), cut = { ...theirs, marks: theirs.marks + '1', score: theirs.score + 1, timing: { ...theirs.timing, t: [...theirs.timing.t, [theirs.timing.t.at(-1)[0] + 900, theirs.timing.t.at(-1)[1] - 900, theirs.timing.t.at(-1)[2] + 1]], e: theirs.timing.e } };
  A.rewrite = made(mine, cut, { name: 'Ann' }); await A.until(`document.querySelector('.duel-vs .them b').firstChild.data === '${cut.score}'`, 'the new score', 8000); assert.equal(await shown(A), 'Puzzle 4 of ' + Math.max(mine.marks.length, cut.marks.length)); assert.deepEqual([(await read(A))[0], await A.ev(`document.querySelector('.rush-card.sel').dataset.i`), await A.ev('document.activeElement.id')], [at[0], '3', 'duel-look-x']); assert.match(await A.ev(`document.querySelector('#duel-look').innerText`), /Ann/); await A.ev(`document.querySelector('#duel-look').close(), 1`);
  const gone = madeUp(40, { pace: 4.6, misses: [4], stop: 60e3, over: 'left' }); await set(made(mine, gone, { name: 'Ann', here: 'gone' })); await look('left'); assert.match((await read(A))[1], /Left$/);
  await set(made(mine, theirs, { timing: false, name: 'Ann' })); await look('notiming'); await A.has('No replay for this duel.'); assert.ok(!await A.ev(`!!document.querySelector('.duel-lane')`)); await A.click('#duel-cards .rush-card[data-i="1"] .rush-res'); assert.ok(await shown(A)); await A.ev(`document.querySelector('#duel-look').close(), 1`);
  await set(made(madeUp(64, { pace: 2.2 }), { ...madeUp(0), timing: { s: 0, t: [], e: 180e3 } }, { name: 'A_very_long_name_2020_WW' })); await look('sixty');
  await set(made(madeUp(1), { ...madeUp(0, { over: 'left' }), never: true, began: false, timing: undefined }, { name: 'WWWWWWWWWWWWWWWWWWWW' })); await look('one'); assert.match((await read(A))[1], /Didn’t start$/);
  const late = madeUp(30, { pace: 6, s: 42e3 }), last = madeUp(30, { pace: 5 }); const z = last.timing.t.at(-1); last.marks += '1'; last.score++; last.timing.t.push([z[0] + z[1] - 60, 60, z[2] + 1]); last.timing.e = z[0] + z[1]; await set(made(last, late)); await look('late'); assert.ok(await A.ev(`[...document.querySelectorAll('.duel-lane i')].every((i) => i.getBoundingClientRect().width >= 3.9 && i.getBoundingClientRect().right <= i.parentElement.getBoundingClientRect().right + 0.6)`));
  await set(made(mine, theirs, { pics: false }), false); await sleep(800); await look('nopics'); assert.ok(!await A.ev(`!!document.querySelector('#duel-cards .rush-pic')`)); await A.click('#duel-cards .rush-card[data-i="2"] .rush-res'); assert.equal(await shown(A), false); assert.equal(await A.ev(`document.querySelector('.rush-card.sel').dataset.i`), '2');
  await set(made(mine, theirs, { name: '<img src=x onerror=window.__x=1>' })); assert.ok(!await A.ev(`window.__x || document.querySelector('.duel-res img')`)); A.rewrite = null; RUN_MS = 22e3; await A.size(1280, 800);
});

await step('others', 'a third player, an unknown link, the same player twice, the switches', async () => {
  await pair(A, B2); const code = await codeOf(A), C = await browser(2);
  await C.goto('#/rush/' + code); await C.has('This duel is full.'); await C.shots3('9-full');
  await C.goto('#/rush/' + 'x'.repeat(16)); await C.has('over or doesn’t exist'); await C.shots3('10-unknown');
  await C.click('#duel-back'); await C.until(`!!document.querySelector('#rush-duel-go') && location.hash === '#/rush'`, 'start');
  await A.click('#duel-leave'); await B2.has('The duel was cancelled.');
  // off in the page: nothing of it is asked for or shown, and a link is the ordinary Rush page
  C.duel = false; C.reqs.length = 0; await C.goto('#/rush/' + code); await C.until(`!!document.querySelector('#rush-go')`, 'Rush'); assert.equal(await C.ev('location.hash'), '#/rush'); assert.ok(!await C.ev(`!!document.querySelector('#rush-duel-go, #rush-duel, #duel-bar')`)); assert.ok(!C.reqs.some((u) => /duel/.test(u)), C.reqs.filter((u) => /duel/.test(u)).join());
  // off at the server (or a server from before): said plainly
  C.duel = true; await S.stop(child); await boot(false); await C.goto('#/rush'); await C.click('#rush-duel-go'); await C.until(`document.querySelector('#rush-err').textContent === 'Duels aren’t available right now.'`, 'off'); await C.goto('#/rush/' + code); await C.has('Duels aren’t available right now.');
  await S.stop(child); await boot(); C.kill(); all.splice(all.indexOf(C), 1);
});

await step('boxes', 'the board\'s box never moves, from the countdown through the run, with every strip text and long name; no sideways scroll', async () => {
  const d = new DatabaseSync(DB); d.close(); RUN_MS = 60e3;
  for (const [w, h] of SIZES) {
    await A.size(w, h); await pair(A, B2); await A.click('#duel-ready'); await B2.click('#duel-ready'); await onRun(A); await A.until(`/^[1-5]$/.test(document.querySelector('#rush-clock-t').textContent)`, 'count'); await sleep(300); await A.shot(`4-countdown-${w}`);
    const box = () => A.ev(`JSON.stringify([document.querySelector('#rush-board').getBoundingClientRect(), document.documentElement.scrollWidth <= innerWidth])`), b0 = await box();
    assert.ok(b0.endsWith('true]'), 'no sideways scroll at ' + w);
    await begun(A); await sleep(600); assert.equal(await box(), b0, 'at go, ' + w); await solve(A, 0); await sleep(700); assert.equal(await box(), b0, 'after a solve, ' + w); await A.shot(`5-run-${w}`);
    for (const t of ['A_very_long_name_2020', 'Reconnecting…', 'No connection. Your run continues.', '']) { await A.ev(`(document.querySelector('#duel-bar').innerHTML = '<span class="duel-bar-name">${t}</span><span><b>88</b> ✓</span><span><b>88</b> ✗</span><span class="duel-bar-time">Reconnecting…</span>', 1)`); assert.equal(await box(), b0, t + ' ' + w); }
    const f = await A.ev(`(() => { const r = document.querySelector('#rush-board').getBoundingClientRect(), b = document.querySelector('#duel-bar').getBoundingClientRect(); return { bottom: r.bottom, h: innerHeight, bar: b.bottom <= r.top }; })()`); assert.ok(f.bar); if (w === 1280) assert.ok(f.bottom <= f.h, 'the board fits: ' + JSON.stringify(f));
  }
  await A.size(1280, 800); RUN_MS = 22e3;
});

for (const b of all) if (b.errors.length) { failed++; console.error('page errors', b.name, b.errors.slice(0, 5)); }
clearTimeout(watchdog);
console.log(failed ? `${failed} FAILED, ${ok} ok` : `all ${ok} ok`);
bye(failed ? 1 : 0);
