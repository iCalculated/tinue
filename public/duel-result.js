// A duel's result, under the scores (duel.js result): both runs as lanes on one clock, a panel with the puzzle under the
// pointer, then a card for every puzzle with both players' results. Every picture, the cards and the larger one are the solo
// review's (rush.js picHTML, cardHTML, lookBack); the lanes' numbers are duel-rules.js's. Drawn once, then again only when
// the result itself changes (polls say the same for minutes), with the panel, the open dialog and the focus as they were.
import * as D from './duel-rules.js';

const $ = (s) => document.querySelector(s);
const MOUSE_PX = 12, TOUCH_PX = 24; // how far from a block still picks it
const pc = (v, of) => +(v / of * 100).toFixed(3) + '%';

// K: rush.js duelKit. els are found by id in the page duel.js made: #duel-run (the lanes), #duel-cards, #duel-look.
export function resultView(K) {
  let L = null, d = null, rec = null, look = null, sig = null; // L: lanesOf; d: { runs, names, ids, puzzles }
  let W = 608, boxes = [[], []], els = [[], []], tab = [0, 0]; // the lanes as drawn: px, the blocks, each lane's tab stop
  let hot = null; // the block shown: { k: lane, i: puzzle, by: 'mouse' | 'key' | 'touch' }
  let card = -1, open = -1, from = null; // the card pointed at; the puzzle in the dialog; the block it was opened from
  let shown = null, touch = false, pressed = false, quiet = false, at = null, down = null, showP = 0, tapX = 0;
  const off = new AbortController(), on = (el, k, f, o = {}) => el.addEventListener(k, f, { signal: off.signal, passive: true, ...o });

  // ---------- drawn ----------
  // runs: [mine, theirs]; names: ['You', 'Ann']; ids; puzzles: what the cards are drawn from (rush-rules.js recordOf's, or { id });
  // wait: the other's run isn't known yet (nothing is said of their puzzles; their lane is empty, and says so).
  function update(x) {
    const s = JSON.stringify([x.runs.map((r) => [r.marks, r.over, r.timing, r.never, r.score, r.errors, r.combo]), x.names, x.wait, x.puzzles.map((p) => [p.id, p.tps, p.wrong, p.played])]);
    if (s === sig) return;
    const act = document.activeElement, li = act?.closest?.('.rush-card'), bl = act?.closest?.('.duel-lane i'), was = hot, wasCard = card, more = act?.id === 'duel-pop-b';
    sig = s; d = x; L = x.wait ? D.lanesSoFar(x.runs[0]) : D.lanesOf(...x.runs);
    quiet = true;
    drawLanes();
    drawCards();
    card = d.puzzles[wasCard] ? wasCard : -1; // (the cards are others now: the one that was pointed at, or had the focus, still does)
    if (bl) block(bl)?.focus({ preventScroll: true });
    else if (li) $(`#duel-cards .rush-card[data-i="${li.dataset.i}"] ${act.tagName === 'A' ? 'a' : '.rush-res'}`)?.focus({ preventScroll: true });
    quiet = false;
    hot = was && L?.lanes[was.k].blocks[was.i] ? was : null; shown = null;
    mark(); panel();
    if (more) $('#duel-pop-b')?.focus({ preventScroll: true });
  }
  const block = (i) => els[+i.dataset.k][+i.dataset.i];
  function drawLanes() {
    const el = $('#duel-run'), lane = (k) => `<div class="duel-lh ${k ? 'them' : 'you'}"><span class="duel-name">${K.esc(d.names[k])}</span><span class="duel-read" id="duel-read-${k}">${D.countsOf(d.runs[k]).map(([a, b]) => (typeof a === 'number' ? `<span><b>${a}</b> ${b}</span>` : `<span>${a} <b>${b}</b></span>`)).join(' ')}</span></div>`
      + (!L ? '' : `<div class="duel-lane ${k ? 'them' : 'you'}${d.wait && k ? ' wait' : ''}" id="duel-lane-${k}" role="toolbar" aria-orientation="horizontal" aria-label="${k ? K.esc(d.names[k]) + '’s run' : 'Your run'}">${d.wait && k ? '<span>Waiting…</span>' : ''}${L.lanes[k].blocks.map((b) =>
        `<i role="button" tabindex="-1" data-k="${k}" data-i="${b.i}" class="${b.ok ? 's' + D.shadeOf(b.combo) : 'x'}" aria-label="${K.esc(label(b.i))}"${pic(b.i) ? ' aria-haspopup="dialog"' : ''}></i>`).join('')}</div>`);
    if (!L) { el.innerHTML = `<div class="duel-lanes">${lane(0)}${lane(1)}</div>${d.ids.length ? '<p class="muted rush-small flush">No times</p>' : ''}`; els = [[], []]; return; }
    el.innerHTML = `<div class="duel-lanes" id="duel-lanes">${lane(0)}${lane(1)}
      <div class="duel-axis" aria-hidden="true">${D.ticksOf(L.end).map((t) => `<span style="left:${pc(t, L.end)}">${D.tickText(t)}</span>`).join('')}</div><div class="duel-pop hidden" id="duel-pop"></div></div>
      <p class="duel-key muted">Brighter: longer combo</p>`;
    els = [0, 1].map((k) => [...el.querySelectorAll(`#duel-lane-${k} i`)]);
    tab = tab.map((i, k) => Math.max(0, Math.min(i, els[k].length - 1)));
    for (const k of [0, 1]) if (els[k][tab[k]]) els[k][tab[k]].tabIndex = 0;
    lay();
    wire($('#duel-lanes'));
  }
  function lay() {
    if (!L) return;
    W = $('#duel-lane-0')?.clientWidth || W;
    boxes = L.lanes.map((l) => D.layout(l.blocks, L.end, W));
    els.forEach((list, k) => list.forEach((e, i) => { const o = boxes[k][i]; e.style.left = pc(o.x, W); e.style.width = pc(o.w - Math.min(1, o.w / 4), W); }));
  }
  // A player's row under a picture, and in the panel and the dialog (full: with the combo and the clock it left).
  const ROW = { solved: ['good', '✓', 'solved'], missed: ['bad', '✗', 'missed'], unfinished: ['muted', '', 'unfinished'], none: ['muted', '', 'not reached'], wait: ['muted', '', '…'] };
  function results(i) {
    const r = d.runs.map((x, k) => (d.wait && k ? { k: 'wait' } : D.rowOf(x, L?.lanes[k], i)));
    if (!L) r.forEach((x, k) => { const t = k ? null : d.puzzles[i]; if (t?.ms != null && !t.nomove && (x.k === 'solved' || x.k === 'missed')) x.ms = t.ms; if (!k && x.k === 'none' && t?.unfinished) x.k = 'unfinished'; });
    return r;
  }
  function rows(i, full = false) {
    const r = results(i), f = D.faster(...r);
    return r.map((x, k) => { const [cls, g, word] = ROW[x.k], best = f === (k ? -1 : 1);
      return `<span class="duel-pr ${k ? 'them' : 'you'}"><span class="duel-dot" aria-hidden="true"></span><span class="duel-pn">${K.esc(d.names[k])}</span>`
        + (g ? `<span class="${cls}"><span aria-hidden="true">${g}</span><span class="sr-only"> ${word} </span></span>` : `<span class="muted duel-none">${word}</span>`)
        + (x.ms != null ? `<span class="${best ? 'fast' : 'muted'}">${K.sec(x.ms)}${best ? '<span class="sr-only"> faster</span>' : ''}</span>` : '')
        + (x.combo != null ? `<span class="duel-px${full ? '' : ' sr-only'}">combo ${x.combo}, ${K.R.clockText(x.clock)} left</span>` : '') + '</span><span class="sr-only">. </span>'; }).join('');
  }
  const rated = (i) => (d.puzzles[i]?.rating != null ? Math.round(d.puzzles[i].rating) : null), pic = (i) => d.puzzles[i]?.tps != null;
  // (a block's words: what the panel shows)
  const label = (i) => `Puzzle ${i + 1}${rated(i) == null ? '' : `, rated ${rated(i)}`}. ` + results(i).map((x, k) => `${d.names[k]} ${x.k === 'wait' ? 'waiting' : ROW[x.k][2]}${x.ms != null ? ` ${K.sec(x.ms)}` : ''}${x.combo != null ? `, combo ${x.combo}, ${K.R.clockText(x.clock)} left` : ''}`).join('. ');
  const head = (i) => `<span class="duel-no" aria-hidden="true"><span>${i + 1}</span>${rated(i) == null ? '' : `<span>${rated(i)}</span>`}</span>`;
  const O = { look: 'duel-look', cards: 'duel-cards', tab: true,
    cls: (i) => ({ 1: 'good', 0: 'bad' })[d.runs[0].marks?.[i]] ?? 'muted',
    res: (i) => head(i) + rows(i),
    extra: (i) => `<div class="duel-prs">${rows(i, true)}</div>`,
    shown: (i) => { open = i; hide(); mark(); },
    back: (i) => { const k = from; open = -1; from = null; mark(); if (k == null) return null; quiet = true; setTimeout(() => { quiet = false; }); return els[k][i] ?? els[1 - k][i]; } };
  function drawCards() {
    $('#duel-cards-h').classList.toggle('hidden', !d.ids.length);
    if (rec) rec.puzzles = d.puzzles; else rec = { puzzles: d.puzzles };
    const ol = $('#duel-cards');
    ol.innerHTML = rec.puzzles.map((_, i) => K.card(rec, i, O)).join('');
    if (look) look.refresh(); else {
      look = K.lookBack(rec, O);
      // a card pointed at, or with the focus: its blocks, in both lanes
      const of = (e) => { const li = e.target.closest?.('.rush-card'); return li ? +li.dataset.i : -1; }, set = (i) => { if (i !== card) { card = i; mark(); } };
      on(ol, 'pointerover', (e) => { if (e.pointerType !== 'touch') set(of(e)); });
      on(ol, 'pointerleave', () => set(-1));
      on(ol, 'focusin', (e) => { if (!quiet && e.target.matches(':focus-visible')) set(of(e)); });
      on(ol, 'focusout', () => set(-1));
    }
    K.paintTheme();
  }

  // ---------- what is pointed at ----------
  // Outlined in both lanes and on its card; the other blocks recede.
  function mark() {
    const i = open >= 0 ? open : hot ? hot.i : card;
    $('#duel-lanes')?.classList.toggle('hot', i >= 0 && !!(els[0][i] || els[1][i]));
    for (const list of els) list.forEach((e, n) => e.classList.toggle('on', n === i));
    for (const li of $('#duel-cards')?.querySelectorAll('.rush-card') ?? []) li.classList.toggle('sel', +li.dataset.i === i);
  }
  function point(k, i, by) {
    if (hot && hot.k === k && hot.i === i && hot.by === by) return;
    const same = hot?.i === i;
    hot = { k, i, by };
    showP = performance.now();
    if (!same) mark();
    panel();
  }
  function hide() { if (!hot) return; hot = null; mark(); panel(); }
  // The panel: under the lanes (or over them, where there is more room), at the block. By touch it is pinned, with a button.
  function panel() {
    const el = $('#duel-pop');
    if (!el) return;
    if (!hot || !L) { el.classList.add('hidden'); shown = null; return; }
    const pin = hot.by === 'touch', key = hot.i + (pin ? 'p' : '');
    if (shown !== key) {
      shown = key;
      el.innerHTML = `${pic(hot.i) ? `<div class="duel-pop-pic">${K.pic(d.puzzles[hot.i])}</div>` : ''}<div class="duel-pop-txt">${head(hot.i)}${rows(hot.i, true)}${!pin ? '' : pic(hot.i) ? '<button type="button" id="duel-pop-b" aria-haspopup="dialog">Larger picture</button>' : ''}</div>`;
      if (pin && pic(hot.i)) $('#duel-pop-b').onclick = () => enlarge(hot.k, hot.i);
    }
    el.classList.toggle('pin', pin);
    if (pin) { el.setAttribute('role', 'group'); el.setAttribute('aria-label', 'Puzzle ' + (hot.i + 1)); el.removeAttribute('aria-hidden'); } else { el.setAttribute('aria-hidden', 'true'); el.removeAttribute('role'); el.removeAttribute('aria-label'); }
    place(el, pin);
  }
  function place(el, pin) {
    const b = els[hot.k][hot.i]?.getBoundingClientRect?.(), a = $('#duel-lanes').getBoundingClientRect?.(), z = $('#duel-lane-1').getBoundingClientRect?.();
    if (!b || !a || !z) return el.classList.remove('hidden');
    const vw = document.documentElement.clientWidth, vh = window.innerHeight, mid = b.left + b.width / 2;
    // (pinned: under the lanes, scrolled to; as large as leaves the lanes on the screen with it, but never too small to see)
    const span = a.bottom - $('#duel-lane-0').getBoundingClientRect().top;
    const p = pin ? D.panelAt({ top: 0, bottom: span }, mid, vw, Math.max(vh, span + 160), pic(hot.i), 52) : D.panelAt({ top: a.top, bottom: z.bottom }, mid, vw, vh, pic(hot.i));
    el.classList.toggle('hidden', !p);
    if (!p) return;
    el.classList.toggle('row', p.row); el.classList.toggle('nopic', !p.pic);
    el.style.setProperty('--pic', p.pic + 'px');
    el.style.width = p.w + 'px';
    el.style.left = Math.round(p.left - (pin ? a.left : 0)) + 'px';
    el.style.top = pin ? '' : Math.round(p.below ? z.bottom + 6 : a.top - 6 - el.offsetHeight) + 'px';
  }
  // The larger picture, from a block: the focus comes back to it.
  function enlarge(k, i) {
    if (!pic(i)) return;
    from = k; tabStop(k, i);
    $(`#duel-cards .rush-card[data-i="${i}"] .rush-res`)?.click();
  }
  function tabStop(k, i) { const was = els[k][tab[k]]; if (was) was.tabIndex = -1; tab[k] = i; if (els[k][i]) els[k][i].tabIndex = 0; }

  // ---------- pointer and keys ----------
  function wire(el) {
    const hit = (e, slack) => {
      const l = e.target.closest?.('.duel-lane');
      if (!l) return null;
      const on_ = e.target.closest('i');
      if (on_) return { k: +on_.dataset.k, i: +on_.dataset.i }; // (else the nearest)
      const k = +l.id.slice(-1), r = l.getBoundingClientRect(), i = D.blockAt(boxes[k], (e.clientX - r.left) * W / r.width, slack);
      return i < 0 ? null : { k, i };
    };
    const top = (k) => $('#duel-lane-' + k).getBoundingClientRect();
    const pinned = () => hot?.by === 'touch';
    el.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      const p = e.clientX + ',' + e.clientY;
      if (p === at) return; // (the page moved under a still pointer)
      at = p;
      if (e.target.closest?.('.duel-pop')) return;
      const h = hit(e, MOUSE_PX);
      if (h) return point(h.k, h.i, 'mouse');
      if (hot?.by === 'mouse' && !e.target.closest?.('.duel-lane') && e.clientY >= top(0).bottom - 1 && e.clientY <= top(1).top + 1) return; // (from one lane to the other)
      if (hot?.by === 'mouse') hide();
    });
    el.addEventListener('pointerleave', (e) => { at = null; if (e.pointerType !== 'touch' && hot?.by === 'mouse') hide(); });
    el.addEventListener('pointerdown', (e) => { touch = e.pointerType === 'touch'; pressed = true; });
    el.addEventListener('click', (e) => {
      if (e.target.closest?.('.duel-pop')) return;
      const h = hit(e, touch ? TOUCH_PX : MOUSE_PX);
      if (!h) { if (pinned()) hide(); return; }
      if (!touch) return enlarge(h.k, h.i);
      if (pinned() && hot.k === h.k && (hot.i === h.i || boxes[h.k][hot.i].w < 8 && Math.abs(e.clientX - tapX) < 8)) return hide(); // (a finger can't find a thin one twice)
      tapX = e.clientX;
      tabStop(h.k, h.i);
      point(h.k, h.i, 'touch');
      $('#duel-pop')?.scrollIntoView?.({ block: 'nearest' });
    });
    el.addEventListener('focusin', (e) => {
      const b = e.target.closest?.('.duel-lane i');
      if (!b) return;
      const k = +b.dataset.k, i = +b.dataset.i;
      tabStop(k, i);
      if (pressed) return; // (a press says the rest itself)
      if (!quiet && open < 0) { el.querySelectorAll('.duel-lane')[k]?.scrollIntoView?.({ block: 'nearest' }); point(k, i, 'key'); }
    });
    el.addEventListener('focusout', () => { if (hot?.by === 'key') hide(); });
    el.addEventListener('keydown', (e) => {
      const b = e.target.closest?.('.duel-lane i');
      if (!b || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = +b.dataset.k, i = +b.dataset.i, n = els[k].length;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!e.repeat) enlarge(k, i); return; }
      const to = { ArrowLeft: [k, Math.max(0, i - 1)], ArrowRight: [k, Math.min(n - 1, i + 1)], Home: [k, 0], End: [k, n - 1], ArrowUp: [0, i], ArrowDown: [1, i] }[e.key];
      if (!to) return;
      e.preventDefault();
      els[to[0]][to[1]]?.focus({ preventScroll: true }); // (up or down to a puzzle they never reached: it stays)
      if (hot?.by !== 'key' && to[0] === k && to[1] === i) point(k, i, 'key');
    });
  }
  // Everywhere else: gone on Escape, a scroll, the window's blur, and a press outside a pinned one (a scroll isn't one).
  on(document, 'keydown', (e) => { pressed = false; if (e.key === 'Escape' && hot) hide(); }, { capture: true });
  on(window, 'scroll', () => { if (!hot || hot.by === 'touch') return; if (hot.by === 'key' && performance.now() - showP < 300) return panel(); hide(); }, { capture: true });
  on(window, 'blur', () => { if (hot && hot.by !== 'touch') hide(); });
  on(window, 'resize', () => { lay(); if (hot?.by === 'mouse') hide(); else panel(); });
  const outside = (e) => !e.target.closest?.('.duel-lane, .duel-pop, dialog');
  on(document, 'pointerdown', (e) => { down = outside(e) ? { x: e.clientX, y: e.clientY } : null; });
  on(document, 'pointerup', (e) => { if (down && hot?.by === 'touch' && Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) < 12) hide(); down = null; });
  on(document, 'pointercancel', () => { down = null; });
  return { update, stop() { off.abort(); hot = null; } };
}
