import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createRemotePilotKey,
  type RemotePilotMessage,
  type RemotePilotRelay,
  type RemotePilotRelayOptions,
} from "./relay";
import {
  createRemotePilotSession,
  INITIAL_PILOT_VIEW,
  type PilotActivity,
  type PilotAuthorization,
  type PilotProofRequest,
} from "./session";

const transport = vi.hoisted(() => ({ create: vi.fn(), join: vi.fn() }));
vi.mock("./relay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./relay")>()),
  createRemotePilotOffer: transport.create,
  acceptRemotePilotOffer: transport.join,
}));

const CODE = "1234-5678-90ab-cdef-1234-5678";
const OFFER_DIGEST = "a".repeat(64);
const ANSWER_DIGEST = "b".repeat(64);

function fixture(role: "host" | "viewer" = "host") {
  let activity: PilotActivity = { phase: "running", turnIdentity: "private-provider-turn-a" };
  let authorization: PilotAuthorization | null = {
    role: role === "host" ? "owner" : "client",
    method: "browser-session-cookie",
    expiresAt: Date.now() + 60_000,
  };
  let available = true;
  let proofAvailable = true;
  let relayOptions: RemotePilotRelayOptions | undefined;
  let onScopeChange: (() => void) | undefined;
  let view = INITIAL_PILOT_VIEW;
  const openConversation = vi.fn();
  const unsubscribe = vi.fn();
  const checkAuthorization = vi.fn(async () => authorization);
  const changeProof = vi.fn(
    async (request: PilotProofRequest) =>
      request.action === "open" || request.action === "close" || proofAvailable,
  );
  const send = vi.fn<(message: RemotePilotMessage) => boolean>(() => true);
  const relay = {
    state: "pairing",
    verificationCode: role === "viewer" ? CODE : null,
    acceptAnswer: vi.fn(async () => ANSWER_DIGEST),
    confirmPairing: vi.fn((code: string) => code === CODE),
    send,
    close: vi.fn(),
  } satisfies RemotePilotRelay;
  transport.create.mockImplementation(async (options: RemotePilotRelayOptions) => {
    relayOptions = options;
    return { relay, offer: "test-offer", offerDigest: OFFER_DIGEST };
  });
  transport.join.mockImplementation(async (_offer: string, options: RemotePilotRelayOptions) => {
    relayOptions = options;
    return {
      relay,
      answer: "test-answer",
      offerDigest: OFFER_DIGEST,
      answerDigest: ANSWER_DIGEST,
    };
  });
  const session = createRemotePilotSession(
    role === "host"
      ? { role, readActivity: () => activity, openConversation }
      : { role, offer: "test-offer" },
    {
      checkAuthorization,
      changeProof,
      isScopeAvailable: () => available,
      observeScope: (callback) => {
        onScopeChange = callback;
        return unsubscribe;
      },
    },
    (next) => {
      view = next;
    },
  );
  return {
    session,
    relay,
    openConversation,
    unsubscribe,
    checkAuthorization,
    changeProof,
    get view() {
      return view;
    },
    send,
    setActivity(next: PilotActivity) {
      activity = next;
      onScopeChange?.();
    },
    setAuth(next: PilotAuthorization | null) {
      authorization = next;
    },
    revokePeer() {
      proofAvailable = false;
    },
    disconnect() {
      available = false;
      onScopeChange?.();
    },
    connect() {
      relayOptions?.onStateChange?.("connected");
    },
    receive(message: RemotePilotMessage) {
      relayOptions?.onMessage(message);
    },
  };
}

