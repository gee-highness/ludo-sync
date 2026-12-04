import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GameTable, simulate } from "../../platform/table";
import { sanitizeRules } from "../../platform/rules";
import type { BotLevel } from "../../platform/types";
import { BLACK, WHITE, chainOf, emptyBoard, handicapPoints, hashOf, isOwnEye, pointName, tally, tryPlay } from "./engine";
import { setBotBudget } from "./bot";
import { SCHEMA, go as d, type GAction, type GState } from "./driver";

/** Builds a board from rows: X black, O white, . empty. */
const rows = (...r: string[]) => {
  const n = r.length, b = emptyBoard(n);
  r.forEach((line, y) => [...line].forEach((ch, x) => { b[y * n + x] = ch === "X" ? BLACK : ch === "O" ? WHITE : 0; }));
  return b;
};
const at = (size: number, x: number, y: number) => y * size + x;
const pass: GAction = { type: "pass" };
const place = (n: number, x: number, y: number): GAction => ({ type: "place", at: at(n, x, y) });

/** A table on a hand-built position (komi ½ unless told otherwise). */
const table = (r: string[], turn = 0, rules: Record<string, unknown> = {}) => {
  const t = new GameTable(d, [{ name: "Black", kind: "human" }, { name: "White", kind: "human" }], { size: String(r.length), komi: 0.5, ...rules }, 1);
  const s = t.state as GState, b = rows(...r);
  s.board = Array.from(b); s.history = [hashOf(b, s.size)]; s.turn = turn;
  return t;
};
const st = (t: { state: unknown }) => t.state as GState;

describe("chains, captures and suicide", () => {
  it("finds a chain and its liberties, ignoring diagonals", () => {
    const c = chainOf(rows("XX.", "O..", "..."), 3, 0);
    expect(c.stones.sort()).toEqual([0, 1]);
    expect(c.libs.sort()).toEqual([2, 4]); // (2,0) and (1,1); the white stone below does not count
  });
  it("takes a stone off when its last liberty is filled, and reports it", () => {
    const r = tryPlay(rows("O..", "X..", "..."), 3, BLACK, 1);
    expect(typeof r).toBe("object");
    expect((r as { captured: number[] }).captured).toEqual([0]);
  });
  it("captures a whole chain at once", () => {
    const r = tryPlay(rows("OO.", "XXX", "..."), 3, BLACK, 2) as { captured: number[] };
    expect(r.captured.sort()).toEqual([0, 1]);
  });
  it("refuses suicide", () => {
    expect(tryPlay(rows(".O.", "O.O", ".O."), 3, BLACK, 4)).toBe("suicide");
    expect(tryPlay(rows(".X.", "X.X", ".X."), 3, BLACK, 4)).not.toBe("suicide"); // filling your own eye is legal but unwise
  });
  it("allows a stone with no liberties of its own when it captures (captures resolve first)", () => {
    const r = tryPlay(rows(".OX", "OX.", "..."), 3, BLACK, 0);
    expect(typeof r).toBe("object");
    expect((r as { captured: number[] }).captured).toEqual([1]);
  });
  it("refuses an occupied point", () => {
    expect(tryPlay(rows("X.."), 3, WHITE, 0)).toBe("occupied");
  });
  it("recognises true and false eyes", () => {
    expect(isOwnEye(rows("XXX", "X.X", "XXX"), 3, 4, BLACK)).toBe(true);
    expect(isOwnEye(rows("X.X", "XXX", "..."), 3, 1, BLACK)).toBe(true); // edge eye, both diagonals friendly
    expect(isOwnEye(rows(".X.", "X.X", ".X."), 3, 4, BLACK)).toBe(false); // diagonals are empty: false eye
    expect(isOwnEye(rows("OXX", "X.X", "XXX"), 3, 4, BLACK)).toBe(true); // one enemy corner in the middle is still an eye
    expect(isOwnEye(rows("OXO", "X.X", "XXX"), 3, 4, BLACK)).toBe(false); // two enemy corners: false eye
  });
});

