# Online play across different networks

## The problem
Online play connects the two phones directly over WebRTC (game traffic never touches a server). A phone on mobile data or behind a strict
router has no public address, so two phones on different networks often cannot reach each other. It "only worked when devices were close"
because phones on the same Wi-Fi or hotspot need no help. The fix is a fallback chain, not a change to the game.

## How a connection is made now (no account or setup needed)
1. **Direct link** using public STUN (`stun.l.google.com`).
2. **PeerJS's free public relay (TURN)**, `lib/net/iceServers.ts` (`PEERJS_TURN`). Shared and best effort. It is added to both pairing routes
   (PeerJS and our `/api/signal`).
3. **Relay through the pairing endpoint**, `RelayLink` in `lib/net/signalTransport.ts`. If the other phone answered but no direct link opened
   within 8 s (or the connection reports `failed`), messages go over plain HTTPS through `/api/signal`'s mailbox. This works on every network.
   - Still end-to-end encrypted: `SecureChannel` (ECDH + AES-GCM) sits above the transport, so the endpoint only sees ciphertext.
   - About one extra second per move (a poll a second while relayed). Fine for turn-based games.
   - Messages are cut into 4 KB parts and batched (max 9 KB per post, the endpoint's limit is 12 KB); sends retry with backoff on rate limits.
   - Either side closing sends `relay-close`; closing the endpoint closes its relayed links.
   - Turn off with `new SignalNetwork({ relay: false })`.

## Optional: a dedicated relay (more reliable than step 2)
- **Metered**: set `METERED_APP` and `METERED_API_KEY` in Vercel. `/api/turn` fetches fresh credentials server-side; the app asks for them
  before connecting (`warmIce()`), so no key is shipped in the app and no rebuild is needed.
- **Any TURN service**: set `NEXT_PUBLIC_ICE_SERVERS` at build time to a JSON list, e.g.
  `[{"urls":"turn:host:443?transport=tcp","username":"u","credential":"p"}]`.

## Limits
- Relayed games use the Upstash Redis free tier: roughly 10-15 hours of relayed play a month. Direct and relay-server games cost nothing.
- Pairing needs the Vercel site's `/api/signal` switched on (`{"enabled":true}`); the Android app reaches it through `NEXT_PUBLIC_API_BASE`.
- Not yet tested on two real phones on different networks; it is covered by unit tests, including a full game over the relay.

## Related: Nearby (no internet)
Android Nearby discovery is separate (`NearbyPlayersPlugin.java`). Its failures now show on screen (Bluetooth off, Location off, VPN in the
way, no Play services), it asks for permission at launch, retries every ~10 s, and keeps broadcasting when one send fails. A debug build also
shows any crash on screen (`components/native/CrashOverlay.tsx`).
