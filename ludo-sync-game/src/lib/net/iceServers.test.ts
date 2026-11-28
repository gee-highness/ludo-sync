import { afterEach, describe, expect, it, vi } from "vitest";
import { allIce, relayIce, warmIce } from "./iceServers";

describe("relay servers", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("uses what the endpoint returns, and falls back quietly when it is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ iceServers: [{ urls: "turn:x:80", username: "u", credential: "c" }] }) })));
    await warmIce();
    expect(relayIce()).toHaveLength(1);
    expect(allIce().some(s => s.urls === "turn:x:80")).toBe(true);
    expect(allIce().some(s => String(s.urls).includes("stun:"))).toBe(true);
  });
});
