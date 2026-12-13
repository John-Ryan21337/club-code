import {
  createRemotePilotPeerConfiguration,
  RemotePilotPairingError,
  type RemotePilotConnectionMode,
  type RemotePilotTransport,
} from "./relayConfiguration";
import {
  createRemotePilotKey,
  decodeRemotePilotFrame,
  decodeRemotePilotSdp,
  decodeRemotePilotSignal,
  hashRemotePilotSignal,
  isRemotePilotMessage,
  REMOTE_PILOT_FRAME_LIMIT,
  REMOTE_PILOT_INVITE_MS,
  REMOTE_PILOT_SIGNAL_LIMIT,
  remotePilotVerificationCode,
  type Answer,
  type Offer,
  type RemotePilotFrame,
  type RemotePilotMessage,
  type RemotePilotSide,
} from "./relayProtocol";

export { createRemotePilotKey, REMOTE_PILOT_SIGNAL_LIMIT, type RemotePilotMessage };

export type RemotePilotRelayState = "pairing" | "connected" | "closed";
export type RemotePilotRelayOptions = {
  // This is a live guard for the caller's existing Club connection. The caller
  // owns the selected-thread binding and closes the relay if it changes.
  isAuthorized: () => boolean;
  onMessage: (message: RemotePilotMessage) => void;
  onStateChange?: (state: RemotePilotRelayState) => void;
  signal?: AbortSignal;
  transport?: RemotePilotTransport;
};

type RelayLifecycle = Omit<RemotePilotRelayOptions, "transport">;

export interface RemotePilotRelay {
  readonly state: RemotePilotRelayState;
  readonly verificationCode: string | null;
  acceptAnswer(answer: string): Promise<string>;
  confirmPairing(code: string): boolean;
  send(message: RemotePilotMessage): boolean;
  close(): void;
}

const ICE_GATHER_TIMEOUT_MS = 7_000;
const CONNECTION_TIMEOUT_MS = 15_000;
const SESSION_LIMIT_MS = 60 * 60_000;
const FRAME_SEQUENCE_LIMIT = 1_000_000;
const BUFFER_LIMIT = 8 * REMOTE_PILOT_FRAME_LIMIT;
const RECEIVE_BURST_LIMIT = 32;

// A browser page can use an invitation once. A reload has no retained peer and
// cannot revive a retired owner's offer or reuse it on a new connection.
const acceptedInvites = new Map<string, number>();

function isAuthorized(options: RelayLifecycle): boolean {
  try {
    return !options.signal?.aborted && options.isAuthorized();
  } catch {
    return false;
  }
}

function requireAuthorization(options: RemotePilotRelayOptions): void {
  if (!isAuthorized(options)) {
    throw new Error("An active Club session is required to pair.");
  }
  if (!globalThis.crypto?.subtle || typeof RTCPeerConnection !== "function") {
    throw new Error("Pairing needs WebRTC and a secure browser page.");
  }
}

async function gatherDescription(
  peer: RTCPeerConnection,
  signal: AbortSignal,
  mode: RemotePilotConnectionMode,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      globalThis.clearTimeout(timeout);
      peer.removeEventListener("icegatheringstatechange", check);
      signal.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      finish();
      reject(new Error("Pairing was canceled."));
    };
    const check = () => {
      if (peer.iceGatheringState !== "complete") return;
      finish();
      const sdp = peer.localDescription?.sdp;
      if (sdp) resolve(sdp);
      else reject(new Error("The browser did not create pairing text."));
    };
    const timeout = globalThis.setTimeout(() => {
      finish();
      reject(
        mode === "turn"
          ? new RemotePilotPairingError("turn-timeout")
          : new Error("The browser did not find a direct connection in time."),
      );
    }, ICE_GATHER_TIMEOUT_MS);
    peer.addEventListener("icegatheringstatechange", check);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    else check();
  });
}

function publicSignalSdp(signal: Offer | Answer): string {
  const { description, candidates } = decodeRemotePilotSdp(signal);
  return description.sdp + candidates.map(({ candidate }) => `a=${candidate}\r\n`).join("");
}

function peerError(error: unknown, mode: RemotePilotConnectionMode, fallback: string): Error {
  if (error instanceof RemotePilotPairingError) return error;
  return mode === "turn" ? new RemotePilotPairingError("turn-failed") : new Error(fallback);
}

