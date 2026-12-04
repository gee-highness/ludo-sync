import { flag, num, pick, type RuleSchema, type RuleValues } from "../../platform/rules";
import type { BotLevel, GameDriver, GameEvent, SeatInfo } from "../../platform/types";
import { BLACK, WHITE, chainOf, emptyBoard, handicapPoints, hashOf, maxHandicap, pointName, tally, tryPlay } from "./engine";
import { PASS, chooseMove } from "./bot";

export const SCHEMA: RuleSchema = {
  rules: [
    { key: "size", kind: "choice", label: "Board size", hint: "9 is quick, 13 is a medium game, 19 is the full board", def: "9", choices: [{ value: "7", label: "7 by 7 (tiny)" }, { value: "9", label: "9 by 9" }, { value: "13", label: "13 by 13" }, { value: "19", label: "19 by 19" }], group: "Board" },
    { key: "handicap", kind: "number", label: "Handicap stones", hint: "Extra stones Black starts with, and White moves first. Komi drops to ½ with a handicap", def: 0, min: 0, max: 9, zeroLabel: "None", group: "Board" },
    { key: "komi", kind: "number", label: "Komi", hint: "Points White gets for moving second. A half point means no ties", def: 6.5, min: 0, max: 15, step: 0.5, group: "Score" },
    { key: "scoring", kind: "choice", label: "Scoring", def: "area", choices: [{ value: "area", label: "Area (stones + territory)" }, { value: "territory", label: "Territory (Japanese, with prisoners)" }], group: "Score" },
    { key: "superko", kind: "bool", label: "No repeating any position", hint: "On: a move may never recreate an earlier position (superko). Off: only the simple ko rule", def: true, group: "Rules" },
  ],
  presets: [
    { id: "quick", name: "Quick 9×9", blurb: "A short game to learn on", values: {} },
    { id: "club", name: "13×13", blurb: "A medium game", values: { size: "13" } },
    { id: "full", name: "Full board", blurb: "19 by 19, komi 7.5", values: { size: "19", komi: 7.5 } },
    { id: "japanese", name: "Japanese", blurb: "19 by 19, territory scoring", values: { size: "19", komi: 6.5, scoring: "territory" } },
    { id: "handicap", name: "Handicap", blurb: "19 by 19, Black starts with four stones", values: { size: "19", handicap: 4 } },
  ],
};

export type Method = "area" | "territory";
export interface Last { p: number; at: number; captured: number[] }
export interface GoResult { black: number; white: number; winner: number; by: "score" | "resign" }
export interface GState {
  rules: RuleValues;
  size: number; komi: number; method: Method; superko: boolean; handicap: number;
  /** 0 empty, 1 black, 2 white; index = y * size + x. */
  board: number[];
  /** 0 is Black, 1 is White. */
  turn: number;
  /** Stones each player has captured. */
  captures: number[];
  /** Hash of every position so far (after the handicap stones and after each placement). */
  history: number[];
  /** The point barred by the simple ko rule right now, or -1. */
  ko: number;
  passes: number;
  phase: "play" | "scoring" | "over";
  dead: number[];
  accepted: boolean[];
  last: Last | null;
  moves: number;
  result: GoResult | null;
  names: string[];
  rng: number;
}
export type GAction = { type: "place"; at: number } | { type: "pass" } | { type: "resign" } | { type: "mark"; at: number } | { type: "accept" } | { type: "resume" };
export interface GView {
  rules: RuleValues; size: number; komi: number; method: Method; handicap: number;
  board: number[]; turn: number; captures: number[]; ko: number; passes: number; phase: GState["phase"]; dead: number[]; accepted: boolean[]; last: Last | null; moves: number; result: GoResult | null;
  /** One character per point: "1" if the player to move may play there. */
  legal: string;
  /** While scoring (and in the result): the count with the dead stones marked, and who owns each empty point (0 none, 1 black, 2 white). */
  count: { black: number; white: number; owner: number[]; stones: number[]; dead: number[] } | null;
}

const asBoard = (s: GState) => Int8Array.from(s.board);
const colourOf = (p: number) => (p === 0 ? BLACK : WHITE);
const sizeOf = (rules: RuleValues) => Math.max(5, Math.min(19, Number(pick(rules, "size")) || 9));

/** Is placing here legal for the player to move? Returns the result, or the reason it is refused. */
const attempt = (s: GState, b: Int8Array, at: number, p: number): { board: Int8Array; captured: number[]; hash: number } | "occupied" | "suicide" | "ko" | "off" => {
  const r = tryPlay(b, s.size, colourOf(p), at);
  if (typeof r === "string") return r;
  const hash = hashOf(r.board, s.size);
  if (s.superko ? s.history.includes(hash) : s.history.length >= 2 && s.history[s.history.length - 2] === hash && s.last?.at !== undefined && s.last.at >= 0) return "ko";
  return { board: r.board, captured: r.captured, hash };
};

