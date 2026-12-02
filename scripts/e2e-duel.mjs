// A live Rush duel in two headless Chromes (a profile each), against the real server on a throwaway database of sample
// puzzles with TINUE_CONTEST=1, PTN Ninja's stand-in for the board (scripts/e2e-standin.mjs). Each browser comes in
// through its own proxy here, which can be slow (2 s each way), shortens the run (RUSH_MS in the page's copy of
// rush-rules.js) and counts what is asked. Phases (E2E_PHASES, comma separated; default all):
//   full      create, copy the link, join, ready, countdown in step, the live strip, finish, result, rematch, back
//   slow      one side 2 s each way and its wall clock 5 minutes off, reduced motion on the other: each gets a full clock
//   leave     a player leaves in the countdown: back to waiting; another takes the seat; one closes mid-run; a reload mid-run
//   close     page and API on two origins, as in production: the tab closed, killed, reopened, a second tab, frozen, the network
//             gone in mid-poll; the provisional result and what it becomes
//   nav       off the page and back: the Rush tab mid-run, Duel again after leaving the lobby, Start and then Duel, a hidden tab
//   board     PTN Ninja never loads (the lobby), or stops answering mid-run (no Rematch until it is back)
//   restart   the server is restarted mid-run
//   result    the result page: lanes (hover, keys, taps, a finger's scroll), the panel, cards, the larger picture, polls, a reload, a rematch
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
import * as R from '../public/rush-rules.js';
import * as SYM from '../public/shared/sym.js';
import { picture, pictureHTML } from '../public/rush-look.js';
import { encodeLook, LEGACY } from '../public/ninja-look.js';

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = process.argv[2] || null, PORT0 = +(process.env.E2E_PORT || 9581);
const PHASES = (process.env.E2E_PHASES || 'full,slow,leave,close,nav,board,restart,result,others,boxes').split(',');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tinue-e2e-duel-')));
const SAMPLE = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/rush-sym-sample.json'), 'utf8'));
const DB = path.join(tmp, 't.db'), S = testServer(tmp);
let child = null, RUN_MS = 22e3;
const boot = async (on = true, more = {}) => { child = await S.boot(DB, on ? { TINUE_CONTEST: '1', ...more } : {}); };
const watchdog = setTimeout(() => { console.error('timed out'); bye(2); }, +(process.env.E2E_LIMIT || 1800e3));
const all = [];
function bye(code) { for (const b of all) b.kill(); child?.kill(); setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} process.exit(code); }, 500); }

await boot();
{ await S.stop(child); const d = new DatabaseSync(DB);
  const ins = d.prepare('INSERT INTO puzzles (id, size, tps, plies, tree, source, init_rating, rating, komi, turn) VALUES (?,?,?,?,?,?,?,?,?,1)');
  for (let i = 0; i < 260; i++) { const p = SAMPLE[i % 8]; ins.run('e' + i, 6, p.tps, p.plies, JSON.stringify(p.tree), 't', 1000 + i * 3, 1000 + i * 3, p.komi || 0); }
  d.close(); await boot(); }

