// Zen mode in headless Chrome, against the real server on a throwaway database, with the local stand-in for PTN Ninja
// (scripts/e2e-standin.mjs): what goes and what stays on the puzzle page (before and after the puzzle, a miss, a step back,
// Confirm moves, a server that doesn't answer), in Rush, Streak and a duel; the board's box, the scroll and the page's
// width unmoved by the toggle; z and where it does nothing; the exit; Settings, another tab, a reload with no flash.
// Not part of npm test (it needs Chrome):  node scripts/e2e-zen.mjs [shots dir]
// DevTools on $E2E_PORT (9641). E2E_NINJA=real: the real https://ptn.ninja (one step: z inside its frame).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { testServer, ROOT } from './lib/boot.mjs';
import { duelClient } from './lib/duel-client.mjs';
import { standin, STANDIN_ARGS, STANDIN_PATTERN } from './e2e-standin.mjs';
import { Game } from '../public/shared/tak.js';

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = process.argv[2] || null, DT = +(process.env.E2E_PORT || 9641), REAL = process.env.E2E_NINJA === 'real';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tinue-e2e-zen-')));
const SAMPLE = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/rush-sym-sample.json'), 'utf8')), P = SAMPLE[0];
const DB = path.join(tmp, 't.db'), S = testServer(tmp);
const on = { TINUE_CONTEST: '1' };
let child = await S.boot(DB, on), chrome = null, other = null;
await S.stop(child);
{ const d = new DatabaseSync(DB), ins = d.prepare(`INSERT INTO puzzles (id, size, tps, plies, tree, themes, source, source_ref, init_rating, rating, komi, turn, grade) VALUES (?,6,?,?,?,'','playtak','1',?,?,?,1,'A')`);
  for (let i = 0; i < 200; i++) { const p = SAMPLE[i % 8]; ins.run(i ? 'e' + i : P.id, p.tps, p.plies, JSON.stringify(p.tree), 1000 + i * 3, 1000 + i * 3, p.komi || 0); }
  d.close(); }
child = await S.boot(DB, on);
const bye = (c) => { chrome?.kill(); other?.stop(); child?.kill(); setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} process.exit(c); }, 500); };
setTimeout(() => { console.error('timed out'); bye(2); }, 400e3).unref();

chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DT}`, `--user-data-dir=${path.join(tmp, 'chrome')}`, '--no-first-run', '--no-default-browser-check', '--mute-audio', ...STANDIN_ARGS, 'about:blank'], { stdio: 'ignore' });
const errors = [];
let down = false; // (the API doesn't answer)
async function tab(t) {
  const ws = new WebSocket(t.webSocketDebuggerUrl), pend = new Map(); let id = 0;
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const cdp = (method, params = {}) => new Promise((r, j) => { const i = ++id, to = setTimeout(() => j(new Error('no answer to ' + method)), 20e3); pend.set(i, (m) => { clearTimeout(to); m.error ? j(new Error(method + ': ' + m.error.message)) : r(m.result); }); ws.send(JSON.stringify({ id: i, method, params })); });
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { pend.get(m.id)?.(m); pend.delete(m.id); }
    else if (m.method === 'Fetch.requestPaused') { if (m.params.request.url.includes('/api/')) (down ? cdp('Fetch.failRequest', { requestId: m.params.requestId, errorReason: 'ConnectionRefused' }) : cdp('Fetch.continueRequest', { requestId: m.params.requestId })).catch(() => {}); else standin(cdp, m.params, () => (REAL ? 'real' : 'ok')); }
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text); };
  await cdp('Runtime.enable'); await cdp('Page.enable'); await cdp('Emulation.setFocusEmulationEnabled', { enabled: true }); await cdp('Fetch.enable', { patterns: [STANDIN_PATTERN, { urlPattern: S.base + '/api/*' }] });
  // every frame painted: whether any header link, panel or footer was in it
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `if (window.top === window) { window.__chrome = 0; window.__frames = 0; const f = () => { if (document.body) { window.__frames++; for (const s of ['.top nav a', '.credits a', '.controls select']) { const e = document.querySelector(s); if (e && e.checkVisibility({ visibilityProperty: true })) window.__chrome++; } } requestAnimationFrame(f); }; f(); }` });
  const b = { cdp };
  b.ev = async (x) => { const r = await cdp('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || r.exceptionDetails.text) + '\n' + x.slice(0, 300)); return r.result.value; };
  b.until = async (x, what, ms = 20e3) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await b.ev(x).catch(() => false)) return; await sleep(60); } throw new Error('timed out: ' + what); };
  return b;
}
let T = null;
for (let i = 0; i < 80 && !T; i++) { try { T = (await (await fetch(`http://127.0.0.1:${DT}/json/list`)).json()).find((x) => x.type === 'page'); } catch {} if (!T) await sleep(150); }
const b = await tab(T), { ev, until, cdp } = b;

