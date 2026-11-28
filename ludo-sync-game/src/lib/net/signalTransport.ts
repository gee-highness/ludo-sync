import { fromB64, randomBytes, toB64 } from "./crypto";
import { apiUrl } from "../native";
import { allIce, warmIce } from "./iceServers";
import { TransportError, type Bytes, type Endpoint, type EndpointStatus, type Link, type Network } from "./transport";

/** The few parts of a WebRTC connection this needs. A real RTCPeerConnection fits; tests use a fake. */
export interface RtcChannelLike {
  binaryType: string;
  readyState: string;
  send(data: string | Uint8Array): void;
  close(): void;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
}
export interface RtcPeerLike {
  createDataChannel(label: string, opts?: { ordered?: boolean }): RtcChannelLike;
  createOffer(): Promise<{ type: string; sdp?: string }>;
  createAnswer(): Promise<{ type: string; sdp?: string }>;
  setLocalDescription(d?: { type: string; sdp?: string }): Promise<void>;
  setRemoteDescription(d: { type: string; sdp?: string }): Promise<void>;
  readonly localDescription: { type: string; sdp: string } | null;
  readonly iceGatheringState: string;
  addEventListener(type: string, cb: (e: never) => void): void;
  close(): void;
}
export interface SignalApi { post(body: unknown): Promise<{ status: number; body: unknown } | null> }

export const fetchSignalApi = (url = apiUrl("/api/signal")): SignalApi => ({
  post: async body => {
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
      let b: unknown = null;
      try { b = await r.json(); } catch { /* no body */ }
      return { status: r.status, body: b };
    } catch { return null; }
  },
});

const browserRtc = (): RtcPeerLike => new RTCPeerConnection({ iceServers: allIce() }) as unknown as RtcPeerLike;

export interface SignalNetworkOptions {
  api?: SignalApi;
  rtc?: () => RtcPeerLike;
  /** How often to look for mail while idle, and while a connection is being made. */
  idleMs?: number;
  busyMs?: number;
  /** How long to wait for a phone to finish gathering its connection details. */
  gatherMs?: number;
  /** When the phones answer each other but no direct link opens, carry the game through the endpoint instead (default on). */
  relay?: boolean;
  /** How often to look for mail while a relayed game is on. */
  relayMs?: number;
  /** How long a direct route gets, once the other phone has answered, before the game is relayed instead. */
  directMs?: number;
}

/**
 * Pairing through our own endpoint instead of PeerJS's. Phones leave each other connection details (a few kilobytes) through `/api/signal`,
 * then talk directly over WebRTC, so no game traffic goes through the server. Same `Network` interface, so everything above is unchanged.
 */
export class SignalNetwork implements Network {
  constructor(private o: SignalNetworkOptions = {}) {}