// ---------- a browser and its way in ----------
async function browser(k, { slow = 0, skew = 0, calm = false, duel = true, cross = false } = {}) {
  const b = { slow, duel, name: 'p' + k, reqs: [], errors: [] }, port = PORT0 + 2 * k, dt = port + 1;
  b.base = `http://127.0.0.1:${port}/`;
  const proxy = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    b.reqs.push(req.url);
    const api = req.url.startsWith('/api/');
    if (api && b.slow) await sleep(b.slow);
    if (b.hold && req.url.startsWith(b.hold)) await sleep(3000);
    if (b.cut) return res.destroy();
    const up = http.request({ host: '127.0.0.1', port: S.PORT, method: req.method, path: req.url, headers: { ...req.headers, 'accept-encoding': 'identity', host: req.url.startsWith('/duel/') ? req.headers.host : `127.0.0.1:${S.PORT}` } }, async (r) => {
      const out = []; for await (const c of r) out.push(c);
      let buf = Buffer.concat(out);
      if (req.url.startsWith('/rush-rules.js')) buf = Buffer.from(buf.toString().replace('RUSH_MS = 180e3', `RUSH_MS = ${RUN_MS}`));
      if (req.url.startsWith('/config.js') && !b.duel) buf = Buffer.from(buf.toString().replace('TINUE_DUEL = true', 'TINUE_DUEL = false'));
      if (req.url.startsWith('/config.js') && cross) buf = Buffer.from(buf.toString().replace("TINUE_API = ''", `TINUE_API = 'http://localhost:${b.apiPort}'`));
      if (b.rewrite && req.url === '/api/rush/duel') { const j = JSON.parse(buf); buf = Buffer.from(JSON.stringify(j.phase ? b.rewrite(j, JSON.parse(Buffer.concat(chunks))) : j)); }
      if (api && b.slow) await sleep(b.slow);
      const h = { ...r.headers, 'cache-control': 'no-store' }; delete h['content-length']; delete h['transfer-encoding']; delete h.etag;
      res.writeHead(r.statusCode, h); res.end(buf);
    });
    up.on('error', () => res.destroy()); up.end(Buffer.concat(chunks));
  });
  await new Promise((r) => proxy.listen(port, '127.0.0.1', r));
  // (cross: the API as it is, on another site; b.api: what it was asked, as [method, op, content type])
  if (cross) { b.api = []; b.apiPort = PORT0 + 20 + k; const gate = http.createServer(async (req, res) => {
    const chunks = []; try { for await (const c of req) chunks.push(c); } catch {}
    if (b.cut || b.noApi) return res.destroy(); if (b.stuck) { res.on('close', () => {}); return; }
    let op = null; try { op = JSON.parse(Buffer.concat(chunks)).op; } catch {} b.api.push([req.method, op, (req.headers['content-type'] || '').split(';')[0], req.url]);
    const up = http.request({ host: '127.0.0.1', port: S.PORT, method: req.method, path: req.url, headers: { ...req.headers, host: `localhost:${b.apiPort}` } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => res.destroy()); up.end(Buffer.concat(chunks));
  }); await new Promise((r) => gate.listen(b.apiPort, 'localhost', r)); gate.unref(); }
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
  b.cdp = c.cdp; b.target = target.id;
  // another tab of this browser, driven from now on; { cdp, target } of the one before
  b.tab = async () => { const was = { cdp: b.cdp, target: b.target }, t = await (await fetch(`http://127.0.0.1:${dt}/json/new?about:blank`, { method: 'PUT' })).json(); b.cdp = (await attach(t)).cdp; b.target = t.id; return was; };
  b.closeTab = (id) => fetch(`http://127.0.0.1:${dt}/json/close/${id}`);
  b.ev = async (x) => { const r = await b.cdp('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || r.exceptionDetails.text) + '\n' + x.slice(0, 200)); return r.result?.value; };
  b.until = async (x, what, ms = 25e3) => { const t = Date.now(); while (Date.now() - t < ms) { if (await b.ev(x).catch(() => false)) return; await sleep(40); } throw new Error(`timed out (${b.name}): ${what}; text: ${(await b.text().catch(() => '')).slice(0, 300)}; errors: ${JSON.stringify(b.errors.slice(-3))}`); };
  b.text = () => b.ev(`[...document.querySelectorAll('#view-rush > section')].filter((s) => !s.classList.contains('hidden')).map((s) => s.innerText).join('|')`);
  b.has = (t, ms) => b.until(`[...document.querySelectorAll('#view-rush > section:not(.hidden)')].some((s) => s.innerText.includes(${JSON.stringify(t)}))`, t, ms);
  b.click = async (sel) => { await b.until(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.getClientRects().length && !e.disabled; })()`, 'to click ' + sel);
    const r = await b.ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'center' }); const q = e.getBoundingClientRect(); return { x: q.x + q.width / 2, y: q.y + q.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await b.cdp('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 }); };
  b.mouse = (type, x, y, more = {}) => b.cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: 1, clickCount: 1, ...more });
  b.key = async (key, code = key) => { for (const type of ['keyDown', 'keyUp']) await b.cdp('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: { ArrowLeft: 37, ArrowRight: 39, ArrowUp: 38, ArrowDown: 40, Home: 36, End: 35, Escape: 27, Enter: 13, Tab: 9 }[key] }); };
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
const recent = (b) => b.ev(`import('/rush-rules.js').then((R) => R.historyOf(JSON.parse(localStorage.getItem('tinue.rushHistory') || '[]')).map(R.duelText))`);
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
  await a.has('Copy link');
}
const ready2 = async (a, b) => { await a.click('#duel-ready'); await b.click('#duel-ready'); await onRun(a); await onRun(b); };
const startAt = (b) => b.ev(`(() => { const s = window.__seen; for (let i = s.length - 1; i >= 0; i--) if (/^\\d:\\d\\d$/.test(s[i].t) && /^[1-5]?$/.test(s[i - 1]?.t ?? 'x')) return s[i].at; return null; })()`);
const solo = () => { const d = new DatabaseSync(DB, { readOnly: true }); const r = ['rush_runs', 'rush_lead', 'attempts'].map((t) => d.prepare('SELECT COUNT(*) n FROM ' + t).get().n); d.close(); return r.join(); };

let ok = 0, failed = 0;
const step = async (phase, name, fn) => { if (!PHASES.includes(phase)) return; const t = Date.now(); try { await fn(); ok++; console.log('ok', name, `(${((Date.now() - t) / 1000).toFixed(0)} s)`); } catch (e) { failed++; for (const b of all) b.mode = b.hold = b.cut = b.noApi = null; console.error('FAIL', name, '\n', e.stack); for (const b of all) { await b.shot?.('FAIL-' + phase + '-' + b.name).catch(() => {}); console.error(b.name, b.errors?.slice(-3)); } } };

const A = await browser(0), B = await browser(1);
await step('full', 'a whole duel: link, lobby, countdown in step, live strip, finish, result, rematch, back', async () => {
  const s0 = solo();
  await A.goto('#/rush'); await A.until(`!!document.querySelector('#rush-duel-go')`, 'Duel'); await sleep(400); await A.shots3('1-start');
  await A.click('#rush-duel-go'); await A.has('Waiting…');
  assert.equal(await A.ev(`document.querySelector('#duel-url').value`), A.base + 'duel/' + await codeOf(A));
  await A.shots3('2-waiting');
  await A.ev(`Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { window.__copied = t; } } }), 1`); await A.click('#duel-copy'); assert.equal(await A.ev('window.__copied'), A.base + 'duel/' + await codeOf(A)); await A.has('Copied');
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
  // each finished run counts as a solo one: the server's tables, the result page, this browser's bests and Recent runs; nothing queued, no attempts
  assert.deepEqual([s0, solo()].map((x) => x.split(',').map(Number)).reduce((a, b) => b.map((v, i) => v - a[i])), [2, 2, 0]); await A.has('New all-time best'); await B.has('New all-time best');
  assert.deepEqual(await A.ev(`['rushQueue', 'duelQueue'].map((k) => localStorage.getItem('tinue.' + k))`), [null, null]); assert.equal(await A.ev(`JSON.parse(localStorage.getItem('tinue.rushBest'))[6].rush.all`), 2); assert.deepEqual(await recent(A), ['Duel, 2–1 vs Guest']); assert.deepEqual(await recent(B), ['Duel, 1–2 vs Guest']);
  const first = (await A.ev('window.__set')).map((p) => p.id);
  await A.cdp('Page.reload'); await A.has('You won'); await sleep(3000); assert.deepEqual(await recent(A), ['Duel, 2–1 vs Guest'], 'a reload and polls: once');
  // the round's link: shared; whoever played it is sent on, anyone else sees the picture
  { const code = await codeOf(A), link = A.base + 'duel/' + code + '/1', to = (u) => A.cdp('Page.navigate', { url: u });
    await A.ev(`Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { window.__copied = t; } } }), 1`); await A.click('#duel-share'); assert.equal(await A.ev('window.__copied'), link); await A.has('Copied'); await A.has('Share', 4000);
    const kept = await A.ev(`(() => { const x = [sessionStorage.getItem('tinue.duel'), localStorage.getItem('tinue.rushHistory')]; sessionStorage.removeItem('tinue.duel'); localStorage.removeItem('tinue.rushHistory'); return x; })()`);
    await to('about:blank'); await to(link); await A.until(`document.querySelector('img')?.naturalWidth === 1200`, 'the picture'); for (const [w, h] of SIZES) { await A.size(w, h); await sleep(200); await A.shot('15-round-link-' + w); assert.ok(await A.ev('document.documentElement.scrollWidth <= innerWidth')); } await A.size(1280, 800); assert.equal(await A.ev('location.pathname'), '/duel/' + code + '/1'); assert.equal(await A.ev(`document.querySelector('a').textContent`), 'Play Rush');
    await A.ev(`sessionStorage.setItem('tinue.duel', ${JSON.stringify(kept[0])}), localStorage.setItem('tinue.rushHistory', ${JSON.stringify(kept[1])})`); await to('about:blank'); await to(link); await A.until(`location.hash === '#/rush/${code}'`, 'sent on'); await A.has('You won'); await A.until(`!document.querySelector('#duel-rematch').disabled`, 'Rematch'); }
  // rematch
  await A.click('#duel-rematch'); await B.has('Guest wants a rematch'); await A.has('Waiting for Guest'); await B.shot('8-rematch-1280'); await B.click('#duel-rematch'); await onRun(A); await begun(A); await begun(B);
  const second = (await A.ev('window.__set')).map((p) => p.id); assert.ok(!second.some((x) => first.includes(x)), 'fresh puzzles');
  await solve(A, 0, true); await ended(A); await ended(B); await A.has('You lost'); await A.has('Decided on mistakes');
  await B.click('#duel-back'); await B.until(`location.hash === '#/rush' && !!document.querySelector('#rush-go')`, 'back');
  // Recent runs, the bests and Top scores after it; the solo review of the run
  await B.until(`document.querySelectorAll('.rush-recent-row').length === 2 && document.querySelectorAll('.rush-toplist li').length >= 2`, 'the boards'); assert.match(await B.ev(`document.querySelector('#rush-best').innerText`), /1\s*All time|All time\s*1/i); await B.shots3('14-recent');
  { const keep = await B.ev(`localStorage.getItem('tinue.rushHistory')`), rows = await B.ev(`JSON.parse(localStorage.getItem('tinue.rushHistory'))`), mk = (k, duel, more = {}) => ({ ...rows[k % rows.length], t: Date.now() - k * 4e7, ...more, ...(duel ? { duel } : { duel: undefined }) });
    const list = [mk(0, { id: '1', s: [3, 4], name: 'Ann' }), mk(1, null, { score: 12 }), mk(2, { id: '2', s: [12, 21], name: 'Abcdefghij_klmno-pqr' }), mk(3, { id: '3', left: true }), mk(4, { id: '4', left: true, s: [1, 2] }), mk(5, { id: '5' }), mk(6, { id: '6', s: [1, 2], name: '<img src=x onerror=1>' }), mk(7, 7)];
    await B.ev(`localStorage.setItem('tinue.rushHistory', ${JSON.stringify(JSON.stringify(list))}), 1`); await B.goto('#/rush'); await B.until(`document.querySelectorAll('.rush-recent-row').length === 8`, 'rows'); assert.ok(!await B.ev(`!!document.querySelector('#rush-recent img')`)); await sleep(300); await B.shots3('15-recent-rows'); await B.size(390, 844); await B.ev(`document.querySelector('#rush-recent').scrollIntoView(), 1`); await sleep(300); await B.shot('15-recent-rows-390-down'); await B.size(320, 568); await B.ev(`document.querySelector('#rush-recent').scrollIntoView(), 1`); await sleep(300); await B.shot('15-recent-rows-320-down'); await B.size(1280, 800);
    // production (the switch off) on the same storage, and its own run added: nothing lost
    B.duel = false; await B.goto('#/rush'); await B.until(`document.querySelectorAll('.rush-recent-row').length === 8`, 'rows, the switch off'); B.duel = true; await B.goto('#/rush'); await B.click('.rush-recent-row'); await B.has('Duel, 3–4 vs Ann'); await B.until(`document.querySelectorAll('#rush-cards .rush-card').length >= 1`, 'the review'); await sleep(300); await B.shots3('16-review'); await B.ev(`localStorage.setItem('tinue.rushHistory', ${JSON.stringify(keep)}), 1`); await B.goto('#/rush'); }
 await A.has('Guest left.'); assert.ok(await A.ev(`document.querySelector('#duel-rematch').disabled`));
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
  await C.goto('#/rush'); await C.click('#rush-duel-go'); await C.has('Copy link'); C.slow = 2000;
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
  await B2.ev(`location.hash = '#/'`); await A.has('Guest left.'); await A.has('Waiting…'); assert.ok(!await A.ev(`document.querySelector('#board iframe').ninjaOwner?.borrowed`));
  await B2.goto('#/rush/' + await codeOf(A)); await A.until(`!!document.querySelector('#duel-ready') && !document.querySelector('#duel-ready').disabled`, 'again');
  RUN_MS = 60e3; await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(B2, 0);
  await B2.cdp('Page.navigate', { url: 'about:blank' }); await A.until(`document.querySelector('#duel-bar').innerText.includes('Left')`, 'left', 8000); assert.match(await bar(A), /^Guest 1 ✓ 0 ✗ Left$/); await A.shot('5-run-left-1280');
  await ended(A, 90e3); await A.has('You lost'); await A.has('Left');
  // reload: the run ends with the score so far; the page comes back to the duel
  await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(A, 0); const code = await codeOf(A);
  await A.cdp('Page.reload'); await sleep(600); await A.until(`document.readyState === 'complete' && !!document.querySelector('#duel-live')`, 'watching', 15e3); await A.has('You left'); assert.match(await A.text(), /still playing/); assert.equal(await codeOf(A), code); assert.equal((await recent(A))[0], 'Duel, left'); await B2.until(`document.querySelector('#duel-bar').innerText.includes('Left')`, 'left', 8000);
  await ended(B2, 90e3); await B2.has('You lost'); await A.has('You won'); assert.equal((await recent(A))[0], 'Duel, left, 1–0 vs Guest'); await A.until(`!document.querySelector('#duel-rematch').disabled`, 'Rematch'); await A.click('#duel-rematch'); await B2.has('wants a rematch');
  RUN_MS = 22e3;
});

if (PHASES.includes('close')) {
  const X = await browser(8, { cross: true }), Y = await browser(9, { cross: true });
  await S.stop(child); await boot(true, { TINUE_ORIGINS: [X, Y].map((b) => b.base.slice(0, -1)).join() });
  const play = async (ms = 45e3) => { RUN_MS = ms; await pair(X, Y); await ready2(X, Y); await begun(X); await begun(Y); await solve(X, 0); await sleep(1300); X.api.length = Y.api.length = 0; return codeOf(X); };
  const reopen = async (code) => { const was = await X.tab(); await X.goto('#/rush/' + code); return was; };
  const yLeft = (ms) => Y.until(`document.querySelector('#duel-bar').innerText.includes('Left')`, 'left', ms);
  const whole = async (b) => { await b.until(`document.querySelectorAll('.duel-lane i').length >= 1 && !document.querySelector('.duel-lane.wait')`, 'both lanes', 15e3); assert.doesNotMatch(await b.text(), /lost connection|may change|Waiting|No times/); };
  await step('close', 'a tab closed mid-run says so (cross-origin, its beacon too); the link opened again: both get the whole result, bars and all', async () => {
    const code = await play(), id = X.target; await X.tab(); await X.closeTab(id); await yLeft(4000); const l = X.api.filter((x) => x[1] === 'leave'); console.log('   leave arrived as', JSON.stringify(l.map((x) => x[2]))); assert.ok(l.length);
    await X.goto('#/rush/' + code); await X.has('You left'); await ended(Y, 90e3); await whole(X); await whole(Y); assert.ok(await X.ev(`document.querySelectorAll('#duel-lane-0 i').length`) === 1); await Y.has('Left'); await sleep(300); await X.shots3('left-final');
  });
  await step('close', 'a page killed without a word (a crash: no pagehide), and the link opened again at once: known by its lock, not by 20 s of silence', async () => {
    const code = await play(), id = X.target; X.cdp('Page.crash').catch(() => {}); await sleep(1200); assert.equal(X.api.filter((x) => x[1] === 'leave').length, 0, 'no leave'); const t = Date.now();
    await reopen(code); await X.has('You left', 6000); await yLeft(3000); console.log(`   known ${((Date.now() - t) / 1000).toFixed(1)} s after it was opened`); assert.ok(Date.now() - t < 9000); await ended(Y, 90e3); await whole(X); await whole(Y); await X.closeTab(id);
  });
  await step('close', 'reloaded mid-run, then a second tab: one of them has the seat, and neither changes again, in the run and after it', async () => {
    const code = await play(30e3); await X.cdp('Page.reload'); await X.has('You left', 8000); const a = { cdp: X.cdp, target: X.target }; await reopen(code); await X.has('You left', 6000); const b = { cdp: X.cdp, target: X.target };
    const at = async (t) => { X.cdp = t.cdp; X.target = t.target; return X.text(); }, calm = async (re) => { await sleep(2500); for (let i = 0; i < 10; i++) { assert.match(await at(a), /Open in another tab/); assert.match(await at(b), re); await sleep(900); } };
    await calm(/You left/); await ended(Y, 60e3); await calm(/Puzzles/); await at(b); await X.closeTab(a.target); await whole(X); await whole(Y);
  });
  await step('close', 'finished while out of reach, reloaded there, then the network: the result counts', async () => {
    const code = await play(25e3); X.noApi = true; await solve(X, 1); await solve(X, 2); await ended(X, 60e3); await sleep(500); await X.cdp('Page.reload'); await sleep(2500); assert.match(await X.text(), /Loading|Can’t reach/); X.noApi = false; await ended(Y, 60e3); await whole(X); await whole(Y);
    assert.equal(await X.ev(`document.querySelectorAll('#duel-lane-0 i').length`), 3); for (const b of [X, Y]) assert.doesNotMatch(await b.text(), /Left/); assert.equal(await codeOf(X), code); assert.equal(await X.ev(`localStorage.getItem('tinue.duelQueue')`), null);
  });
  await step('close', 'a second tab of a player in a run kills nothing, though the first is then a hidden one; that one ends with its whole result', async () => {
    const code = await play(50e3), one = await reopen(code), two = X.target; await X.has('Open in another tab'); await X.cdp('Page.bringToFront'); await sleep(35e3); assert.match(await X.text(), /Open in another tab/); assert.doesNotMatch(await bar(Y), /Left/);
    X.cdp = one.cdp; X.target = one.target; assert.equal(await X.ev('document.hidden'), true); await ended(X, 25e3); await X.cdp('Page.bringToFront'); await X.closeTab(two); await ended(Y, 90e3); await whole(X); await whole(Y); assert.doesNotMatch(await X.text(), /Left|You left/);
  });
  await step('close', 'frozen for 25 s, then the network gone in mid-poll: the page goes on by itself, to a whole result', async () => {
    await play(70e3); await X.cdp('Page.setWebLifecycleState', { state: 'frozen' }); await yLeft(30e3); await X.cdp('Page.setWebLifecycleState', { state: 'active' }); await Y.until(`!document.querySelector('#duel-bar').innerText.includes('Left')`, 'back', 8000);
    X.stuck = true; await sleep(12e3); X.stuck = false; X.cut = true; await sleep(3000); X.cut = false; await solve(X, 1); await Y.until(`/2\\s*✓/.test(document.querySelector('#duel-bar').innerText)`, 'live again', 15e3);
    await X.cdp('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }); await sleep(8000); await X.cdp('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await ended(X, 120e3); await ended(Y, 120e3); await whole(X); await whole(Y); assert.doesNotMatch(await X.text(), /Left/);
    { const id = X.target; await X.tab(); await X.closeTab(id); } // (a page once frozen this way takes no clicks from here)
  });
  await step('close', 'the other lost: one\'s own lane, cards and counts, the other\'s waiting; then the whole result in its place', async () => {
    await play(25e3); await solve(Y, 0); await X.ev('1'); await sleep(1200); X.cut = true; await solve(X, 1); await ended(Y, 60e3); await Y.has('Score may change', 40e3); assert.ok(await X.ev('!document.hidden'));
    const t = await Y.text(); assert.match(t, /Waiting…/); assert.doesNotMatch(t, /not reached|You lost connection|No times/); assert.deepEqual(await Y.ev(`[document.querySelectorAll('#duel-lane-0 i').length, document.querySelectorAll('#duel-lane-1 i').length, document.querySelectorAll('#duel-cards .rush-card').length, document.querySelectorAll('#duel-cards .rush-pic .tb').length]`), [1, 0, 1, 1]);
    await sleep(300); await Y.shots3('provisional'); await Y.ev(`window.__h = document.querySelector('#duel-h'), 1`); X.cut = false; await whole(Y); assert.ok(await Y.ev(`window.__h === document.querySelector('#duel-h') && document.querySelectorAll('#duel-lane-1 i').length === 2`), 'in place'); await sleep(300); await Y.shots3('after-provisional');
  });
  RUN_MS = 22e3; for (const b of [X, Y]) b.kill(); await S.stop(child); await boot();
}

await step('nav', 'off the page and back: the run goes on at the Rush tab, Duel again is the same room, Start then Duel is the duel, a hidden tab keeps nothing of solo', async () => {
  RUN_MS = 40e3; const before = (await recent(A)).length; await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(A, 0); const code = await codeOf(A);
  await A.click('a[href="#/rush"]'); await sleep(800); assert.equal(await codeOf(A), code); assert.ok(await A.ev(`!document.querySelector('#rush-run').classList.contains('hidden') && !document.querySelector('#duel-bar').classList.contains('hidden')`)); await solve(A, 1);
  await A.ev(`Object.defineProperty(document, 'hidden', { value: true, configurable: true }), Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }), document.dispatchEvent(new Event('visibilitychange')), 1`); await sleep(1500);
  assert.deepEqual([await A.ev(`localStorage.getItem('tinue.rushQueue')`), (await recent(A)).length], [null, before]); await A.ev(`delete document.hidden, delete document.visibilityState, document.dispatchEvent(new Event('visibilitychange')), 1`);
  await B2.until(`/2\\s*✓/.test(document.querySelector('#duel-bar').innerText)`, 'still live', 5000); await ended(A, 90e3); await ended(B2, 90e3); await A.has('You won');
  // off to another page, or the tab reloaded, in the end beat: the run is kept, sent and counted all the same
  for (const [k, go] of [['nav', `location.hash = '#/'`], ['reload', `location.reload()`]]) {
    RUN_MS = 22e3; await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(A, 0); const n = (await recent(A)).length, c = await codeOf(A);
    await A.until(`document.querySelector('#rush-board-wrap').classList.contains('rush-over')`, 'over', 60e3); await A.ev(go + ', 1'); await ended(B2, 60e3); await B2.has('You lost'); assert.doesNotMatch(await B2.text(), /Left/, k);
    if (k === 'reload') { await ended(A, 30e3); await A.has('You won'); } assert.equal((await recent(A)).length, n + 1, k); assert.match((await recent(A))[0], /^Duel/); assert.equal(await A.ev(`localStorage.getItem('tinue.duelQueue')`), null);
    const d = new DatabaseSync(DB, { readOnly: true }); assert.deepEqual(d.prepare('SELECT score FROM rush_runs WHERE duel LIKE ? ORDER BY duel').all(c + '/%').map((x) => x.score), [1, 0], k); d.close();
    await A.goto('#/rush'); await B2.goto('#/rush');
  }
  // the creator goes off from the waiting page; the friend joins; Duel again
  RUN_MS = 22e3; await A.goto('#/rush'); await A.click('#rush-duel-go'); await A.has('Copy link'); const c2 = await codeOf(A); await A.ev(`location.hash = '#/'`); await B2.goto('#/rush/' + c2); await B2.has('Board ready'); await B2.has('Away', 30e3);
  await A.ev(`location.hash = '#/rush'`); await A.click('#rush-duel-go'); await A.until(`!!document.querySelector('#duel-ready')`, 'the lobby'); assert.equal(await codeOf(A), c2); await A.until(`!document.querySelector('#duel-ready').disabled`, 'ready'); await ready2(A, B2); await begun(A); await begun(B2); await ended(A); await ended(B2); await A.has('Draw');
  // Start, then Duel while it loads
  await A.goto('#/rush'); await A.ev(`localStorage.removeItem('tinue.rushSpares'), 1`); A.hold = '/api/rush/run'; await A.click('#rush-go'); await A.click('#rush-duel-go'); await A.has('Copy link'); await sleep(4500); assert.match(await A.text(), /Copy link/); assert.ok(await A.ev(`document.querySelector('#rush-run').classList.contains('hidden')`)); A.hold = null;
  await B2.goto('#/rush/' + await codeOf(A)); await A.until(`!!document.querySelector('#duel-ready') && !document.querySelector('#duel-ready').disabled`, 'Ready'); await A.click('#duel-leave'); await B2.has('Duel cancelled.');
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
  await S.stop(child); await sleep(6500); assert.match(await bar(A), /No connection/); await A.shot('5-run-offline-1280'); await solve(B2, 0); await boot();
  await B2.until(`/1\\s*✓/.test(document.querySelector('#duel-bar').innerText)`, 'back', 12e3); await ended(A, 60e3); await ended(B2, 60e3); await A.has('Draw');
  // the other is cut off, the result meanwhile is provisional, and the run still counts
  RUN_MS = 60e3; await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(A, 0); await solve(B2, 0, true); await solve(B2, 1, true); await solve(B2, 2, true); B2.cut = false; await sleep(1200); A.cut = true; await ended(B2, 90e3);
  if (await B2.ev(`!document.querySelector('#duel-rematch')`)) await B2.until(`!!document.querySelector('#duel-rematch')`, 'provisional', 30e3);
  await B2.has('lost connection. Score may change.', 30e3); await B2.has('Waiting…'); await B2.shot('14-provisional-1280'); A.cut = false; await A.has('You won', 60e3); await B2.has('You lost', 30e3); await B2.has('Puzzles'); RUN_MS = 30e3;
  // the end out of reach: the result waits here and is sent when it can be
  await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); await solve(A, 0); await sleep(1500); A.cut = true; await ended(A, 60e3); await A.has('No connection', 15e3);
  assert.equal(await A.ev(`JSON.parse(localStorage.getItem('tinue.duelQueue')).length`), 1); A.cut = false; await A.has('You won', 30e3); await A.until(`localStorage.getItem('tinue.duelQueue') == null`, 'sent', 25e3);
  const d = new DatabaseSync(DB, { readOnly: true }); assert.ok(d.prepare('SELECT * FROM duel_results ORDER BY ts DESC').all()[0].moves > 0); d.close(); RUN_MS = 22e3;
});

// ---------- the result page ----------
const read = (b) => b.ev(`[...document.querySelectorAll('.duel-read')].map((x) => x.innerText.replace(/\\s+/g, ' ').trim())`);
// what is pointed at: the blocks outlined, the card, the panel (its words, its box), and whether the rest recedes
const hot = (b) => b.ev(`(() => { const p = document.querySelector('#duel-pop'), q = p && !p.classList.contains('hidden') ? p.getBoundingClientRect() : null, z = (s) => document.querySelector(s).getBoundingClientRect(), pic = q && p.querySelector('.rush-pic')?.getBoundingClientRect();
  return { on: [...document.querySelectorAll('.duel-lane i.on')].map((e) => e.dataset.k + ':' + e.dataset.i).join(), card: document.querySelector('.rush-card.sel')?.dataset.i ?? null, hot: document.querySelector('#duel-lanes').classList.contains('hot'), pin: !!q && p.classList.contains('pin'), text: q ? p.querySelector('.duel-pop-txt').innerText.replace(/\\s+/g, ' ').trim() : null, pic: pic ? Math.round(pic.width) : 0,
    inside: !q || q.left >= 0 && q.right <= innerWidth && q.top >= 0 && q.bottom <= innerHeight + 1, clear: !q || q.top >= z('#duel-lane-1').bottom || q.bottom <= z('#duel-lane-0').top, box: q && [q.left, q.top, q.width, q.height].map(Math.round).join() }; })()`);
const boxOf = (b, k, i) => b.ev(`(() => { const r = document.querySelector('#duel-lane-${k} i[data-i="${i}"]').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
const over = async (b, k, i) => { const r = await boxOf(b, k, i); await b.mouse('mouseMoved', r.x + r.w / 2, r.y + 12, { button: 'none', buttons: 0 }); await sleep(60); return r; };
const off = async (b) => { await b.mouse('mouseMoved', 3, 3, { button: 'none', buttons: 0 }); await sleep(60); };
const tap = async (b, x, y) => { await b.cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }); await b.cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(450); };
const tapOn = async (b, k, i) => { const r = await boxOf(b, k, i); await tap(b, r.x + r.w / 2, r.y + r.h / 2); };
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
await step('result', 'a real result: both lanes, the panel by pointer, keys and tap, the cards and the larger picture; polls change nothing; a reload; a rematch under an open picture', async () => {
  const n0 = []; RUN_MS = 22e3; await pair(A, B2); await ready2(A, B2); await begun(A); await begun(B2); n0[0] = A.reqs.length; n0[1] = B2.reqs.length;
  await solve(A, 0); await solve(B2, 0, true); await solve(A, 1); await solve(A, 2, true); await ended(A, 60e3); await ended(B2, 60e3); await lanes(A); await lanes(B2);
  const n = await A.ev(`[...document.querySelectorAll('.duel-lane')].map((l) => l.children.length).join()`); assert.match(n, /^3,[12]$/); assert.match((await read(A))[0], /^2 solved 1 mistake best combo \d+$/); assert.equal((await read(A))[1], '0 solved 1 mistake best combo 0');
  const vs = (b) => b.ev(`[...document.querySelectorAll('.duel-vs b')].map((x) => x.firstChild.data).join()`); assert.equal(await vs(A), '2,0'); assert.equal(await vs(B2), '0,2');
  // both pages draw the same two runs, each its own first
  const draw = (b) => b.ev(`[...document.querySelectorAll('.duel-lane')].map((l) => [...l.children].map((i) => i.className.replace(/ ?on/, '') + i.getAttribute('style')).join())`); assert.deepEqual(await draw(A), (await draw(B2)).reverse());
  // own play in the picture, as the solo review shows it, in the orientation and the corners of this page
  assert.ok(await A.ev(`!!document.querySelector('#duel-cards .rush-card[data-i="2"] .tb-ov .bad')`)); assert.equal(await A.ev(`getComputedStyle(document.querySelector('#duel-cards .rush-pic')).borderRadius`), '0px');
  assert.match(await A.ev(`document.querySelector('#duel-cards .rush-card[data-i="2"]').innerText.replace(/\\s+/g, ' ')`), /You ✗ missed [\d.]+s .*Guest (unfinished|not reached)/);
  // the pointer: the block in both lanes, its card, the panel; from block to block; off again
  await A.ev('window.scrollTo(0, 0)'); await off(A); let h; await over(A, 0, 0); h = await hot(A); assert.deepEqual([h.on, h.card, h.hot, h.pin, h.inside, h.clear], ['0:0,1:0', '0', true, false, true, true], JSON.stringify(h)); assert.match(h.text, /^1 \d+ You ✓ solved [\d.]+s (faster )?combo \d+, 0:\d\d left ?\.? ?Guest ✗ missed/); assert.equal(h.pic, 240);
  assert.equal(await A.ev(`getComputedStyle(document.querySelector('#duel-pop')).pointerEvents`), 'none'); assert.equal(await A.ev(`document.querySelector('#duel-pop .tb-pcs').innerHTML === document.querySelector('#duel-cards .rush-card[data-i="0"] .tb-pcs').innerHTML`), true, 'the card\'s own picture');
  await over(A, 0, 2); h = await hot(A); assert.deepEqual([h.on.split(',')[0], h.card], ['0:2', '2']); assert.match(h.text, /Guest (unfinished|not reached)/);
  // polls meanwhile change none of it
  await A.ev(`window.__cards = document.querySelector("#duel-cards").firstElementChild, window.__pop = document.querySelector("#duel-pop").firstElementChild, 1`); await sleep(5000); assert.deepEqual(await hot(A), h); assert.ok(await A.ev(`window.__cards.isConnected && window.__pop.isConnected`), 'polls repaint nothing');
  await A.key('Escape'); assert.deepEqual([(await hot(A)).text, (await hot(A)).on], [null, '']); await over(A, 0, 1); await A.ev('window.scrollBy(0, 40)'); await sleep(200); assert.equal((await hot(A)).text, null, 'a scroll'); await A.ev('window.scrollTo(0, 0)'); await sleep(100); await off(A); await over(A, 0, 0); await A.ev(`window.dispatchEvent(new Event('blur')), 1`); assert.equal((await hot(A)).text, null); await over(A, 0, 1); await off(A); assert.equal((await hot(A)).hot, false);
  { await A.mouse('mouseMoved', 3, 4, { button: 'none', buttons: 0 }); const e = await A.ev(`(() => { const l = document.querySelector('#duel-lane-1').getBoundingClientRect(); return { x: l.right - 4, y: l.y + 8 }; })()`); await A.mouse('mouseMoved', e.x, e.y, { button: 'none', buttons: 0 }); await sleep(60); assert.equal((await hot(A)).text, null, 'the empty end of a lane'); }
  // a click: the larger picture, and the focus back on the block (without the panel)
  { const r = await over(A, 0, 1); await A.mouse('mousePressed', r.x + r.w / 2, r.y + 12); await A.mouse('mouseReleased', r.x + r.w / 2, r.y + 12, { buttons: 0 }); await sleep(100); assert.equal(await shown(A), 'Puzzle 2 of 3'); assert.equal((await hot(A)).text, null); await A.key('Escape'); await sleep(200); assert.deepEqual(await A.ev(`[document.activeElement.dataset.k, document.activeElement.dataset.i]`), ['0', '1']); }
  // keys: one stop a lane; arrows, Home, End, up and down; Enter and back
  await off(A); await A.ev(`document.querySelector('#duel-back').focus(), 1`); assert.equal(await A.ev(`document.querySelectorAll('#duel-lanes [tabindex="0"]').length`), 2); const foc = () => A.ev(`document.activeElement.dataset.k + ':' + document.activeElement.dataset.i`);
  await A.key('Tab'); assert.equal(await foc(), '0:1'); h = await hot(A); assert.ok(h.text && h.on.startsWith('0:1')); await A.key('End'); assert.equal(await foc(), '0:2'); await A.key('ArrowRight'); assert.equal(await foc(), '0:2'); await A.key('Home'); assert.equal(await foc(), '0:0'); await A.key('ArrowDown'); assert.equal(await foc(), '1:0'); assert.equal((await hot(A)).on, '0:0,1:0'); await A.key('ArrowUp'); await A.key('ArrowRight'); assert.equal(await foc(), '0:1'); await A.key('ArrowUp'); assert.equal(await foc(), '0:1');
  await A.key('Enter'); assert.equal(await shown(A), 'Puzzle 2 of 3'); await A.key('Escape'); await sleep(200); assert.equal(await foc(), '0:1'); assert.equal((await hot(A)).text, null); await A.key('ArrowRight'); assert.match((await hot(A)).text, /^3 /); await A.key('Escape'); assert.equal((await hot(A)).text, null); await A.key('Tab'); assert.equal(await foc(), '1:0'); await A.key('Tab'); assert.ok(await A.ev(`!!document.activeElement.closest('.rush-card')`)); assert.deepEqual([(await hot(A)).on, (await hot(A)).text], ['0:0,1:0', null], 'a card with the focus: its blocks, no panel');
  // a card: the larger picture; Previous, Next, Esc, the focus back
  await A.click('#duel-cards .rush-card[data-i="1"] .rush-res'); assert.equal(await shown(A), 'Puzzle 2 of 3'); assert.match(await A.ev(`document.querySelector('#duel-look').innerText.replace(/\\s+/g, ' ')`), /You ✓ solved [\d.]+s (faster )?combo \d+, 0:\d\d left .*Guest/);
  await sleep(5000); assert.equal(await shown(A), 'Puzzle 2 of 3'); assert.equal(await A.ev('document.activeElement.id'), 'duel-look-x'); await A.click('#duel-look-next'); assert.equal(await shown(A), 'Puzzle 3 of 3'); assert.equal((await hot(A)).card, '2'); assert.match(await A.ev(`document.querySelector('#duel-look').innerText`), /You played/);
  assert.deepEqual(await A.ev(`[document.querySelector('#duel-look a').target, /#\\/puzzle\\/e\\d+\\/0$/.test(document.querySelector('#duel-look a').href)]`), ['_blank', true]);
  await A.key('Escape'); assert.equal(await shown(A), false); await A.until(`document.activeElement.closest('.rush-card')?.dataset.i === '2'`, 'the focus on the card last shown', 2000);
  // a card under the pointer
  { const r = await inView(A, '#duel-cards .rush-card[data-i="0"]'); await A.mouse('mouseMoved', r.x + 20, r.y + 30, { button: 'none', buttons: 0 }); await sleep(60); h = await hot(A); assert.deepEqual([h.on, h.card, h.text], ['0:0,1:0', '0', null]); await off(A); await A.ev('document.activeElement.blur(), window.scrollTo(0, 0), 1'); await sleep(150); assert.equal((await hot(A)).on, ''); }
  // a finger: a swipe up from the lanes only scrolls; a tap pins the panel under the lanes; its button; a second tap, a tap elsewhere and Escape close it
  await A.size(390, 700); await A.cdp('Emulation.setTouchEmulationEnabled', { enabled: true }); await A.ev('window.scrollTo(0, 0)'); await sleep(300); const r = await A.ev(`(() => { const q = document.querySelector('#duel-lanes').getBoundingClientRect(); return { x: q.x, y: q.y, w: q.width }; })()`);
  await A.cdp('Input.synthesizeScrollGesture', { x: r.x + r.w / 3, y: r.y + 45, yDistance: -150, gestureSourceType: 'touch', speed: 600 }); await sleep(400); assert.ok(await A.ev('scrollY') > 60, 'scrolled: ' + await A.ev('scrollY')); assert.equal((await hot(A)).text, null); await A.ev('window.scrollTo(0, 0)'); await sleep(200);
  await tapOn(A, 0, 0); h = await hot(A); assert.deepEqual([h.on, h.pin, h.clear, h.inside, h.pic], ['0:0,1:0', true, true, true, 240], JSON.stringify(h)); assert.match(h.text, /Larger picture$/); await A.ev('window.scrollBy(0, 30)'); await sleep(200); assert.ok((await hot(A)).pin, 'a scroll leaves a pinned one'); await sleep(4000); assert.ok((await hot(A)).pin);
  await tapOn(A, 1, 0); assert.ok((await hot(A)).pin); await tapOn(A, 1, 0); assert.equal((await hot(A)).text, null); await tapOn(A, 0, 1); assert.ok((await hot(A)).pin); { const e = await A.ev(`(() => { const l = document.querySelector('.duel-lh').getBoundingClientRect(); return { x: l.x + l.width / 3, y: l.y + 8 }; })()`); await tap(A, e.x, e.y); } assert.equal((await hot(A)).text, null); await tapOn(A, 0, 1); await tap(A, 200, 12); assert.equal((await hot(A)).text, null, 'elsewhere'); await A.ev('window.scrollTo(0, 0)');
  await A.until(`document.querySelector('#duel-lanes')`, 'still here'); await tapOn(A, 0, 1); { const e = await inView(A, '#duel-pop-b'); await tap(A, e.x + e.w / 2, e.y + e.h / 2); } assert.equal(await shown(A), 'Puzzle 2 of 3'); await A.key('Escape'); await sleep(200);
  await A.cdp('Emulation.setTouchEmulationEnabled', { enabled: false }); await A.size(1280, 800);
  // a reload: the same, the own move too
  const before = await draw(A); await A.cdp('Page.reload'); await sleep(500); await lanes(A); assert.deepEqual(await draw(A), before); assert.ok(await A.ev(`!!document.querySelector('#duel-cards .rush-card[data-i="2"] .tb-ov .bad')`));
  await B2.ev(`sessionStorage.removeItem('tinue.duelRun'), 1`); await B2.cdp('Page.reload'); await sleep(500); await lanes(B2); await B2.until(`document.querySelectorAll('#duel-cards .rush-pic .tb').length === 3`, 'pictures from the room', 10e3);
  assert.ok(![...A.reqs.slice(n0[0]), ...B2.reqs.slice(n0[1])].some((u) => /\/api\/(puzzle|next)\b.*e\d/.test(u)));
  // a rematch while a picture is open: the lobby and the run take the page, nothing stays in the way
  await A.until(`!document.querySelector('#duel-rematch').disabled`, 'Rematch', 30e3); await A.click('#duel-rematch'); await A.click('#duel-cards .rush-card[data-i="0"] .rush-res'); await B2.until(`!document.querySelector('#duel-rematch').disabled`, 'Rematch', 30e3); await B2.click('#duel-rematch'); await onRun(A); assert.ok(!await A.ev(`!!document.querySelector('dialog[open], #duel-look')`)); await begun(A); await solve(A, 0); await ended(A, 60e3); await ended(B2, 60e3);
  // and the page left with one open
  await lanes(A); await A.click('#duel-cards .rush-card[data-i="0"] .rush-res'); await A.ev(`location.hash = '#/'`); await sleep(500); assert.ok(!await A.ev(`!!document.querySelector('dialog[open]')`)); await sleep(300);
});
await step('result', 'made-up results at 1280, 390 and 320: finished, the panel, the picture, left, no timing, long names, 60 and 0, one puzzle, a late start, no pictures; no sideways scroll', async () => {
  RUN_MS = 8e3; await pair(A, B2); await ready2(A, B2); await begun(A); await ended(A, 60e3); RUN_MS = 180e3; // (the made-up ones are whole)
  const mine = madeUp(40, { pace: 5, misses: [13] }), theirs = madeUp(40, { pace: 4.6, misses: [9, 14, 17] });
  const set = async (fn, pics = true) => { A.rewrite = fn; await A.ev(`sessionStorage.removeItem('tinue.duelRun'), 1`); await A.cdp('Page.reload'); await sleep(400); await A.until(`document.readyState === 'complete' && !!document.querySelector('#duel-vs b') && document.querySelectorAll('#duel-cards .rush-card').length > 0` + (pics ? ` && !!document.querySelector('#duel-cards .tb')` : ''), 'the result', 20e3); await sleep(500); };
  const wide = () => A.ev(`document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.duel-res *:not(.sr-only):not(.tb-host *)')].every((e) => { const r = e.getBoundingClientRect(); return !r.width || (r.right <= innerWidth + 1 && r.left >= -1); })`);
  const look = async (name) => { for (const [w, h] of SIZES) { await A.size(w, w === 1280 ? 900 : h); await A.ev('window.scrollTo(0, 0)'); await sleep(300); assert.ok(await wide(), name + ' at ' + w); await A.shot(`r-${name}-${w}`); } };
  await set(made(mine, theirs)); await look('finished');
  const n = mine.marks.length;
  for (const [w, h] of SIZES) { // the panel: at the first, a middle and the last block, wherever the page is scrolled to
    await A.size(w, w === 1280 ? 800 : h); for (const y of [0, 120, 300]) for (const [name, k, i] of [['first', 0, 0], ['mid', 1, 14], ['last', 0, n - 1]]) { await A.ev(`window.scrollTo(0, ${y})`); await off(A); await sleep(150); const r = await over(A, k, i); if (r.y < 0 || r.y + 12 > h) continue; const p = await hot(A); assert.ok(p.inside && p.clear && p.on.includes(`${k}:${i}`), JSON.stringify([w, y, name, p])); if (!y) { assert.ok(p.text, name + w); assert.ok(w < 390 || p.pic >= 220, JSON.stringify(p)); assert.ok(await wide()); await A.shot(`r-panel-${name}-${w}`); } }
    await off(A); await A.ev('window.scrollTo(0, 0)');
  }
  // along the lane a px at a time: always a block in both lanes, the panel never goes, and the block is the one under the pointer
  await A.size(1280, 800); await A.ev('window.scrollTo(0, 0)'); await sleep(200); { const l = await A.ev(`(() => { const q = document.querySelector('#duel-lane-0').getBoundingClientRect(), z = document.querySelector('#duel-lane-0').lastElementChild.getBoundingClientRect(); return { x: q.x, y: q.y, end: z.right }; })()`); const tops = new Set();
    for (let x = l.x + 1; x < l.end - 1; x += 7) { await A.mouse('mouseMoved', x, l.y + 20, { button: 'none', buttons: 0 }); const p = await A.ev(`(() => { const u = document.elementsFromPoint(${x}, ${l.y + 20}).find((e) => e.matches('.duel-lane i')), p = document.querySelector('#duel-pop'); return { u: u ? u.dataset.i : null, on: document.querySelector('#duel-lane-0 i.on')?.dataset.i ?? null, vis: !p.classList.contains('hidden'), top: p.style.top }; })()`); assert.ok(p.vis && p.on != null && (p.u == null || p.u === p.on), JSON.stringify([x, p])); tops.add(p.top); } assert.equal(tops.size, 1, 'it stays on its line'); await off(A); }
  // pinned by touch
  await A.cdp('Emulation.setTouchEmulationEnabled', { enabled: true }); for (const [w, h] of SIZES) { await A.size(w, h); await A.ev('window.scrollTo(0, 0)'); await sleep(300); for (const [k, i] of [[0, 0], [1, 14], [0, n - 1]]) { await tapOn(A, k, i); const p = await hot(A); assert.ok(p.pin && p.clear && p.inside && p.on.includes(`${k}:${i}`), JSON.stringify([w, k, i, p])); if (k) await A.shot(`r-pinned-${w}`); } assert.ok(await wide()); await A.key('Escape'); } await A.cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  // quick puzzles at 320 px: every mistake is seen, and what is under the pointer is what is shown
  await set(made(madeUp(95, { pace: 1.1, misses: [6, 13, 20, 40, 41, 60] }), madeUp(60, { pace: 2, misses: [3] }))); await A.size(320, 568); await A.ev('window.scrollTo(0, 0)'); await sleep(300); await A.shot('r-quick-320');
  assert.deepEqual(await A.ev(`(() => { const l = document.querySelector('#duel-lane-0').getBoundingClientRect(), seen = new Set(); for (let x = 0; x < l.width; x += 0.5) { const e = document.elementFromPoint(l.x + x, l.y + 5); if (e.matches('.duel-lane i')) seen.add(e.dataset.i); } const all = document.querySelectorAll('#duel-lane-0 i'); return [all.length - seen.size, [6, 13, 20, 40, 41, 60].filter((i) => !seen.has(String(i)))]; })()`), [0, []]);
  { const l = await boxOf(A, 0, 0); for (let x = l.x + 0.5; x < l.x + 110; x += 3) { await A.mouse('mouseMoved', x, l.y + 8, { button: 'none', buttons: 0 }); const p = await A.ev(`(() => { const e = document.elementFromPoint(${x}, ${l.y + 8}); return [e.matches('.duel-lane i') ? e.dataset.i : null, document.querySelector('#duel-lane-0 i.on')?.dataset.i]; })()`); assert.ok(p[0] == null || p[0] === p[1], x + ' ' + p); } await off(A); }
  await set(made(mine, theirs)); await A.size(1280, 800);
  await A.ev(`document.querySelector('#duel-cards .rush-card[data-i="9"] .rush-res').click(), 1`); await look('dialog'); assert.ok(await A.ev(`(() => { const r = document.querySelector('#duel-look').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })()`)); await A.ev(`document.querySelector('#duel-look').close(), 1`);
  // a result that changes while it is looked at: the panel, or what is open, and the focus stay
  const cut = { ...theirs, marks: theirs.marks + '1', score: theirs.score + 1, timing: { ...theirs.timing, t: [...theirs.timing.t, [theirs.timing.t.at(-1)[0] + 900, theirs.timing.t.at(-1)[1] - 900, theirs.timing.t.at(-1)[2] + 1]], e: theirs.timing.e } }, score = (x) => A.until(`document.querySelector('.duel-vs .them b').firstChild.data === '${x.score}'`, 'the new score', 8000);
  await A.size(1280, 900); await A.ev('window.scrollTo(0, 0)'); await sleep(200); await over(A, 0, 20); const h0 = await hot(A); A.rewrite = made(mine, cut); await score(cut); assert.deepEqual([(await hot(A)).text, (await hot(A)).on, (await hot(A)).card], [h0.text, h0.on, '20']); await off(A);
  await A.ev(`document.querySelector('#duel-lane-0 i[data-i="5"]').focus(), 1`); A.rewrite = made(mine, theirs); await score(theirs); assert.deepEqual(await A.ev(`[document.activeElement.dataset.k, document.activeElement.dataset.i]`), ['0', '5']); assert.equal((await hot(A)).on, '0:5,1:5'); await A.ev('document.activeElement.blur(), 1');
  await A.ev(`document.querySelector('#duel-cards .rush-card[data-i="3"] .rush-res').click(), 1`); A.rewrite = made(mine, cut, { name: 'Ann' }); await score(cut); assert.equal(await shown(A), 'Puzzle 4 of ' + Math.max(mine.marks.length, cut.marks.length)); assert.deepEqual([await A.ev(`document.querySelector('.rush-card.sel').dataset.i`), await A.ev('document.activeElement.id')], ['3', 'duel-look-x']); assert.match(await A.ev(`document.querySelector('#duel-look').innerText`), /Ann/); await A.ev(`document.querySelector('#duel-look').close(), 1`);
  // more puzzles with the other's late result: their pictures are asked for too
  const few = (r, m) => ({ ...r, marks: r.marks.slice(0, m), score: r.marks.slice(0, m).split('1').length - 1, timing: { ...r.timing, t: r.timing.t.slice(0, m) } }); await set(made(few(mine, 3), few(theirs, 2))); A.rewrite = made(few(mine, 3), few(theirs, 8)); await A.until(`document.querySelectorAll('#duel-cards .rush-pic .tb').length === 8`, 'the later ones\' pictures', 12e3);
  // the keyboard's place when a result changes: a card's outlines, the pinned panel's button
  await set(made(mine, theirs)); await A.size(1280, 800); await A.ev(`document.querySelector('#duel-back').focus(), 1`); for (let i = 0; i < 3; i++) await A.key('Tab'); assert.deepEqual([(await hot(A)).on, (await hot(A)).card], ['0:0,1:0', '0']); A.rewrite = made(mine, cut); await score(cut); assert.deepEqual([(await hot(A)).on, (await hot(A)).card, await A.ev(`document.activeElement.closest('.rush-card')?.dataset.i`)], ['0:0,1:0', '0', '0']); await A.ev('document.activeElement.blur(), 1'); assert.equal((await hot(A)).card, null);
  await A.size(390, 844); await A.cdp('Emulation.setTouchEmulationEnabled', { enabled: true }); await A.ev('window.scrollTo(0, 0)'); await sleep(200); await tapOn(A, 0, 5); await A.ev(`document.querySelector('#duel-pop-b').focus(), 1`); A.rewrite = made(mine, theirs); await score(theirs); assert.equal(await A.ev('document.activeElement.id'), 'duel-pop-b'); await A.click('#duel-pop-b'); assert.equal((await shown(A)).slice(0, 8), 'Puzzle 6'); await A.key('Escape'); await sleep(200);
  // pinned on a short phone: the lane tapped stays on the screen, with the panel and its button
  for (const [w, h] of [[320, 480], [667, 375], [844, 390], [320, 568]]) { await A.size(w, h); await A.ev('window.scrollTo(0, 0)'); await sleep(300); for (const [k, i] of [[0, 3], [1, 14]]) { await A.ev(`document.querySelector('#duel-lane-1').scrollIntoView({ block: 'center' })`); await sleep(150); await tapOn(A, k, i); const p = await hot(A), y = await A.ev(`document.querySelector('#duel-lane-0').getBoundingClientRect().top`); assert.ok(p.pin && p.inside && p.clear && y >= 0 && p.pic >= 120, JSON.stringify([w, h, y, p])); if (k) await A.shot(`r-short-${w}x${h}`); await A.key('Escape'); } }
  // the larger picture fits a 1280x800 screen with both players' rows, a missed one too (its Previous and Next whole)
  await A.size(1280, 800); for (const i of [0, 3, 13]) { await A.ev(`document.querySelector('#duel-cards .rush-card[data-i="${i}"] .rush-res').click(), 1`); await sleep(150); assert.ok(await A.ev(`(() => { const d = document.querySelector('#duel-look'), b = document.querySelector('#duel-look-next').getBoundingClientRect(), r = d.getBoundingClientRect(); return d.scrollHeight <= d.clientHeight && b.bottom <= r.bottom; })()`), 'the dialog fits, puzzle ' + (i + 1)); await A.key('Escape'); await sleep(100); }
  // thin blocks: a second tap a px or two off closes
  await set(made(madeUp(95, { pace: 1.1 }), madeUp(60, { pace: 2 }))); await A.size(390, 844); await A.ev('window.scrollTo(0, 0)'); await sleep(300); { const r = await boxOf(A, 0, 16); assert.ok(r.w < 4); await tap(A, r.x + 0.5, r.y + 10); assert.ok((await hot(A)).pin); const q = await boxOf(A, 0, 16); await tap(A, q.x + 6, q.y + 12); assert.equal((await hot(A)).text, null); await tap(A, q.x + 1, q.y + 10); await tap(A, q.x + 40, q.y + 10); assert.ok((await hot(A)).pin, 'further off: another block'); await A.key('Escape'); } await A.cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  // from one lane to the other, over the words between them: the panel never goes
  await set(made(mine, theirs)); await A.size(1280, 800); await A.ev('window.scrollTo(0, 0)'); await off(A); { const r = await over(A, 0, 14), z = await boxOf(A, 1, 14), x = r.x + r.w / 2; await A.ev(`window.__hid = 0, new MutationObserver(() => { if (document.querySelector('#duel-pop').classList.contains('hidden')) window.__hid++; }).observe(document.querySelector('#duel-pop'), { attributes: true, attributeFilter: ['class'] }), 1`); for (let y = r.y + 12; y < z.y + 10; y += 4) { await A.mouse('mouseMoved', x, y, { button: 'none', buttons: 0 }); await sleep(20); } assert.equal(await A.ev('window.__hid'), 0); assert.ok((await hot(A)).text); await A.mouse('mouseMoved', x, r.y - 12, { button: 'none', buttons: 0 }); await sleep(60); assert.equal((await hot(A)).text, null, 'over the first lane\'s words'); await off(A); }
  // the tab stop is the block the dialog gives the focus back to
  { const r = await over(A, 0, 3); await A.mouse('mousePressed', r.x + r.w / 2, r.y + 12); await A.mouse('mouseReleased', r.x + r.w / 2, r.y + 12, { buttons: 0 }); await sleep(100); await A.click('#duel-look-next'); await A.click('#duel-look-next'); await A.click('#duel-look-x'); await sleep(200); assert.deepEqual(await A.ev(`[document.activeElement.dataset.i, document.activeElement.tabIndex, document.querySelectorAll('#duel-lane-0 [tabindex="0"]').length]`), ['5', 0, 1]); await A.ev('document.activeElement.blur(), 1'); await off(A); }
  // one player only solved it: no "faster"
  await set(made(madeUp(9), madeUp(3, { pace: 4, misses: [1] }))); assert.deepEqual(await A.ev(`[...document.querySelectorAll('#duel-cards .rush-card')].map((c) => c.querySelectorAll('.fast').length).join('')`), '101000000');
  // THE PICTURES: every one (card, panel, pinned, dialog) is the solo end screen's own, stone for stone, with its stacks, in
  // every symmetry and in the player's theme
  const rec = (() => { const run = R.newRun('rush'), ps = []; R.startClock(run, 0); SAMPLE.slice(0, 8).forEach((p0, i) => { const p = { ...SYM.orient({ ...p0, size: 6 }, i), id: 'e' + i, rating: 1000, sym: i }; ps.push(p); if (i % 2) { R.wrong(run, 1000); R.finish(run, { id: p.id, rating: 1000, ms: 3000, sym: i, solved: false, at: [], wrong: legal(R.startGame(p)).find((m) => /^[a-f]\d$/.test(m) && !(m in p.tree)) }); } else { R.correct(run); R.finish(run, { id: p.id, rating: 1000, ms: 2000, sym: i, solved: true }); } }); R.end(run, 170e3); return R.recordOf(run, ps, Date.now() - 60e3); })();
  const code = await codeOf(A), js = (x) => JSON.stringify(JSON.stringify(x)), grab = (sec, dlg) => A.ev(`(() => { const z = document.querySelector('${sec}'), bg = (q) => { const e = z.querySelector(q), c = e && getComputedStyle(e); return e ? c.backgroundColor + c.backgroundImage : null; }; return { pics: [...z.querySelectorAll('.rush-card')].slice(0, 8).map((c) => c.querySelector('.rush-pic')?.outerHTML), cls: [...z.querySelectorAll('.rush-card')].slice(0, 8).map((c) => c.querySelector('a').getAttribute('href')), big: z.querySelector('${dlg} .rush-pic')?.outerHTML, words: z.querySelector('${dlg} .rush-look-txt')?.outerHTML, look: ['.tb-sq.d', '.tb-sq:not(.d)', '.tb-st.p1:not(.S, .C)', '.tb-st.p2:not(.S, .C)', '.tb-board'].map(bg), vars: z.classList.contains('rt') && getComputedStyle(z).getPropertyValue('--rt-b1') }; })()`);
  for (const theme of [LEGACY, null]) {
    await A.ev(`localStorage.setItem('tinue.prefs', ${js({ ninja: theme ? encodeLook({ theme }) : '' })}), localStorage.setItem('tinue.rushHistory', ${js([rec])}), 1`);
    await A.goto('#/rush'); await A.click('.rush-recent-row'); await A.until(`document.querySelectorAll('#rush-cards .rush-card').length === 8`, 'the solo review'); await A.ev(`document.querySelector('#rush-cards .rush-card[data-i="3"] .rush-res').click(), 1`); const solo_ = await grab('#rush-end', '#rush-look');
    assert.equal(!!solo_.vars, !!theme); assert.ok(solo_.pics.every(Boolean) && solo_.words);
    // the duel's dialog, closed by leaving it for the solo review, leaves that one's note alone
    if (theme) { A.rewrite = made(mine, theirs); await A.ev(`history.replaceState({ rushEnd: { ...history.state.rushEnd, look: 3, dlg: true } }, ''), location.hash = '#/rush/${code}', 1`); await lanes(A); await A.until(`!!document.querySelector('#duel-cards .rush-card[data-i="1"] .rush-res')`, 'a picture'); await A.ev(`document.querySelector('#duel-cards .rush-card[data-i="1"] .rush-res').click(), history.back(), 1`); await A.until(`document.querySelector('#rush-look')?.open`, 'the solo dialog again'); await sleep(400); assert.equal(await A.ev('history.state.rushEnd.dlg'), true, 'solo\'s own note'); await A.ev(`document.querySelector('#rush-look').close(), 1`); }
    A.rewrite = made(mine, theirs); await A.ev(`sessionStorage.setItem('tinue.duelRun', ${js({ code, round: 1, rec })}), 1`); await A.goto('#/rush/' + code); await lanes(A); await A.until(`document.querySelectorAll('#duel-cards .rush-pic .tb').length === ${n}`, 'all the pictures', 12e3);
    await A.ev(`window.scrollTo(0, 0)`); await off(A); await over(A, 0, 3); assert.equal(await A.ev(`document.querySelector('#duel-pop .rush-pic').outerHTML`), solo_.pics[3], 'the panel');
    await A.shot('r-theme-panel-' + (theme ? 'classic' : 'felt')); await off(A); await A.ev(`document.querySelector('#duel-cards .rush-card[data-i="3"] .rush-res').click(), 1`); assert.deepEqual(await grab('#rush-duel', '#duel-look'), solo_, 'the cards, the dialog, the links and the colours are the solo end screen\'s'); await A.ev(`document.querySelector('#duel-look').close(), 1`);
    // every stone of every stack
    assert.deepEqual(await A.ev(`[...document.querySelectorAll('#duel-cards .rush-card')].slice(0, 8).map((c) => c.querySelectorAll('.tb-pc').length)`), SAMPLE.slice(0, 8).map((p) => p.tps.split(' ')[0].replace(/x\d*/g, '').replace(/[^12]/g, '').length)); assert.ok(SAMPLE.slice(0, 8).some((p) => /[12]{4}/.test(p.tps.split(' ')[0])));
    // one from the round's own set, not in this tab's record
    const q = { ...PICS[11], solved: true, skipped: true, nomove: true, ms: 0, komi: PICS[11].komi || 0 }; assert.equal(await A.ev(`(() => { const t = document.createElement('template'); t.innerHTML = ${JSON.stringify(pictureHTML(picture(R.review(q, { ...q, answer: R.answerAt(PICS[11]) }))))}; return t.innerHTML === document.querySelector('#duel-cards .rush-card[data-i="11"] .rush-pic').outerHTML; })()`), mine.marks[11] === '1');
  }
  const gone = madeUp(40, { pace: 4.6, misses: [4], stop: 60e3, over: 'left' }); await set(made(mine, gone, { name: 'Ann', here: 'gone' })); await look('left'); await A.has('Left');
  await set(made(mine, theirs, { timing: false, name: 'Ann' })); await look('notiming'); await A.has('No times'); assert.ok(!await A.ev(`!!document.querySelector('.duel-lane')`)); assert.match((await read(A))[0], /mistakes? best combo/); await A.click('#duel-cards .rush-card[data-i="1"] .rush-res'); assert.ok(await shown(A)); await A.ev(`document.querySelector('#duel-look').close(), 1`);
  await set(made(madeUp(64, { pace: 2.2 }), { ...madeUp(0), timing: { s: 0, t: [], e: 180e3 } }, { name: 'A_very_long_name_2020_WW' })); await look('sixty');
  await set(made(madeUp(1), { ...madeUp(0, { over: 'left' }), never: true, began: false, timing: undefined }, { name: 'WWWWWWWWWWWWWWWWWWWW' })); await look('one'); await A.has('Didn’t start'); await A.size(320, 568); await A.ev('window.scrollTo(0, 0)'); await over(A, 0, 0); { const p = await hot(A); assert.ok(p.inside && p.clear && /Guest|WWW/.test(p.text), JSON.stringify(p)); } await off(A);
  const late = madeUp(30, { pace: 6, s: 42e3 }), last = madeUp(30, { pace: 5 }); const z = last.timing.t.at(-1); last.marks += '1'; last.score++; last.timing.t.push([z[0] + z[1] - 60, 60, z[2] + 1]); last.timing.e = z[0] + z[1]; await set(made(last, late)); await look('late'); assert.ok(await A.ev(`[...document.querySelectorAll('.duel-lane i')].every((i) => i.getBoundingClientRect().width >= 1 && i.getBoundingClientRect().right <= i.parentElement.getBoundingClientRect().right + 0.6)`));
  await set(made(mine, theirs, { pics: false }), false); await sleep(800); await look('nopics'); assert.ok(!await A.ev(`!!document.querySelector('#duel-cards .rush-pic')`)); await A.click('#duel-cards .rush-card[data-i="2"] .rush-res'); assert.equal(await shown(A), false); await A.size(1280, 800); await A.ev('window.scrollTo(0, 0)'); await off(A); await over(A, 0, 2); { const p = await hot(A); assert.ok(p.inside && p.clear && p.pic === 0 && /^3 You/.test(p.text), JSON.stringify(p)); await A.shot('r-nopics-panel'); } await off(A); await A.ev(`document.querySelector('#duel-lane-0 i').click(), 1`); assert.equal(await shown(A), false);
  await set(made(mine, theirs, { name: '<img src=x onerror=window.__x=1>' })); assert.ok(!await A.ev(`window.__x || document.querySelector('.duel-res img')`)); A.rewrite = null; RUN_MS = 22e3; await A.size(1280, 800);
});

