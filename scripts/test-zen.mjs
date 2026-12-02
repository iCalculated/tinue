// Zen mode before the first paint (index.html's inline script) and how the page uses it; the rest is scripts/e2e-zen.mjs.
//   node scripts/test-zen.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { SYNCED, DEFAULTS, syncedOf } from '../public/prefsync.js';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok', name); };
const read = (f) => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const html = read('public/index.html'), app = read('public/app.js'), css = read('public/style.css');

test('the class before the first paint: only where a board is played, only when on', () => {
  const src = html.match(/<script>(\/\* zen mode[\s\S]*?)<\/script>/)?.[1];
  assert.ok(src, 'the inline script');
  assert.ok(html.indexOf(src) < html.indexOf('<body>'));
  const at = (stored, hash = '', pathname = '/') => {
    const on = new Set();
    vm.runInNewContext(src, { location: { hash, pathname }, localStorage: { getItem: (k) => { if (stored === 'throw') throw new Error('blocked'); return k === 'tinue.zen' ? stored : null; } }, document: { documentElement: { classList: { add: (c) => on.add(c) } } } });
    return on.has('zen');
  };
  for (const s of [null, 'false', '1', '"true"', 'junk', 'throw']) assert.equal(at(s), false, String(s));
  for (const a of [[''], ['#'], ['#/'], ['#/puzzle/me12'], ['', '/beta/'], ['', '/puzzle/meadow'], ['#/', '/me'], ['#/puzzle/x/3']]) assert.equal(at('true', ...a), true, a.join(' '));
  for (const a of [['#/me'], ['#/leaderboard'], ['#/settings'], ['#/rush'], ['#/rush/abc'], ['#/sounds'], ['', '/me'], ['', '/beta/leaderboard/']]) assert.equal(at('true', ...a), false, a.join(' '));
});

test('zen is this device\'s own: not among the settings of the account', () => {
  assert.ok(!SYNCED.includes('zen') && !('zen' in DEFAULTS) && !('zen' in syncedOf({ zen: true })));
  assert.match(app, /let zen = store\.get\('zen', false\) === true/);
});

test('nothing an error, a notice or an update prompt needs is hidden by zen', () => {
  const zen = css.split('\n').filter((l) => /^\s*\.zen[ :]/.test(l)).join('\n');
  assert.ok(zen);
  for (const id of ['feedback', 'build-bar', 'two-bar', 'board-down', 'confirm', 'dock', 'rush-note', 'rush-hud', 'duel-bar', 'rush-skip', 'rush-giveup', 'rush-last']) assert.ok(!zen.includes(id), id);
});
console.log(`${n} tests passed`);
