import { preflight, withCors } from "@/lib/cors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const OPTIONS = (req: Request) => preflight(req);

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/**
 * Relay (TURN) credentials for players who cannot reach each other directly. Fetched from Metered with a key that stays on the server:
 * set METERED_APP (the part before .metered.live) and METERED_API_KEY. Without them this answers an empty list and play stays direct-only.
 */
export async function GET(req: Request) {
  const app = process.env.METERED_APP?.trim(), key = process.env.METERED_API_KEY?.trim();
  if (!app || !key || !/^[a-z0-9-]+$/i.test(app)) return withCors(req, json({ enabled: false, iceServers: [] }));
  try {
    const r = await fetch(`https://${app}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(key)}`, { cache: "no-store", signal: AbortSignal.timeout(4000) });
    const list: unknown = r.ok ? await r.json() : null;
    const iceServers = Array.isArray(list) ? list.filter(s => s && typeof s === "object" && "urls" in s).slice(0, 12) : [];
    return withCors(req, json({ enabled: iceServers.length > 0, iceServers }));
  } catch { return withCors(req, json({ enabled: false, iceServers: [] })); }
}