class PilotConnection implements RemotePilotRelay {
  #channel: RTCDataChannel;
  #state: RemotePilotRelayState = "pairing";
  #expiresAt: number;
  #offerDigest: string | null = null;
  #code: string | null = null;
  #localConfirmed = false;
  #networkReady = false;
  #sentConfirmation = false;
  #peerConfirmed = false;
  #remoteDescription: ReturnType<typeof decodeRemotePilotSdp> | null = null;
  #nextSend = 1;
  #nextReceive = 1;
  #receiveBudget = RECEIVE_BURST_LIMIT;
  #receiveBudgetAt = performance.now();
  #operation = new AbortController();
  #authorizationCheck: ReturnType<typeof globalThis.setInterval>;
  #connectionTimeout: ReturnType<typeof globalThis.setTimeout> | null = null;

  constructor(
    private readonly peer: RTCPeerConnection,
    private readonly side: RemotePilotSide,
    private readonly id: string,
    expiresAt: number,
    private readonly mode: RemotePilotConnectionMode,
    private readonly options: RelayLifecycle,
  ) {
    this.#expiresAt = expiresAt;
    // A fixed, explicitly negotiated channel gives either side exactly one
    // application channel with the same ordered, reliable delivery semantics.
    this.#channel = peer.createDataChannel("club-remote-pilot", {
      negotiated: true,
      id: 0,
      ordered: true,
      protocol: "club-remote-pilot.v1",
    });
    const listeners = { signal: this.#operation.signal };
    this.#channel.addEventListener("open", () => this.#sendConfirmation(), listeners);
    this.#channel.addEventListener(
      "message",
      (event: MessageEvent<unknown>) => this.#receive(event.data),
      listeners,
    );
    this.#channel.addEventListener("close", () => this.#dispose(), listeners);
    this.#channel.addEventListener("error", () => this.#dispose(), listeners);
    this.peer.addEventListener(
      "connectionstatechange",
      () => {
        if (["disconnected", "failed", "closed"].includes(this.peer.connectionState))
          this.#dispose();
      },
      listeners,
    );
    this.peer.addEventListener(
      "datachannel",
      (event) => {
        event.channel.close();
        this.#dispose();
      },
      listeners,
    );
    // Check at the data boundary as well. Periodic cleanup drops idle pairs
    // whose auth or invitation expired while no messages were flowing.
    this.#authorizationCheck = globalThis.setInterval(() => this.#checkActive(), 1_000);
    this.options.signal?.addEventListener("abort", this.close, { once: true });
  }

  get state(): RemotePilotRelayState {
    return this.#state;
  }

  get verificationCode(): string | null {
    return this.#code;
  }

  async makeOffer() {
    await this.peer.setLocalDescription(await this.peer.createOffer());
    const offer: Offer = {
      v: 2,
      id: this.id,
      expiresAt: this.#expiresAt,
      mode: this.mode,
      sdp: await gatherDescription(this.peer, this.#operation.signal, this.mode),
      type: "offer",
    };
    offer.sdp = publicSignalSdp(offer);
    this.#offerDigest = await hashRemotePilotSignal(offer);
    this.#requireActive();
    return { offer: JSON.stringify(offer), offerDigest: this.#offerDigest };
  }

  async makeAnswer(offer: Offer, remote: ReturnType<typeof decodeRemotePilotSdp>) {
    this.#remoteDescription = remote;
    // No remote candidates are installed yet. The guest needs the clean
    // description to gather an answer and show the verification code.
    await this.peer.setRemoteDescription(remote.description);
    await this.peer.setLocalDescription(await this.peer.createAnswer());
    const answer: Answer = {
      v: 2,
      id: this.id,
      expiresAt: this.#expiresAt,
      mode: this.mode,
      sdp: await gatherDescription(this.peer, this.#operation.signal, this.mode),
      type: "answer",
      offerDigest: await hashRemotePilotSignal(offer),
    };
    answer.sdp = publicSignalSdp(answer);
    const answerDigest = await hashRemotePilotSignal(answer);
    const code = await remotePilotVerificationCode(answer);
    this.#requireActive();
    this.#code = code;
    return { answer: JSON.stringify(answer), offerDigest: answer.offerDigest, answerDigest };
  }

  async acceptAnswer(input: string): Promise<string> {
    this.#requireActive();
    if (!this.#offerDigest) throw new Error("This invitation cannot accept an answer.");
    const answer = decodeRemotePilotSignal(input, "answer", Date.now());
    if (answer.mode !== this.mode) throw new RemotePilotPairingError("mode-mismatch");
    if (
      answer.id !== this.id ||
      answer.expiresAt !== this.#expiresAt ||
      answer.offerDigest !== this.#offerDigest
    ) {
      throw new Error("This answer does not match the active invitation.");
    }
    const remote = decodeRemotePilotSdp(answer);
    // Consume before awaiting the digest. Concurrent pastes cannot replace a
    // peer whose answer is already being checked by the operator.
    this.#offerDigest = null;
    const answerDigest = await hashRemotePilotSignal(answer);
    const code = await remotePilotVerificationCode(answer);
    this.#requireActive();
    this.#remoteDescription = remote;
    this.#code = code;
    return answerDigest;
  }

  confirmPairing(code: string): boolean {
    if (
      !this.#checkActive() ||
      this.#localConfirmed ||
      !this.#code ||
      code.length > 64 ||
      code.trim().toLowerCase() !== this.#code ||
      !this.#remoteDescription
    ) {
      return false;
    }
    this.#localConfirmed = true;
    const remote = this.#remoteDescription;
    this.#remoteDescription = null;
    // Confirmation may happen at different times on each device. Permit the
    // remainder of the invitation window for the other operator to confirm.
    void this.#connect(remote).catch(() => this.#dispose());
    return true;
  }

  async #connect(remote: ReturnType<typeof decodeRemotePilotSdp>): Promise<void> {
    if (this.side === "host") await this.peer.setRemoteDescription(remote.description);
    for (const candidate of remote.candidates) {
      this.#requireActive();
      await this.peer.addIceCandidate(candidate);
    }
    this.#networkReady = true;
    this.#sendConfirmation();
  }

  send(message: RemotePilotMessage): boolean {
    return (
      this.#checkActive() &&
      this.#state === "connected" &&
      isRemotePilotMessage(message, this.side) &&
      this.#write("message", message)
    );
  }

  close = (): void => {
    if (this.#state === "closed") return;
    this.#write("close");
    this.#dispose();
  };

  #write(type: RemotePilotFrame["type"], message?: RemotePilotMessage): boolean {
    if (this.#channel.readyState !== "open") return false;
    if (this.#nextSend > FRAME_SEQUENCE_LIMIT) {
      this.#dispose();
      return false;
    }
    try {
      const frame = JSON.stringify({ v: 1, id: this.id, seq: this.#nextSend, type, message });
      if (frame.length > REMOTE_PILOT_FRAME_LIMIT) return false;
      if (this.#channel.bufferedAmount + frame.length > BUFFER_LIMIT) {
        this.#dispose();
        return false;
      }
      this.#channel.send(frame);
      this.#nextSend += 1;
      return true;
    } catch {
      this.#dispose();
      return false;
    }
  }

  #receive(input: unknown): void {
    if (!this.#checkActive()) return;
    const now = performance.now();
    this.#receiveBudget = Math.min(
      RECEIVE_BURST_LIMIT,
      this.#receiveBudget + ((now - this.#receiveBudgetAt) * RECEIVE_BURST_LIMIT) / 1_000,
    );
    this.#receiveBudgetAt = now;
    if (this.#receiveBudget < 1 || this.#nextReceive > FRAME_SEQUENCE_LIMIT) {
      this.#dispose();
      return;
    }
    this.#receiveBudget -= 1;
    const frame = decodeRemotePilotFrame(
      input,
      this.id,
      this.#nextReceive,
      this.side === "host" ? "guest" : "host",
    );
    if (!frame || frame.type === "close") {
      this.#dispose();
      return;
    }
    this.#nextReceive += 1;
    if (frame.type === "confirm") {
      if (this.#peerConfirmed) this.#dispose();
      else {
        this.#peerConfirmed = true;
        this.#maybeConnected();
      }
      return;
    }
    if (frame.type !== "message" || this.#state !== "connected") {
      this.#dispose();
      return;
    }
    try {
      this.options.onMessage(frame.message);
    } catch {
      this.#dispose();
    }
  }

  #sendConfirmation(): void {
    if (!this.#checkActive() || !this.#networkReady || this.#sentConfirmation) return;
    if (!this.#write("confirm")) return;
    this.#sentConfirmation = true;
    // An open data channel without a matching confirmation is never usable.
    this.#connectionTimeout = globalThis.setTimeout(() => this.#dispose(), CONNECTION_TIMEOUT_MS);
    this.#maybeConnected();
  }

  #maybeConnected(): void {
    if (this.#state !== "pairing" || !this.#sentConfirmation || !this.#peerConfirmed) return;
    if (!this.#checkActive()) return;
    this.#code = null;
    this.#expiresAt = Date.now() + SESSION_LIMIT_MS;
    if (this.#connectionTimeout !== null) globalThis.clearTimeout(this.#connectionTimeout);
    this.#state = "connected";
    this.options.onStateChange?.("connected");
  }

  #checkActive(): boolean {
    if (this.#state === "closed") return false;
    if (Date.now() < this.#expiresAt && isAuthorized(this.options)) return true;
    this.close();
    return false;
  }

  #requireActive(): void {
    if (!this.#checkActive()) throw new Error("The pairing is closed or expired.");
  }

  #dispose(): void {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#code = null;
    this.#offerDigest = null;
    this.#remoteDescription = null;
    globalThis.clearInterval(this.#authorizationCheck);
    if (this.#connectionTimeout !== null) globalThis.clearTimeout(this.#connectionTimeout);
    this.options.signal?.removeEventListener("abort", this.close);
    this.#operation.abort();
    this.#channel.close();
    discardRelayCredentials(this.peer, this.mode);
    this.peer.close();
    this.options.onStateChange?.("closed");
  }
}

function discardRelayCredentials(peer: RTCPeerConnection, mode: RemotePilotConnectionMode): void {
  if (mode !== "turn" || peer.signalingState === "closed") return;
  try {
    // Keep relay-only policy through teardown. Clearing the server list
    // removes the session's credentials without gathering a new description.
    peer.setConfiguration({
      iceServers: [],
      iceTransportPolicy: "relay",
      iceCandidatePoolSize: 0,
      bundlePolicy: "max-bundle",
    });
  } catch {
    // Some browsers reject reconfiguration during closure. The caller still
    // closes the native peer to release the allocation.
  }
}

export async function createRemotePilotOffer(
  options: RemotePilotRelayOptions,
): Promise<{ relay: RemotePilotRelay; offer: string; offerDigest: string }> {
  requireAuthorization(options);
  const { transport, ...lifecycle } = options;
  const mode = transport?.mode ?? "direct";
  let peer: RTCPeerConnection | undefined;
  let relay: PilotConnection | undefined;
  try {
    peer = new RTCPeerConnection(createRemotePilotPeerConfiguration(transport));
    relay = new PilotConnection(
      peer,
      "host",
      createRemotePilotKey(),
      Date.now() + REMOTE_PILOT_INVITE_MS,
      mode,
      lifecycle,
    );
    return { relay, ...(await relay.makeOffer()) };
  } catch (error) {
    if (relay) relay.close();
    else if (peer) {
      discardRelayCredentials(peer, mode);
      peer.close();
    }
    throw peerError(error, mode, "Could not create a direct pairing invitation.");
  }
}

export async function acceptRemotePilotOffer(
  input: string,
  options: RemotePilotRelayOptions,
): Promise<{ relay: RemotePilotRelay; answer: string; offerDigest: string; answerDigest: string }> {
  requireAuthorization(options);
  const { transport, ...lifecycle } = options;
  const mode = transport?.mode ?? "direct";
  const now = Date.now();
  const offer = decodeRemotePilotSignal(input, "offer", now);
  if (offer.mode !== mode) throw new RemotePilotPairingError("mode-mismatch");
  const remote = decodeRemotePilotSdp(offer);
  for (const [id, expiry] of acceptedInvites) {
    if (expiry <= now) acceptedInvites.delete(id);
  }
  if (acceptedInvites.has(offer.id)) throw new Error("This invitation has already been used.");
  if (acceptedInvites.size >= 64) throw new Error("Too many invitations. Wait for one to expire.");
  acceptedInvites.set(offer.id, offer.expiresAt);
  let peer: RTCPeerConnection | undefined;
  let relay: PilotConnection | undefined;
  try {
    peer = new RTCPeerConnection(createRemotePilotPeerConfiguration(transport));
    relay = new PilotConnection(peer, "guest", offer.id, offer.expiresAt, mode, lifecycle);
    return { relay, ...(await relay.makeAnswer(offer, remote)) };
  } catch (error) {
    // Retry an invitation only if no answer was ever issued for it.
    acceptedInvites.delete(offer.id);
    if (relay) relay.close();
    else if (peer) {
      discardRelayCredentials(peer, mode);
      peer.close();
    }
    throw peerError(error, mode, "Could not answer the pairing invitation.");
  }
}
