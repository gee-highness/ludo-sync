"use client";

import { Box, Button, HStack, Switch, Text } from "@chakra-ui/react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent } from "react";
import { sound } from "@/lib/client/audio";
import { buzz } from "@/lib/client/haptics";
import { readJSON, writeJSON } from "@/lib/client/storage";
import type { GameModule, TableProps } from "@/lib/platform/types";
import { useHotkeys } from "../../platform/interact/keys";
import { go, type GAction, type GState, type GView } from "@/lib/games/go/driver";
import { chainOf, pointName, tryPlay } from "@/lib/games/go/engine";

const CELL = 60, PAD = 56;
const NAMES = ["Black", "White"];
const reduceMotion = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Hoshi (the dots on the board). */
const stars = (n: number): number[] => {
  const pts = (cs: number[]) => cs.flatMap(y => cs.map(x => y * n + x));
  if (n >= 19) return pts([3, 9, 15]);
  if (n >= 13) return pts([3, 6, 9]);
  if (n >= 9) return [2 * n + 2, 2 * n + 6, 6 * n + 2, 6 * n + 6, 4 * n + 4];
  return [3 * n + 3];
};

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

function StoneIcon({ side, size = 26 }: { side: number; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="-50 -50 100 100" aria-hidden>
      <circle r={46} fill={side === 0 ? "url(#goBlack)" : "url(#goWhite)"} stroke={side === 0 ? "#000" : "#9ca3af"} strokeWidth={3} />
    </svg>
  );
}