describe("hashing, ko and superko", () => {
  const KO = [".XO....", "XO.O...", ".XO....", ".......", ".......", ".......", "......."];
  it("hashes a position the same however it was reached, and differently when a stone differs", () => {
    const a = rows("X.O", "...", "...");
    const b = emptyBoard(3); b[2] = WHITE; b[0] = BLACK;
    expect(hashOf(a, 3)).toBe(hashOf(b, 3));
    b[4] = BLACK;
    expect(hashOf(a, 3)).not.toBe(hashOf(b, 3));
  });
  it("refuses the immediate retake of a ko, and allows it after a move elsewhere", () => {
    const t = table(KO);
    expect(t.act(0, place(7, 2, 1))).not.toBeNull(); // black takes the ko
    expect(st(t).captures[0]).toBe(1);
    expect(st(t).ko).toBe(at(7, 1, 1));
    expect(t.act(1, place(7, 1, 1))).toBeNull(); // white may not retake at once
    expect(t.act(1, place(7, 5, 5))).not.toBeNull(); // a threat elsewhere
    expect(t.act(0, place(7, 5, 6))).not.toBeNull(); // answered
    expect(t.act(1, place(7, 1, 1))).not.toBeNull(); // now it is a new position
  });
  it("applies the same refusal with only the simple ko rule", () => {
    const t = table(KO, 0, { superko: false });
    t.act(0, place(7, 2, 1));
    expect(t.act(1, place(7, 1, 1))).toBeNull();
  });
  it("shows only legal points in the view", () => {
    const t = table(KO);
    t.act(0, place(7, 2, 1));
    const v = d.view(st(t), null);
    expect(v.legal[at(7, 1, 1)]).toBe("0"); // ko
    expect(v.legal[at(7, 5, 5)]).toBe("1");
    expect(v.legal[at(7, 0, 1)]).toBe("0"); // occupied
  });
});

describe("turns, passing and resigning", () => {
  it("black moves first; White moves first when Black has a handicap, and komi drops to a half", () => {
    const t = new GameTable(d, [{ name: "A", kind: "human" }, { name: "B", kind: "human" }], { size: "19", handicap: 4, komi: 7.5 }, 1);
    const s = st(t);
    expect(s.board.filter(v => v === BLACK)).toHaveLength(4);
    expect(s.turn).toBe(1);
    expect(s.komi).toBe(0.5);
    expect(t.act(0, place(19, 5, 5))).toBeNull(); // not Black's turn
    expect(t.act(1, place(19, 5, 5))).not.toBeNull();
  });
  it("handicap stones sit on the star points, never twice, and the board takes at most its limit", () => {
    for (const size of [9, 13, 19]) for (let h = 2; h <= 9; h++) {
      const pts = handicapPoints(size, h);
      expect(new Set(pts).size).toBe(pts.length);
      expect(pts.length).toBe(Math.min(h, size === 9 ? 5 : 9));
      for (const p of pts) expect(p).toBeGreaterThanOrEqual(0);
    }
    expect(handicapPoints(19, 2).sort((a, b) => a - b)).toEqual([at(19, 15, 3), at(19, 3, 15)].sort((a, b) => a - b));
    expect(handicapPoints(19, 5)).toContain(at(19, 9, 9));
  });
  it("a pass keeps the game going until the second in a row, and a stone in between resets it", () => {
    const t = table(["......."].concat(Array(6).fill(".......")));
    t.act(0, pass);
    t.act(1, place(7, 3, 3));
    t.act(0, pass);
    expect(st(t).phase).toBe("play");
    t.act(1, pass);
    expect(st(t).phase).toBe("scoring");
  });
  it("either player can resign at any time, even out of turn", () => {
    const t = table(Array(7).fill("......."));
    expect(t.act(1, { type: "resign" })).not.toBeNull(); // it is Black's turn
    expect(t.over).toBe(true);
    expect(d.winners(st(t))).toEqual([0]);
    expect(d.prompt(st(t), 0)).toContain("won");
  });
  it("rejects junk actions", () => {
    expect(d.parseAction({ type: "place", at: 999 })).toBeNull();
    expect(d.parseAction({ type: "place", at: 1.5 })).toBeNull();
    expect(d.parseAction({ type: "nope" })).toBeNull();
    expect(d.parseAction(null)).toBeNull();
    expect(d.parseAction({ type: "place", at: 40 })).toEqual({ type: "place", at: 40 });
    expect(d.parseAction({ type: "accept" })).toEqual({ type: "accept" });
  });
  it("sanitises untrusted rules", () => {
    const v = sanitizeRules(SCHEMA, { size: "5000", komi: 99, handicap: 12, scoring: "x", superko: 3 });
    expect(v.size).toBe("9");
    expect(v.komi).toBe(15);
    expect(v.handicap).toBe(9);
    expect(v.scoring).toBe("area");
    expect(v.superko).toBe(true);
  });
});