const create = (seats: SeatInfo[], rules: RuleValues): GState => {
  const size = sizeOf(rules);
  const handicap = Math.min(num(rules, "handicap"), maxHandicap(size));
  const board = emptyBoard(size);
  const stones = handicap >= 2 ? handicapPoints(size, handicap) : [];
  for (const at of stones) board[at] = BLACK;
  const given = stones.length >= 2;
  return {
    rules, size, komi: given ? 0.5 : num(rules, "komi"), method: pick(rules, "scoring") === "territory" ? "territory" : "area", superko: flag(rules, "superko"), handicap: given ? stones.length : 0,
    board: Array.from(board), turn: given ? 1 : 0, captures: [0, 0], history: [hashOf(board, size)], ko: -1, passes: 0, phase: "play", dead: [], accepted: [false, false],
    last: null, moves: 0, result: null, names: seats.slice(0, 2).map(x => x.name), rng: 1,
  };
};

const finish = (s: GState): GoResult => {
  const t = tally(asBoard(s), s.size, new Set(s.dead), s.captures, s.komi, s.method);
  const winner = t.black > t.white ? 0 : t.white > t.black ? 1 : -1;
  return { black: t.black, white: t.white, winner, by: "score" };
};

const apply = (state: GState, a: GAction, by: number) => {
  if (!a || (by !== 0 && by !== 1) || state.phase === "over") return null;
  const s: GState = { ...state };
  const events: GameEvent[] = [];

  if (a.type === "resign") {
    s.phase = "over";
    s.result = { black: 0, white: 0, winner: 1 - by, by: "resign" };
    events.push({ type: "resign", p: by }, { type: "win", p: 1 - by });
    return { state: s, events };
  }

  if (s.phase === "play") {
    if (by !== s.turn) return null;
    if (a.type === "pass") {
      s.passes = state.passes + 1; s.turn = 1 - by; s.ko = -1; s.moves = state.moves + 1;
      s.last = { p: by, at: -1, captured: [] };
      events.push({ type: "pass", p: by });
      if (s.passes >= 2) { s.phase = "scoring"; s.dead = []; s.accepted = [false, false]; events.push({ type: "scoring" }); }
      return { state: s, events };
    }
    if (a.type !== "place" || !Number.isInteger(a.at)) return null;
    const r = attempt(state, asBoard(state), a.at, by);
    if (typeof r === "string") return null;
    s.board = Array.from(r.board);
    s.history = [...state.history, r.hash];
    s.captures = state.captures.slice(); s.captures[by] += r.captured.length;
    // the simple ko point: one stone taken by a stone that now sits alone with one liberty
    const mine = chainOf(r.board, s.size, a.at);
    s.ko = r.captured.length === 1 && mine.stones.length === 1 && mine.libs.length === 1 ? r.captured[0] : -1;
    s.passes = 0; s.turn = 1 - by; s.moves = state.moves + 1;
    s.last = { p: by, at: a.at, captured: r.captured };
    events.push({ type: "place", p: by, at: a.at, size: s.size, captured: r.captured });
    return { state: s, events };
  }

  // scoring: either player may mark dead groups, accept the count, or go back to playing
  if (a.type === "mark") {
    if (!Number.isInteger(a.at) || state.board[a.at] === 0) return null;
    const c = chainOf(asBoard(state), state.size, a.at).stones;
    const dead = new Set(state.dead);
    const turnOff = c.some(x => dead.has(x));
    for (const x of c) { if (turnOff) dead.delete(x); else dead.add(x); }
    s.dead = [...dead].sort((x, y) => x - y); s.accepted = [false, false];
    events.push({ type: "mark", p: by, at: a.at, dead: !turnOff, count: c.length });
    return { state: s, events };
  }
  if (a.type === "accept") {
    s.accepted = state.accepted.slice(); s.accepted[by] = true;
    events.push({ type: "accept", p: by });
    if (s.accepted[0] && s.accepted[1]) {
      s.phase = "over"; s.result = finish(s);
      events.push({ type: "end", black: s.result.black, white: s.result.white }, ...(s.result.winner >= 0 ? [{ type: "win", p: s.result.winner } as GameEvent] : [{ type: "draw" } as GameEvent]));
    }
    return { state: s, events };
  }
  if (a.type === "resume") {
    s.phase = "play"; s.passes = 0; s.dead = []; s.accepted = [false, false]; s.turn = by;
    events.push({ type: "resume", p: by });
    return { state: s, events };
  }
  return null;
};

