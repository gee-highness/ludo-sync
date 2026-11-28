/**
 * Relay (TURN) servers for players on different networks. Phones on mobile data or strict routers cannot connect directly,
 * so without a relay online play only works when the devices share a network. Set NEXT_PUBLIC_ICE_SERVERS at build time
 * to a JSON list, e.g. [{"urls":"turn:host:443?transport=tcp","username":"u","credential":"p"}].
 */
export const STUN = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];

/** The servers configured at build time (empty when none). */
export const configuredIce = (): RTCIceServer[] => {
  try {
    const raw = process.env.NEXT_PUBLIC_ICE_SERVERS;
    const v = raw ? JSON.parse(raw) : null;
    return Array.isArray(v) ? (v as RTCIceServer[]) : [];
  } catch { return []; }
};