const SIZES = [[1280, 800], [390, 844], [320, 568]];
const size = async (w, h) => { await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: w < 700 ? 2 : 1, mobile: w < 700 }); await cdp('Emulation.setTouchEmulationEnabled', { enabled: w < 700 }); await sleep(500); };
const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); await sleep(300); fs.writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };
const goto = async (hash, ls = null) => {
  await cdp('Page.navigate', { url: S.base + '/LICENSE.txt' }); await sleep(150);
  if (ls) await ev(`(localStorage.clear(), sessionStorage.clear(), ${JSON.stringify(Object.entries(ls))}.forEach(([k, v]) => localStorage.setItem('tinue.' + k, JSON.stringify(v))), 1)`);
  await cdp('Page.navigate', { url: S.base + '/' + hash }); await until(`document.readyState === 'complete' && !!document.querySelector('.zen-exit')`, hash);
};
// (the stand-in keeps the keys of its frame; the real PTN Ninja hands on those it doesn't use: the step with the real one)
const key = async (k, more = {}) => { if (!REAL) await ev(`(document.activeElement?.tagName === 'IFRAME' && document.activeElement.blur(), 1)`); const code = more.code || 'Key' + k.toUpperCase(); for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0), ...(type === 'keyDown' && k.length === 1 && !more.modifiers ? { text: k } : {}), ...more }); await sleep(60); };
const click = async (sel) => { const r = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'nearest', behavior: 'instant' }); const q = e.getBoundingClientRect(); return [q.x + q.width / 2, q.y + q.height / 2]; })()`); await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r[0], y: r[1] }); for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x: r[0], y: r[1], button: 'left', clickCount: 1 }); await sleep(200); };
const zen = () => ev(`document.documentElement.classList.contains('zen')`);
const seen = (sel) => ev(`[...document.querySelectorAll(${JSON.stringify(sel)})].some((e) => e.checkVisibility({ visibilityProperty: true }) && e.getBoundingClientRect().width > 1 && e.getBoundingClientRect().height > 1)`);
const gone = async (where, ...sels) => { for (const s of sels) assert.equal(await seen(s), false, `${where}: ${s} is hidden`); };
const there = async (where, ...sels) => { for (const s of sels) assert.equal(await seen(s), true, `${where}: ${s} is there`); };
// what zen hides is out of the accessibility tree too
const ax = async () => (await cdp('Accessibility.getFullAXTree')).nodes.filter((n) => !n.ignored).map((n) => n.name?.value || '').join('|');
const box = (sel = '#board iframe') => ev(`(() => { const q = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return JSON.stringify([q.x, q.y, q.width, q.height, scrollY, document.documentElement.clientWidth]); })()`);
const CHROME_OF_PAGE = ['.top nav a', '.brand', '#userbox', '#session', '.controls', '#info', '.credits'];
const ready = () => until(`!document.querySelector('#ptn-in').disabled && document.querySelector('#feedback h2')?.textContent === 'Your turn'`, 'the puzzle').then(() => sleep(1200));
const type = (m) => ev(`(() => { const i = document.querySelector('#ptn-in'); i.value = ${JSON.stringify(m)}; document.querySelector('#ptn-form').requestSubmit(); return 1; })()`);
const miss = () => { const g = Game.fromTPS(P.tps, P.komi || 0), m = g.legalMoves().map((x) => g.moveToPTN(x)).find((x) => /^[a-f][1-6]$/.test(x) && !(x in P.tree)); return type(m); };
async function solve(peek = null) {
  let node = P.tree; const g = Game.fromTPS(P.tps, P.komi || 0), play = (m) => g.play(m);
  for (;;) {
    const m = node === 'win' ? g.legalMoves().map((x) => g.moveToPTN(x)).find((x) => { const h = g.clone(); h.play(x); return h.result()?.winner === g.toMove; }) : Object.keys(node)[0];
    await type(m);
    if (node === 'win' || !node[m].r) break;
    play(m); play(node[m].r); node = node[m].n;
    await until(`!document.querySelector('#ptn-in').disabled`, 'the reply'); await sleep(1500);
    if (peek) { await key('ArrowLeft', { code: 'ArrowLeft', windowsVirtualKeyCode: 37 }); await until(`!!document.querySelector('#view-puzzle.peek')`, 'a step back'); await peek(); await key('ArrowRight', { code: 'ArrowRight', windowsVirtualKeyCode: 39 }); await until(`!document.querySelector('#view-puzzle.peek')`, 'back'); await sleep(800); peek = null; }
  }
  await until(`!!document.querySelector('#view-puzzle.analysis')`, 'solved'); await sleep(1500);
}
// z on and off with the board's box, the scroll and the page's width as they were
async function steady(where, sel, keys = true) {
  const a = await box(sel), w = await zen();
  for (let i = 0; i < 2; i++) { if (keys) await key('z'); else await ev(`dispatchEvent(new KeyboardEvent('keydown', { key: 'z' })), 1`).then(() => sleep(700)); assert.equal(await zen(), i ? w : !w, where); await sleep(120); assert.equal(await box(sel), a, where + ': the board stays put'); }
}
let ok = 0, failed = 0;
const step = async (name, fn) => { try { await fn(); ok++; console.log('ok', name); } catch (e) { failed++; down = false; console.error('FAILED', name, '\n', e.stack); await shot('failed-' + failed); } };
const PREFS = { v2: true, v3: true, size: '6', difficulty: 'normal' }, PZ = '#/puzzle/' + P.id;

if (REAL) await step('z with the real PTN Ninja frame focused', async () => {
  await size(1280, 800); await goto(PZ, { prefs: PREFS }); await ready();
  const r = await ev(`(() => { const q = document.querySelector('#board iframe').getBoundingClientRect(); return [q.x + q.width / 2, q.y + q.height - 4]; })()`);
  await ev(`(document.querySelector('#board iframe').focus(), 1)`); await sleep(200);
  assert.equal(await ev('document.activeElement.tagName'), 'IFRAME');
  await key('z'); await sleep(800); assert.equal(await zen(), true, 'z reaches the page'); await key('z'); await sleep(800); assert.equal(await zen(), false);
  for (const type of ['keyDown', 'keyDown', 'keyDown', 'keyDown', 'keyUp']) { await cdp('Input.dispatchKeyEvent', { type, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, text: type === 'keyDown' ? 'z' : undefined, autoRepeat: true }); await sleep(40); }
  await sleep(500); assert.equal(await zen(), true, 'a held z: once');
});
else {
await step('off by default; z: everything but the board and the turn goes, and comes back; nothing moves, at each size', async () => {
  for (const [w, h] of SIZES) {
    await size(w, h); await goto(PZ, { prefs: PREFS }); await ready();
    assert.equal(await zen(), false); await there('off', ...CHROME_OF_PAGE.filter((s) => s !== '#info')); await gone('off', '.zen-exit');
    await shot(`puzzle-${w}-off`);
    const a = await box();
    await key('z'); assert.equal(await zen(), true); assert.equal(await box(), a, 'the board stays put');
    await gone('on ' + w, ...CHROME_OF_PAGE, '#moves .mscroll', '#moves .nav'); await there('on ' + w, '#board iframe', '#feedback h2', '[data-act="hint"]', '[data-act="solution"]');
    assert.equal(await ev(`document.querySelector('#zen-live').textContent`), 'Zen mode on');
    const names = await ax(); for (const x of ['Leaderboard', 'Your rating', 'Difficulty', 'Source code']) assert.ok(!names.includes(x), 'not read: ' + x); assert.ok(names.includes('Your turn') && names.includes('Exit zen mode'));
    await shot(`puzzle-${w}-zen`);
    if (w < 700) assert.equal(await ev(`+getComputedStyle(document.querySelector('.zen-exit')).opacity`), 1, 'the exit shows on touch');
    else {
      const op = () => ev(`+getComputedStyle(document.querySelector('.zen-exit')).opacity`);
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 600, y: 500 }); await sleep(300); assert.equal(await op(), 0);
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 300, y: 20 }); await sleep(300); assert.equal(await op(), 1, 'hovering the strip shows it'); await shot(`puzzle-${w}-zen-hover`);
      // a link that isn't seen isn't hit
      assert.ok(!await ev(`!!document.elementFromPoint(40, 28)?.closest('a')`));
    }
    await click('.zen-exit'); assert.equal(await zen(), false); assert.equal(await box(), a); assert.equal(await ev(`document.querySelector('#zen-live').textContent`), 'Zen mode off');
    assert.ok(await ev(`document.documentElement.scrollWidth <= innerWidth`));
    for (const y of [0, 60, 200, 5000]) { await ev(`scrollTo(0, ${y}), 1`); await sleep(120); await steady(`scrolled ${y} at ${w}`); } await ev(`scrollTo(0, 0), 1`);
  }
  await size(1280, 1000); await ev(`(() => { const s = document.createElement('style'); s.textContent = '::-webkit-scrollbar { width: 15px }'; document.head.append(s); scrollTo(0, 0); return 1; })()`);
  for (const h of [700, 900, 1000, 1150, 1400]) { await size(1280, h); await steady('a classic scrollbar, ' + h); }
});

await step('where z does nothing', async () => {
  await size(1280, 800); await goto(PZ, { prefs: PREFS }); await ready();
  for (const m of [1, 2, 4, 8]) { await key('z', { modifiers: m }); assert.equal(await zen(), false, 'modifier ' + m); }
  for (const sel of ['#ptn-in', '#theme', '#difficulty']) { await ev(`(document.querySelector('${sel}').focus(), 1)`); await key('z'); assert.equal(await zen(), false, sel); await ev(`(document.activeElement.blur(), document.querySelector('#ptn-in').value = '', 1)`); }
  await click('#claim-open'); await key('z'); assert.equal(await zen(), false, 'a name being typed'); 
  await ev(`(document.querySelector('#token-open').focus(), 1)`); await key('z'); assert.equal(await zen(), false, 'the claim popover open'); await there('the popover', '#claim-name');
  await key('Escape', { code: 'Escape' });
  // the exit pressed from the keyboard: focus goes to the header, not lost
  await ev(`document.activeElement.blur(), 1`); await key('z'); assert.equal(await zen(), true, 'the popover closed: z again'); await ev(`(document.querySelector('.zen-exit').focus(), 1)`); assert.ok(await ev(`document.activeElement.classList.contains('zen-exit')`), 'the exit takes focus'); await key('Enter', { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  assert.equal(await zen(), false); assert.equal(await ev(`document.activeElement.className`), 'top');
  await ev(`document.activeElement.blur(), 1`);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, autoRepeat: true }); assert.equal(await zen(), false, 'a repeat');
  // from PTN Ninja's frame (the keys it doesn't use), held too: once
  const fromFrame = () => ev(`dispatchEvent(new MessageEvent('message', { source: document.querySelector('#board iframe').contentWindow, origin: 'https://ptn.ninja', data: { action: 'UNHANDLED_KEY', value: { key: 'z', code: 'KeyZ', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false } } })), 1`);
  for (let i = 0; i < 6; i++) { await fromFrame(); await sleep(40); }
  assert.equal(await zen(), true, 'the frame\'s z, held: once'); await sleep(700); await fromFrame(); await sleep(60); assert.equal(await zen(), false);
  await ev(`localStorage.setItem('tinue.zen', 'true'), 1`);
  for (const h of ['#/settings', '#/me', '#/leaderboard', '#/rush']) { await goto(h); await sleep(600); assert.equal(await zen(), false, h); await there(h, '.top nav a', '.credits'); await key('z'); assert.equal(await zen(), false, h + ' z'); assert.equal(await ev(`localStorage.getItem('tinue.zen')`), 'true'); }
});

await step('a reload: kept, no frame with the chrome in it; and no zen flash on Settings', async () => {
  await goto(PZ, { prefs: PREFS, zen: true }); await ready();
  const [c, f] = await ev('[window.__chrome, window.__frames]'); assert.ok(f > 5, 'frames: ' + f); assert.equal(c, 0, 'frames with chrome');
  await ev(`location.hash = '#/settings', 1`); await until(`!!document.querySelector('#st-zen')`, 'Settings'); await there('Settings', '.top nav a'); assert.equal(await ev(`document.querySelector('#st-zen').value`), 'on');
  for (const [w, h] of SIZES) { await size(w, h); await ev(`document.querySelector('#st-zen').scrollIntoView({ block: 'center' }), 1`); await shot(`settings-${w}`); } await size(1280, 800);
  await ev(`location.hash = ${JSON.stringify(PZ)}, 1`); await until(`!document.querySelector('#view-puzzle').classList.contains('hidden')`, 'back'); assert.equal(await zen(), true);
});

await step('Settings, and another tab in step', async () => {
  await goto('#/settings', { prefs: PREFS }); await until(`!!document.querySelector('#st-zen')`, 'Settings');
  const two = await tab(await (await fetch(`http://127.0.0.1:${DT}/json/new?about:blank`, { method: 'PUT' })).json());
  await two.cdp('Page.navigate', { url: S.base + '/' + PZ }); await two.until(`!!document.querySelector('.zen-exit')`, 'the other tab');
  await ev(`(() => { const s = document.querySelector('#st-zen'); s.value = 'on'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
  await two.until(`document.documentElement.classList.contains('zen')`, 'on in the other tab'); assert.equal(await zen(), false, 'not here');
  await two.ev(`(document.querySelector('.zen-exit').click(), 1)`); await until(`document.querySelector('#st-zen').value === 'off'`, 'off here');
  assert.ok(!('zen' in await ev(`JSON.parse(localStorage.getItem('tinue.prefs'))`)), 'not among the account\'s settings');
  await two.cdp('Page.close').catch(() => {});
  // storage blocked: for this visit, and said
  await ev(`(Storage.prototype.setItem = () => { throw new Error('blocked'); }, (() => { const s = document.querySelector('#st-zen'); s.value = 'on'; s.dispatchEvent(new Event('change', { bubbles: true })); })(), 1)`);
  assert.match(await ev(`document.querySelector('#st-status').textContent`), /can't be saved/);
});

await step('the whole trainer in zen: a miss, a step back, Confirm, solved, Next', async () => {
  for (const [w, h] of SIZES) {
    await size(w, h); await goto(PZ, { prefs: { ...PREFS, confirm: true }, zen: true }); await ready();
    const a = await box();
    await miss(); await until(`!document.querySelector('#confirm-bar').classList.contains('idle')`, 'held'); await there('held', '#confirm-yes', '#confirm-no'); await shot(`confirm-${w}-zen`);
    await key('z'); assert.equal(await zen(), false); await there('z keeps a held move', '#confirm-yes'); await key('z'); assert.equal(await box(), a);
    await click('.zen-exit'); assert.equal(await zen(), false, 'the exit, with a move held'); await there('the exit keeps a held move', '#confirm-yes'); await key('z');
    await sleep(700); await click('#confirm-yes'); await until(`/not the move/.test(document.querySelector('#feedback h2').textContent)`, 'a miss', 40e3); await sleep(1500);
    await there('missed', '#feedback h2', '[data-act="solution"]', '#moves .nav [data-step="prev"]', '#moves a[data-ninja]'); await gone('missed', ...CHROME_OF_PAGE, '#moves .mscroll');
    await shot(`missed-${w}-zen`); await steady('missed ' + w);
    await goto(PZ, { prefs: PREFS, zen: true }); await ready();
    await solve(async () => { await there('a step back', '#moves .nav [data-step="last"]', '#moves .nav .muted'); await gone('a step back', '#moves .mscroll'); await shot(`peek-${w}-zen`); });
    await there('solved', '[data-act="next"]', '#moves [data-step="prev"]', '.ana-sw'); await gone('solved', ...CHROME_OF_PAGE, '#view-puzzle .delta');
    await until(`[...document.querySelectorAll('#moves a[data-ninja], .dock a[data-ninja], #info a[data-ninja]')].length > 0`, 'PTN Ninja');
    await there('solved', '#moves a[data-ninja]');
    await shot(`solved-${w}-zen`); await steady('solved ' + w); await ev(`scrollTo(0, 5000), 1`); await sleep(120); await steady('solved, scrolled ' + w); await ev(`scrollTo(0, 0), 1`); await key('z'); await sleep(300); await shot(`solved-${w}-off`); await there('off', '#info', '#session'); await gone('off', '.zen-only'); await key('z');
    const id = await ev('location.href'); await ev(`([...document.querySelectorAll('[data-act="next"]')].find((x) => x.getClientRects().length && x.getBoundingClientRect().width > 1).click(), 1)`); await until(`location.href !== ${JSON.stringify(id)}`, 'next'); assert.equal(await zen(), true);
  }
  await size(1280, 800);
});

await step('never hidden: no answer from the server, an update, the board down', async () => {
  for (const [w, h] of [SIZES[0], SIZES[1]]) {
    await size(w, h); await goto(PZ, { prefs: PREFS, zen: true }); await ready(); await solve();
    down = true; await ev(`location.hash = '#/puzzle/e5', 1`);
    await until(`[...document.querySelectorAll('#feedback h2, .dock-res b')].some((x) => /server|reach|connect|wait/i.test(x.textContent) && x.getBoundingClientRect().width > 1)`, 'the notice', 40e3); await shot(`offline-${w}-zen`); down = false;
  }
  await ev(`(() => { const x = document.querySelector('#build-bar'); x.hidden = false; x.innerHTML = '<span class="msg">tinue was updated</span>'; return 1; })()`); await there('an update', '#build-bar .msg');
  await size(1280, 800); await goto(PZ, { prefs: PREFS, zen: true }); await ready();
  await ev(`(document.querySelector('#board iframe').contentWindow.postMessage({ action: 'STANDIN_DIE' }, '*'), 1)`); await until(`!!document.querySelector('.board-down[data-kind="stopped"]')`, 'down', 15e3); await there('board down', '.board-down button');
});

const RUN = '#view-rush:not(.hidden) #rush-run:not(.hidden)';
await step('Rush and Streak: the run alone; start and end keep the page\'s own', async () => {
  await goto('#/me', { prefs: { ...PREFS, confirm: true }, zen: true });
  for (const mode of ['rush', 'streak']) for (const [w, h] of SIZES) {
    await size(w, h); await ev(`localStorage.setItem('tinue.rush', '${JSON.stringify({ mode })}'), 1`); await goto('#/rush'); await until(`!!document.querySelector('#rush-go')`, 'Start'); await there('start', '.top nav a'); assert.equal(await zen(), false);
    await ev(`(document.querySelector('#rush-go').click(), 1)`); await until(`!!document.querySelector('${RUN} #rush-turn.white, ${RUN} #rush-turn.black')`, 'a run'); await sleep(1200);
    assert.equal(await zen(), true); await gone(mode, '.top nav a', '#userbox', '.credits', '#rush-strip');
    await there(mode, '#rush-turn', '#rush-score', '#rush-note', ...(mode === 'rush' ? ['#rush-clock', '#rush-combo-n'] : ['#rush-skip']));
    await shot(`${mode}-${w}-zen`); await steady(mode + ' ' + w); await steady(mode + ' box ' + w, '#rush-board');
    await key('z'); await shot(`${mode}-${w}-off`); await there('off', '.top nav a'); await key('z');
    await ev(`location.hash = '#/me', 1`); await until(`!document.querySelector('#view-me').classList.contains('hidden')`, 'left'); assert.equal(await zen(), false); await there('left', '.top nav a');
  }
});

await step('a duel: the other player\'s strip stays; the lobby and result keep the page\'s own', async () => {
  await size(1280, 800);
  other = duelClient({ base: S.base, gid: '0'.repeat(31) + '7' });
  const code = await other.create();
  await goto('#/rush/' + code, { prefs: PREFS, zen: true });
  await until(`!!document.querySelector('#duel-ready') && !document.querySelector('#duel-ready').disabled`, 'the lobby'); await there('lobby', '.top nav a'); assert.equal(await zen(), false);
  for (let i = 0; i < 100 && !await other.state().then((x) => x.s?.phase === 'lobby' && x.s.seats.every((y) => y?.board)); i++) await sleep(100);
  await other.ready(); await ev(`(document.querySelector('#duel-ready').click(), 1)`);
  await until(`!!document.querySelector('#rush-run:not(.hidden)') && !!document.querySelector('#duel-bar:not(.hidden)')`, 'the countdown'); assert.equal(await zen(), true); await there('countdown', '#duel-bar'); await shot('duel-1280-countdown-zen');
  const a = await box('#rush-board');
  await until(`!!document.querySelector('#rush-turn.white, #rush-turn.black')`, 'go'); for (let i = 0; i < 100 && !(await other.state()).running; i++) await sleep(60); await other.solve(2); await until(`/2/.test(document.querySelector('#duel-bar').innerText)`, 'their score');
  assert.equal(await box('#rush-board'), a); await steady('duel', '#rush-board');
  for (const [w, h] of SIZES) { await size(w, h); await there('duel ' + w, '#duel-bar', '#rush-clock', '#rush-score', '#rush-combo-n'); await gone('duel ' + w, '.top nav a', '.credits', '#rush-strip'); await shot(`duel-${w}-zen`); await steady('duel ' + w); await key('z'); await shot(`duel-${w}-off`); await key('z'); }
  await ev(`location.hash = '#/', 1`); await until(`!document.querySelector('#view-puzzle').classList.contains('hidden')`, 'left'); assert.equal(await zen(), true);
});
}
assert.deepEqual(errors, [], 'page errors');
console.log(`${ok} ok, ${failed} failed`);
bye(failed ? 1 : 0);