describe("scoring", () => {
  const SPLIT = "..XO...";
  it("area scoring: live stones plus territory; points touching both colours score for nobody", () => {
    const t = tally(rows(...Array(7).fill(".X.O...")), 7, new Set(), [0, 0], 0.5, "area");
    expect(t.black).toBe(14); // 7 stones + the left column
    expect(t.white).toBe(28.5); // 7 stones + three columns + komi
    expect(t.terr.neutral).toBe(7); // the column between them
  });
  it("seki: shared liberties score for neither side", () => {
    //  black and white groups share two empty points; neither can play there
    const b = rows("XXXXX", "X.O.O", "XOOOO", "OOOOO", "OOOOO");
    const t = tally(b, 5, new Set(), [0, 0], 0, "area");
    expect(t.terr.owner[at(5, 1, 1)]).toBe(0);
  });
  it("two passes start the count; marking dead stones withdraws acceptance; both must accept", () => {
    const t = table(Array(7).fill(SPLIT), 0, { scoring: "territory" });
    t.act(0, pass);
    const ev = t.act(1, pass)!;
    expect(ev.some(e => e.type === "scoring")).toBe(true);
    expect(st(t).phase).toBe("scoring");
    expect(t.actors()).toEqual([0, 1]);
    t.act(0, { type: "accept" });
    expect(st(t).accepted).toEqual([true, false]);
    expect(t.act(1, { type: "mark", at: at(7, 3, 0) })).not.toBeNull();
    expect(st(t).accepted).toEqual([false, false]);
    expect(st(t).dead).toHaveLength(7); // the whole white column
    t.act(1, { type: "mark", at: at(7, 3, 4) }); // tapping any stone of it again unmarks it all
    expect(st(t).dead).toHaveLength(0);
    t.act(0, { type: "accept" });
    expect(t.over).toBe(false);
    t.act(1, { type: "accept" });
    expect(t.over).toBe(true);
    const r = st(t).result!;
    expect([r.black, r.white]).toEqual([14, 21.5]);
    expect(d.winners(st(t))).toEqual([1]);
    expect(d.scores(st(t))).toEqual([14, 21.5]);
  });
  it("a dead stone inside territory counts as a prisoner (territory) and as empty ground (area)", () => {
    const board = ["O.XO...", "..XO...", "..XO...", "..XO...", "..XO...", "..XO...", "..XO..."];
    const terr = table(board, 0, { scoring: "territory" });
    terr.act(0, pass); terr.act(1, pass);
    terr.act(0, { type: "mark", at: at(7, 0, 0) });
    expect(st(terr).dead).toEqual([0]);
    terr.act(0, { type: "accept" }); terr.act(1, { type: "accept" });
    expect(st(terr).result!.black).toBe(14 + 1); // 14 points of ground + the dead stone as a prisoner
    const area = table(board, 0);
    area.act(0, pass); area.act(1, pass);
    area.act(0, { type: "mark", at: at(7, 0, 0) });
    area.act(0, { type: "accept" }); area.act(1, { type: "accept" });
    expect(st(area).result!.black).toBe(7 + 14);
  });
  it("without marking, a live-looking intrusion makes that ground neutral", () => {
    const t = table(["O.XO...", "..XO...", "..XO...", "..XO...", "..XO...", "..XO...", "..XO..."]);
    t.act(0, pass); t.act(1, pass);
    const v = d.view(st(t), 0);
    expect(v.count!.owner[at(7, 1, 1)]).toBe(0);
  });
  it("resuming goes back to play with the resumer to move and clears the marks", () => {
    const t = table(Array(7).fill(SPLIT));
    t.act(0, pass); t.act(1, pass);
    t.act(0, { type: "mark", at: at(7, 3, 0) });
    t.act(1, { type: "resume" });
    expect(st(t).phase).toBe("play");
    expect(st(t).turn).toBe(1);
    expect(st(t).dead).toEqual([]);
    expect(t.act(1, place(7, 5, 5))).not.toBeNull();
  });
  it("a tie is a draw", () => {
    const sym = table(["..X.O..", "..X.O..", "..X.O..", "..X.O..", "..X.O..", "..X.O..", "..X.O.."], 0, { komi: 0 });
    sym.act(0, pass); sym.act(1, pass); sym.act(0, { type: "accept" }); sym.act(1, { type: "accept" });
    expect(d.winners(st(sym))).toEqual([]);
    expect(st(sym).result!.winner).toBe(-1);
  });
});

