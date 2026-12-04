/**
 * Go, as a pure engine. A board is a flat Int8Array: index = y * size + x, y counted from the top; 0 empty, 1 black, 2 white.
 * Orthogonal neighbours only. Captures are resolved before the suicide check, and positional superko uses a Zobrist hash.
 */
export const EMPTY = 0, BLACK = 1, WHITE = 2;
export type Board = Int8Array;
export const other = (c: number) => (c === BLACK ? WHITE : BLACK);

const nbCache = new Map<number, Int16Array[]>();
/** The orthogonal neighbours of every point, built once per board size. */
export const neighbours = (size: number): Int16Array[] => {
  let t = nbCache.get(size);
  if (t) return t;
  t = [];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const n: number[] = [];
    if (y > 0) n.push((y - 1) * size + x);
    if (x > 0) n.push(y * size + x - 1);
    if (x < size - 1) n.push(y * size + x + 1);
    if (y < size - 1) n.push((y + 1) * size + x);
    t.push(Int16Array.from(n));
  }
  nbCache.set(size, t);
  return t;
};

const diagCache = new Map<number, Int16Array[]>();
/** Diagonal neighbours that are on the board (used for eye detection). */
export const diagonals = (size: number): Int16Array[] => {
  let t = diagCache.get(size);
  if (t) return t;
  t = [];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const n: number[] = [];
    for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx >= 0 && ny >= 0 && nx < size && ny < size) n.push(ny * size + nx);
    }
    t.push(Int16Array.from(n));
  }
  diagCache.set(size, t);
  return t;
};

export const emptyBoard = (size: number): Board => new Int8Array(size * size);

/** The stones of the chain containing `at`, and the empty points touching it. */
export const chainOf = (b: Board, size: number, at: number): { stones: number[]; libs: number[] } => {
  const colour = b[at];
  if (colour === EMPTY) return { stones: [], libs: [] };
  const nb = neighbours(size);
  const seen = new Set<number>([at]), libs = new Set<number>(), stones = [at];
  for (let i = 0; i < stones.length; i++) {
    for (const n of nb[stones[i]]) {
      const v = b[n];
      if (v === EMPTY) libs.add(n);
      else if (v === colour && !seen.has(n)) { seen.add(n); stones.push(n); }
    }
  }
  return { stones, libs: [...libs] };
};

export interface PlayResult { board: Board; captured: number[] }
export type Refusal = "occupied" | "suicide" | "off";

/** Places a stone: opponent chains left with no liberties come off first, then a stone with no liberties of its own is refused. */
export const tryPlay = (b: Board, size: number, colour: number, at: number): PlayResult | Refusal => {
  if (at < 0 || at >= size * size) return "off";
  if (b[at] !== EMPTY) return "occupied";
  const nb = neighbours(size);
  const nbd = b.slice();
  nbd[at] = colour;
  const captured: number[] = [];
  const foe = other(colour);
  for (const n of nb[at]) {
    if (nbd[n] !== foe) continue;
    const c = chainOf(nbd, size, n);
    if (!c.libs.length) for (const s of c.stones) { if (nbd[s] === foe) { nbd[s] = EMPTY; captured.push(s); } }
  }
  if (!chainOf(nbd, size, at).libs.length) return "suicide";
  return { board: nbd, captured };
};

// ---- Zobrist hashing, for superko -----------------------------------------------------------------

const zTables = new Map<number, { a: Uint32Array; b: Uint32Array }>();
const zobrist = (size: number) => {
  let t = zTables.get(size);
  if (t) return t;
  // a fixed generator, so a saved game hashes the same way after a reload
  let s = 0x9e3779b9 ^ size;
  const next = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s >>> 0; };
  const n = size * size * 3;
  t = { a: new Uint32Array(n), b: new Uint32Array(n) };
  for (let i = 0; i < n; i++) { t.a[i] = next(); t.b[i] = next(); }
  zTables.set(size, t);
  return t;
};
/** A 53-bit number identifying the position of the stones (not whose turn it is: positional superko). */
export const hashOf = (b: Board, size: number): number => {
  const z = zobrist(size);
  let h1 = 0, h2 = 0;
  for (let i = 0; i < b.length; i++) if (b[i]) { h1 ^= z.a[i * 3 + b[i]]; h2 ^= z.b[i * 3 + b[i]]; }
  return (h1 & 0x1fffff) * 4294967296 + (h2 >>> 0);
};

// ---- scoring ----------------------------------------------------------------------------------------

export interface Territory { owner: Int8Array; black: number; white: number; neutral: number }

