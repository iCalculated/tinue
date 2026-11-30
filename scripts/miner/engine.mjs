// Syntaks (TEI), one single-thread process, driven the way the syn6 screen did: teinewgame and HalfKomi before every
// search, `go nodes`, never a time limit. Everything sent is checked to be legal, everything answered is checked too.
import { spawn } from 'node:child_process';
import { Game } from '../../shared/tak.js';
import { keepLine, parseInfo } from '../../shared/tei.js';
import { pidCpu } from './util.mjs';

export class Starved extends Error {} // the host gave it no CPU: not this game's fault (until it happens too often)
export const halfKomi = (k) => Math.max(-7, Math.min(7, Math.round(k * 2)));
const MOVE = /^[1-6]?[FSC]?[a-f][1-6]([<>+-][1-6]*)?$/;
const r4 = (x) => (x == null ? null : +x.toFixed(4));
export const OPTIONS = ['Threads', 'Hash', 'MateScores', 'HumanWDL', 'HalfKomi', 'MultiPV'];

// The attacker's chance from a search result; stmIsAtt: the attacker is to move.
export const view = (r, stmIsAtt) => (r.p == null ? null : r4(stmIsAtt ? r.p : 1 - r.p));

export class Syntaks {
  constructor({ bin, hash, cwd, nps = 20000, graceMs = 60e3 }) {
    Object.assign(this, { bin, hash, cwd, nps, graceMs, dead: null, lines: new Map(), options: new Set(), wait: null });
  }
  async init() {
    const p = this.p = spawn(this.bin, [], { stdio: ['pipe', 'pipe', 'pipe'], env: {}, cwd: this.cwd });
    this.pid = p.pid;
    const die = (why) => { if (!this.dead) this.dead = why; if (this.wait) { const w = this.wait; this.wait = null; w.rej(new Error(this.dead)); } };
    p.on('error', (e) => die('engine: ' + e.message)); p.on('exit', (c, s) => die(`engine exited (${s || c})`));
    p.stdin.on('error', () => {}); p.stderr.resume();
    let buf = '';
    p.stdout.setEncoding('latin1').on('data', (d) => {
      buf += d;
      const a = buf.split('\n'); buf = a.pop();
      if (buf.length > 1 << 20) { this.kill(); return die('engine: line too long'); }
      for (const l of a) this._line(l.trim());
    });
    const ok = this._until((l) => l === 'teiok', this.graceMs); this._send('tei'); await ok;
    for (const o of OPTIONS) if (!this.options.has(o)) { this.kill(); throw new Error('engine has no option ' + o); }
    for (const o of ['Threads value 1', `Hash value ${this.hash}`, 'MateScores value true', 'HumanWDL value true', 'MultiPV value 1']) this._send('setoption name ' + o);
    const r = this._until((l) => l === 'readyok', this.graceMs); this._send('isready'); await r;
    return this;
  }
  _send(s) { if (!this.dead) this.p.stdin.write(s + '\n'); }
  _line(l) {
    const o = /^option name (\S+)/.exec(l); if (o) this.options.add(o[1]);
    if (this.wait && l.startsWith('info ')) { const i = parseInfo(l); if (i) keepLine(this.lines, i); }
    if (this.wait?.test(l)) { const w = this.wait; this.wait = null; w.res(l); }
  }
  _until(test, ms) {
    const c0 = pidCpu(this.pid);
    return new Promise((res, rej) => {
      if (this.dead) return rej(new Error(this.dead));
      const t = setTimeout(() => {
        const cpu = pidCpu(this.pid) - c0; this.wait = null; this.kill();
        rej(cpu < 0.25 * ms ? new Starved('engine timeout, starved') : new Error('engine timeout'));
      }, ms);
      const done = (f) => (v) => { clearTimeout(t); f(v); };
      this.wait = { test, res: done(res), rej: done(rej) };
    });
  }
  // -> { none, exact, mate, p, best, bestCanon, depth, nodes, pv }: p for the side to move, null unless an exact final line.
  async search(tps, hk, nodes, { exclude = [], searchmoves = [] } = {}) {
    const g = Game.fromTPS(tps, hk / 2);
    if (g.toTPS() !== tps) throw new Error('not a canonical TPS');
    if (g.result()) throw new Error('search of a finished game');
    const legal = new Set(g.legalMoves().map((m) => g.moveToPTN(m)));
    for (const m of [...exclude, ...searchmoves]) if (!MOVE.test(m) || !legal.has(g.canon(m))) throw new Error('illegal move for the engine');
    const ex = new Set(exclude.map((m) => g.canon(m))), only = new Set(searchmoves.map((m) => g.canon(m)));
    if (!(only.size ? [...only] : [...legal]).some((m) => !ex.has(m))) throw new Error('no move left to search');
    this.lines = new Map();
    const done = this._until((l) => /^bestmove(\s|$)/.test(l), this.graceMs + (1000 * nodes) / this.nps);
    for (const s of ['teinewgame 6', `setoption name HalfKomi value ${hk}`, `position tps ${tps}`]) this._send(s);
    this._send(`go nodes ${nodes}${exclude.length ? ' excludemoves ' + exclude.join(' ') : ''}${searchmoves.length ? ' searchmoves ' + searchmoves.join(' ') : ''}`);
    const best = (await done).split(/\s+/)[1] || '0000', e = this.lines.get(1);
    if (best === '0000') { if (e) throw new Error('exclBug: a score but no move'); return { none: true, exact: false, mate: null, p: null, best: null, bestCanon: null, depth: 0, nodes: 0, pv: [] }; }
    if (!MOVE.test(best)) throw new Error('exclBug: unreadable best move');
    const bestCanon = g.canon(best);
    if (!legal.has(bestCanon) || ex.has(bestCanon) || (only.size && !only.has(bestCanon))) throw new Error('exclBug: best move not allowed');
    const x = e?.exact || null, wdl = x?.wdl?.length === 3 && x.wdl.every((v) => Number.isFinite(v) && v >= 0 && v <= 1000) ? x.wdl : null;
    const mate = x && Number.isInteger(x.mate) && x.mate !== 0 ? x.mate : null;
    const p = !x ? null : mate != null ? (mate > 0 ? 1 : 0) : wdl ? (wdl[0] + wdl[1] / 2) / 1000 : null;
    return { none: false, exact: !!x, mate, p, best, bestCanon, depth: x?.depth ?? 0, nodes: x?.nodes ?? 0, pv: x?.pv ?? [] };
  }
  cpu() { return this.dead ? 0 : pidCpu(this.pid); }
  kill() { this.dead ||= 'engine closed'; try { this.p?.kill('SIGKILL'); } catch { /* gone */ } }
}

// The child's engine: one process at a time, a new one when a stage wants another hash. exitedMs: CPU of those closed.
export class Engines {
  constructor(cfg, cwd) { Object.assign(this, { cfg, cwd, cur: null, exitedMs: 0 }); }
  async search(hash, ...args) {
    if (!this.cur || this.cur.dead || this.cur.hash !== hash) {
      this.close();
      this.cur = new Syntaks({ bin: this.cfg.syntaks, hash, cwd: this.cwd, nps: this.cfg.nps });
      await this.cur.init();
    }
    return this.cur.search(...args);
  }
  cpu() { return this.exitedMs + (this.cur?.cpu() || 0); }
  close() { if (this.cur) { this.exitedMs += this.cur.cpu(); this.cur.kill(); this.cur = null; } }
}
