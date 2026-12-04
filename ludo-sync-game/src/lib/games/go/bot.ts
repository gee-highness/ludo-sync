import { BLACK, EMPTY, WHITE, chainOf, hashOf, isOwnEye, neighbours, other, tally, tryPlay, type Board } from "./engine";

export type GoLevel = "easy" | "normal" | "hard";
export const PASS = -1;

/** Tests shrink the thinking time with this (1 = real). */
let scale = 1;
export const setBotBudget = (s: number) => { scale = s; };

const rngFrom = (seed: number) => { let s = (seed ^ 0x2545f491) >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; };

// ---- a lean playout board ----------------------------------------------------------------------------

class Sim {
  b: Board;
  ko = -1;
  private mark: Int32Array;
  private stamp = 0;
  private q: Int16Array;
  private nb: Int16Array[];
  constructor(b: Board, private size: number, ko: number) {
    this.b = b.slice(); this.ko = ko;
    this.mark = new Int32Array(b.length * 2); this.q = new Int16Array(b.length);
    this.nb = neighbours(size);
  }
  /** Fills q with the chain at `at`; returns how many stones it has, and sets `libs`. */
  libs = 0;
  private group(at: number): number {
    const b = this.b, c = b[at], st = ++this.stamp;
    let n = 0, libs = 0;
    this.q[n++] = at; this.mark[at] = st;
    for (let i = 0; i < n; i++) {
      for (const k of this.nb[this.q[i]]) {
        const v = b[k];
        if (v === EMPTY) { if (this.mark[k + b.length] !== st) { this.mark[k + b.length] = st; libs++; } }
        else if (v === c && this.mark[k] !== st) { this.mark[k] = st; this.q[n++] = k; }
      }
    }
    this.libs = libs;
    return n;
  }
  /** Plays if legal (not occupied, not suicide, not an immediate ko retake). */
  play(at: number, colour: number): boolean {
    const b = this.b;
    if (b[at] !== EMPTY || at === this.ko) return false;
    const foe = other(colour);
    b[at] = colour;
    let captured = 0, single = -1;
    for (const k of this.nb[at]) {
      if (b[k] !== foe) continue;
      const n = this.group(k);
      if (this.libs === 0) { for (let i = 0; i < n; i++) b[this.q[i]] = EMPTY; captured += n; if (n === 1) single = k; }
    }
    const own = this.group(at);
    if (this.libs === 0) { b[at] = EMPTY; return false; }
    this.ko = captured === 1 && own === 1 && this.libs === 1 ? single : -1;
    return true;
  }
  eye(at: number, colour: number): boolean { return isOwnEye(this.b, this.size, at, colour); }
}

/** Random play to the end, never filling its own eyes. Returns Black minus White in area points, komi included. */
const playout = (start: Board, size: number, ko: number, toMove: number, komi: number, rnd: () => number, passes: number): number => {
  const sim = new Sim(start, size, ko), n = size * size;
  let colour = toMove, consecutive = passes;
  for (let moves = 0; moves < n * 2 && consecutive < 2; moves++) {
    const r = Math.floor(rnd() * n);
    let played = false;
    for (let i = 0; i < n; i++) {
      const at = (r + i) % n;
      if (sim.b[at] !== EMPTY || sim.eye(at, colour)) continue;
      if (sim.play(at, colour)) { played = true; break; }
    }
    if (played) consecutive = 0; else { consecutive++; sim.ko = -1; }
    colour = other(colour);
  }
  const t = tally(sim.b, size, new Set(), [0, 0], komi, "area");
  return t.black - t.white;
};

// ---- Monte Carlo tree search ---------------------------------------------------------------------------

interface Node { move: number; mover: number; parent: Node | null; kids: Node[]; untried: number[] | null; visits: number; wins: number; ko: number; passes: number }

const candidates = (b: Board, size: number, colour: number, ko: number, rnd: () => number): number[] => {
  const out: number[] = [];
  for (let i = 0; i < b.length; i++) {
    if (b[i] !== EMPTY || i === ko || isOwnEye(b, size, i, colour)) continue;
    if (tryPlay(b, size, colour, i) === "suicide") continue;
    out.push(i);
  }
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
};