  async open(id: string): Promise<Endpoint> {
    if (!this.o.rtc) await warmIce();
    const api = this.o.api ?? fetchSignalApi();
    const token = toB64(randomBytes(24)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const r = await api.post({ op: "open", id, token });
    if (!r) throw new TransportError("network", "Could not reach the pairing endpoint");
    if (r.status === 409) throw new TransportError("unavailable-id");
    if (r.status === 503) throw new TransportError("unsupported", "Pairing is not switched on");
    if (r.status !== 200) throw new TransportError("network", `Pairing refused (${r.status})`);
    return new SignalEndpoint(id, token, api, this.o.rtc ?? browserRtc, this.o.idleMs ?? 1500, this.o.busyMs ?? 600, this.o.gatherMs ?? 3000, this.o.relay ?? true, this.o.relayMs ?? 1000, this.o.directMs ?? 8000);
  }
}

class RtcLink implements Link {
  private msg?: (d: Bytes) => void;
  private shut?: () => void;
  private closed = false;
  constructor(private ch: RtcChannelLike, readonly remoteId: string, readonly initiator: boolean) {
    ch.binaryType = "arraybuffer";
    ch.onmessage = e => { const d = e.data; this.msg?.(typeof d === "string" ? d : d instanceof ArrayBuffer ? new Uint8Array(d) : (d as Uint8Array)); };
    ch.onclose = () => { this.closed = true; this.shut?.(); };
  }
  get open() { return !this.closed && this.ch.readyState === "open"; }
  send(data: Bytes) { if (this.open) this.ch.send(data); }
  close() { if (this.closed) return; this.closed = true; try { this.ch.close(); } catch { /* already closed */ } this.shut?.(); }
  onMessage(cb: (d: Bytes) => void) { this.msg = cb; }
  onClose(cb: () => void) { this.shut = cb; if (this.closed) cb(); }
}

/** One item on the wire: "s" + text or "b" + base64 bytes, cut into parts ("+" more follow, "." last) small enough for the endpoint. */
const PART = 4000, BATCH = 9000;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * The last resort when two phones cannot reach each other directly (mobile data, strict routers) and no relay server answers:
 * messages go through the pairing endpoint's mailbox over plain HTTPS, which works on every network. Slower (a poll a second) but
 * fine for turn-based games; everything above still encrypts end to end, so the endpoint only sees ciphertext.
 */
export class RelayLink implements Link {
  private msg?: (d: Bytes) => void;
  private shut?: () => void;
  private closed = false;
  private out: string[] = [];
  private sending = false;
  private parts = "";
  private early: Bytes[] = [];
  constructor(readonly remoteId: string, readonly cid: string, readonly initiator: boolean,
    private post: (msg: Record<string, unknown>) => Promise<{ status: number } | null>, private gone: () => void) {}

  get open() { return !this.closed; }
  send(data: Bytes) {
    if (this.closed) return;
    const whole = typeof data === "string" ? "s" + data : "b" + toB64(data);
    for (let i = 0; i < whole.length; i += PART) this.out.push((i + PART < whole.length ? "+" : ".") + whole.slice(i, i + PART));
    void this.flush();
  }
  /** Items that arrived through the mailbox, in order. */
  deliver(items: unknown) {
    if (this.closed || !Array.isArray(items)) return;
    for (const it of items) {
      if (typeof it !== "string" || !it.length) continue;
      this.parts += it.slice(1);
      if (it[0] === "+") continue;
      const whole = this.parts; this.parts = "";
      let d: Bytes;
      try { d = whole[0] === "b" ? fromB64(whole.slice(1)) : whole.slice(1); } catch { continue; }
      if (this.msg) this.msg(d); else this.early.push(d);
    }
  }
  private async flush() {
    if (this.sending) return;
    this.sending = true;
    while (this.out.length && !this.closed) {
      const batch: string[] = [];
      let n = 0;
      while (this.out.length && (!batch.length || n + this.out[0].length < BATCH)) { const x = this.out.shift()!; batch.push(x); n += JSON.stringify(x).length; }
      let ok = false;
      for (let tries = 0; tries < 6 && !ok && !this.closed; tries++) {
        const r = await this.post({ t: "relay", cid: this.cid, m: batch });
        if (r?.status === 200) ok = true;
        else if (r?.status === 404) break; // they are gone
        else await sleep(Math.min(4000, 400 * 2 ** tries)); // busy, rate limited or a blip: wait and try again
      }
      if (!ok) { this.end(); break; }
    }
    this.sending = false;
  }
  onMessage(cb: (d: Bytes) => void) { this.msg = cb; this.early.splice(0).forEach(cb); }
  onClose(cb: () => void) { this.shut = cb; if (this.closed) cb(); }
  close() { if (this.closed) return; void this.post({ t: "relay-close", cid: this.cid }); this.end(); }
  end() { if (this.closed) return; this.closed = true; this.out = []; this.gone(); this.shut?.(); }
}

const gathered = (pc: RtcPeerLike, ms: number): Promise<void> => new Promise(resolve => {
  if (pc.iceGatheringState === "complete") return resolve();
  const done = () => { clearTimeout(t); resolve(); };
  const t = setTimeout(done, ms);
  pc.addEventListener("icegatheringstatechange", (() => { if (pc.iceGatheringState === "complete") done(); }) as never);
});

class SignalEndpoint implements Endpoint {
  private incoming?: (l: Link) => void;
  private status?: (s: EndpointStatus) => void;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private fails = 0;
  private lost = false;
  private answers = new Map<string, (sdp: string) => void>();
  private pcs = new Set<RtcPeerLike>();
  private busy = 0;
  private relays = new Map<string, RelayLink>();
  private answering = new Map<string, RtcPeerLike>();