describe("naming", () => {
  it("names points like a Go board: columns skip I, rows count from the bottom", () => {
    expect(pointName(0, 19)).toBe("A19");
    expect(pointName(18 * 19 + 18, 19)).toBe("T1");
    expect(pointName(7, 19)).toBe("H19");
    expect(pointName(8, 19)).toBe("J19"); // I is skipped
    expect(pointName(at(9, 4, 4), 9)).toBe("E5");
  });
});

describe("bots", () => {
  beforeAll(() => setBotBudget(0.03));
  afterAll(() => setBotBudget(1));
  const levels: BotLevel[][] = [["easy", "easy"], ["normal", "easy"], ["hard", "normal"]];
  it.each(levels)("%s against %s plays a whole 7 by 7 game to the end with only legal moves", (a, b) => {
    for (const seed of [1, 2]) {
      const r = simulate(d, [a, b], { size: "7", komi: 6.5 }, seed, 4000);
      expect(r.finished).toBe(true);
      expect(st(r.table).result).not.toBeNull();
    }
  }, 120_000);
  it("a bot that is asked to count in the scoring phase accepts, and refuses to kill a living group", () => {
    const t = table(Array(7).fill(".X.O..."), 0);
    t.act(0, pass); t.act(1, pass);
    expect(d.bot(st(t), 0, "easy")).toEqual({ type: "accept" });
    // a group with three or more liberties marked dead is refused
    t.act(1, { type: "mark", at: at(7, 1, 3) });
    expect(d.bot(st(t), 0, "easy")).toEqual({ type: "resume" });
  });
  it("returns a legal action on a position with a ko in it, at every level", () => {
    for (const level of ["easy", "normal", "hard"] as BotLevel[]) {
      const t = table([".XO....", "XO.O...", ".XO....", ".......", ".......", ".......", "......."], 0);
      t.act(0, place(7, 2, 1)); // black takes the ko; white to move, the retake is barred
      const a = d.bot(st(t), 1, level)!;
      expect(a).not.toBeNull();
      expect(a).not.toEqual({ type: "place", at: at(7, 1, 1) });
      expect(t.act(1, a)).not.toBeNull();
    }
  });
  it("easy takes a stone in atari; the others play a legal move there", () => {
    for (const level of ["easy", "normal", "hard"] as BotLevel[]) {
      const t = table(["OX.....", ".......", ".......", ".......", ".......", ".......", "......."], 0);
      const move = d.bot(st(t), 0, level)!;
      if (level === "easy") expect(move).toEqual({ type: "place", at: at(7, 0, 1) });
      else expect(t.act(0, move)).not.toBeNull(); // the search decides for itself, but it must be legal
    }
  });
});