await step('others', 'a third player, an unknown link, the same player twice, the switches', async () => {
  await pair(A, B2); const code = await codeOf(A), C = await browser(2);
  await C.goto('#/rush/' + code); await C.has('Duel full.'); await C.shots3('9-full');
  await C.goto('#/rush/' + 'x'.repeat(16)); await C.has('Duel not found'); await C.shots3('10-unknown');
  await C.click('#duel-back'); await C.until(`!!document.querySelector('#rush-duel-go') && location.hash === '#/rush'`, 'start');
  await A.click('#duel-leave'); await B2.has('Duel cancelled.');
  // off in the page: nothing of it is asked for or shown, and a link is the ordinary Rush page
  C.duel = false; C.reqs.length = 0; await C.goto('#/rush/' + code); await C.until(`!!document.querySelector('#rush-go')`, 'Rush'); assert.equal(await C.ev('location.hash'), '#/rush'); assert.ok(!await C.ev(`!!document.querySelector('#rush-duel-go, #rush-duel, #duel-bar')`)); assert.ok(!C.reqs.some((u) => /duel/.test(u)), C.reqs.filter((u) => /duel/.test(u)).join());
  // off at the server (or a server from before): said plainly
  C.duel = true; await S.stop(child); await boot(false); await C.goto('#/rush'); await C.click('#rush-duel-go'); await C.until(`document.querySelector('#rush-err').textContent === 'Duels unavailable.'`, 'off'); await C.goto('#/rush/' + code); await C.has('Duels unavailable.');
  await S.stop(child); await boot(); C.kill(); all.splice(all.indexOf(C), 1);
});