  constructor(readonly id: string, private token: string, private api: SignalApi, private rtc: () => RtcPeerLike, private idleMs: number, private busyMs: number, private gatherMs: number,
    private relayOn: boolean, private relayMs: number, private directMs: number) {
    this.schedule(this.idleMs);
  }

  private schedule(ms: number) { if (!this.closed) this.timer = setTimeout(() => void this.tick(), ms); }

  private async tick() {
    if (this.closed) return;
    const r = await this.api.post({ op: "poll", id: this.id, token: this.token });
    if (this.closed) return;
    if (!r || r.status >= 500) {
      if (++this.fails >= 3 && !this.lost) { this.lost = true; this.status?.("lost"); }
    } else if (r.status === 403) {
      // our hold lapsed (the phone slept): take the id again
      await this.api.post({ op: "open", id: this.id, token: this.token });
    } else {
      if (this.lost) { this.lost = false; this.status?.("open"); }
      this.fails = 0;
      for (const m of ((r.body as { msgs?: unknown[] } | null)?.msgs ?? [])) this.onMail(m as { from?: string; t?: string; cid?: string; sdp?: string });
    }
    this.schedule(this.busy > 0 ? this.busyMs : this.relays.size ? Math.min(this.relayMs, this.idleMs) : this.idleMs);
  }

  private relayLink(remoteId: string, cid: string, initiator: boolean): RelayLink {
    const l = new RelayLink(remoteId, cid, initiator,
      msg => this.api.post({ op: "send", from: this.id, token: this.token, to: remoteId, msg }),
      () => { if (this.relays.get(cid) === l) this.relays.delete(cid); });
    this.relays.set(cid, l);
    return l;
  }

  private onMail(m: { from?: string; t?: string; cid?: string; sdp?: string; m?: unknown }) {
    if (typeof m.cid !== "string" || typeof m.from !== "string") return;
    if (m.t === "relay") { const l = this.relays.get(m.cid); if (l && l.remoteId === m.from) l.deliver(m.m); return; }
    if (m.t === "relay-close") { const l = this.relays.get(m.cid); if (l && l.remoteId === m.from) l.end(); return; }
    if (m.t === "relay-open") {
      if (!this.relayOn || this.relays.has(m.cid)) return;
      const pc = this.answering.get(m.cid);
      if (pc) { this.answering.delete(m.cid); this.pcs.delete(pc); try { pc.close(); } catch { /* ignore */ } }
      this.incoming?.(this.relayLink(m.from, m.cid, false));
      return;
    }
    if (typeof m.sdp !== "string") return;
    if (m.t === "answer") this.answers.get(m.cid)?.(m.sdp);
    else if (m.t === "offer") void this.answerOffer(m.from, m.cid, m.sdp);
  }