/** Ranks every legal move by how often it was tried; most-visited first. */
const mcts = (board: Board, size: number, colour: number, ko: number, komi: number, passedLast: boolean, ms: number, rnd: () => number): { move: number; visits: number; win: number }[] => {
  const root: Node = { move: PASS, mover: other(colour), parent: null, kids: [], untried: null, visits: 0, wins: 0, ko, passes: passedLast ? 1 : 0 };
  const end = Date.now() + ms;
  let iter = 0;
  while ((iter & 7) !== 0 || Date.now() < end) {
    iter++;
    if (iter > 200000) break;
    let node = root, b = board, turn = colour;
    // select
    for (;;) {
      if (node.untried === null) node.untried = node.passes >= 2 ? [] : candidates(b, size, turn, node.ko, rnd);
      if (node.untried.length || !node.kids.length) break;
      const lnN = Math.log(node.visits + 1);
      let best: Node = node.kids[0], bv = -Infinity;
      for (const k of node.kids) { const v = k.wins / (k.visits || 1) + 0.9 * Math.sqrt(lnN / (k.visits || 1)); if (v > bv) { bv = v; best = k; } }
      node = best;
      if (node.move !== PASS) { const r = tryPlay(b, size, turn, node.move); if (typeof r === "string") break; b = r.board; }
      turn = other(turn);
      if (node.untried === null) node.untried = node.passes >= 2 ? [] : candidates(b, size, turn, node.ko, rnd);
    }
    // expand
    if (node.untried && node.untried.length) {
      const m = node.untried.pop()!;
      let nb = b, nko = -1;
      if (m !== PASS) { const r = tryPlay(b, size, turn, m); if (typeof r === "string") continue; nb = r.board; if (r.captured.length === 1 && chainOf(nb, size, m).stones.length === 1 && chainOf(nb, size, m).libs.length === 1) nko = r.captured[0]; }
      const kid: Node = { move: m, mover: turn, parent: node, kids: [], untried: null, visits: 0, wins: 0, ko: nko, passes: m === PASS ? node.passes + 1 : 0 };
      node.kids.push(kid); node = kid; b = nb; turn = other(turn);
    } else if (node.untried && !node.untried.length && !node.kids.length && node.passes < 2) {
      // no moves left but the pass has not been tried: add it
      const kid: Node = { move: PASS, mover: turn, parent: node, kids: [], untried: null, visits: 0, wins: 0, ko: -1, passes: node.passes + 1 };
      node.kids.push(kid); node = kid; turn = other(turn);
    }
    // simulate
    const diff = node.passes >= 2 ? (() => { const t = tally(b, size, new Set(), [0, 0], komi, "area"); return t.black - t.white; })() : playout(b, size, node.ko, turn, komi, rnd, node.passes);
    // back up: a node's wins count for the player who made its move
    for (let n: Node | null = node; n; n = n.parent) {
      n.visits++;
      const blackWon = diff > 0;
      if ((n.mover === BLACK) === blackWon && diff !== 0) n.wins++;
    }
  }
  return root.kids.filter(k => k.visits > 0).sort((a, b) => b.visits - a.visits).map(k => ({ move: k.move, visits: k.visits, win: k.wins / k.visits }));
};

// ---- the entry point -------------------------------------------------------------------------------------

export interface BotInput {
  board: Board; size: number; colour: number; ko: number; komi: number;
  /** Hashes of every position so far (superko). */
  seen: ReadonlySet<number>;
  lastMove: number; passedLast: boolean; level: GoLevel; seed: number; stones: number;
}

const legalNow = (i: BotInput, at: number): boolean => {
  if (at === PASS) return true;
  if (at === i.ko) return false;
  const r = tryPlay(i.board, i.size, i.colour, at);
  return typeof r !== "string" && !i.seen.has(hashOf(r.board, i.size));
};

export const chooseMove = (i: BotInput): number => {
  const rnd = rngFrom(i.seed);
  const n = i.size;
  const t = tally(i.board, n, new Set(), [0, 0], i.komi, "area");
  const mine = i.colour === BLACK ? t.black - t.white : t.white - t.black;
  // the opponent passed and we are ahead on the board: end it
  if (i.passedLast && mine > 0) return PASS;

  if (i.level === "easy") {
    const near = (a: number) => i.lastMove >= 0 ? Math.abs((a % n) - (i.lastMove % n)) + Math.abs(Math.floor(a / n) - Math.floor(i.lastMove / n)) : 9;
    let best = PASS, bv = -Infinity;
    for (let at = 0; at < n * n; at++) {
      if (i.board[at] !== EMPTY || isOwnEye(i.board, n, at, i.colour)) continue;
      const r = tryPlay(i.board, n, i.colour, at);
      if (typeof r === "string" || at === i.ko || i.seen.has(hashOf(r.board, n))) continue;
      const libs = chainOf(r.board, n, at).libs.length;
      let v = rnd() * 2 + r.captured.length * 4 + (libs >= 3 ? 1 : libs === 1 ? -4 : 0) + (near(at) <= 2 ? 1.5 : 0);
      // stones in atari that this move rescues
      for (const k of neighbours(n)[at]) if (i.board[k] === i.colour && chainOf(i.board, n, k).libs.length === 1) v += 3;
      // the edge is a poor place early
      const x = at % n, y = Math.floor(at / n);
      if (i.stones < n && (x === 0 || y === 0 || x === n - 1 || y === n - 1)) v -= 2;
      if (v > bv) { bv = v; best = at; }
    }
    // with nothing useful to do, and the board mostly settled, pass
    if (best === PASS || (bv < 0.5 && i.passedLast)) return PASS;
    return best;
  }

  const ms = (i.level === "hard" ? 1400 : 450) * scale * (n >= 19 ? 1.5 : 1);
  const ranked = mcts(i.board, n, i.colour, i.ko, i.komi, i.passedLast, ms, rnd);
  for (const r of ranked) if (legalNow(i, r.move)) {
    // do not pass while there is plenty of room, unless the search is sure
    if (r.move === PASS && !i.passedLast && mine < 0 && i.stones < n * n * 0.4) continue;
    return r.move;
  }
  // nothing from the search was legal (superko): any legal move, else pass
  for (let at = 0; at < n * n; at++) if (i.board[at] === EMPTY && !isOwnEye(i.board, n, at, i.colour) && legalNow(i, at)) return at;
  return PASS;
};

export const _internals = { playout, mcts };
export { WHITE };