async function pair(host: ReturnType<typeof fixture>) {
  await host.session.acceptAnswer("test-answer");
  await host.session.confirmPairing(CODE);
  host.connect();
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("remote pilot session", () => {
  it("shares only a phase and opaque capability, then leaves Stop to the host", async () => {
    const host = fixture();
    await host.session.start();
    host.receive({
      type: "request-stop",
      requestId: createRemotePilotKey(),
      turnKey: createRemotePilotKey(),
    });
    expect(host.view.stopPending).toBe(false);
    expect(host.send).not.toHaveBeenCalled();
    await pair(host);
    const status = host.view.activity;
    expect(status).toMatchObject({
      phase: "running",
      canRequestStop: true,
      turnKey: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(JSON.stringify(host.send.mock.calls)).not.toContain("private-provider-turn-a");
    if (status?.phase !== "running") throw new Error("Expected a running turn");

    const requestId = createRemotePilotKey();
    host.receive({ type: "request-stop", requestId, turnKey: status.turnKey });
    expect(host.view.stopPending).toBe(true);
    expect(host.openConversation).not.toHaveBeenCalled();
    await host.session.reviewStop();
    expect(host.openConversation).toHaveBeenCalledOnce();
    expect(host.send).toHaveBeenCalledWith({ type: "stop-result", requestId, result: "sent" });

    host.receive({ type: "request-stop", requestId, turnKey: status.turnKey });
    expect(host.view.stopPending).toBe(false);
    await host.session.reviewStop();
    expect(host.openConversation).toHaveBeenCalledOnce();
    host.session.close();
  });

  it("expires a pending request if the active turn changes before local review", async () => {
    const host = fixture();
    await host.session.start();
    await pair(host);
    const original = host.view.activity;
    if (original?.phase !== "running") throw new Error("Expected a running turn");
    const requestId = createRemotePilotKey();
    host.receive({ type: "request-stop", requestId, turnKey: original.turnKey });
    host.setActivity({ phase: "running", turnIdentity: "private-provider-turn-b" });
    expect(host.view.activity).toMatchObject({
      phase: "running",
      turnKey: expect.not.stringMatching(original.turnKey),
      canRequestStop: true,
    });
    expect(host.send).toHaveBeenCalledWith({
      type: "stop-result",
      requestId,
      result: "unavailable",
    });
    host.receive({ type: "request-stop", requestId, turnKey: original.turnKey });
    await host.session.reviewStop();
    expect(host.openConversation).not.toHaveBeenCalled();
    host.session.close();
  });

  it("requires an owner session and closes on revocation or an unavailable primary scope", async () => {
    vi.useFakeTimers();
    const unauthorized = fixture();
    unauthorized.setAuth({
      role: "client",
      method: "browser-session-cookie",
      expiresAt: Date.now() + 60_000,
    });
    await unauthorized.session.start();
    expect(unauthorized.view.phase).toBe("closed");
    expect(transport.create).not.toHaveBeenCalled();

    const host = fixture();
    await host.session.start();
    await pair(host);
    host.setAuth(null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(host.view).toMatchObject({
      phase: "closed",
      signalingText: "",
      activity: null,
      stopPending: false,
    });
    expect(host.relay.close).toHaveBeenCalledOnce();
    expect(host.unsubscribe).toHaveBeenCalledOnce();

    const viewer = fixture("viewer");
    await viewer.session.start();
    await viewer.session.confirmPairing(CODE);
    viewer.connect();
    viewer.disconnect();
    expect(viewer.view.phase).toBe("closed");
    expect(viewer.relay.close).toHaveBeenCalledOnce();
  });

  it("shows the viewer result only for its current request and clears an expired request", async () => {
    vi.useFakeTimers();
    const viewer = fixture("viewer");
    await viewer.session.start();
    await viewer.session.confirmPairing(CODE);
    viewer.connect();
    const turnKey = createRemotePilotKey();
    viewer.receive({ type: "status", phase: "running", canRequestStop: true, turnKey });
    viewer.session.requestStop();
    viewer.session.requestStop();
    const [request] = viewer.send.mock.calls[0] ?? [];
    expect(request).toMatchObject({ type: "request-stop", turnKey });
    expect(viewer.send).toHaveBeenCalledOnce();
    viewer.receive({ type: "stop-result", requestId: createRemotePilotKey(), result: "sent" });
    expect(viewer.view.stopPending).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(viewer.view).toMatchObject({ stopPending: false, message: "The Stop request expired." });
    viewer.session.requestStop();
    expect(viewer.send).toHaveBeenCalledOnce();
    viewer.session.close();
  });

  it("requires the exact viewer proof and closes when only that proof is revoked", async () => {
    vi.useFakeTimers();
    const host = fixture();
    await host.session.start();
    await host.session.confirmPairing(CODE);
    expect(host.relay.confirmPairing).not.toHaveBeenCalled();
    await pair(host);
    expect(host.changeProof).toHaveBeenCalledWith(
      { action: "check", offerDigest: OFFER_DIGEST, answerDigest: ANSWER_DIGEST },
      expect.any(AbortSignal),
    );
    expect(host.view.activity?.phase).toBe("running");
    host.revokePeer();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(host.view.phase).toBe("closed");
    expect(host.relay.close).toHaveBeenCalledOnce();
  });

  it("withholds the answer when the viewer's server has no matching offer", async () => {
    const viewer = fixture("viewer");
    viewer.revokePeer();
    await viewer.session.start();
    expect(viewer.view).toMatchObject({ phase: "closed", signalingText: "" });
    expect(viewer.relay.confirmPairing).not.toHaveBeenCalled();
  });
});