  private async answerOffer(from: string, cid: string, sdp: string) {
    this.busy++;
    const pc = this.rtc();
    this.pcs.add(pc);
    this.answering.set(cid, pc);
    setTimeout(() => this.answering.delete(cid), 60_000);
    const done = () => { this.busy = Math.max(0, this.busy - 1); };
    const giveUp = setTimeout(() => { done(); this.pcs.delete(pc); try { pc.close(); } catch { /* ignore */ } }, 20_000);
    pc.addEventListener("datachannel", ((e: { channel: RtcChannelLike }) => {
      const ch = e.channel;
      const ready = () => { clearTimeout(giveUp); done(); this.incoming?.(new RtcLink(ch, from, false)); };
      if (ch.readyState === "open") ready(); else ch.onopen = ready;
    }) as never);
    try {
      await pc.setRemoteDescription({ type: "offer", sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await gathered(pc, this.gatherMs);
      await this.api.post({ op: "send", from: this.id, token: this.token, to: from, msg: { t: "answer", cid, sdp: pc.localDescription?.sdp ?? answer.sdp } });
    } catch { clearTimeout(giveUp); done(); try { pc.close(); } catch { /* ignore */ } }
  }

  dial(remoteId: string, timeoutMs = 20_000): Promise<Link> {
    return new Promise<Link>((resolve, reject) => {
      if (this.closed) return reject(new TransportError("closed"));
      const cid = toB64(randomBytes(9)).replace(/[+/=]/g, "x");
      const pc = this.rtc();
      this.pcs.add(pc);
      this.busy++;
      let answered = false, settled = false;
      const finish = (fn: () => void, drop = false) => {
        if (settled) return;
        settled = true; clearTimeout(timer); clearTimeout(direct); this.answers.delete(cid); this.busy = Math.max(0, this.busy - 1);
        if (drop) { this.pcs.delete(pc); try { pc.close(); } catch { /* ignore */ } }
        fn();
      };
      let direct: ReturnType<typeof setTimeout> | undefined;
      const giveUpDirect = () => {
        clearTimeout(direct);
        if (settled) return;
        if (!answered || !this.relayOn || this.closed) return finish(() => reject(new TransportError(answered ? "blocked" : "peer-unavailable")), true);
        // they answered, so they are there, but no direct route opened: carry the game through the endpoint
        finish(() => {
          void this.api.post({ op: "send", from: this.id, token: this.token, to: remoteId, msg: { t: "relay-open", cid } }).then(r => {
            if (r?.status === 200) resolve(this.relayLink(remoteId, cid, true));
            else reject(new TransportError(r?.status === 404 ? "peer-unavailable" : "blocked"));
          });
        }, true);
      };
      const timer = setTimeout(giveUpDirect, timeoutMs);
      pc.addEventListener("connectionstatechange", (() => { if ((pc as unknown as { connectionState?: string }).connectionState === "failed") giveUpDirect(); }) as never);
      const ch = pc.createDataChannel("ludo", { ordered: true });
      ch.onopen = () => finish(() => resolve(new RtcLink(ch, remoteId, true)));
      this.answers.set(cid, sdp => { answered = true; if (this.relayOn) direct = setTimeout(giveUpDirect, this.directMs); pc.setRemoteDescription({ type: "answer", sdp }).catch(() => finish(() => reject(new TransportError("blocked")), true)); });
      void (async () => {
        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          await gathered(pc, this.gatherMs);
          const r = await this.api.post({ op: "send", from: this.id, token: this.token, to: remoteId, msg: { t: "offer", cid, sdp: pc.localDescription?.sdp ?? offer.sdp } });
          if (!r) finish(() => reject(new TransportError("network")), true);
          else if (r.status === 404) finish(() => reject(new TransportError("peer-unavailable")), true);
          else if (r.status !== 200) finish(() => reject(new TransportError("network", `Pairing refused (${r.status})`)), true);
        } catch { finish(() => reject(new TransportError("network")), true); }
      })();
    });
  }

  onIncoming(cb: (l: Link) => void) { this.incoming = cb; }
  onStatus(cb: (s: EndpointStatus) => void) { this.status = cb; }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    for (const l of [...this.relays.values()]) l.close();
    for (const pc of this.pcs) { /* connections that are up stay up: only unfinished ones need closing */ void pc; }
    void this.api.post({ op: "close", id: this.id, token: this.token });
    this.status?.("closed");
  }
}