/** Every empty region (with `dead` stones counted as empty) belongs to a colour only if all the live stones around it are that colour. */
export const territory = (b: Board, size: number, dead: ReadonlySet<number> = new Set()): Territory => {
  const nb = neighbours(size);
  const live = b.slice();
  for (const d of dead) live[d] = EMPTY;
  const owner = new Int8Array(b.length); // 0 none, 1 black, 2 white
  const done = new Uint8Array(b.length);
  let black = 0, white = 0, neutral = 0;
  for (let i = 0; i < live.length; i++) {
    if (live[i] !== EMPTY || done[i]) continue;
    const region = [i];
    done[i] = 1;
    let touchB = false, touchW = false;
    for (let k = 0; k < region.length; k++) {
      for (const n of nb[region[k]]) {
        const v = live[n];
        if (v === BLACK) touchB = true;
        else if (v === WHITE) touchW = true;
        else if (!done[n]) { done[n] = 1; region.push(n); }
      }
    }
    const who = touchB && !touchW ? BLACK : touchW && !touchB ? WHITE : 0;
    for (const p of region) owner[p] = who;
    if (who === BLACK) black += region.length; else if (who === WHITE) white += region.length; else neutral += region.length;
  }
  return { owner, black, white, neutral };
};

export interface Tally { black: number; white: number; terr: Territory; stones: [number, number]; deadStones: [number, number] }

/**
 * Final points. Area (Chinese / Tromp-Taylor): live stones plus territory. Territory (Japanese): territory plus prisoners, where dead stones
 * count as prisoners for the other side. White gets komi either way. Seki is right in both: shared empty points touch both colours, so score for nobody.
 */
export const tally = (b: Board, size: number, dead: ReadonlySet<number>, captures: readonly number[], komi: number, method: "area" | "territory"): Tally => {
  const terr = territory(b, size, dead);
  const stones: [number, number] = [0, 0], deadStones: [number, number] = [0, 0];
  for (let i = 0; i < b.length; i++) {
    if (!b[i]) continue;
    if (dead.has(i)) deadStones[b[i] - 1]++; else stones[b[i] - 1]++;
  }
  if (method === "area") return { black: stones[0] + terr.black, white: stones[1] + terr.white + komi, terr, stones, deadStones };
  // dead stones of one colour are prisoners of the other
  return { black: terr.black + captures[0] + deadStones[1], white: terr.white + captures[1] + deadStones[0] + komi, terr, stones, deadStones };
};

// ---- eyes and handicap ------------------------------------------------------------------------------

/** Is this empty point an eye of `colour` that it would be foolish to fill? (All sides are friendly, and enough corners too.) */
export const isOwnEye = (b: Board, size: number, at: number, colour: number): boolean => {
  if (b[at] !== EMPTY) return false;
  for (const n of neighbours(size)[at]) if (b[n] !== colour) return false;
  const d = diagonals(size)[at];
  let friendly = 0;
  for (const n of d) if (b[n] === colour) friendly++;
  return d.length < 4 ? friendly === d.length : friendly >= 3;
};

/** Handicap stones in the traditional order; the most each board takes. */
export const handicapPoints = (size: number, stones: number): number[] => {
  const near = size >= 13 ? 3 : size >= 9 ? 2 : 1, far = size - 1 - near, mid = (size - 1) / 2;
  const TR = [far, near], BL = [near, far], BR = [far, far], TL = [near, near], C = [mid, mid], L = [near, mid], R = [far, mid], T = [mid, near], B = [mid, far];
  const sets: number[][][] = [[], [], [TR, BL], [TR, BL, BR], [TR, BL, BR, TL], [TR, BL, BR, TL, C], [TR, BL, BR, TL, L, R], [TR, BL, BR, TL, L, R, C], [TR, BL, BR, TL, L, R, T, B], [TR, BL, BR, TL, L, R, T, B, C]];
  const maxFor = size >= 13 ? 9 : 5;
  const n = Math.max(0, Math.min(stones, maxFor));
  if (size < 7 || n < 2) return [];
  const s = sets[n] ?? sets[maxFor];
  return s.map(([x, y]) => y * size + x);
};
export const maxHandicap = (size: number) => (size >= 13 ? 9 : size >= 7 ? 5 : 0);

/** "D4": columns A to T skipping I, rows counted from the bottom. */
export const LETTERS = "ABCDEFGHJKLMNOPQRST";
export const pointName = (at: number, size: number): string => `${LETTERS[at % size]}${size - Math.floor(at / size)}`;