function Table({ base, view, act, frame }: TableProps<GView, GAction>) {
  const n = view.size;
  const you = base.you;
  const total = (n - 1) * CELL + PAD * 2;
  const myTurn = you !== null && base.actors.includes(you) && view.phase === "play";
  const scoring = view.phase === "scoring";
  const mine = you !== null && base.actors.includes(you);
  const svgRef = useRef<SVGSVGElement>(null);
  const lastFrame = useRef(frame.id);

  const [hover, setHover] = useState<number | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  /** The cursor only shows once a key has been used, never after a tap or a mouse click. */
  const [kbd, setKbd] = useState(false);
  const [hint, setHint] = useState<number | null>(null);
  const [thinking, setThinking] = useState(false);
  const [note, setNote] = useState("");
  const [resigning, setResigning] = useState(false);
  const [ghosts, setGhosts] = useState<{ id: string; at: number; side: number }[]>([]);
  // careful taps default on for the big boards, where a finger covers several points
  const [confirmTaps, setConfirmTaps] = useState<boolean>(() => readJSON<boolean | null>("go-confirm", null) ?? n >= 13);
  const [showAtari, setShowAtari] = useState<boolean>(() => readJSON<boolean>("go-atari", true));

  const xy = useCallback((at: number): [number, number] => [PAD + (at % n) * CELL, PAD + Math.floor(at / n) * CELL], [n]);
  const myColour = you === 1 ? 1 : 0;

  const atari = useMemo(() => {
    const b = Int8Array.from(view.board), seen = new Set<number>(), out = new Set<number>();
    for (let i = 0; i < b.length; i++) {
      if (!b[i] || seen.has(i)) continue;
      const c = chainOf(b, n, i);
      c.stones.forEach(s => seen.add(s));
      if (c.libs.length === 1) c.stones.forEach(s => out.add(s));
    }
    return out;
  }, [view.board, n]);

  const dead = useMemo(() => new Set(view.dead), [view.dead]);
  const hasStones = useMemo(() => view.board.some(Boolean), [view.board]);

  // a new frame: clear previews, make sounds, drop the new stone in and let captured stones fade away
  useEffect(() => {
    if (frame.id === lastFrame.current) return;
    lastFrame.current = frame.id;
    setPreview(null); setHint(null); setNote(""); setResigning(false);
    for (const e of frame.events) {
      if (e.type === "place") {
        const caps = e.captured as number[], p = e.p as number, at = e.at as number;
        sound.play(caps.length ? "capture" : "hop"); buzz(caps.length ? "capture" : "tap");
        if (caps.length) { setGhosts(caps.map(c => ({ id: `${frame.id}-${c}`, at: c, side: 1 - p }))); setTimeout(() => setGhosts([]), 700); }
        const el = svgRef.current?.querySelector(`[data-stone="${at}"] > .gostone`) as SVGGElement | null;
        if (el && !reduceMotion() && el.animate) el.animate([{ transform: "scale(1.35)", opacity: 0.2 }, { transform: "scale(1)", opacity: 1 }], { duration: 180, easing: "ease-out" });
      } else if (e.type === "pass") { sound.play("click"); }
      else if (e.type === "scoring") { sound.play("turn"); }
      else if (e.type === "mark" || e.type === "resume") { sound.play("click"); }
    }
  }, [frame]);

  const reason = (at: number): string => {
    if (view.board[at] !== 0) return "";
    if (at === view.ko) return "Ko: you can't retake right away. Play somewhere else first.";
    const r = tryPlay(Int8Array.from(view.board), n, myColour === 0 ? 1 : 2, at);
    if (r === "suicide") return "That stone would have no liberties, and it takes nothing.";
    return "That would repeat an earlier position. Play somewhere else.";
  };

  const place = (at: number) => { act({ type: "place", at }); setPreview(null); setHover(null); };
  const tapPoint = (at: number) => {
    if (scoring) {
      if (mine && view.board[at] !== 0) act({ type: "mark", at });
      return;
    }
    if (!myTurn || view.board[at] !== 0) return;
    if (view.legal[at] !== "1") { setNote(reason(at)); sound.play("error"); buzz("penalty"); setPreview(null); return; }
    setNote("");
    if (confirmTaps && preview !== at) { setPreview(at); sound.play("click"); return; }
    place(at);
  };

  const pointAt = (e: { clientX: number; clientY: number }): number | null => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r || !r.width) return null;
    const sx = ((e.clientX - r.left) / r.width) * total, sy = ((e.clientY - r.top) / r.height) * total;
    const c = Math.round((sx - PAD) / CELL), rr = Math.round((sy - PAD) / CELL);
    if (c < 0 || rr < 0 || c >= n || rr >= n) return null;
    if (Math.hypot(sx - (PAD + c * CELL), sy - (PAD + rr * CELL)) > CELL * 0.62) return null;
    return rr * n + c;
  };

  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    const k = e.key;
    if (k.startsWith("Arrow") || k === "Enter" || k === " ") setKbd(true);
    const cur = cursor ?? Math.floor(n / 2) * n + Math.floor(n / 2);
    const move = (dx: number, dy: number) => { e.preventDefault(); const x = Math.max(0, Math.min(n - 1, (cur % n) + dx)), y = Math.max(0, Math.min(n - 1, Math.floor(cur / n) + dy)); setCursor(y * n + x); };
    if (k === "ArrowLeft") move(-1, 0); else if (k === "ArrowRight") move(1, 0); else if (k === "ArrowUp") move(0, -1); else if (k === "ArrowDown") move(0, 1);
    else if (k === "Enter" || k === " ") { e.preventDefault(); setCursor(cur); tapPoint(cur); }
  };

  const doPass = () => { if (myTurn) { act({ type: "pass" }); sound.play("click"); } };
  const showHint = () => {
    if (!myTurn || you === null || thinking) return;
    setThinking(true); setNote("");
    setTimeout(() => {
      const s = {
        rules: view.rules, size: n, komi: view.komi, method: view.method, superko: true, handicap: view.handicap, board: view.board, turn: view.turn, captures: view.captures, history: [], ko: view.ko,
        passes: view.passes, phase: view.phase, dead: [], accepted: [false, false], last: view.last, moves: view.moves, result: null, names: [], rng: 1,
      } as GState;
      const a = go.bot(s, you, "normal");
      setThinking(false);
      if (a && a.type === "place" && view.legal[a.at] === "1") { setHint(a.at); sound.play("click"); setTimeout(() => setHint(null), 4000); }
      else setNote("The helper would pass here.");
    }, 30);
  };
  useHotkeys({ p: doPass, h: showHint, Escape: () => { setPreview(null); setHint(null); } }, myTurn);

  const ghostAt = myTurn ? (preview ?? (hover !== null && view.board[hover] === 0 ? hover : null)) : null;
  const legalGhost = ghostAt !== null && view.legal[ghostAt] === "1";
  const count = view.count;
  const over = view.phase === "over";
  const turnName = base.players[view.turn]?.name ?? NAMES[view.turn];

  const line = (p: number) => {
    const active = (view.phase === "play" && view.turn === p) || (scoring && !view.accepted[p]);
    const score = count ? (p === 0 ? count.black : count.white) : null;
    return (
      <HStack justify="space-between" px={3} py={1.5} borderRadius="lg" bg={active ? "whiteAlpha.300" : "whiteAlpha.100"} border="2px solid" borderColor={active ? (p === 0 ? "gray.200" : "yellow.200") : "transparent"} w="100%"
        aria-label={`${base.players[p]?.name}, ${NAMES[p]}: ${view.captures[p]} prisoners${score !== null ? `, ${fmt(score)} points` : ""}`}>
        <HStack spacing={2} minW={0}>
          <StoneIcon side={p} />
          <Box minW={0}>
            <Box fontWeight={800} fontSize="sm" noOfLines={1}>{base.players[p]?.name}{you === p ? " (you)" : ""}</Box>
            <Box fontSize="xs" color="gray.400">{NAMES[p]}{p === 1 && view.komi ? ` · komi ${fmt(view.komi)}` : ""}{p === 0 && view.handicap ? ` · ${view.handicap} stones` : ""}</Box>
          </Box>
        </HStack>
        <HStack spacing={3} fontSize="sm">
          {scoring && <Box fontSize="xs" color={view.accepted[p] ? "green.300" : "gray.400"} fontWeight={700}>{view.accepted[p] ? "Accepted ✓" : "Checking…"}</Box>}
          {score !== null && <Box fontWeight={900} fontSize="md">{fmt(score)}</Box>}
          <Box color="gray.300" title="Stones captured" aria-hidden>⛁ {view.captures[p]}</Box>
        </HStack>
      </HStack>
    );
  };

  const order = you === 0 ? [1, 0] : [0, 1]; // you sit at the bottom
  const lastOne = view.last;

  return (
    <Box display="flex" flexDirection="column" alignItems="center" justifyContent="center" flex={1} gap={2} pt={1} maxW="680px" w="100%" mx="auto">
      {line(order[0])}
      <svg ref={svgRef} viewBox={`0 0 ${total} ${total}`} role="application" tabIndex={0} aria-label={`Go board, ${n} by ${n}. Arrow keys move, Enter places a stone.`}
        onKeyDown={onKey} onBlur={() => { setCursor(null); setKbd(false); }}
        onPointerDown={() => setKbd(false)}
        onClick={e => { const at = pointAt(e); if (at !== null) tapPoint(at); }}
        onPointerMove={(e: RPointerEvent<SVGSVGElement>) => { if (e.pointerType === "mouse") setHover(pointAt(e)); }} onPointerLeave={() => setHover(null)}
        style={{ width: "100%", maxHeight: "calc(100dvh - 330px)", minHeight: 280, touchAction: "manipulation", cursor: myTurn || (scoring && mine) ? "pointer" : "default", outline: "none", filter: "drop-shadow(0 12px 20px rgba(0,0,0,.55))", userSelect: "none" }}>
        <defs>
          <linearGradient id="goWood" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#e3b96a" /><stop offset="0.5" stopColor="#d9a850" /><stop offset="1" stopColor="#c8923c" /></linearGradient>
          <pattern id="goGrain" width="140" height="22" patternUnits="userSpaceOnUse"><path d="M0 6 C35 1 70 11 140 5 M0 17 C40 12 80 21 140 16" stroke="#8a5a1c" strokeWidth="1.2" fill="none" opacity="0.13" /></pattern>
          <radialGradient id="goBlack" cx="36%" cy="30%" r="75%"><stop offset="0" stopColor="#6b6b6b" /><stop offset="0.35" stopColor="#262626" /><stop offset="1" stopColor="#000" /></radialGradient>
          <radialGradient id="goWhite" cx="36%" cy="30%" r="80%"><stop offset="0" stopColor="#ffffff" /><stop offset="0.6" stopColor="#ececec" /><stop offset="1" stopColor="#bdbdbd" /></radialGradient>
          <style>{`@keyframes gopulse{0%,100%{opacity:.35}50%{opacity:1}}@keyframes gofade{from{opacity:.9;transform:scale(1)}to{opacity:0;transform:scale(.5)}}@media (prefers-reduced-motion: reduce){.goanim{animation:none!important}}`}</style>
        </defs>
        <rect width={total} height={total} rx={22} fill="url(#goWood)" />
        <rect width={total} height={total} rx={22} fill="url(#goGrain)" />
        <rect x={3} y={3} width={total - 6} height={total - 6} rx={20} fill="none" stroke="#7a4d17" strokeWidth={3} opacity={0.6} />

        {/* the grid, the star points, the coordinates */}
        {Array.from({ length: n }, (_, i) => (
          <g key={`g${i}`} stroke="#3b2608" strokeWidth={i === 0 || i === n - 1 ? 2.6 : 1.5} strokeLinecap="square" opacity={0.85}>
            <line x1={PAD} y1={PAD + i * CELL} x2={PAD + (n - 1) * CELL} y2={PAD + i * CELL} />
            <line x1={PAD + i * CELL} y1={PAD} x2={PAD + i * CELL} y2={PAD + (n - 1) * CELL} />
          </g>
        ))}
        {stars(n).map(s => { const [x, y] = xy(s); return <circle key={`s${s}`} cx={x} cy={y} r={5.5} fill="#3b2608" opacity={0.9} />; })}
        {Array.from({ length: n }, (_, i) => (
          <g key={`c${i}`} fontSize={20} fontWeight={700} fill="#5a3a10" opacity={0.85} textAnchor="middle" aria-hidden>
            <text x={PAD + i * CELL} y={PAD - 24}>{pointName(i, n).replace(/\d+/, "")}</text>
            <text x={PAD + i * CELL} y={total - PAD + 36}>{pointName(i, n).replace(/\d+/, "")}</text>
            <text x={PAD - 30} y={PAD + i * CELL + 7}>{n - i}</text>
            <text x={total - PAD + 30} y={PAD + i * CELL + 7}>{n - i}</text>
          </g>
        ))}

        {/* territory while counting, and in the result */}
        {count && count.owner.map((o, i) => { if (!o || view.board[i] !== 0) return null; const [x, y] = xy(i), s = CELL * 0.3; return <rect key={`t${i}`} x={x - s / 2} y={y - s / 2} width={s} height={s} fill={o === 1 ? "#111" : "#fff"} stroke={o === 1 ? "#fff" : "#111"} strokeWidth={1.5} opacity={0.9} pointerEvents="none" />; })}

        {/* stones */}
        {view.board.map((v, i) => {
          if (!v) return null;
          const [x, y] = xy(i), isDead = dead.has(i), R = CELL * 0.47, black = v === 1;
          return (
            <g key={`st${i}`} data-stone={i} transform={`translate(${x} ${y})`} pointerEvents="none" style={{ opacity: isDead ? 0.38 : 1, transition: "opacity .2s" }}>
              <g className="gostone" style={{ transformBox: "fill-box", transformOrigin: "center" }}>
                <circle r={R} cy={3} cx={2} fill="#000" opacity={0.35} />
                <circle r={R} fill={black ? "url(#goBlack)" : "url(#goWhite)"} stroke={black ? "#000" : "#a3a3a3"} strokeWidth={1.2} />
                <ellipse cx={-R * 0.3} cy={-R * 0.38} rx={R * 0.3} ry={R * 0.17} fill="#fff" opacity={black ? 0.2 : 0.55} transform={`rotate(-30 ${-R * 0.3} ${-R * 0.38})`} />
              </g>
              {isDead && <path d={`M${-R * 0.5} ${-R * 0.5} L${R * 0.5} ${R * 0.5} M${R * 0.5} ${-R * 0.5} L${-R * 0.5} ${R * 0.5}`} stroke={black ? "#f87171" : "#dc2626"} strokeWidth={5} strokeLinecap="round" />}
              {showAtari && view.phase === "play" && atari.has(i) && <circle className="goanim" r={6} fill="#ef4444" stroke="#fff" strokeWidth={1.5} style={{ animation: "gopulse 1.3s infinite" }} />}
              {lastOne && lastOne.at === i && view.phase !== "scoring" && <circle r={R * 0.42} fill="none" stroke={black ? "#fff" : "#111"} strokeWidth={3} opacity={0.9} />}
            </g>
          );
        })}

        {/* stones that were just captured fade away */}
        {ghosts.map(g => { const [x, y] = xy(g.at), R = CELL * 0.47; return <g key={g.id} transform={`translate(${x} ${y})`} pointerEvents="none"><g className="goanim" style={{ animation: "gofade .6s ease-out forwards", transformBox: "fill-box", transformOrigin: "center" }}><circle r={R} fill={g.side === 0 ? "url(#goBlack)" : "url(#goWhite)"} stroke={g.side === 0 ? "#000" : "#a3a3a3"} /></g></g>; })}

        {/* ko point */}
        {view.phase === "play" && view.ko >= 0 && (() => { const [x, y] = xy(view.ko), s = CELL * 0.34; return <rect x={x - s / 2} y={y - s / 2} width={s} height={s} fill="none" stroke="#dc2626" strokeWidth={3} pointerEvents="none" />; })()}

        {/* ghost stone: under the mouse, or the stone waiting to be confirmed */}
        {ghostAt !== null && (() => {
          const [x, y] = xy(ghostAt), R = CELL * 0.47;
          return (
            <g transform={`translate(${x} ${y})`} pointerEvents="none">
              {legalGhost ? <circle r={R} fill={myColour === 0 ? "url(#goBlack)" : "url(#goWhite)"} opacity={preview === ghostAt ? 0.8 : 0.45} stroke={myColour === 0 ? "#000" : "#999"} />
                : <path d={`M${-R * 0.45} ${-R * 0.45} L${R * 0.45} ${R * 0.45} M${R * 0.45} ${-R * 0.45} L${-R * 0.45} ${R * 0.45}`} stroke="#dc2626" strokeWidth={6} strokeLinecap="round" opacity={0.85} />}
              {preview === ghostAt && legalGhost && <circle className="goanim" r={R + 5} fill="none" stroke="#22c55e" strokeWidth={4} style={{ animation: "gopulse 1s infinite" }} />}
            </g>
          );
        })()}

        {hint !== null && (() => { const [x, y] = xy(hint); return <circle className="goanim" cx={x} cy={y} r={CELL * 0.5} fill="#a3e635" opacity={0.7} stroke="#4d7c0f" strokeWidth={3} style={{ animation: "gopulse 1s infinite" }} pointerEvents="none" />; })()}

        {kbd && cursor !== null && (() => { const [x, y] = xy(cursor); return <rect x={x - CELL / 2} y={y - CELL / 2} width={CELL} height={CELL} fill="none" stroke="#2563eb" strokeWidth={4} rx={6} pointerEvents="none" />; })()}
      </svg>
      {line(order[1])}

      {/* what is going on, in words */}
      <Box minH="22px" textAlign="center" aria-live="polite" fontSize="sm" color={note ? "orange.200" : "gray.300"} fontWeight={note ? 700 : 500}>
        {note || (scoring ? "Counting: tap any group that is dead (it comes off the count), then accept." : view.phase === "play" && view.last?.at === -1 ? `${base.players[view.last.p]?.name} passed.` : confirmTaps && preview !== null ? `Tap ${pointName(preview, n)} again to place your stone.` : view.phase === "play" && !hasStones ? "Tap an intersection to place a stone." : "")}
        {over && count && !view.result?.by.startsWith("resign") ? ` Final: Black ${fmt(count.black)}, White ${fmt(count.white)}.` : ""}
      </Box>
      <Box srOnly aria-live="polite">{kbd && cursor !== null ? `${pointName(cursor, n)}, ${view.board[cursor] === 0 ? (view.legal[cursor] === "1" ? "empty" : "empty, not playable") : NAMES[view.board[cursor] - 1] + " stone"}` : ""}</Box>

      {/* actions */}
      {view.phase === "play" && (
        <HStack spacing={2} wrap="wrap" justify="center">
          <Button size="sm" colorScheme="yellow" variant="outline" onClick={showHint} isDisabled={!myTurn} isLoading={thinking} loadingText="Thinking" aria-label="Show a suggested move">Hint</Button>
          <Button size="sm" colorScheme="blue" variant="outline" onClick={doPass} isDisabled={!myTurn} aria-label={view.passes > 0 ? "Pass and count the score" : "Pass your turn"}>{view.passes > 0 ? "Pass & count" : "Pass"}</Button>
          {!resigning ? <Button size="sm" variant="ghost" color="red.200" onClick={() => setResigning(true)} isDisabled={you === null}>Resign</Button>
            : <HStack><Button size="sm" colorScheme="red" onClick={() => { act({ type: "resign" }); setResigning(false); }}>Yes, resign</Button><Button size="sm" variant="ghost" color="white" onClick={() => setResigning(false)}>No</Button></HStack>}
        </HStack>
      )}
      {scoring && (
        <HStack spacing={2} wrap="wrap" justify="center">
          <Button size="sm" colorScheme="green" onClick={() => { act({ type: "accept" }); sound.play("click"); }} isDisabled={!mine || (you !== null && view.accepted[you])}>{you !== null && view.accepted[you] ? "Accepted ✓" : "Accept the count"}</Button>
          <Button size="sm" variant="outline" color="white" onClick={() => act({ type: "resume" })} isDisabled={!mine}>Keep playing</Button>
        </HStack>
      )}
      {!over && (
        <HStack spacing={4} fontSize="xs" color="gray.300" wrap="wrap" justify="center">
          <HStack><Switch size="sm" colorScheme="cyan" id="go-confirm" isChecked={confirmTaps} onChange={e => { setConfirmTaps(e.target.checked); writeJSON("go-confirm", e.target.checked); setPreview(null); }} /><Text as="label" htmlFor="go-confirm">Tap twice to place</Text></HStack>
          <HStack><Switch size="sm" colorScheme="red" id="go-atari" isChecked={showAtari} onChange={e => { setShowAtari(e.target.checked); writeJSON("go-atari", e.target.checked); }} /><Text as="label" htmlFor="go-atari">Warn about atari</Text></HStack>
        </HStack>
      )}
      {view.phase === "play" && !myTurn && you !== null && <Text fontSize="xs" color="gray.400">{turnName} to move</Text>}
    </Box>
  );
}

