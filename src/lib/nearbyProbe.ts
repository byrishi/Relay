/**
 * Proof that a "nearby" device really is on this network.
 *
 * The server can only say that two browsers reach it from the same public
 * address. On mobile data, campuses, offices and many ISPs that address is
 * shared by strangers, so it proves nothing about being on the same Wi-Fi.
 *
 * So a device is listed only after a direct test connection to it succeeds.
 * The test uses no STUN or TURN server: it can only complete over local
 * (host) candidates, which means the two devices can reach each other on the
 * local network. If it fails, the device is not shown.
 */
const TIMEOUT_MS = 7_000;
const RETRY_MS = 10_000;
const MAX_TRIES = 3;
const MAX_PARALLEL = 8;

interface Link {
  pc: RTCPeerConnection;
  initiator: boolean;
  timer: ReturnType<typeof setTimeout>;
  queued: RTCIceCandidateInit[];
  remoteSet: boolean;
}

export class NearbyProbe {
  readonly verified = new Set<string>();
  private wanted = new Set<string>();
  private links = new Map<string, Link>();
  private tries = new Map<string, number>();
  private retry = new Map<string, ReturnType<typeof setTimeout>>();
  private closers = new Set<ReturnType<typeof setTimeout>>();
  private dead = false;

  constructor(
    private send: (to: string, data: unknown) => void,
    private myId: () => string | undefined,
    private changed: () => void,
  ) {}

  /** The devices the server currently lists. Anything no longer listed is dropped. */
  sync(ids: string[]) {
    if (this.dead) return;
    this.wanted = new Set(ids);
    let dropped = false;
    for (const id of [...this.links.keys()]) if (!this.wanted.has(id)) this.close(id);
    for (const id of [...this.verified]) if (!this.wanted.has(id)) { this.verified.delete(id); dropped = true; }
    for (const [id, t] of this.retry) if (!this.wanted.has(id)) { clearTimeout(t); this.retry.delete(id); }
    for (const id of [...this.tries.keys()]) if (!this.wanted.has(id)) this.tries.delete(id);
    if (dropped) this.changed();
    for (const id of ids) this.begin(id);
  }

  /** A signaling message from another device's probe. */
  async handle(from: string, data: any) {
    if (this.dead || !data || typeof data !== 'object' || !this.wanted.has(from)) return;
    try {
      if (data.sdp?.type === 'offer') {
        this.close(from);
        const link = this.create(from, false);
        link.pc.ondatachannel = (e) => {
          if (e.channel.readyState === 'open') this.mark(from);
          else e.channel.onopen = () => this.mark(from);
        };
        await link.pc.setRemoteDescription(data.sdp);
        link.remoteSet = true;
        await this.flush(link);
        const answer = await link.pc.createAnswer();
        await link.pc.setLocalDescription(answer);
        this.send(from, { sdp: link.pc.localDescription });
      } else if (data.sdp?.type === 'answer') {
        const link = this.links.get(from);
        if (!link?.initiator) return;
        await link.pc.setRemoteDescription(data.sdp);
        link.remoteSet = true;
        await this.flush(link);
      } else if (data.c) {
        const link = this.links.get(from);
        if (!link) return;
        if (link.remoteSet) await link.pc.addIceCandidate(data.c).catch(() => {});
        else link.queued.push(data.c);
      }
    } catch {
      this.fail(from);
    }
  }

  destroy() {
    this.dead = true;
    for (const id of [...this.links.keys()]) this.close(id);
    for (const t of this.retry.values()) clearTimeout(t);
    for (const t of this.closers) clearTimeout(t);
    this.retry.clear(); this.closers.clear(); this.verified.clear(); this.wanted.clear();
  }

  // ── internals ──────────────────────────────────────────────────────────────
  private async begin(id: string) {
    if (this.dead || this.verified.has(id) || this.links.has(id) || this.retry.has(id)) return;
    if (typeof RTCPeerConnection === 'undefined') return; // can't prove it, so don't list it
    const me = this.myId();
    if (!me || me > id) return; // the device with the smaller id places the call; the other answers
    if ([...this.links.values()].filter((l) => l.initiator).length >= MAX_PARALLEL) return;
    this.tries.set(id, (this.tries.get(id) ?? 0) + 1);
    const link = this.create(id, true);
    try {
      const dc = link.pc.createDataChannel('probe');
      dc.onopen = () => this.mark(id);
      const offer = await link.pc.createOffer();
      await link.pc.setLocalDescription(offer);
      this.send(id, { sdp: link.pc.localDescription });
    } catch {
      this.fail(id);
    }
  }

  private create(id: string, initiator: boolean): Link {
    const pc = new RTCPeerConnection({ iceServers: [] });
    const link: Link = { pc, initiator, queued: [], remoteSet: false, timer: setTimeout(() => this.fail(id), TIMEOUT_MS) };
    pc.onicecandidate = (e) => { if (e.candidate) this.send(id, { c: e.candidate.toJSON() }); };
    pc.oniceconnectionstatechange = () => { if (pc.iceConnectionState === 'failed') this.fail(id); };
    this.links.set(id, link);
    return link;
  }

  private async flush(link: Link) {
    const q = link.queued.splice(0);
    for (const c of q) await link.pc.addIceCandidate(c).catch(() => {});
  }

  private mark(id: string) {
    if (this.dead || !this.wanted.has(id)) return;
    if (!this.verified.has(id)) { this.verified.add(id); this.changed(); }
    // Give the other side a moment to see its own channel open before tearing the test down.
    const t = setTimeout(() => { this.closers.delete(t); this.close(id); }, 2_000);
    this.closers.add(t);
  }

  private close(id: string) {
    const link = this.links.get(id);
    if (!link) return;
    clearTimeout(link.timer);
    this.links.delete(id);
    link.pc.onicecandidate = null; link.pc.oniceconnectionstatechange = null; link.pc.ondatachannel = null;
    try { link.pc.close(); } catch { /* already closed */ }
  }

  private fail(id: string) {
    const link = this.links.get(id);
    this.close(id);
    if (this.dead || this.verified.has(id) || !link?.initiator || !this.wanted.has(id)) return;
    if ((this.tries.get(id) ?? 0) >= MAX_TRIES) return;
    const t = setTimeout(() => { this.retry.delete(id); this.begin(id); }, RETRY_MS);
    this.retry.set(id, t);
  }
}
