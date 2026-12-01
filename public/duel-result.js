// A duel's result, under the scores (duel.js result): both runs as lanes on one clock, replayed or dragged through, then a
// card for every puzzle with both players' results. The cards, their pictures and the larger one are the solo review's
// (rush.js cardHTML, lookBack); the lanes' numbers are duel-rules.js's. Drawn once, then again only when the result itself
// changes (polls say the same for minutes), with the playhead, the selection, the open dialog and the focus as they were.
import * as D from './duel-rules.js';

const $ = (s) => document.querySelector(s);
const REPLAY_MS = 12e3, MIN_PX = 4; // (MIN_PX: style.css .duel-lane i)
const pc = (v) => +(v * 100).toFixed(3) + '%';

// K: rush.js duelKit. els are found by id in the page duel.js made: #duel-run (the lanes), #duel-cards, #duel-look.
export function resultView(K) {
  let L = null, d = null, rec = null, look = null, sig = null; // L: lanesOf; d: { runs, names, ids, puzzles }
  let cur = 0, sel = -1, raf = 0, hop = 0, bl = [], on = false;

  // ---------- drawn ----------
  // runs: [mine, theirs]; names: ['You', 'Ann']; ids; puzzles: what the cards are drawn from (rush-rules.js recordOf's, or { id }).
  function update(x) {
    const s = JSON.stringify([x.runs.map((r) => [r.marks, r.over, r.timing, r.never]), x.names, x.puzzles.map((p) => [p.id, p.tps, p.wrong, p.played])]);
    if (s === sig) return;
    const was = L?.end ?? null, act = document.activeElement, li = act?.closest?.('.rush-card'), focus = li ? [+li.dataset.i, act.tagName] : act?.id || null;
    sig = s; d = x; L = D.lanesOf(...x.runs);
    if (L) { if (was == null || cur >= was) cur = L.end; } else stop();
    drawLanes();
    drawCards();
    if (Array.isArray(focus)) $(`#duel-cards .rush-card[data-i="${focus[0]}"] ${focus[1] === 'A' ? 'a' : '.rush-res'}`)?.focus({ preventScroll: true });
    else if (focus && act !== document.activeElement) $('#' + focus)?.focus({ preventScroll: true });
    mark();
  }
  function drawLanes() {
    const el = $('#duel-run');
    if (!L) { on = false; el.innerHTML = d.ids.length ? '<p class="muted rush-small flush">No replay for this duel.</p>' : ''; return; }
    const lane = (l, k) => `<div class="duel-lh"><span class="${k ? 'them' : 'you'} duel-name">${K.esc(d.names[k])}</span><span class="duel-read" id="duel-read-${k}"></span></div>
      <div class="duel-lane ${k ? 'them' : 'you'}" aria-hidden="true">${l.blocks.map((b) => { const w = (b.to - b.from) / L.end;
        return `<i data-i="${b.i}" data-to="${b.to}" class="${b.ok ? 's' + D.shadeOf(b.combo) : 'x'}${w < 0.016 ? ' thin' : ''}" style="--l:${pc(b.from / L.end)};--w:${pc(w)}"></i>`; }).join('')}</div>`;
    el.innerHTML = `<div class="duel-lanes" id="duel-lanes" role="slider" tabindex="0" aria-label="Time in the run" aria-valuemin="0" aria-valuemax="${Math.round(L.end / 1000)}">
      <div class="duel-head" id="duel-playhead"></div>${L.lanes.map(lane).join('')}
      <div class="duel-axis" aria-hidden="true">${D.ticksOf(L.end).map((t) => `<span style="left:${pc(t / L.end)}">${D.tickText(t)}</span>`).join('')}</div></div>
      <div class="duel-ctl"><button type="button" class="primary" id="duel-replay">Replay</button><span class="muted rush-small">Brighter is a longer combo. Red ✗ is a mistake, −10 s.</span></div>`;
    on = true;
    bl = [...el.querySelectorAll('.duel-lane i')].map((i) => ({ el: i, to: +i.dataset.to, i: +i.dataset.i, dim: false }));
    $('#duel-replay').onclick = () => (raf || hop ? stop() : replay());
    if (raf || hop) $('#duel-replay').textContent = 'Pause';
    drag($('#duel-lanes'));
    seek(cur);
  }
  // A player's row under a picture, and in the dialog (full: with the combo and the clock it left).
  const ROW = { solved: ['good', '✓', 'solved'], missed: ['bad', '✗', 'missed'], unfinished: ['muted', '', 'unfinished'], none: ['muted', '', 'not reached'] };
  function rows(i, full = false) {
    const r = d.runs.map((x, k) => D.rowOf(x, L?.lanes[k], i)), f = D.faster(...r);
    if (!L) r.forEach((x, k) => { const t = k ? null : d.puzzles[i]; if (t?.ms != null && !t.nomove && (x.k === 'solved' || x.k === 'missed')) x.ms = t.ms; if (!k && x.k === 'none' && t?.unfinished) x.k = 'unfinished'; });
    return r.map((x, k) => { const [cls, g, word] = ROW[x.k], best = f === (k ? -1 : 1);
      return `<span class="duel-pr ${k ? 'them' : 'you'}"><span class="duel-dot" aria-hidden="true"></span><span class="duel-pn">${K.esc(d.names[k])}</span>`
        + (g ? `<span class="${cls}"><span aria-hidden="true">${g}</span><span class="sr-only"> ${word} </span></span>` : `<span class="muted">${word}</span>`)
        + (x.ms != null ? `<span class="${best ? 'fast' : 'muted'}">${K.sec(x.ms)}${best ? '<span class="sr-only"> faster</span>' : ''}</span>` : '<span></span>')
        + (x.combo != null ? `<span class="duel-px${full ? '' : ' sr-only'}">combo ${x.combo}, ${K.R.clockText(x.clock)} left</span>` : '') + '</span><span class="sr-only">. </span>'; }).join('');
  }
  const O = { look: 'duel-look', cards: 'duel-cards', tab: true,
    cls: (i) => ({ 1: 'good', 0: 'bad' })[d.runs[0].marks?.[i]] ?? 'muted',
    res: (i) => `<span class="duel-no" aria-hidden="true"><span>${i + 1}</span>${d.puzzles[i].rating != null ? `<span>${Math.round(d.puzzles[i].rating)}</span>` : ''}</span>${rows(i)}`,
    extra: (i) => `<div class="duel-prs">${rows(i, true)}</div>`,
    shown: (i) => { stop(); pick(i); const b = L && (L.lanes[0].blocks[i] || L.lanes[1].blocks[i]); if (b) seek(b.to); } };
  function drawCards() {
    $('#duel-cards-h').classList.toggle('hidden', !d.ids.length);
    if (rec) rec.puzzles = d.puzzles; else rec = { puzzles: d.puzzles };
    $('#duel-cards').innerHTML = rec.puzzles.map((_, i) => K.card(rec, i, O)).join('');
    if (look) look.refresh(); else look = K.lookBack(rec, O);
    K.paintTheme();
  }

  // ---------- the playhead and the selection ----------
  function seek(t) {
    if (!on) return;
    cur = Math.max(0, Math.min(L.end, t));
    $('#duel-playhead').style.left = `min(${pc(cur / L.end)}, 100% - 1px)`;
    for (const b of bl) { const dim = b.to > cur + 1; if (dim !== b.dim) { b.dim = dim; b.el.classList.toggle('fut', dim); } }
    const said = L.lanes.map((l, k) => {
      const a = D.laneAt(l, cur), left = a.left != null ? K.R.clockText(a.left) : a.word;
      const h = `<b>${a.solved}</b> solved <span>combo <b>${a.combo}</b></span> <b>${K.esc(left)}</b>`, el = $('#duel-read-' + k);
      if (el.innerHTML !== h) el.innerHTML = h;
      return `${d.names[k]} ${a.solved} solved, combo ${a.combo}${left ? `, ${left}${a.left != null ? ' left' : ''}` : ''}`;
    });
    const s = $('#duel-lanes');
    s.setAttribute('aria-valuenow', Math.round(cur / 1000));
    if (!raf && !hop) s.setAttribute('aria-valuetext', `${D.tickText(cur)}. ${said.join('. ')}`); // (not read out all through a replay)
  }
  function pick(i) { sel = i; mark(); }
  function mark() {
    for (const b of bl) b.el.classList.toggle('on', b.i === sel);
    for (const li of $('#duel-cards')?.querySelectorAll('.rush-card') ?? []) { const me = +li.dataset.i === sel; li.classList.toggle('sel', me); if (me) li.querySelector('.rush-res').setAttribute('aria-current', 'true'); else li.querySelector('.rush-res').removeAttribute('aria-current'); }
  }

  // ---------- replay ----------
  function stop() {
    cancelAnimationFrame(raf); clearTimeout(hop); raf = hop = 0;
    const b = $('#duel-replay');
    if (b) b.textContent = 'Replay';
    if (on && b) seek(cur);
  }
  function replay() {
    if (cur >= L.end - 1) cur = 0;
    const b = $('#duel-replay');
    b.textContent = 'Pause';
    if (K.reducedMotion()) { // a puzzle at a time, nothing slides
      const all = D.stopsOf(L), each = Math.max(150, Math.min(1000, REPLAY_MS / all.length));
      const step = () => { if (!$('#duel-replay')) { hop = 0; return; } const t = all.find((x) => x > cur + 1); if (t == null) return stop(); seek(t); if (cur >= L.end) return stop(); hop = setTimeout(step, each); };
      hop = setTimeout(step, each); seek(cur);
      return;
    }
    let last = performance.now();
    const f = (now) => {
      if (!$('#duel-replay')) { raf = 0; return; }
      const dt = Math.min(100, Math.max(0, now - last)); last = now; // (a page that was hidden goes on where it was)
      seek(cur + dt * L.end / REPLAY_MS);
      if (cur < L.end) raf = requestAnimationFrame(f); else stop();
    };
    raf = requestAnimationFrame(f); seek(cur);
  }

  // ---------- pointer and keys ----------
  // A mouse or a pen moves the playhead at once; a finger once it goes sideways, or lifts where it went down, so a
  // scroll that starts on the lanes is only a scroll (touch-action: pan-y). A press that doesn't move picks the block under it.
  function drag(el) {
    let at = null; // { x, y, id, live }
    const time = (e) => { const r = el.getBoundingClientRect(); return (e.clientX - r.left) / r.width * L.end; };
    el.onpointerdown = (e) => {
      if (e.button || at) return;
      const live = e.pointerType !== 'touch';
      at = { x: e.clientX, y: e.clientY, id: e.pointerId, live, moved: false };
      try { el.setPointerCapture(e.pointerId); } catch {}
      if (live) { stop(); seek(time(e)); }
    };
    el.onpointermove = (e) => {
      if (at?.id !== e.pointerId) return;
      if (Math.abs(e.clientX - at.x) > 5) at.moved = at.live = true;
      if (at.live && at.moved) { if (raf || hop) stop(); seek(time(e)); }
    };
    el.onpointerup = (e) => {
      if (at?.id !== e.pointerId) return;
      const p = at; at = null;
      if (p.moved || Math.abs(e.clientY - p.y) > 10) return;
      stop(); seek(time(e));
      const w = el.getBoundingClientRect().width, k = [...el.querySelectorAll('.duel-lane')].findIndex((n) => { const r = n.getBoundingClientRect(); return p.y >= r.top && p.y <= r.bottom; });
      const b = k >= 0 && D.blockAt(L.lanes[k], Math.max(0, Math.min(L.end, time(e))), L.end, L.end * MIN_PX / w);
      if (b) pick(b.i);
    };
    el.onpointercancel = () => { at = null; };
    el.onkeydown = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const by = { ArrowLeft: -2e3, ArrowDown: -2e3, ArrowRight: 2e3, ArrowUp: 2e3, PageDown: -10e3, PageUp: 10e3 }[e.key], to = by != null ? cur + by : { Home: 0, End: L.end }[e.key];
      if (to == null) return;
      e.preventDefault(); stop(); seek(to);
    };
  }
  return { update, stop };
}