const legalMap = (s: GState): string => {
  if (s.phase !== "play") return "0".repeat(s.size * s.size);
  const b = asBoard(s);
  let out = "";
  for (let at = 0; at < b.length; at++) out += b[at] === 0 && at !== s.ko && typeof attempt(s, b, at, s.turn) !== "string" ? "1" : "0";
  return out;
};

const countOf = (s: GState): GView["count"] => {
  if (s.phase === "play") return null;
  const t = tally(asBoard(s), s.size, new Set(s.dead), s.captures, s.komi, s.method);
  return { black: t.black, white: t.white, owner: Array.from(t.terr.owner), stones: t.stones, dead: t.deadStones };
};

const bot = (s: GState, p: number, level: BotLevel): GAction | null => {
  if (s.phase === "over") return null;
  if (s.phase === "scoring") {
    if (s.accepted[p]) return null;
    // refuse a count that kills a group of ours that is clearly alive
    const b = asBoard(s), me = colourOf(p);
    for (const d of s.dead) if (b[d] === me && chainOf(b, s.size, d).libs.length >= 3) return { type: "resume" };
    return { type: "accept" };
  }
  if (s.turn !== p) return null;
  const at = chooseMove({
    board: asBoard(s), size: s.size, colour: colourOf(p), ko: s.ko, komi: s.komi, seen: new Set(s.history), lastMove: s.last?.at ?? -1, passedLast: s.passes > 0, level,
    seed: (s.rng + s.moves * 7919 + s.history.length * 104729) >>> 0, stones: s.board.filter(Boolean).length,
  });
  return at === PASS ? { type: "pass" } : { type: "place", at };
};

const margin = (r: GoResult) => Math.abs(r.black - r.white);
const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

export const go: GameDriver<GState, GAction, GView> = {
  id: "go", name: "Go", minPlayers: 2, maxPlayers: 2, schema: SCHEMA, hidden: false, create, apply, bot,
  mayAct: (s, p) => s.phase !== "over" && (p === 0 || p === 1),
  actors: s => (s.phase === "over" ? [] : s.phase === "scoring" ? [0, 1] : [s.turn]),
  over: s => s.phase === "over",
  scores: s => (s.result && s.result.by === "score" ? [s.result.black, s.result.white] : s.captures),
  winners: s => (s.phase === "over" && s.result && s.result.winner >= 0 ? [s.result.winner] : []),
  view: s => ({
    rules: s.rules, size: s.size, komi: s.komi, method: s.method, handicap: s.handicap, board: s.board, turn: s.turn, captures: s.captures, ko: s.ko, passes: s.passes, phase: s.phase,
    dead: s.dead, accepted: s.accepted, last: s.last, moves: s.moves, result: s.result, legal: legalMap(s), count: countOf(s),
  }),
  parseAction: raw => {
    if (!raw || typeof raw !== "object") return null;
    const o = raw as { type?: unknown; at?: unknown };
    if (o.type === "pass" || o.type === "resign" || o.type === "accept" || o.type === "resume") return { type: o.type };
    if ((o.type === "place" || o.type === "mark") && Number.isInteger(o.at) && (o.at as number) >= 0 && (o.at as number) < 361) return { type: o.type, at: o.at as number };
    return null;
  },
  describe: (e, names) => {
    const who = e.p !== undefined ? names[e.p as number] : "";
    const size = e.size as number;
    switch (e.type) {
      case "place": { const n = (e.captured as number[]).length; return `${who} played ${pointName(e.at as number, size)}${n ? `, capturing ${n} stone${n > 1 ? "s" : ""}` : ""}`; }
      case "pass": return `${who} passed`;
      case "scoring": return "Both players passed. Tap groups that are dead, then accept the count";
      case "mark": return `${who} ${e.dead ? "marked" : "unmarked"} a group of ${e.count as number} as dead`;
      case "accept": return `${who} accepted the count`;
      case "resume": return `${who} wants to keep playing`;
      case "resign": return `${who} resigned`;
      case "end": return `Final count: Black ${fmt(e.black as number)}, White ${fmt(e.white as number)}`;
      case "win": return `${who} won`;
      case "draw": return "A draw";
      default: return null;
    }
  },
  prompt: (s, v) => {
    if (s.phase === "over") {
      const r = s.result;
      if (!r || r.winner < 0) return "A draw";
      const how = r.by === "resign" ? " by resignation" : ` by ${fmt(margin(r))}`;
      return r.winner === v ? `You won${how}!` : `${s.names[r.winner]} won${how}`;
    }
    if (s.phase === "scoring") return s.accepted[v] ? "Waiting for your opponent to accept the count" : "Tap dead groups, then accept the count";
    if (s.turn !== v) return `${s.names[s.turn]} is thinking`;
    return s.passes > 0 ? "Your opponent passed. Play on, or pass to count" : "Your turn: tap a point to place a stone";
  },
};