const gameModule: GameModule<never, never, never> = {
  driver: go as never,
  Table: Table as never,
  accent: "#b45309",
  icon: "⚫",
  tagline: "The ancient game of surrounding territory. 9, 13 or 19 lines, handicap, area or territory scoring, with a bot that scales from gentle to tough.",
  keys: [{ key: "← ↑ → ↓", does: "Move the cursor on the board" }, { key: "Enter", does: "Place a stone (or confirm it)" }, { key: "P", does: "Pass" }, { key: "H", does: "Show a suggested move" }, { key: "Esc", does: "Cancel the stone you were about to place" }],
  howTo: [
    { title: "Surround to win", text: "Black and White take turns placing a stone on a line crossing. Stones never move. The aim is to surround more of the board than your opponent." },
    { title: "Liberties and capture", text: "A stone's liberties are the empty points right next to it (up, down, left, right). Stones of one colour that touch form a chain and share liberties. Fill a chain's last liberty and the whole chain is captured. A red dot warns that a chain has one liberty left (atari)." },
    { title: "Two things you cannot do", text: "You cannot play where your own stone would have no liberties (unless it captures something). And you cannot repeat an earlier position: after a ko capture you must play elsewhere first. The red square marks the ko point." },
    { title: "Playing a stone", text: "Tap an intersection. On big boards the first tap shows a preview and the second tap places it, so a fat finger never misplaces a stone. Switch this off under the board if you prefer one tap." },
    { title: "Passing and counting", text: "When you have nothing useful left to play, pass. When both players pass in a row, the count begins. Tap any group that could not survive: it is marked dead and comes off the board. Both players press Accept. If you disagree, choose Keep playing." },
    { title: "How it is scored", text: "Area scoring counts your live stones plus the empty points only you surround. Territory scoring counts the points you surround plus the stones you captured. White gets komi, extra points for moving second. A handicap gives Black free stones, and White moves first." },
    { title: "Stuck?", text: "Tap Hint for a suggested move. The ring on a stone shows the last move. Easy is gentle, Hard thinks for a second or more." },
  ],
};
export default gameModule;