await step('boxes', 'the board\'s box never moves, from the countdown through the run, with every strip text and long name; no sideways scroll', async () => {
  const d = new DatabaseSync(DB); d.close(); RUN_MS = 60e3;
  for (const [w, h] of SIZES) {
    await A.size(w, h); await pair(A, B2); await A.click('#duel-ready'); await B2.click('#duel-ready'); await onRun(A); await A.until(`/^[1-5]$/.test(document.querySelector('#rush-clock-t').textContent)`, 'count'); await sleep(300); await A.shot(`4-countdown-${w}`);
    const box = () => A.ev(`JSON.stringify([document.querySelector('#rush-board').getBoundingClientRect(), document.documentElement.scrollWidth <= innerWidth])`), b0 = await box();
    assert.ok(b0.endsWith('true]'), 'no sideways scroll at ' + w);
    await begun(A); await sleep(600); assert.equal(await box(), b0, 'at go, ' + w); await solve(A, 0); await sleep(700); assert.equal(await box(), b0, 'after a solve, ' + w); await A.shot(`5-run-${w}`);
    for (const t of ['A_very_long_name_2020', 'Reconnecting…', 'No connection', '']) { await A.ev(`(document.querySelector('#duel-bar').innerHTML = '<span class="duel-bar-name">${t}</span><span><b>88</b> ✓</span><span><b>88</b> ✗</span><span class="duel-bar-time">Reconnecting…</span>', 1)`); assert.equal(await box(), b0, t + ' ' + w); }
    const f = await A.ev(`(() => { const r = document.querySelector('#rush-board').getBoundingClientRect(), b = document.querySelector('#duel-bar').getBoundingClientRect(); return { bottom: r.bottom, h: innerHeight, bar: b.bottom <= r.top }; })()`); assert.ok(f.bar); if (w === 1280) assert.ok(f.bottom <= f.h, 'the board fits: ' + JSON.stringify(f));
  }
  await A.size(1280, 800); RUN_MS = 22e3;
});

for (const b of all) if (b.errors.length) { failed++; console.error('page errors', b.name, b.errors.slice(0, 5)); }
clearTimeout(watchdog);
console.log(failed ? `${failed} FAILED, ${ok} ok` : `all ${ok} ok`);
bye(failed ? 1 : 0);
