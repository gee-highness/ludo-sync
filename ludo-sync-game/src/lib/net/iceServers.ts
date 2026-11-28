/**
 * Relay (TURN) servers for players on different networks. Phones on mobile data or strict routers cannot connect directly,
 * so without a relay online play only works when the devices share a network. Set NEXT_PUBLIC_ICE_SERVERS at build time
 * to a JSON list, e.g. [{"urls":"turn:host:443?transport=tcp","username":"u","credential":"p"}].
 */
export const STUN = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
/** PeerJS's free public relay (its library default). Shared and best effort, but needs no account. */
export const PEERJS_TURN = { urls: ["turn:eu-0.turn.peerjs.com:3478", "turn:us-0.turn.peerjs.com:3478"], username: "peerjs", credential: "peerjsp" };

/** The servers configured at build time (empty when none). */
export const configuredIce = (): RTCIceServer[] => {
  try {
    const raw = process.env.NEXT_PUBLIC_ICE_SERVERS;
    const v = raw ? JSON.parse(raw) : null;
    return Array.isArray(v) ? (v as RTCIceServer[]) : [];
  } catch { return []; }
};

import { apiUrl } from "../native";

let relay: RTCIceServer[] = [];
let relayAt = 0;
const RELAY_TTL_MS = 10 * 60_000;

/** Relay servers fetched from our endpoint (empty if not set up or unreachable). Call `warmIce()` before connecting. */
export const relayIce = (): RTCIceServer[] => relay;
export const warmIce = async (): Promise<void> => {
  if (relayAt && Date.now() - relayAt < RELAY_TTL_MS) return;
  try {
    const r = await fetch(apiUrl("/api/turn"), { cache: "no-store", signal: AbortSignal.timeout(3000) });
    const b = (await r.json()) as { iceServers?: unknown };
    relay = Array.isArray(b.iceServers) ? (b.iceServers as RTCIceServer[]) : [];
    relayAt = Date.now();
  } catch { /* offline or not set up: stay direct-only, try again next time */ }
};
/** Everything to hand to a connection: STUN, then any relays. */
export const allIce = (): RTCIceServer[] => [...STUN, PEERJS_TURN, ...configuredIce(), ...relay];
